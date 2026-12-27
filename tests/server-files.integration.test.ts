import {test,expect,spyOn} from 'bun:test'
import {createHash,randomUUID} from 'node:crypto'
import {sql,type Kysely} from 'kysely'
import {config} from '../server/config'
import {connectDb,type Schema} from '../server/db'
import {allScopes,tokenHash,type Principal} from '../server/auth'
import {ServerFiles,workerRequest,scheduleFiles,maxFileUpload,maxPartBytes,finalizePendingFile} from '../server/server-files'
import {GoogleDriveClient} from '../server/google-drive/client'
import {AppError,seal} from '../server/security'
import {NotificationServices} from '../server/notifications'
import {processNotification} from '../server/notifications-worker'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('File worker tests require the isolated loopback CI metadata fixture.')

const owner:Principal={actor:'ci-owner',credentialKind:'owner',scopes:allScopes}
const agent:Principal={actor:'ci-agent',credentialKind:'agent',scopes:['configure']}
const reader:Principal={actor:'ci-reader',credentialKind:'agent',scopes:['read']}
const schedule={cron:'15 4 * * *',timezone:'Asia/Bangkok'}
const endpoint='https://worker.example.invalid'

async function fixture(check:(db:Kysely<Schema>)=>Promise<void>){
 const {db}=connectDb()
 try{
  await db.connection().execute(async connection=>{
   // The partial unique index is part of overlap protection, so copy indexes too.
   for(const table of ['connections','file_workers','file_plans','file_jobs','file_parts']){
    await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(connection)
   }
   await sql`CREATE TEMP TABLE audit_events (actor text,action text,subject_id uuid)`.execute(connection)
   await check(connection)
  })
 }finally{await db.destroy()}
}

async function setup(db:Kysely<Schema>){
 const files=new ServerFiles(db),storageId=randomUUID()
 await db.insertInto('connections').values({id:storageId,kind:'google_drive_storage',name:'Synthetic archive',
  check_status:'untested',checked_at:null,config:{readOnly:false,folderId:'synthetic-folder'},secret:'no-live-grant'}).execute()
 const worker=await files.enroll(owner,'Worker A')
 const input={name:'Uploads',root:'uploads',workerId:worker.id,storageId,...schedule}
 const request=(action:string,body:unknown,token=worker.token,headers:Record<string,string>={})=>workerRequest(db,
  new Request(endpoint,{method:'POST',body:JSON.stringify(body),headers:{authorization:'Bearer '+token,'content-type':'application/json',...headers}}),action)
 const poll=(roots=['uploads'],token=worker.token)=>request('poll',{version:'1',roots},token)
 const claim=async(id:string)=>{
  const result=await poll()
  if(!('job' in result)||!result.job)throw new Error('Worker did not receive its assignment')
  expect(result.job).toEqual({id,root:'uploads',maxBytes:maxFileUpload,lease:expect.stringMatching(/^[a-f0-9]{64}$/)})
  return {id,lease:result.job.lease}
 }
 const inspect=async(id:string)=>(await sql`SELECT status,error_code,lease_hash,file_id FROM file_jobs WHERE id=${id}`.execute(db)).rows[0]
 return {files,worker,input,request,poll,claim,inspect}
}

