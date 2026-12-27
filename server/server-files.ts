import {randomBytes,randomUUID,createHash} from 'node:crypto'
import {createWriteStream} from 'node:fs'
import {rm} from 'node:fs/promises'
import {join} from 'node:path'
import {pipeline} from 'node:stream/promises'
import {sql,type Kysely} from 'kysely'
import {z} from 'zod'
import type {Schema} from './db'
import {authorize,tokenHash,type Principal} from './auth'
import {audit} from './agents'
import {AppError} from './security'
import {dueSlots} from './due-slots'
import {nextOccurrence} from './services'
import {workingDirectory} from './backup'
import {driveClient,verifyDriveContent} from './storage'
import {engineProfiles} from '../shared/engines'
import {folderKinds,type Discovery} from '../shared/server-discovery'

type DB=Kysely<Schema>
const key=()=>randomBytes(32).toString('hex')
const invalid=()=>new AppError('INVALID_INPUT','Check the file backup settings.',422)
const unavailable=()=>new AppError('WORKER_UNAVAILABLE','Choose an online worker and an advertised folder.',409)
const databaseFolder=(report:Pick<Discovery,'folders'>|null|undefined,root:string)=>report?.folders.some(f=>f.root===root&&f.kinds.includes('database'))
const lost=()=>new AppError('LEASE_LOST','File backup assignment is no longer active.',409)
const denied=()=>new AppError('UNAUTHORIZED','Invalid worker credential.',401)
const owner=(p:Principal)=>p.credentialKind==='owner'||p.credentialKind==='installation'
const alias=z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const name=z.string().trim().min(1).max(80)
const id=z.uuid()
const schedule={cron:z.string().trim().min(1).max(80).nullable(),timezone:z.string().min(1).max(80)}
export const filePlanInput=z.strictObject({name,workerId:id,root:alias,storageId:id,...schedule})
const scheduleState=z.strictObject({enabled:z.boolean(),...schedule})
export const fileScheduleInput=scheduleState.extend({expected:scheduleState.optional()})
export const maxFileUpload=512*1024**2 // Legacy v1 single-request bound.
export const maxPartBytes=128*1024**2
const maxParts=40960
const maxArchiveBytes=maxPartBytes*maxParts
function parse<T>(schema:z.ZodType<T>,input:unknown){
 const result=schema.safeParse(input)
 if(!result.success)throw invalid()
 return result.data
}
function next(input:{cron:string|null;timezone:string},now:Date){
 try{new Intl.DateTimeFormat('en',{timeZone:input.timezone})}catch{throw invalid()}
 return input.cron?nextOccurrence(input.cron,input.timezone,now):null
}
async function clock(db:DB){return (await sql<{now:Date}>`select clock_timestamp() as now`.execute(db)).rows[0].now}

// This projection is the only job data exposed to the operator. Never select
// request keys or assignment hashes, even in the per-plan summaries.
const fileJobFields=sql`id,plan_id AS "planId",status,created_at AS "createdAt",finished_at AS "finishedAt",due_at AS "dueAt",
 sha256,size::float8 AS size,format,manifest_sha256 AS "manifestSha256",part_count AS "partCount",uploaded_bytes::float8 AS "uploadedBytes",
 CASE WHEN status='succeeded' THEN file_id END AS "fileId",error_code AS "errorCode"`

