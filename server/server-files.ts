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
import {nextOccurrence} from './services'
import {workingDirectory} from './backup'
import {driveClient,verifyDriveContent} from './storage'

type DB=Kysely<Schema>
const key=()=>randomBytes(32).toString('hex')
const invalid=()=>new AppError('INVALID_INPUT','Check the file backup settings.',422)
const unavailable=()=>new AppError('WORKER_UNAVAILABLE','Choose an online worker and an advertised folder.',409)
const lost=()=>new AppError('LEASE_LOST','File backup assignment is no longer active.',409)
const denied=()=>new AppError('UNAUTHORIZED','Invalid worker credential.',401)
const owner=(p:Principal)=>p.credentialKind==='owner'||p.credentialKind==='installation'
const alias=z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const name=z.string().trim().min(1).max(80)
const id=z.uuid()
const schedule={cron:z.string().trim().min(1).max(80).nullable(),timezone:z.string().min(1).max(80)}
export const filePlanInput=z.strictObject({name,workerId:id,root:alias,storageId:id,...schedule})
export const fileScheduleInput=z.strictObject({enabled:z.boolean(),...schedule})
export const maxFileUpload=512*1024**2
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

export class ServerFiles{
 constructor(private db:DB){}
 async list(p:Principal){
  authorize(p,'read')
  const workers=await sql`SELECT id,name,roots,version,heartbeat_at AS "heartbeatAt",
   CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN heartbeat_at > now()-interval '60 seconds' THEN 'online' ELSE 'offline' END AS status
   FROM file_workers ORDER BY created_at DESC`.execute(this.db)
  const plans=await sql`SELECT id,name,worker_id AS "workerId",root,storage_id AS "storageId",cron,timezone,enabled,next_due AS "nextDue"
   FROM file_plans ORDER BY created_at DESC`.execute(this.db)
  const jobs=await sql`SELECT id,plan_id AS "planId",status,created_at AS "createdAt",finished_at AS "finishedAt",due_at AS "dueAt",
   sha256,size,CASE WHEN status='succeeded' THEN file_id END AS "fileId",error_code AS "errorCode"
   FROM file_jobs ORDER BY created_at DESC LIMIT 100`.execute(this.db)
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
   const changed=await sql`UPDATE file_workers SET revoked_at=clock_timestamp(),token_hash=NULL WHERE id=${worker} AND revoked_at IS NULL RETURNING id`.execute(db)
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
   const worker=await sql`SELECT id FROM file_workers WHERE id=${v.workerId} AND revoked_at IS NULL AND ${v.root}=ANY(roots)
    AND heartbeat_at>clock_timestamp()-interval '60 seconds' FOR SHARE`.execute(db)
   if(!worker.rows.length)throw unavailable()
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
   const changed=await sql`UPDATE file_plans SET enabled=${v.enabled},cron=${v.cron},timezone=${v.timezone},next_due=${v.enabled?due:null}
    WHERE id=${plan} AND worker_id IN (SELECT id FROM file_workers WHERE revoked_at IS NULL) RETURNING id`.execute(db)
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
 await sql`UPDATE file_jobs SET status=CASE WHEN status='queued' THEN 'failed' ELSE 'interrupted' END,
  error_code=CASE WHEN status='queued' THEN 'WORKER_TIMEOUT' ELSE 'LEASE_EXPIRED' END,finished_at=clock_timestamp(),lease_hash=NULL
  WHERE status IN ('queued','running','uploading') AND expires_at<=clock_timestamp()`.execute(db)
 await db.transaction().execute(async trx=>{
  const plans=await sql<{id:string;cron:string;timezone:string;next_due:Date}>`SELECT id,cron,timezone,next_due FROM file_plans
   WHERE enabled AND next_due<=clock_timestamp() ORDER BY next_due LIMIT 50 FOR UPDATE SKIP LOCKED`.execute(trx)
  for(const plan of plans.rows){
   const now=await clock(trx),due=plan.next_due,k='slot:'+due.toISOString()
   const job=await enqueue(trx,plan.id,k,due,now.getTime()-due.getTime()>60000?'MISSED_SLOT':null)
   if(!job)await enqueue(trx,plan.id,k,due,'OVERLAP')
   await sql`UPDATE file_plans SET next_due=${next(plan,now)} WHERE id=${plan.id}`.execute(trx)
  }
 })
}

const poll=z.strictObject({version:z.literal('1'),roots:z.array(alias).min(1).max(32)})
const leaseSchema=z.strictObject({id,lease:z.string().regex(/^[a-f0-9]{64}$/)})
const failure=leaseSchema.extend({code:z.enum(['CAPTURE_FAILED','DISK_SPACE','SIZE_LIMIT','SOURCE_CHANGED','UPLOAD_FAILED'])})
type Lease=z.infer<typeof leaseSchema>
const uploadSchema=leaseSchema.extend({size:z.number().int().min(1).max(maxFileUpload),sha256:z.string().regex(/^[a-f0-9]{64}$/)})
const windowSql=sql`LEAST(deadline,clock_timestamp()+interval '120 seconds')`
function active(worker:string,l:Lease){
 return sql`j.id=${l.id} AND j.lease_hash=${tokenHash(l.lease)} AND j.expires_at>clock_timestamp()
 AND j.plan_id=p.id AND p.worker_id=${worker} AND EXISTS(SELECT 1 FROM file_workers WHERE id=p.worker_id AND revoked_at IS NULL)`
}

async function claim(db:DB,worker:string,input:z.infer<typeof poll>){
 await sql`UPDATE file_workers SET heartbeat_at=clock_timestamp(),version=${input.version},roots=${input.roots}::text[] WHERE id=${worker}`.execute(db)
 const job=(await sql<{id:string;root:string}>`SELECT j.id,p.root FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id
  WHERE p.worker_id=${worker} AND j.status='queued' AND j.expires_at>clock_timestamp() AND p.root=ANY(${input.roots}::text[])
  AND NOT EXISTS(SELECT 1 FROM file_jobs j2 JOIN file_plans p2 ON j2.plan_id=p2.id WHERE p2.worker_id=${worker} AND j2.status IN ('running','uploading'))
  ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j`.execute(db)).rows[0]
 if(!job)return {job:null}
 const lease=key()
 await sql`UPDATE file_jobs SET status='running',lease_hash=${tokenHash(lease)},expires_at=clock_timestamp()+interval '120 seconds',
   deadline=clock_timestamp()+interval '1 hour' WHERE id=${job.id}`.execute(db)
 return {job:{...job,lease,maxBytes:maxFileUpload}}
}

export async function publishFileArchive(client:ReturnType<typeof driveClient>,id:string,parentId:string,job:{id:string;sha256:string;size:number},body:Blob,signal:AbortSignal){
 // Drive recognizes .tar and returns application/x-tar even for a generic binary upload.
 const file=await client.uploadOrReconcileFile({id,parentId,name:'steelkeep-files-'+job.id+'.tar',
  body,mimeType:'application/x-tar',appProperties:{steelkeepFiles:'1',jobId:job.id,sha256:job.sha256}})
 await verifyDriveContent(client,file,job,signal)
}

export async function workerRequest(db:DB,request:Request,action:string){
 const token=request.headers.get('authorization')?.match(/^Bearer (skfw_[a-f0-9]{64})$/)?.[1]
 if(!token||request.headers.has('cookie')||request.headers.has('origin'))throw denied()
 const upload=action==='upload'
 const body=upload?null:await request.json().catch(()=>{throw invalid()})
 const ticket=await db.transaction().execute(async trx=>{
  const row=(await sql<{id:string}>`SELECT id FROM file_workers WHERE token_hash=${tokenHash(token)} AND revoked_at IS NULL FOR UPDATE`.execute(trx)).rows[0]
  if(!row)throw denied()
  const worker=row.id
  if(action==='poll')return {result:await claim(trx,worker,parse(poll,body))}
  if(upload){
   if(request.headers.get('content-type')!=='application/octet-stream'||!request.body)throw invalid()
   const l=parse(uploadSchema,{id:request.headers.get('x-job-id'),lease:request.headers.get('x-job-lease'),
    size:Number(request.headers.get('content-length')),sha256:request.headers.get('x-archive-sha256')})
   const changed=await sql<{storage_id:string}>`UPDATE file_jobs j SET status='uploading',expires_at=${windowSql}
    FROM file_plans p WHERE ${active(worker,l)} AND j.status='running' RETURNING p.storage_id`.execute(trx)
   if(!changed.rows.length)throw lost()
   return {worker,l,storage:changed.rows[0].storage_id}
  }
  if(action==='heartbeat'){
   const l=parse(leaseSchema,body)
   const updated=await sql`UPDATE file_jobs j SET expires_at=${windowSql} FROM file_plans p
    WHERE ${active(worker,l)} AND j.status IN ('running','uploading') RETURNING j.id`.execute(trx)
   if(!updated.rows.length)throw lost()
   await sql`UPDATE file_workers SET heartbeat_at=clock_timestamp() WHERE id=${worker}`.execute(trx)
  }else if(action==='fail'){
   const l=parse(failure,body)
   const updated=await sql`UPDATE file_jobs j SET status='failed',finished_at=clock_timestamp(),error_code=${l.code},lease_hash=NULL
    FROM file_plans p WHERE ${active(worker,l)} AND j.status='running' RETURNING j.id`.execute(trx)
   if(!updated.rows.length)throw lost()
  }else throw invalid()
  return {result:{ok:true}}
 })
 if(ticket.result)return ticket.result
 const {worker,l,storage}=ticket
 let dir:string|undefined,writing=false
 try{
  dir=await workingDirectory()
  const path=join(dir,'archive.tar'),hash=createHash('sha256')
  const signal=AbortSignal.any([request.signal,AbortSignal.timeout(3600000)])
  let size=0
  async function* chunks(){
   const reader=request.body!.getReader()
   try{while(true){
    const {done,value}=await reader.read()
    if(done)break
    size+=value.length
    if(size>l.size)throw invalid()
    hash.update(value)
    yield value
   }}finally{await reader.cancel().catch(()=>{});reader.releaseLock()}
  }
  await pipeline(chunks(),createWriteStream(path,{flags:'wx',mode:0o600}),{signal})
  if(size!==l.size||hash.digest('hex')!==l.sha256)throw new AppError('CHECKSUM_MISMATCH','Archive bytes do not match the worker digest.',409)
  const store=await db.selectFrom('connections').selectAll().where('id','=',storage).executeTakeFirstOrThrow()
  if(store.kind!=='google_drive_storage'||store.config.readOnly)throw invalid()
  const client=driveClient(db,store,signal),[fileId]=await client.generateIds(1)
  const ready=await sql`UPDATE file_jobs j SET file_id=${fileId} FROM file_plans p
    WHERE ${active(worker,l)} AND j.status='uploading' RETURNING j.id`.execute(db)
  if(!ready.rows.length)throw lost()
  writing=true
  await publishFileArchive(client,fileId,String(store.config.folderId),l,Bun.file(path),signal)
  const completed=await sql`UPDATE file_jobs j SET status='succeeded',size=${size},sha256=${l.sha256},finished_at=clock_timestamp(),lease_hash=NULL
   FROM file_plans p WHERE ${active(worker,l)} AND j.status='uploading' RETURNING j.id`.execute(db)
  if(!completed.rows.length)throw lost()
  return {ok:true}
 }catch(error){
  await sql`UPDATE file_jobs j SET status=${writing?'interrupted':'failed'},finished_at=clock_timestamp(),lease_hash=NULL,
    error_code=${writing?'PUBLICATION_UNCONFIRMED':error instanceof AppError?error.code:'UPLOAD_FAILED'}
    FROM file_plans p WHERE ${active(worker,l)} AND j.status='uploading'`.execute(db)
  throw error
 }finally{if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>console.warn('File backup scratch cleanup failed',l.id))}
}