test('file worker credentials, aliases, assignment leases and archive integrity are independently checked',()=>fixture(async db=>{
 const {files,worker,input,request,poll,claim,inspect}=await setup(db)
 const other=await files.enroll(owner,'Worker B')
 await expect(files.enroll(agent,'Denied')).rejects.toMatchObject({code:'OWNER_REQUIRED'})
 await expect(files.revoke(agent,worker.id)).rejects.toMatchObject({code:'OWNER_REQUIRED'})
 await expect(files.list(agent)).rejects.toMatchObject({code:'FORBIDDEN'})
 await expect(files.create(reader,input)).rejects.toMatchObject({code:'FORBIDDEN'})
 await expect(files.create(owner,input)).rejects.toMatchObject({code:'WORKER_UNAVAILABLE'})
 const stored=await sql`SELECT token_hash FROM file_workers WHERE id=${worker.id}`.execute(db)
 expect(stored.rows[0]).toEqual({token_hash:tokenHash(worker.token)})
 const browserHeaders:Record<string,string>[]=[{origin:'https://example.invalid'},{cookie:'synthetic=1'}]
 for(const headers of browserHeaders){
  await expect(request('poll',{version:'1',roots:['uploads']},worker.token,headers)).rejects.toMatchObject({code:'UNAUTHORIZED'})
 }
 await expect(poll(['uploads'],'skfw_'+'0'.repeat(64))).rejects.toMatchObject({code:'UNAUTHORIZED'})
 for(const root of ['../uploads','/srv/uploads','foo/bar','.', 'bad name']){
  await expect(poll([root])).rejects.toMatchObject({code:'INVALID_INPUT'})
  await expect(files.create(owner,{...input,root})).rejects.toMatchObject({code:'INVALID_INPUT'})
 }
 expect(await poll()).toEqual({job:null})
 await expect(files.create(owner,{...input,root:'unlisted'})).rejects.toMatchObject({code:'WORKER_UNAVAILABLE'})
 await expect(files.create(owner,{...input,storageId:randomUUID()})).rejects.toMatchObject({code:'INVALID_STORAGE'})
 const plan=await files.create(owner,input),key=randomUUID()
 await expect(files.create(owner,input)).rejects.toMatchObject({code:'PLAN_EXISTS'})
 await expect(files.run(agent,plan.id,key)).rejects.toMatchObject({code:'FORBIDDEN'})
 const job=await files.run(owner,plan.id,key)
 expect(await files.run(owner,plan.id,key)).toEqual(job)
 await expect(files.run(owner,plan.id,randomUUID())).rejects.toMatchObject({code:'PLAN_BUSY'})
 expect(await poll(['other'])).toEqual({job:null})
 expect(await poll(['uploads'],other.token)).toEqual({job:null})
 const lease=await claim(job.id)
 expect(await poll()).toEqual({job:null})
 expect(await inspect(job.id)).toMatchObject({status:'running',lease_hash:tokenHash(lease.lease)})
 const view=await files.list(reader)
 expect(view.owner).toBe(false)
 for(const secret of [worker.token,tokenHash(worker.token),lease.lease,tokenHash(lease.lease)])expect(JSON.stringify(view)).not.toContain(secret)
 await expect(request('heartbeat',lease,other.token)).rejects.toMatchObject({code:'LEASE_LOST'})
 await expect(request('heartbeat',{id:job.id,lease:'0'.repeat(64)})).rejects.toMatchObject({code:'LEASE_LOST'})
 expect(await request('heartbeat',lease)).toEqual({ok:true})
 const upload=()=>workerRequest(db,new Request(endpoint,{method:'POST',body:new Uint8Array([1,2,3]),headers:{
  authorization:'Bearer '+worker.token,'content-type':'application/octet-stream','content-length':'3',
  'x-job-id':job.id,'x-job-lease':lease.lease,'x-archive-sha256':'0'.repeat(64)
 }}),'upload')
 // Mismatch must finish locally, before even requesting a provider file ID.
 await expect(upload()).rejects.toMatchObject({code:'CHECKSUM_MISMATCH'})
 expect(await inspect(job.id)).toMatchObject({status:'failed',error_code:'CHECKSUM_MISMATCH',file_id:null,lease_hash:null})
 await expect(upload()).rejects.toMatchObject({code:'LEASE_LOST'})
 expect(await files.run(owner,plan.id,key)).toEqual(job)
 const next=await files.run(owner,plan.id,randomUUID()),active=await claim(next.id)
 await expect(request('fail',{...active,code:'secret diagnostics'})).rejects.toMatchObject({code:'INVALID_INPUT'})
 await expect(request('fail',{...lease,code:'DISK_SPACE'})).rejects.toMatchObject({code:'LEASE_LOST'})
 expect(await request('fail',{...active,code:'DISK_SPACE'})).toEqual({ok:true})
 expect(await inspect(next.id)).toMatchObject({status:'failed',error_code:'DISK_SPACE',lease_hash:null})
}))