export class ServerFiles{
 constructor(private db:DB){}
 async job(p:Principal,jobId:string){
  authorize(p,'read')
  const row=(await sql`SELECT ${fileJobFields} FROM file_jobs WHERE id=${parse(id,jobId)}`.execute(this.db)).rows[0]
  if(!row)throw new AppError('NOT_FOUND','Server backup job not found.',404)
  return row
 }
 async list(p:Principal){
  authorize(p,'read')
  const workers=await sql`SELECT id,name,roots,version,discovery,heartbeat_at AS "heartbeatAt",
   CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN heartbeat_at > now()-interval '60 seconds' THEN 'online' ELSE 'offline' END AS status
   FROM file_workers ORDER BY created_at DESC`.execute(this.db)
  const plans=await sql`SELECT p.id,name,worker_id AS "workerId",root,storage_id AS "storageId",cron,timezone,enabled,next_due AS "nextDue",
   row_to_json(latest) AS latest,row_to_json(running) AS active
   FROM file_plans p
   LEFT JOIN LATERAL (SELECT ${fileJobFields} FROM file_jobs WHERE plan_id=p.id ORDER BY created_at DESC,id DESC LIMIT 1) latest ON true
   LEFT JOIN LATERAL (SELECT ${fileJobFields} FROM file_jobs WHERE plan_id=p.id AND status IN ('queued','running','uploading')) running ON true
   ORDER BY p.created_at DESC,p.id DESC`.execute(this.db)
  const jobs=await sql`SELECT ${fileJobFields} FROM file_jobs ORDER BY created_at DESC,id DESC LIMIT 100`.execute(this.db)
  return {owner:owner(p),workers:workers.rows,plans:plans.rows,jobs:jobs.rows}
 }
 async enroll(p:Principal,label:string){
  authorize(p,'configure')
  if(!owner(p))throw new AppError('OWNER_REQUIRED','Only the owner can enroll workers.',403)
  const id=randomUUID(),token='skfw_'+key()
  await this.db.transaction().execute(async db=>{
   await sql`INSERT INTO file_workers(id,name,token_hash) VALUES(${id},${parse(name,label)},${tokenHash(token)})`.execute(db)
   await audit(db,p.actor,'file.worker.created',id)
  })
  return {id,token}
 }
 async revoke(p:Principal,worker:string){
  authorize(p,'configure')
  if(!owner(p))throw new AppError('OWNER_REQUIRED','Only the owner can revoke workers.',403)
  return this.db.transaction().execute(async db=>{
   const changed=await sql`UPDATE file_workers SET revoked_at=clock_timestamp(),token_hash=NULL,discovery=NULL WHERE id=${worker} AND revoked_at IS NULL RETURNING id`.execute(db)
   if(!changed.rows.length)throw unavailable()
   await sql`UPDATE file_plans SET enabled=false,next_due=NULL WHERE worker_id=${worker}`.execute(db)
   await sql`UPDATE file_jobs SET status='interrupted',error_code='WORKER_REVOKED',finished_at=clock_timestamp(),lease_hash=NULL
    WHERE status IN ('queued','running','uploading') AND plan_id IN (SELECT id FROM file_plans WHERE worker_id=${worker})`.execute(db)
   await audit(db,p.actor,'file.worker.revoked',worker)
   return {ok:true}
  })
 }
 async create(p:Principal,input:unknown){
  authorize(p,'configure')
  const v=parse(filePlanInput,input)
  return this.db.transaction().execute(async db=>{
   const worker=await sql<{version:string;discovery:Discovery|null}>`SELECT version,discovery FROM file_workers WHERE id=${v.workerId} AND revoked_at IS NULL AND ${v.root}=ANY(roots)
    AND heartbeat_at>clock_timestamp()-interval '60 seconds' FOR SHARE`.execute(db)
   if(!worker.rows.length)throw unavailable()
   if(databaseFolder(worker.rows[0].discovery,v.root)){
    throw new AppError('DATABASE_FOLDER','Database files detected. Choose a database connection or a different folder.',409)
   }
   if(v.cron&&worker.rows[0].version==='2-image')throw invalid()
   const store=await db.selectFrom('connections').selectAll().where('id','=',v.storageId).forShare().executeTakeFirst()
   if(!store||store.kind!=='google_drive_storage'||store.config.readOnly)throw new AppError('INVALID_STORAGE','Choose writable Google Drive storage.')
   const id=randomUUID(),due=next(v,await clock(db))
   const saved=await sql`INSERT INTO file_plans(id,name,worker_id,root,storage_id,cron,timezone,next_due)
    VALUES(${id},${v.name},${v.workerId},${v.root},${v.storageId},${v.cron},${v.timezone},${due}) ON CONFLICT DO NOTHING RETURNING id`.execute(db)
   if(!saved.rows.length)throw new AppError('PLAN_EXISTS','This folder already has a plan for this destination.',409)
   await audit(db,p.actor,'file.plan.created',id)
   return {id}
  })
 }
 async update(p:Principal,plan:string,input:unknown){
  authorize(p,'configure')
  const v=parse(fileScheduleInput,input)
  return this.db.transaction().execute(async db=>{
   const due=next(v,await clock(db))
   if(v.expected){
    const current=(await sql<z.infer<typeof scheduleState>>`SELECT enabled,cron,timezone FROM file_plans WHERE id=${plan} FOR UPDATE`.execute(db)).rows[0]
    if(!current||current.enabled!==v.expected.enabled||current.cron!==v.expected.cron||current.timezone!==v.expected.timezone){
     throw new AppError('SCHEDULE_CHANGED','The schedule changed. Close and reopen it to review the latest settings.',409)
    }
   }
   // Preserve a pending slot on an unchanged schedule, even if it became due while saving.
   const changed=await sql`UPDATE file_plans SET enabled=${v.enabled},cron=${v.cron},timezone=${v.timezone},
    next_due=CASE WHEN enabled AND ${v.enabled} AND cron=${v.cron} AND timezone=${v.timezone} AND next_due IS NOT NULL
      THEN next_due ELSE ${v.enabled?due:null} END
    WHERE id=${plan} AND worker_id IN (SELECT id FROM file_workers WHERE revoked_at IS NULL AND (${!v.cron} OR version<>'2-image')) RETURNING id`.execute(db)
   if(!changed.rows.length)throw unavailable()
   await audit(db,p.actor,'file.plan.updated',plan)
   return {ok:true}
  })
 }
 async run(p:Principal,plan:string,request:string){
  authorize(p,'backup:run')
  const k=parse(id,request)
  return this.db.transaction().execute(async db=>{
   const selected=await sql`SELECT id FROM file_plans WHERE id=${plan} AND enabled FOR UPDATE`.execute(db)
   const prior=(await sql<{id:string}>`SELECT id FROM file_jobs WHERE plan_id=${plan} AND request_key=${k}`.execute(db)).rows[0]
   if(prior)return prior
   if(!selected.rows.length)throw new AppError('PLAN_DISABLED','Choose an enabled file plan.',409)
   const job=await enqueue(db,plan,k)
   if(!job)throw new AppError('PLAN_BUSY','A file backup is already pending.',409)
   await audit(db,p.actor,'file.backup.queued',job.id)
   return job
  })
 }
}

async function enqueue(db:DB,plan:string,k:string,due:Date|null=null,skip:string|null=null){
 return (await sql<{id:string}>`INSERT INTO file_jobs(id,plan_id,request_key,status,due_at,expires_at,error_code,finished_at)
 VALUES(${randomUUID()},${plan},${k},${skip?'skipped':'queued'},${due},clock_timestamp()+interval '10 minutes',${skip},${skip?sql`clock_timestamp()`:null})
 ON CONFLICT DO NOTHING RETURNING id`.execute(db)).rows[0]
}

export async function scheduleFiles(db:DB){
 // Never hold up other schedules while rereading parts from Drive.
 if(!finalizing){
  finalizing=finalizePendingFile(db).catch(()=>console.warn('File finalization did not complete; check the job status.'))
   .finally(()=>{finalizing=undefined})
 }
 await sql`UPDATE file_jobs SET status=CASE WHEN status='queued' THEN 'failed' ELSE 'interrupted' END,
  error_code=CASE WHEN status='uploading' AND file_id IS NOT NULL THEN 'PUBLICATION_UNCONFIRMED'
   WHEN status<>'queued' THEN 'LEASE_EXPIRED'
   WHEN expires_at>=created_at+interval '168 hours' THEN 'QUEUE_TIMEOUT'
   ELSE 'WORKER_TIMEOUT' END,finished_at=clock_timestamp(),lease_hash=NULL
  WHERE status IN ('queued','running','uploading') AND expires_at<=clock_timestamp()
   AND NOT (status='uploading' AND sha256 IS NOT NULL AND file_id IS NULL AND deadline>clock_timestamp())`.execute(db)
 await db.transaction().execute(async trx=>{
  const plans=await sql<{id:string;cron:string;timezone:string;next_due:Date}>`SELECT id,cron,timezone,next_due FROM file_plans
   WHERE enabled AND next_due<=clock_timestamp() ORDER BY next_due LIMIT 50 FOR UPDATE SKIP LOCKED`.execute(trx)
  for(const plan of plans.rows){
   const now=await clock(trx),window=dueSlots(plan.cron,plan.timezone,plan.next_due,now)
   for(const due of window.slots){
    const k='slot:'+due.toISOString()
    const missed=due!==window.slots.at(-1)||now.getTime()-due.getTime()>60000
    const job=await enqueue(trx,plan.id,k,due,missed?'MISSED_SLOT':null)
    if(!job)await enqueue(trx,plan.id,k,due,'OVERLAP')
   }
   await sql`UPDATE file_plans SET next_due=${window.next} WHERE id=${plan.id}`.execute(trx)
  }
 })
}