test('a busy worker preserves its own queue until handoff, with a hard wait limit and no revival',()=>fixture(async db=>{
 const {files,worker,input,poll,request,inspect}=await setup(db)
 const roots=['uploads','media','exports','expired']
 const other=await files.enroll(owner,'Worker B')
 await poll(roots)
 await poll(roots,other.token)
 const enqueueRoot=async(root:string,workerId=worker.id)=>{
  const plan=await files.create(owner,{...input,root,workerId})
  return (await files.run(owner,plan.id,randomUUID())).id
 }
 const first=await enqueueRoot('uploads')
 const result=await poll(roots)
 if(!('job' in result)||!result.job)throw new Error('Missing first assignment')
 expect(result.job.id).toBe(first)
 const active={id:first,lease:result.job.lease}
 const pending=await enqueueRoot('media'),bounded=await enqueueRoot('exports')
 const expired=await enqueueRoot('expired'),unrelated=await enqueueRoot('media',other.id)
 await sql`UPDATE file_jobs SET created_at=clock_timestamp()-interval '15 minutes',
  expires_at=clock_timestamp()+interval '1 minute' WHERE status='queued'`.execute(db)
 await sql`UPDATE file_jobs SET created_at=expires_at-interval '168 hours' WHERE id=${bounded}`.execute(db)
 await sql`UPDATE file_jobs SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=${expired}`.execute(db)
 await request('heartbeat',active)
 const extended=await sql`SELECT id FROM file_jobs WHERE status='queued' AND expires_at>clock_timestamp()+interval '8 minutes'`.execute(db)
 expect(extended.rows).toEqual([{id:pending}])
 await sql`UPDATE file_jobs SET created_at=created_at-interval '2 minutes',expires_at=expires_at-interval '2 minutes'
  WHERE id IN (${bounded},${unrelated})`.execute(db)
 await scheduleFiles(db)
 expect(await inspect(expired)).toMatchObject({status:'failed',error_code:'WORKER_TIMEOUT'})
 expect(await inspect(unrelated)).toMatchObject({status:'failed',error_code:'WORKER_TIMEOUT'})
 expect(await inspect(bounded)).toMatchObject({status:'failed',error_code:'QUEUE_TIMEOUT'})
 expect(await poll(roots)).toEqual({job:null})
 await request('fail',{...active,code:'DISK_SPACE'})
 expect(await poll(roots)).toMatchObject({job:{id:pending,root:'media'}})
}))