// Accept only a closed vocabulary and aliases already advertised in this poll.
// Servers receive neither host paths nor raw process names or container IDs.
const unique=(items:string[])=>new Set(items).size===items.length
const discovery=z.strictObject({
 engines:z.array(z.enum(engineProfiles.map(p=>p.kind))).max(engineProfiles.length).refine(unique),
 containers:z.number().int().min(0).max(2048),partial:z.boolean(),
 folders:z.array(z.strictObject({root:alias,kinds:z.array(z.enum(folderKinds)).min(1).max(folderKinds.length).refine(unique)})).max(32)
})
const poll=z.strictObject({
 version:z.enum(['1','2','2-image']),roots:z.array(alias).min(1).max(32),discovery:discovery.optional()
}).refine(v=>!v.discovery||v.version==='2'&&unique(v.discovery.folders.map(f=>f.root))&&v.discovery.folders.every(f=>v.roots.includes(f.root)))
const leaseSchema=z.strictObject({id,lease:z.string().regex(/^[a-f0-9]{64}$/)})
const failure=leaseSchema.extend({code:z.enum(['CAPTURE_FAILED','DISK_SPACE','SIZE_LIMIT','SOURCE_CHANGED','UPLOAD_FAILED'])})
type Lease=z.infer<typeof leaseSchema>
const digest=z.string().regex(/^[a-f0-9]{64}$/)
const uploadSchema=leaseSchema.extend({size:z.number().int().min(1).max(maxFileUpload),sha256:digest})
const completeSchema=leaseSchema.extend({
 size:z.number().int().min(1).max(maxArchiveBytes),sha256:digest,parts:z.number().int().min(1).max(maxParts),
 format:z.enum(['restic-tar','disk-image'])
})
type Upload=z.infer<typeof uploadSchema>
type Completion=z.infer<typeof completeSchema>
const windowSql=sql`LEAST(deadline,clock_timestamp()+interval '120 seconds')`
function active(worker:string,l:Lease){
 return sql`j.id=${l.id} AND j.lease_hash=${tokenHash(l.lease)} AND j.expires_at>clock_timestamp()
 AND j.plan_id=p.id AND p.worker_id=${worker} AND EXISTS(SELECT 1 FROM file_workers WHERE id=p.worker_id AND revoked_at IS NULL)`
}

async function claim(db:DB,worker:string,input:z.infer<typeof poll>){
 const image=input.version==='2-image'
 const report=input.discovery?sql`${JSON.stringify(input.discovery)}::jsonb || jsonb_build_object('observedAt',clock_timestamp())`:null
 const updated=await sql`UPDATE file_workers SET heartbeat_at=clock_timestamp(),version=${input.version},roots=${input.roots}::text[],discovery=${report}
  WHERE id=${worker} AND (version IS NULL OR (version='2-image')=${image}) RETURNING id`.execute(db)
 if(!updated.rows.length)throw invalid()
 const job=(await sql<{id:string;root:string}>`SELECT j.id,p.root FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id
  WHERE p.worker_id=${worker} AND j.status='queued' AND j.expires_at>clock_timestamp() AND p.root=ANY(${input.roots}::text[])
  AND NOT EXISTS(SELECT 1 FROM file_jobs j2 JOIN file_plans p2 ON j2.plan_id=p2.id WHERE p2.worker_id=${worker} AND j2.status IN ('running','uploading'))
  ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j`.execute(db)).rows[0]
 if(!job)return {job:null}
 // A new database may appear in a previously approved folder between runs.
 // Record the failed slot without giving the worker a lease to capture it.
 if(databaseFolder(input.discovery,job.root)){
  await sql`UPDATE file_jobs SET status='failed',error_code='DATABASE_FOLDER',finished_at=clock_timestamp()
   WHERE id=${job.id}`.execute(db)
  return {job:null}
 }
 const lease=key()
 const multipart=input.version!=='1'
 await sql`UPDATE file_jobs SET status='running',protocol=${multipart?2:1},format=${image?'disk-image':null},
   lease_hash=${tokenHash(lease)},expires_at=clock_timestamp()+interval '120 seconds',
   deadline=clock_timestamp()+${multipart?'7 days':'1 hour'}::interval WHERE id=${job.id}`.execute(db)
 return {job:{...job,lease,...(multipart?{maxBytes:maxArchiveBytes,partBytes:maxPartBytes}:{maxBytes:maxFileUpload})}}
}