test('server outcomes atomically enqueue one notification per matching channel and reach a local webhook',()=>fixture(async db=>{
 // LIKE INCLUDING ALL copies the partial uniqueness index but not the trigger.
 for(const table of ['notification_channels','notification_deliveries','notification_attempts','worker_state']){
  await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(db)
 }
 await sql`CREATE TRIGGER steelkeep_file_notifications AFTER INSERT OR UPDATE OF status ON file_jobs
  FOR EACH ROW EXECUTE FUNCTION steelkeep_queue_file_notifications()`.execute(db)
 const received:Record<string,unknown>[]=[]
 const sink=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  received.push(await request.json() as Record<string,unknown>)
  return Response.json({accepted:true})
 }})
 try{
  const {files,worker,input,request,poll,claim}=await setup(db)
  const epoch=randomUUID(),notifications=new NotificationServices(db)
  await sql`INSERT INTO worker_state(singleton,epoch) VALUES(true,${epoch})`.execute(db)
  for(const name of ['success','failure','disabled','deleted']){
   await db.insertInto('notification_channels').values({id:randomUUID(),name,kind:'webhook',enabled:name!=='disabled',
    events:{success:name!=='failure',failure:name!=='success'},config:{},secret:seal({url:'http://127.0.0.1:'+sink.port}),
    deleted_at:name==='deleted'?new Date():null}).execute()
  }
  await poll()
  const plan=await files.create(owner,{...input,name:'Uploads <@everyone>'})
  const dueAt=new Date(Date.now()-120000)
  await sql`UPDATE file_plans SET next_due=${dueAt} WHERE id=${plan.id}`.execute(db)
  await sql`ALTER TABLE notification_deliveries ADD CONSTRAINT reject_test CHECK(false)`.execute(db)
  await expect(scheduleFiles(db)).rejects.toMatchObject({code:'23514'})
  expect((await files.list(owner)).jobs).toHaveLength(0)
  await sql`ALTER TABLE notification_deliveries DROP CONSTRAINT reject_test`.execute(db)
  await scheduleFiles(db)
  const missed=(await notifications.deliveries())[0]
  expect(missed).toMatchObject({event:'failure',runId:null,fileJob:{planId:plan.id,errorCode:'MISSED_SLOT'},
   schedule:{planId:plan.id,dueAt:dueAt.toISOString(),outcome:'skipped_missed'}})
  const queue=async()=>(await files.run(owner,plan.id,randomUUID())).id
  const failed=await queue(),lease=await claim(failed)
  await sql`UPDATE file_plans SET next_due=clock_timestamp()-interval '20 seconds' WHERE id=${plan.id}`.execute(db)
  await scheduleFiles(db)
  await request('fail',{...lease,code:'DISK_SPACE'})
  const done=await queue()
  await sql`UPDATE file_jobs SET status='succeeded',finished_at=clock_timestamp() WHERE id=${done}`.execute(db)
  await sql`UPDATE file_jobs SET status='succeeded' WHERE id=${done}`.execute(db)
  const revoked=await queue()
  await files.revoke(owner,worker.id)
  const all=await notifications.deliveries()
  expect(all).toHaveLength(5)
  expect(all.find(a=>a.fileJob?.id===done)).toMatchObject({event:'success',channelName:'success'})
  expect(all.find(a=>a.fileJob?.id===revoked)).toMatchObject({event:'failure',fileJob:{errorCode:'WORKER_REVOKED'}})
  expect(all.find(a=>a.fileJob?.id===failed)).toMatchObject({event:'failure',fileJob:{errorCode:'DISK_SPACE'}})
  expect(all.filter(a=>a.channelName==='failure')).toHaveLength(4)
  const signal=new AbortController().signal
  for(const _ of all)expect(await processNotification(db,epoch,signal)).toBe(true)
  expect(await processNotification(db,epoch,signal)).toBe(false)
  expect(received.map(item=>item.status).sort()).toEqual(['failed','interrupted','skipped_missed','skipped_overlap','succeeded'])
  expect(received.map(item=>item.fileJobId).sort()).toEqual(all.map(a=>a.fileJob?.id).sort())
  expect(JSON.stringify(received)).not.toMatch(/@everyone|no-live-grant|synthetic-folder|skfw_/)
  expect((await notifications.deliveries()).every(a=>a.status==='succeeded'&&a.attempt===1)).toBe(true)
 }finally{sink.stop(true)}
}))

test('worker discovery reports bounded hints only for advertised folders and clears on opt-out or revoke',()=>fixture(async db=>{
 const {files,worker,input,request,poll}=await setup(db)
 const discovery={engines:['postgres','mongodb'],containers:3,partial:false,folders:[{root:'uploads',kinds:['database']}]}
 const body={version:'2',roots:['uploads'],discovery}
 const view=async()=>(await files.list(reader)).workers[0]
 expect(await request('poll',body)).toEqual({job:null})
 expect(await view()).toMatchObject({discovery:{...discovery,observedAt:expect.any(String)}})
 expect((await files.list(reader)).plans).toHaveLength(0)
 await expect(files.create(owner,input)).rejects.toMatchObject({code:'DATABASE_FOLDER'})
 for(const bad of [
  {...discovery,containers:2049},{...discovery,containers:-1},{...discovery,path:'/srv/private'},
  {...discovery,engines:['postgres','postgres']},{...discovery,engines:['unknown']},
  {...discovery,folders:[{root:'other',kinds:['config']}]},{...discovery,folders:[{root:'uploads',kinds:['private']}]},
  {...discovery,folders:[...discovery.folders,...discovery.folders]}
 ]){
  await expect(request('poll',{...body,discovery:bad})).rejects.toMatchObject({code:'INVALID_INPUT'})
 }
 await expect(request('poll',{...body,version:'2-image'})).rejects.toMatchObject({code:'INVALID_INPUT'})
 expect(await view()).toMatchObject({discovery})
 await poll()
 expect(await view()).toMatchObject({discovery:null})
 await request('poll',{...body,discovery:{...discovery,folders:[{root:'uploads',kinds:['uploads','config']}]}})
 const plan=await files.create(owner,input)
 const queued=await files.run(owner,plan.id,randomUUID())
 expect(await request('poll',body)).toEqual({job:null})
 expect((await files.list(reader)).jobs[0]).toMatchObject({id:queued.id,status:'failed',errorCode:'DATABASE_FOLDER'})
 await files.revoke(owner,worker.id)
 expect(await view()).toMatchObject({discovery:null,status:'revoked'})
 await expect(request('poll',body)).rejects.toMatchObject({code:'UNAUTHORIZED'})
}))

test('saving an unchanged file schedule preserves a due slot until the scheduler records it',()=>fixture(async db=>{
 const {files,input,poll}=await setup(db)
 await poll()
 const plan=await files.create(owner,input)
 const overdue=new Date(Date.now()-120000)
 await sql`UPDATE file_plans SET next_due=${overdue} WHERE id=${plan.id}`.execute(db)
 await files.update(owner,plan.id,{...schedule,enabled:true})
 await scheduleFiles(db)
 const slots=await sql`SELECT status,error_code FROM file_jobs WHERE plan_id=${plan.id} AND due_at=${overdue}`.execute(db)
 expect(slots.rows).toEqual([{status:'skipped',error_code:'MISSED_SLOT'}])

 await sql`UPDATE file_plans SET next_due=${overdue} WHERE id=${plan.id}`.execute(db)
 await files.update(owner,plan.id,{...schedule,timezone:'UTC',enabled:true})
 const changed=await sql`SELECT next_due FROM file_plans WHERE id=${plan.id} AND next_due>${overdue}`.execute(db)
 expect(changed.rows).toHaveLength(1)
 await files.update(owner,plan.id,{...schedule,timezone:'UTC',enabled:false})
 expect((await files.list(owner)).plans[0]).toMatchObject({enabled:false,nextDue:null})
}))

test('file scheduler deduplicates slots, records misses and overlaps, and fences expired or revoked attempts',()=>fixture(async db=>{
 const {files,worker,input,request,poll,claim,inspect}=await setup(db)
 await poll()
 const plan=await files.create(owner,input)
 const due=async(date:Date)=>{
  await sql`UPDATE file_plans SET next_due=${date} WHERE id=${plan.id}`.execute(db)
  await scheduleFiles(db)
  const jobs=await sql<{id:string;status:string;error_code:string|null}>`SELECT id,status,error_code FROM file_jobs WHERE plan_id=${plan.id} AND due_at=${date}`.execute(db)
  expect(jobs.rows).toHaveLength(1)
  return jobs.rows[0]
 }
 const expire=(id:string)=>sql`UPDATE file_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${id}`.execute(db)
 const now=Date.now()
 expect(await due(new Date(now-120000))).toMatchObject({status:'skipped',error_code:'MISSED_SLOT'})
 const slot=new Date(now-30000),queued=await due(slot)
 expect(queued.status).toBe('queued')
 expect(await due(slot)).toEqual(queued)
 expect(await due(new Date(now-20000))).toMatchObject({status:'skipped',error_code:'OVERLAP'})
 await expire(queued.id)
 expect(await poll()).toEqual({job:null})
 await scheduleFiles(db)
 expect(await inspect(queued.id)).toMatchObject({status:'failed',error_code:'WORKER_TIMEOUT'})
 const running=await due(new Date(now-10000)),lease=await claim(running.id)
 await expire(running.id)
 await expect(request('heartbeat',lease)).rejects.toMatchObject({code:'LEASE_LOST'})
 await scheduleFiles(db)
 expect(await inspect(running.id)).toMatchObject({status:'interrupted',error_code:'LEASE_EXPIRED',lease_hash:null})
 await files.update(owner,plan.id,{...schedule,enabled:false})
 await expect(files.run(owner,plan.id,randomUUID())).rejects.toMatchObject({code:'PLAN_DISABLED'})
 await files.update(owner,plan.id,{...schedule,enabled:true})
 const job=await files.run(owner,plan.id,randomUUID()),current=await claim(job.id)
 await files.revoke(owner,worker.id)
 await expect(request('heartbeat',current)).rejects.toMatchObject({code:'UNAUTHORIZED'})
 await expect(poll()).rejects.toMatchObject({code:'UNAUTHORIZED'})
 await expect(files.update(owner,plan.id,{...schedule,enabled:true})).rejects.toMatchObject({code:'WORKER_UNAVAILABLE'})
 expect(await inspect(job.id)).toMatchObject({status:'interrupted',error_code:'WORKER_REVOKED',lease_hash:null})
 expect((await files.list(owner)).plans[0]).toMatchObject({id:plan.id,enabled:false,nextDue:null})
}))