export async function publishFileArchive(client:ReturnType<typeof driveClient>,id:string,parentId:string,job:{id:string;sha256:string;size:number},body:Blob,signal:AbortSignal){
 // Drive recognizes .tar and returns application/x-tar even for a generic binary upload.
 const file=await client.uploadOrReconcileFile({id,parentId,name:'steelkeep-files-'+job.id+'.tar',
  body,mimeType:'application/x-tar',appProperties:{steelkeepFiles:'1',jobId:job.id,sha256:job.sha256}})
 await verifyDriveContent(client,file,job,signal)
}

const mismatch=()=>new AppError('CHECKSUM_MISMATCH','Archive bytes do not match the worker digest.',409)
type Publication={worker:string;storage:string;l:Upload;index:number|null;completion:Completion|null;image:boolean;archiveHash?:ReturnType<typeof createHash>}
type Drive=ReturnType<typeof driveClient>
type Part={index:number;id:string;size:number;sha256:string}
const partName=(job:string,index:number)=>'steelkeep-'+job+'-'+String(index).padStart(6,'0')+'.part'
// Drive recognizes the outer tar header even when the first part ends in .part.
const partMime=(index:number,image:boolean)=>index===0&&!image?'application/x-tar':'application/octet-stream'
const partTags=(jobId:string,index:number,sha256:string)=>({steelkeepPart:'1',jobId,index:String(index),sha256})

// A bounded cache keeps the running full-archive digest, never the archive.
// If requests land on another API process, replay only verified Drive reads.
const hashes=new Map<string,{count:number;hash:ReturnType<typeof createHash>}>()
let finalizing:Promise<void>|undefined

// A multipart job with an expected digest and no manifest ID is durable intent
// to verify. Only readback may be reclaimed. After an ID is reserved, an
// interrupted publication must be reconciled; never allocate a replacement.
export async function finalizePendingFile(db:DB){
 const lease=key()
 const row=(await sql<Omit<Completion,'lease'>&{worker:string;storage:string}>`
  WITH candidate AS (
   SELECT j.id FROM file_jobs j
   WHERE status='uploading' AND sha256 IS NOT NULL AND file_id IS NULL
    AND (lease_hash IS NULL OR expires_at<=clock_timestamp()) AND deadline>clock_timestamp()
   ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE file_jobs j SET lease_hash=${tokenHash(lease)},expires_at=${windowSql}
  FROM candidate c,file_plans p,file_workers w
  WHERE j.id=c.id AND j.plan_id=p.id AND p.worker_id=w.id AND w.revoked_at IS NULL
  RETURNING j.id,j.size::float8 AS size,j.sha256,j.part_count AS parts,j.format,
    p.worker_id AS worker,p.storage_id AS storage`.execute(db)).rows[0]
 if(!row)return
 const {worker,storage,...details}=row,completion={...details,lease}
 const controller=new AbortController()
 const pulse=setInterval(async()=>{
  try{
   const updated=await sql`UPDATE file_jobs j SET expires_at=${windowSql} FROM file_plans p
    WHERE ${active(worker,completion)} AND j.status='uploading' RETURNING j.id`.execute(db)
   if(!updated.rows.length)controller.abort()
  }catch{controller.abort()}
 },25000)
 try{
  await publish(db,null,{worker,storage,l:completion,completion,index:null,image:completion.format==='disk-image'},controller.signal)
 }finally{clearInterval(pulse)}
}

async function manifest(db:DB,client:Drive,parentId:string,worker:string,job:Completion,signal:AbortSignal,archiveHash?:ReturnType<typeof createHash>){
 const rows=(await sql<Part>`SELECT part_index AS "index",file_id AS id,size,sha256 FROM file_parts
  WHERE job_id=${job.id} AND verified_at IS NOT NULL ORDER BY part_index`.execute(db)).rows
 if(rows.length!==job.parts||rows.some((r,i)=>r.index!==i)||rows.reduce((n,r)=>n+r.size,0)!==job.size)throw invalid()
 const parts=rows.map(r=>({...r,name:partName(job.id,r.index)}))
 let hash
 if(archiveHash)hash=archiveHash
 else{
  hash=createHash('sha256')
  for(const part of parts){
   const valid=await sql`SELECT 1 FROM file_jobs j,file_plans p WHERE ${active(worker,job)} AND j.status='uploading'`.execute(db)
   if(!valid.rows.length)throw lost()
   const file=await client.metadata(part.id)
   const tags=partTags(job.id,part.index,part.sha256)
   if(file.name!==part.name||file.trashed||file.mimeType!==partMime(part.index,job.format==='disk-image')||file.size!==String(part.size)
     ||file.parents.length!==1||file.parents[0]!==parentId||Object.entries(tags).some(([k,v])=>file.appProperties?.[k]!==v))throw mismatch()
   const content=await client.download(file),check=createHash('sha256')
   try{for await(const chunk of content.body){signal.throwIfAborted();check.update(chunk);hash.update(chunk)}}finally{content.close()}
   if(check.digest('hex')!==part.sha256)throw mismatch()
  }
 }
 if(hash.digest('hex')!==job.sha256)throw mismatch()
 const bytes=new TextEncoder().encode(JSON.stringify({version:1,jobId:job.id,format:job.format,size:job.size,sha256:job.sha256,parts}))
 return {bytes,sha256:createHash('sha256').update(bytes).digest('hex')}
}

async function* checkedBytes(request:Request,l:Upload,archiveHash?:ReturnType<typeof createHash>){
 const reader=request.body!.getReader(),hash=createHash('sha256')
 let size=0
 try{
  while(true){
   const {done,value}=await reader.read()
   if(done)break
   size+=value.length
   if(size>l.size)throw invalid()
   hash.update(value)
   archiveHash?.update(value)
   yield value
  }
  if(size!==l.size||hash.digest('hex')!==l.sha256)throw mismatch()
 }finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
}

async function publish(db:DB,request:Request|null,ticket:Publication,background?:AbortSignal){
 const {worker,l,index,storage,completion}=ticket
 let dir:string|undefined,writing=false
 try{
  const signal=background??AbortSignal.any([request!.signal,AbortSignal.timeout(3600000)])
  const saved=hashes.get(l.id)
  const hash=index===0?createHash('sha256'):saved?.count===index?saved.hash:undefined
  let body:Blob|undefined
  if(!completion){
   dir=await workingDirectory()
   const path=join(dir,'archive')
   await pipeline(checkedBytes(request!,l,hash),createWriteStream(path,{flags:'wx',mode:0o600}),{signal})
   body=Bun.file(path)
  }
  const store=await db.selectFrom('connections').selectAll().where('id','=',storage).executeTakeFirstOrThrow()
  if(store.kind!=='google_drive_storage'||store.config.readOnly)throw invalid()
  const client=driveClient(db,store,signal,true),parentId=String(store.config.folderId)
  const descriptor=completion?await manifest(db,client,parentId,worker,completion,signal,ticket.archiveHash):null
  const [fileId]=await client.generateIds(1)
  if(index!==null){
   const ready=await sql`INSERT INTO file_parts(job_id,part_index,file_id,sha256,size)
    SELECT j.id,${index},${fileId},${l.sha256},${l.size} FROM file_jobs j,file_plans p
    WHERE ${active(worker,l)} AND j.status='uploading' AND j.part_count=${index} RETURNING job_id`.execute(db)
   if(!ready.rows.length)throw lost()
   writing=true
   const file=await client.uploadOrReconcileFile({id:fileId,parentId,name:partName(l.id,index),body:body!,
    mimeType:partMime(index,ticket.image),appProperties:partTags(l.id,index,l.sha256)})
   await verifyDriveContent(client,file,l,signal)
   await db.transaction().execute(async trx=>{
    const changed=await sql`UPDATE file_jobs j SET status='running',part_count=part_count+1,uploaded_bytes=uploaded_bytes+${l.size},expires_at=${windowSql}
     FROM file_plans p WHERE ${active(worker,l)} AND j.status='uploading' AND j.part_count=${index} RETURNING j.id`.execute(trx)
    if(!changed.rows.length)throw lost()
    const verified=await sql`UPDATE file_parts SET verified_at=clock_timestamp()
     WHERE job_id=${l.id} AND part_index=${index} AND file_id=${fileId} RETURNING job_id`.execute(trx)
    if(!verified.rows.length)throw lost()
   })
   if(hash){
    hashes.set(l.id,{hash,count:index+1})
    if(hashes.size>128)hashes.delete(hashes.keys().next().value!)
   }
   return {ok:true}
  }
  const ready=await sql`UPDATE file_jobs j SET file_id=${fileId} FROM file_plans p
   WHERE ${active(worker,l)} AND j.status='uploading' AND j.file_id IS NULL RETURNING j.id`.execute(db)
  if(!ready.rows.length)throw lost()
  writing=true
  if(descriptor){
   const file=await client.uploadOrReconcileFile({id:fileId,parentId,name:'steelkeep-'+l.id+'.json',body:descriptor.bytes,
    mimeType:'application/json',appProperties:{steelkeepManifest:'1',jobId:l.id,sha256:descriptor.sha256}})
   await verifyDriveContent(client,file,{size:descriptor.bytes.length,sha256:descriptor.sha256},signal)
  }else await publishFileArchive(client,fileId,parentId,l,body!,signal)
  const completed=await sql`UPDATE file_jobs j SET status='succeeded',size=${l.size},sha256=${l.sha256},finished_at=clock_timestamp(),
   format=${completion?.format??null},manifest_sha256=${descriptor?.sha256??null},lease_hash=NULL
   FROM file_plans p WHERE ${active(worker,l)} AND j.status='uploading' RETURNING j.id`.execute(db)
  if(!completed.rows.length)throw lost()
  return {ok:true}
 }catch(error){
  hashes.delete(l.id)
  await sql`UPDATE file_jobs j SET status=${writing?'interrupted':'failed'},finished_at=clock_timestamp(),lease_hash=NULL,
    error_code=${writing?'PUBLICATION_UNCONFIRMED':error instanceof AppError?error.code:'UPLOAD_FAILED'}
    FROM file_plans p WHERE ${active(worker,l)} AND j.status='uploading'`.execute(db)
  throw error
 }finally{if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>console.warn('File backup scratch cleanup failed',l.id))}
}