const checksum=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex')

test('older server jobs and active assignments remain reachable independently of the recent window',()=>fixture(async db=>{
 const {files,input,poll}=await setup(db)
 await poll(['uploads','logs'])
 const plan=await files.create(owner,input),other=await files.create(owner,{...input,root:'logs'})
 const {id}=await files.run(owner,plan.id,randomUUID())
 await sql`INSERT INTO file_jobs(id,plan_id,request_key,status,created_at)
  SELECT gen_random_uuid(),${other.id},i::text,'failed',clock_timestamp()+interval '1 minute' FROM generate_series(1,101) i`.execute(db)
 const overview=await files.list(reader)
 expect(overview.jobs).toHaveLength(100)
 expect(overview.jobs).not.toContainEqual(expect.objectContaining({id}))
 expect(overview.plans).toContainEqual(expect.objectContaining({id:plan.id,latest:expect.objectContaining({id}),active:expect.objectContaining({id})}))
 expect(await files.job(reader,id)).toMatchObject({id,planId:plan.id,status:'queued'})
 await expect(files.job(agent,id)).rejects.toMatchObject({code:'FORBIDDEN'})
 await expect(files.job(reader,randomUUID())).rejects.toMatchObject({code:'NOT_FOUND'})
 const expected={...schedule,enabled:true}
 await files.update(owner,plan.id,{...schedule,enabled:false,expected})
 await expect(files.update(owner,plan.id,{...expected,expected})).rejects.toMatchObject({code:'SCHEDULE_CHANGED'})
}))

test('a fresh API process hands verification to the worker and receipt queries never replay publication',()=>fixture(async db=>{
 const {files,input,request,inspect}=await setup(db)
 const poll=()=>request('poll',{version:'2',roots:['uploads']})
 await poll()
 const plan=await files.create(owner,input)
 const {id}=await files.run(owner,plan.id,randomUUID())
 const result=await poll()
 if(!('job' in result)||!result.job)throw new Error('Missing folder assignment')
 const lease=result.job.lease,part=randomUUID(),sha256=checksum('abc')
 await sql`INSERT INTO file_parts(job_id,part_index,file_id,size,sha256,verified_at) VALUES(${id},0,${part},3,${sha256},now())`.execute(db)
 await sql`UPDATE file_jobs SET part_count=1,uploaded_bytes=3 WHERE id=${id}`.execute(db)
 const completion={id,lease,parts:1,size:3,format:'restic-tar',sha256}
 const status=()=>request('complete',{...completion,statusOnly:true})
 expect(await request('complete',completion)).toEqual({ok:true,pending:true})
 await expect(request('complete',completion)).rejects.toMatchObject({code:'LEASE_LOST'})
 expect(await request('heartbeat',{id,lease})).toEqual({ok:true})
 expect(await status()).toEqual({ok:false,pending:true})
 // Simulate a crashed verifier before manifest reservation.
 await sql`UPDATE file_jobs SET lease_hash='expired',expires_at=now()-interval '1 second' WHERE id=${id}`.execute(db)
 const meta=spyOn(GoogleDriveClient.prototype,'metadata').mockImplementation(async fileId=>({
  id:fileId,name:'steelkeep-'+id+'-000000.part',parents:['synthetic-folder'],version:'1',trashed:false,
  mimeType:'application/x-tar',size:'3',capabilities:{canDownload:true},appProperties:{steelkeepPart:'1',jobId:id,index:'0',sha256}
 }))
 const read=spyOn(GoogleDriveClient.prototype,'download').mockImplementation(async()=>({
  size:3,body:(async function*(){yield new TextEncoder().encode('abc')})(),close(){}
 }))
 const ids=spyOn(GoogleDriveClient.prototype,'generateIds').mockImplementation(async()=>[randomUUID()])
 const write=spyOn(GoogleDriveClient.prototype,'uploadOrReconcileFile').mockImplementation(async input=>{
  const bytes=input.body instanceof Uint8Array?input.body:new Uint8Array(await input.body.arrayBuffer())
  return {id:input.id,name:input.name,mimeType:input.mimeType,parents:[input.parentId],sha256Checksum:checksum(bytes),
   size:String(bytes.length),version:'1',trashed:false,capabilities:{canDownload:true},appProperties:input.appProperties}
 })
 try{
  await finalizePendingFile(db)
  expect(await inspect(id)).toMatchObject({status:'succeeded',lease_hash:null})
  expect(await status()).toEqual({ok:true,pending:false})
  await finalizePendingFile(db)
  expect(read.mock.calls).toHaveLength(1)
  expect(write.mock.calls).toHaveLength(1)
 }finally{write.mockRestore();ids.mockRestore();read.mockRestore();meta.mockRestore()}
}))