export async function workerRequest(db:DB,request:Request,action:string):Promise<Awaited<ReturnType<typeof claim>>|{ok:boolean;pending?:boolean}>{
 const token=request.headers.get('authorization')?.match(/^Bearer (skfw_[a-f0-9]{64})$/)?.[1]
 if(!token||request.headers.has('cookie')||request.headers.has('origin'))throw denied()
 const upload=action==='upload'||action==='part'
 const body=upload?null:await request.json().catch(()=>{throw invalid()})
 const ticket=await db.transaction().execute(async trx=>{
  const row=(await sql<{id:string}>`SELECT id FROM file_workers WHERE token_hash=${tokenHash(token)} AND revoked_at IS NULL FOR UPDATE`.execute(trx)).rows[0]
  if(!row)throw denied()
  const worker=row.id
  if(action==='poll')return {result:await claim(trx,worker,parse(poll,body))}
  if(action==='complete'&&body?.statusOnly===true){
   // A result query never starts/replays a write. The original assignment
   // lease is retired at handoff; check worker ownership and exact receipt.
   const l=parse(completeSchema.extend({statusOnly:z.literal(true)}),body)
   const result=(await sql<{status:string}>`SELECT j.status FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id
    WHERE p.worker_id=${worker} AND j.id=${l.id} AND j.sha256=${l.sha256} AND j.size=${l.size}
     AND j.format=${l.format} AND j.part_count=${l.parts}`.execute(trx)).rows[0]
   if(!result)throw lost()
   return {result:{ok:result.status==='succeeded',pending:result.status==='uploading'}}
  }
  if(upload||action==='complete'){
   if(upload&&(request.headers.get('content-type')!=='application/octet-stream'||!request.body))throw invalid()
   const completion=action==='complete'?parse(completeSchema,body):null
   const l=completion??parse(uploadSchema,{id:request.headers.get('x-job-id'),lease:request.headers.get('x-job-lease'),
    size:Number(request.headers.get('content-length')),sha256:request.headers.get('x-archive-sha256')})
   const raw=request.headers.get('x-part-index')
   if(action==='part'?!raw||!/^(0|[1-9][0-9]{0,4})$/.test(raw):raw!==null)throw invalid()
   const index=raw===null?null:Number(raw)
   const job=(await sql<{protocol:number;storage_id:string;part_count:number;bytes:number;status:string;format:string|null}>`
    SELECT j.protocol,p.storage_id,j.part_count,j.uploaded_bytes::float8 AS bytes,j.status,j.format FROM file_jobs j,file_plans p
    WHERE ${active(worker,l)} AND j.status IN ('running','uploading') FOR UPDATE OF j`.execute(trx)).rows[0]
   if(!job)throw lost()
   if(job.protocol!==2&&action!=='upload'||job.protocol===2&&upload&&l.size>maxPartBytes)throw invalid()
   const image=job.format==='disk-image'
   if(image&&action==='upload'||completion&&image!==(completion.format==='disk-image'))throw invalid()
   if(index!==null&&index<job.part_count){
    const same=await sql`SELECT 1 FROM file_parts WHERE job_id=${l.id} AND part_index=${index}
     AND verified_at IS NOT NULL AND size=${l.size} AND sha256=${l.sha256}`.execute(trx)
    if(!same.rows.length)throw mismatch()
    return {duplicate:l}
   }
   if(job.status!=='running'){
    if(index===job.part_count)throw new AppError('PART_BUSY','The preceding request has not finished. Retry this part later.',503)
    throw lost()
   }
   if(index!==null&&(index!==job.part_count||index>=maxParts))throw invalid()
   if(completion&&(completion.parts!==job.part_count||completion.size!==job.bytes))throw invalid()
   if(action==='upload'&&job.part_count!==0)throw invalid()
   // Pin the fast path before awaiting the commit, so eviction cannot
   // turn an accepted short request into a full synchronous reread.
   const saved=completion?hashes.get(l.id):undefined
   if(completion)hashes.delete(l.id)
   if(completion&&saved?.count!==completion.parts){
    const accepted=await sql`UPDATE file_jobs j SET status='uploading',size=${l.size},sha256=${l.sha256},
     format=${completion.format},lease_hash=NULL,expires_at=j.deadline
     FROM file_plans p WHERE ${active(worker,l)} AND j.status='running' AND j.file_id IS NULL RETURNING j.id`.execute(trx)
    if(!accepted.rows.length)throw lost()
    return {result:{ok:true,pending:true}}
   }
   const changed=await sql`UPDATE file_jobs j SET status='uploading',expires_at=${windowSql}
    FROM file_plans p WHERE ${active(worker,l)} AND j.status='running' RETURNING j.id`.execute(trx)
   if(!changed.rows.length)throw lost()
   return {publication:{worker,l,storage:job.storage_id,index,completion,image,archiveHash:saved?.hash}}
  }
  if(action==='heartbeat'){
   const l=parse(leaseSchema,body)
   const updated=await sql`UPDATE file_jobs j SET expires_at=${windowSql} FROM file_plans p
    WHERE ${active(worker,l)} AND j.status IN ('running','uploading') RETURNING j.id`.execute(trx)
   if(!updated.rows.length){
    // A poller may be waiting for a server-owned completion. It can keep
    // its own queue alive, but cannot renew or replace the verifier lease.
    const waiting=await sql`SELECT 1 FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id
     WHERE j.id=${l.id} AND p.worker_id=${worker} AND j.status='uploading' AND j.sha256 IS NOT NULL
      AND j.deadline>clock_timestamp()`.execute(trx)
    if(!waiting.rows.length)throw lost()
   }
   await sql`UPDATE file_workers SET heartbeat_at=clock_timestamp() WHERE id=${worker}`.execute(trx)
   // A healthy worker cannot poll for another job during a capture or upload.
   // Preserve its queue without reviving expired work or extending another lease.
   await sql`UPDATE file_jobs j SET expires_at=LEAST(j.created_at+interval '168 hours',statement_timestamp()+interval '10 minutes')
    FROM file_plans p WHERE j.plan_id=p.id AND p.worker_id=${worker} AND j.status='queued'
    AND j.expires_at>clock_timestamp() AND j.expires_at<statement_timestamp()+interval '5 minutes'
    AND j.expires_at<j.created_at+interval '168 hours'`.execute(trx)
  }else if(action==='fail'){
   const l=parse(failure,body)
   const updated=await sql`UPDATE file_jobs j SET status='failed',finished_at=clock_timestamp(),error_code=${l.code},lease_hash=NULL
    FROM file_plans p WHERE ${active(worker,l)} AND j.status='running' RETURNING j.id`.execute(trx)
   if(!updated.rows.length)throw lost()
  }else throw invalid()
  return {result:{ok:true}}
 })
 if(ticket.result)return ticket.result
 if(ticket.duplicate){
  for await(const _ of checkedBytes(request,ticket.duplicate)){/* verify the retry without writing again */}
  return {ok:true}
 }
 return publish(db,request,ticket.publication)
}