test('Drive recognizes the first Restic tar part while subsequent parts remain binary',()=>fixture(async db=>{
 const {files,input,worker,request}=await setup(db)
 const poll=()=>request('poll',{version:'2',roots:['uploads']})
 await poll()
 const plan=await files.create(owner,{...input,cron:null})
 const {id}=await files.run(owner,plan.id,randomUUID())
 const result=await poll()
 if(!('job' in result)||!result.job)throw new Error('Missing folder assignment')
 const lease=result.job.lease
 const types:string[]=[]
 const ids=spyOn(GoogleDriveClient.prototype,'generateIds').mockImplementation(async()=>[randomUUID()])
 const store=spyOn(GoogleDriveClient.prototype,'uploadOrReconcileFile').mockImplementation(async input=>{
  const {body,id,name,mimeType}=input
  const bytes=body instanceof Uint8Array?body:new Uint8Array(await body.arrayBuffer())
  types.push(mimeType)
  return {id,name,mimeType,parents:[input.parentId],sha256Checksum:checksum(bytes),size:String(bytes.length),
   version:'1',trashed:false,capabilities:{canDownload:true},appProperties:input.appProperties}
 })
 try{
  for(const [i,body] of ['abc','def'].entries()){
   await workerRequest(db,new Request(endpoint,{method:'POST',body:new TextEncoder().encode(body),headers:{
    authorization:'Bearer '+worker.token,'content-type':'application/octet-stream','content-length':'3',
    'x-job-id':id,'x-job-lease':lease,'x-archive-sha256':checksum(body),'x-part-index':String(i)
   }}),'part')
  }
  expect(await request('complete',{id,lease,parts:2,format:'restic-tar',size:6,sha256:checksum('abcdef')})).toEqual({ok:true})
  expect(types).toEqual(['application/x-tar','application/octet-stream','application/json'])
 }finally{store.mockRestore();ids.mockRestore()}
}))

test('v2 publishes sequential verified parts once, fences image workers and authenticates the final manifest',()=>fixture(async db=>{
 const {files,input,worker,request,inspect}=await setup(db)
 const poll=()=>request('poll',{version:'2-image',roots:['uploads']})
 await poll()
 await expect(request('poll',{version:'2',roots:['uploads']})).rejects.toMatchObject({code:'INVALID_INPUT'})
 await expect(files.create(owner,input)).rejects.toMatchObject({code:'INVALID_INPUT'})
 const plan=await files.create(owner,{...input,cron:null})
 await expect(files.update(owner,plan.id,{...schedule,enabled:true})).rejects.toMatchObject({code:'WORKER_UNAVAILABLE'})
 const start=async()=>{
  const job=await files.run(owner,plan.id,randomUUID())
  const result=await poll()
  if(!('job' in result)||!result.job)throw new Error('Missing image assignment')
  expect(result.job).toMatchObject({id:job.id,maxBytes:5*1024**4,partBytes:128*1024**2})
  return {id:job.id,lease:result.job.lease}
 }
 let active=await start()
 const upload=(index:number|null,body:string,sha=checksum(body),length=body.length)=>workerRequest(db,new Request(endpoint,{
  method:'POST',body:new TextEncoder().encode(body),headers:{
   authorization:'Bearer '+worker.token,'content-type':'application/octet-stream','content-length':String(length),
   'x-job-id':active.id,'x-job-lease':active.lease,'x-archive-sha256':sha,
   ...(index===null?{}:{'x-part-index':String(index)})
  }}),index===null?'upload':'part')
 const data='abcdef'
 const finish=()=>({...active,format:'disk-image',parts:2,size:data.length,sha256:checksum(data)})
 const writes:{id:string;name:string;bytes:Uint8Array}[]=[]
 const ids=spyOn(GoogleDriveClient.prototype,'generateIds').mockImplementation(async()=>[randomUUID()])
 const store=spyOn(GoogleDriveClient.prototype,'uploadOrReconcileFile').mockImplementation(async input=>{
  const {body,id,name,mimeType}=input
  const bytes=body instanceof Uint8Array?body:new Uint8Array(await body.arrayBuffer())
  writes.push({id,name,bytes})
  return {id,name,mimeType,parents:[input.parentId],sha256Checksum:checksum(bytes),size:String(bytes.length),
   version:'1',trashed:false,capabilities:{canDownload:true},appProperties:input.appProperties}
 })
 try{
  await expect(upload(null,'abc')).rejects.toMatchObject({code:'INVALID_INPUT'})
  await expect(upload(1,'abc')).rejects.toMatchObject({code:'INVALID_INPUT'})
  await expect(upload(0,'abc',checksum('abc'),maxPartBytes+1)).rejects.toMatchObject({code:'INVALID_INPUT'})
  expect(await upload(0,'abc')).toEqual({ok:true})
  expect(store.mock.calls[0]?.[0].mimeType).toBe('application/octet-stream')
  expect(await upload(0,'abc')).toEqual({ok:true})
  await expect(upload(0,'zzz')).rejects.toMatchObject({code:'CHECKSUM_MISMATCH'})
  await expect(upload(0,'zzz',checksum('abc'))).rejects.toMatchObject({code:'CHECKSUM_MISMATCH'})
  expect(writes).toHaveLength(1)
  await expect(request('complete',finish())).rejects.toMatchObject({code:'INVALID_INPUT'})
  expect(await upload(1,'def')).toEqual({ok:true})
  await expect(request('complete',{...finish(),format:'restic-tar'})).rejects.toMatchObject({code:'INVALID_INPUT'})
  await expect(request('complete',{...finish(),size:5})).rejects.toMatchObject({code:'INVALID_INPUT'})
  expect(await request('complete',finish())).toEqual({ok:true})
  await expect(request('complete',finish())).rejects.toMatchObject({code:'LEASE_LOST'})
  expect(writes).toHaveLength(3)
  const manifest=writes[2]
  expect(manifest.name).toBe('steelkeep-'+active.id+'.json')
  expect(JSON.parse(new TextDecoder().decode(manifest.bytes))).toEqual({
   version:1,jobId:active.id,format:'disk-image',size:6,sha256:checksum(data),
   parts:[0,1].map(index=>({index,id:writes[index].id,name:'steelkeep-'+active.id+'-00000'+index+'.part',size:3,sha256:checksum(writes[index].bytes)}))
  })
  expect((await files.list(reader)).jobs[0]).toMatchObject({status:'succeeded',format:'disk-image',size:6,uploadedBytes:6,
   partCount:2,fileId:manifest.id,sha256:checksum(data),manifestSha256:checksum(manifest.bytes)})
  active=await start()
  await upload(0,'abc')
  await upload(1,'def')
  await expect(request('complete',{...finish(),sha256:'0'.repeat(64)})).rejects.toMatchObject({code:'CHECKSUM_MISMATCH'})
  expect(await inspect(active.id)).toMatchObject({status:'failed',file_id:null,error_code:'CHECKSUM_MISMATCH'})
  active=await start()
  store.mockImplementationOnce(async()=>{throw new AppError('GOOGLE_DRIVE_WRITE_UNCERTAIN','Unknown receipt.',409)})
  await expect(upload(0,'abc')).rejects.toMatchObject({code:'GOOGLE_DRIVE_WRITE_UNCERTAIN'})
  await expect(upload(0,'abc')).rejects.toMatchObject({code:'LEASE_LOST'})
  expect(await inspect(active.id)).toMatchObject({status:'interrupted',error_code:'PUBLICATION_UNCONFIRMED'})
  expect((await sql`SELECT file_id FROM file_parts WHERE job_id=${active.id} AND verified_at IS NULL`.execute(db)).rows).toHaveLength(1)
 }finally{store.mockRestore();ids.mockRestore()}
}))
