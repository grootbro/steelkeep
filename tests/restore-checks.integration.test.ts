import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {dashboardRecovery} from '../server/dashboard-recovery'
import {dashboardSummary} from '../server/dashboard-summary'
import {createApp} from '../server/app'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {recoveryCatalog} from '../server/recovery-catalog'
import {Services} from '../server/services'
import {claimCheck,finishCheck,listChecks,requestCheck,saveCheck} from '../server/restore-checks'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Restore check tests require the disposable loopback CI database.')

async function prepare(db:Parameters<typeof listChecks>[0]){
 for(const table of ['connections','plans','runs','artifacts','restore_check_plans','restore_checks','restore_check_runner',
  'file_workers','file_plans','file_jobs','file_parts','archive_check_plans','archive_checks','notification_channels','notification_deliveries']){
  await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(db)
 }
 await sql`CREATE TEMP TABLE audit_events(actor text,action text,subject_id uuid)`.execute(db)
 await sql`INSERT INTO notification_channels(id,name,kind,config,secret,events,enabled) VALUES
  (gen_random_uuid(),'Test','webhook','{}','fixture','{"failure":true,"success":true}',true)`.execute(db)
}

test('isolated checks are opt-in, serialized, artifact-specific, fenced and observable through REST/MCP',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   await prepare(db)
   const a=randomUUID(),b=randomUUID(),other=randomUUID(),source=randomUUID(),sqlite=randomUUID(),storage=randomUUID()
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
    (${source},'Source','postgres','{}','fixture'),(${storage},'Vault','s3','{}','fixture'),(${sqlite},'Other','sqlite','{}','fixture')`.execute(db)
   await sql`INSERT INTO plans(id,name,source_id,storage_id,timezone) VALUES
    (${a},'A',${source},${storage},'UTC'),(${b},'B',${source},${storage},'UTC'),(${other},'Other',${sqlite},${storage},'UTC')`.execute(db)
   const settings={enabled:true,revision:0,frequency:'weekly' as const,weekday:2,hour:5}
   const proof={sha256:'a'.repeat(64),size:123,tables:2,rows:42}
   async function snapshot(plan:string,days:number){
    const run=randomUUID(),id=randomUUID()
    await sql`INSERT INTO runs(id,plan_id,type,status,idempotency_key,source_id,storage_id,artifact_id)
     VALUES(${run},${plan},'backup','succeeded',${randomUUID()},${source},${storage},${id})`.execute(db)
    await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,created_at)
     VALUES(${id},${run},${source},${storage},${randomUUID()},123,${proof.sha256},'postgres','17.3','17.3',now()-make_interval(days=>${days}))`.execute(db)
    return id
   }
   await snapshot(a,3)
   const newest=await snapshot(a,2),second=await snapshot(b,1)
   const report=await listChecks(db)
   expect(report.online).toBe(false)
   expect(report.plans.map(p=>[p.planId,p.enabled,p.revision,p.artifactId])).toEqual([[a,false,0,newest],[b,false,0,second]])
   await expect(saveCheck(db,'test',a,settings)).rejects.toMatchObject({code:'CHECK_RUNNER_OFFLINE'})
   await expect(requestCheck(db,'test',a,randomUUID())).rejects.toMatchObject({code:'CHECK_RUNNER_OFFLINE'})
   expect(await claimCheck(db)).toBeNull()
   await expect(saveCheck(db,'test',other,settings)).rejects.toMatchObject({code:'CHECK_PLAN_NOT_FOUND'})
   expect(await saveCheck(db,'test',a,settings)).toEqual({ok:true})
   await expect(saveCheck(db,'test',a,settings)).rejects.toMatchObject({code:'PLAN_CHANGED'})
   const due=new Date((await listChecks(db)).plans[0].nextDue!)
   expect(due.getUTCDay()).toBe(2)
   expect(due.getUTCHours()).toBe(5)
   await sql`UPDATE restore_check_plans SET next_due=clock_timestamp()-interval '14 days'`.execute(db)
   const claimed=await claimCheck(db)
   expect(claimed).toMatchObject({artifactId:newest,size:'123',sha256:proof.sha256})
   const key=randomUUID(),manual=await requestCheck(db,'test',b,key)
   expect(await requestCheck(db,'test',b,key)).toEqual(manual)
   await expect(requestCheck(db,'test',a,key)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'})
   await expect(requestCheck(db,'test',b,randomUUID())).rejects.toMatchObject({code:'CHECK_IN_PROGRESS'})
   expect(await claimCheck(db)).toBeNull()
   expect((await listChecks(db)).history).toHaveLength(2)
   await finishCheck(db,claimed!.id,proof)
   await finishCheck(db,claimed!.id,{error:'SANDBOX_FAILED'})
   expect((await listChecks(db)).plans[0].latest).toMatchObject({...proof,size:'123',artifactId:newest,status:'succeeded'})
   await sql`UPDATE restore_check_plans SET next_due=(SELECT due_at FROM restore_checks WHERE id=${claimed!.id})`.execute(db)
   expect(await claimCheck(db)).toMatchObject({id:manual.id,artifactId:second})
   expect((await listChecks(db)).history).toHaveLength(2)
   await finishCheck(db,manual.id,{...proof,sha256:'b'.repeat(64)})
   expect((await listChecks(db)).plans[1].latest).toMatchObject({status:'failed',error:'CHECKSUM_MISMATCH',sha256:null})
   expect((await sql`SELECT 1 FROM notification_deliveries`.execute(db)).rows.length).toBe(2)

   const evidence=async()=> (await dashboardRecovery(db,0)).rows.find(item=>item.sourceId===source)!
   // The newest snapshot belongs to a second plan. Its failed check must not
   // inherit the successful check from the first plan on this same source.
   expect(await evidence()).toMatchObject({backup:{artifactId:second},verifiedRestore:{kind:'check',planId:a,jobId:claimed!.id,artifactId:newest}})
   expect((await dashboardSummary(db)).storageSummary.verified).toBe(1)
   await sql`UPDATE artifacts SET sha256=repeat('b',64) WHERE id=${newest}`.execute(db)
   expect((await evidence()).verifiedRestore).toBeNull()
   expect((await dashboardSummary(db)).storageSummary.verified).toBe(0)
   await sql`UPDATE artifacts SET sha256=${proof.sha256} WHERE id=${newest}`.execute(db)

   const timed=(await requestCheck(db,'test',b,randomUUID())).id
   expect((await claimCheck(db))?.id).toBe(timed)
   await sql`UPDATE restore_checks SET started_at=now()-interval '71 minutes' WHERE id=${timed}`.execute(db)
   expect(await claimCheck(db)).toBeNull()
   await finishCheck(db,timed,proof)
   expect((await listChecks(db)).plans[1].latest).toMatchObject({status:'failed',error:'RUNNER_TIMEOUT'})
   await requestCheck(db,'test',b,randomUUID())
   await finishCheck(db,(await claimCheck(db))!.id,{error:'secret raw stderr'})
   expect((await listChecks(db)).plans[1].latest?.error).toBe('SANDBOX_FAILED')
   await sql`UPDATE artifacts SET availability='missing' WHERE id=${newest}`.execute(db)
   await sql`UPDATE restore_check_plans SET next_due=now()-interval '5 minutes'`.execute(db)
   expect(await claimCheck(db)).toBeNull()
   expect((await listChecks(db)).plans[0].latest).toMatchObject({artifactId:newest,error:'SNAPSHOT_UNAVAILABLE'})
   expect((await evidence()).verifiedRestore).toBeNull()
   expect((await dashboardSummary(db)).storageSummary.verified).toBe(0)
   await sql`UPDATE artifacts SET availability='present' WHERE id=${newest}`.execute(db)
   await sql`UPDATE restore_check_runner SET heartbeat_at=now()-interval '5 minutes'`.execute(db)
   expect(await saveCheck(db,'test',a,{...settings,enabled:false,revision:1})).toEqual({ok:true})
   expect(await requestCheck(db,'test',b,key)).toEqual(manual)
   const final=await listChecks(db)
   expect(final.online).toBe(false)
   expect(final.plans[0].nextDue).toBeNull()
   const app=createApp(new Services(db))
   const url='http://localhost/api/v1/restore-checks'
   const headers={authorization:'Bearer '+config.token()}
   expect((await app.handle(new Request(url))).status).toBe(401)
   expect(await (await app.handle(new Request(url,{headers}))).json()).toEqual(final)
   const response=await app.handle(new Request('http://localhost/mcp',{method:'POST',headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_restore_checks',arguments:{}}})}))
   const text=await response.text()
   const result=JSON.parse(text.startsWith('{')?text:text.split('\n').find(line=>line.startsWith('data:'))!.slice(5))
   expect(result.result.structuredContent.data).toEqual(final)
   for(const [path,name] of [['storage/capacity','get_host_capacity'],['dashboard/recovery','get_recovery_evidence']]){
    const endpoint='http://localhost/api/v1/'+path
    expect((await app.handle(new Request(endpoint))).status).toBe(401)
    const rest=await app.handle(new Request(endpoint,{headers}))
    expect(rest.status).toBe(200)
    const data=await rest.json()
    if(name==='get_host_capacity')expect(data).toMatchObject({status:'unconfigured',volumes:[]})
    else expect(data).toMatchObject({rows:expect.arrayContaining([expect.objectContaining({verifiedRestore:expect.objectContaining({kind:'check',planId:a,artifactId:newest})})])})
    const reply=await app.handle(new Request('http://localhost/mcp',{method:'POST',headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream'},
     body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:{}}})}))
    const body=await reply.text()
    const envelope=JSON.parse(body.startsWith('{')?body:body.split('\n').find(line=>line.startsWith('data:'))!.slice(5))
    expect(envelope.result.structuredContent.data).toEqual(data)
   }
  })
 }finally{await connection.db.destroy()}
},20000)

test('database and server checks share one runner, require matching profiles and prove exact published bytes',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   await prepare(db)
   const storage=randomUUID(),worker=randomUUID()
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
    (${storage},'Vault','google_drive_storage','{}','fixture')`.execute(db)
   async function database(engine:'mysql'|'mongodb',version:string,digest:string){
    const source=randomUUID(),planId=randomUUID(),run=randomUUID(),artifactId=randomUUID()
    await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
     (${source},${engine},${engine},'{}','fixture')`.execute(db)
    await sql`INSERT INTO plans(id,name,source_id,storage_id,timezone)
     VALUES(${planId},${engine},${source},${storage},'UTC')`.execute(db)
    await sql`INSERT INTO runs(id,plan_id,type,status,idempotency_key,source_id,storage_id,artifact_id)
     VALUES(${run},${planId},'backup','succeeded',${randomUUID()},${source},${storage},${artifactId})`.execute(db)
    await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version)
     VALUES(${artifactId},${run},${source},${storage},${randomUUID()},123,${digest},${engine},${version},'fixture')`.execute(db)
    return {planId,artifactId,engine,version,size:'123',sha256:digest,workerId:null}
   }
   const mysql=await database('mysql','8.4.5','a'.repeat(64)),mongo=await database('mongodb','8.0.4','b'.repeat(64))
   const folder={planId:randomUUID(),artifactId:randomUUID(),engine:'restic-tar' as const,version:null,size:'234',sha256:'c'.repeat(64),workerId:worker}
   const image={...folder,planId:randomUUID(),artifactId:randomUUID(),engine:'disk-image' as const,sha256:'d'.repeat(64)}
   await sql`INSERT INTO file_workers(id,name,version) VALUES(${worker},'Host','2')`.execute(db)
   await sql`INSERT INTO file_plans(id,name,worker_id,root,storage_id,timezone) VALUES
    (${folder.planId},'Files',${worker},'docs',${storage},'UTC'),(${image.planId},'Disk',${worker},'disk',${storage},'UTC')`.execute(db)
   await sql`INSERT INTO file_jobs(id,plan_id,request_key,status,finished_at,file_id,size,sha256,format,part_count,manifest_sha256) VALUES
    (gen_random_uuid(),${folder.planId},'old','succeeded',now()-interval '1 day','synthetic-old',100,repeat('0',64),null,0,null),
    (${folder.artifactId},${folder.planId},'new','succeeded',now(),'synthetic-folder',234,${folder.sha256},'restic-tar',1,repeat('e',64)),
    (${image.artifactId},${image.planId},'disk','succeeded',now(),'synthetic-image',234,${image.sha256},'disk-image',1,repeat('f',64))`.execute(db)
   const settings={enabled:true,revision:0,frequency:'daily' as const,weekday:0,hour:(new Date().getUTCHours()+2)%24}
   const plan=async(id:string)=>(await listChecks(db)).plans.find(p=>p.planId===id)!
   const partial=['mysql:8.0','mongodb:8.0','restic-tar','disk-image','worker:'+randomUUID(),'plan:'+randomUUID()]
   expect(await claimCheck(db,partial)).toBeNull()
   expect(await plan(mysql.planId)).toMatchObject({engine:'mysql',blocked:'SANDBOX_UNAVAILABLE'})
   await expect(saveCheck(db,'test',mysql.planId,settings)).rejects.toMatchObject({code:'SANDBOX_UNAVAILABLE'})
   await expect(requestCheck(db,'test',folder.planId,randomUUID())).rejects.toMatchObject({code:'ARCHIVE_KEY_REQUIRED'})
   await sql`UPDATE artifacts SET server_version='7.0.4' WHERE id=${mongo.artifactId}`.execute(db)
   await expect(saveCheck(db,'test',mongo.planId,settings)).rejects.toMatchObject({code:'VERSION_MISMATCH'})
   await sql`UPDATE artifacts SET server_version=${mongo.version} WHERE id=${mongo.artifactId}`.execute(db)
   const folders=[...partial,'mysql:8.4','worker:'+worker]
   expect(await claimCheck(db,folders)).toBeNull()
   expect(await plan(folder.planId)).toMatchObject({blocked:null,artifactId:folder.artifactId})
   // A matching worker key admits Restic, never an age-encrypted disk image.
   await expect(saveCheck(db,'test',image.planId,settings)).rejects.toMatchObject({code:'ARCHIVE_KEY_REQUIRED'})
   const profiles=[...folders,'plan:'+image.planId]
   expect(await claimCheck(db,profiles)).toBeNull()
   const key=randomUUID(),manual=await requestCheck(db,'test',folder.planId,key)
   expect(await requestCheck(db,'test',folder.planId,key)).toEqual(manual)
   await expect(requestCheck(db,'test',mysql.planId,key)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'})
   expect(await claimCheck(db,profiles)).toEqual({...folder,id:manual.id})
   const queued=await requestCheck(db,'test',mysql.planId,randomUUID())
   expect(await claimCheck(db,profiles)).toBeNull()
   const proof={tables:1,rows:2,size:234,sha256:folder.sha256}
   await finishCheck(db,manual.id,{...proof,sha256:image.sha256})
   await finishCheck(db,manual.id,proof)
   expect((await plan(folder.planId)).latest).toMatchObject({status:'failed',error:'CHECKSUM_MISMATCH',sha256:null})
   expect(await claimCheck(db,profiles)).toEqual({...mysql,id:queued.id})
   await finishCheck(db,queued.id,{...proof,sha256:mysql.sha256})
   expect((await plan(mysql.planId)).latest).toMatchObject({status:'failed',error:'SIZE_MISMATCH',size:null})
   expect((await recoveryCatalog(db)).rows.every(row=>row.automatedCheckAt===null)).toBe(true)

   const targets=[mysql,mongo,folder,image]
   for(const item of targets)await saveCheck(db,'test',item.planId,settings)
   await sql`UPDATE restore_check_plans SET next_due=now()-interval '8 days'`.execute(db)
   await sql`UPDATE archive_check_plans SET next_due=now()-interval '8 days'`.execute(db)
   const remaining=new Set<string>(targets.map(item=>item.planId))
   while(remaining.size){
    const job=(await claimCheck(db,profiles))!
    expect(remaining.delete(job.planId)).toBe(true)
    expect(job).toEqual({...targets.find(item=>item.planId===job.planId)!,id:job.id})
    expect(await claimCheck(db,profiles)).toBeNull()
    await finishCheck(db,job.id,{...proof,size:Number(job.size),sha256:job.sha256})
   }
   expect(await claimCheck(db,profiles)).toBeNull()
   const report=await listChecks(db)
   expect(report.history).toHaveLength(6)
   expect(report.plans.every(p=>p.enabled&&p.revision===1&&p.latest?.status==='succeeded'&&new Date(p.nextDue!).getUTCHours()===settings.hour)).toBe(true)
   const verified=async()=>(await recoveryCatalog(db)).rows.filter(row=>row.automatedCheckAt).map(row=>row.id).sort()
   expect(await verified()).toEqual(targets.map(t=>t.artifactId).sort())
   await sql`UPDATE artifacts SET sha256=repeat('9',64) WHERE id=${mongo.artifactId}`.execute(db)
   await sql`UPDATE file_jobs SET sha256=repeat('9',64) WHERE id=${folder.artifactId}`.execute(db)
   expect(await verified()).toEqual([mysql.artifactId,image.artifactId].sort())

   // A missing key after schedule creation must record a failed slot without a restore.
   await sql`UPDATE archive_check_plans SET next_due=now()-interval '1 hour' WHERE plan_id=${image.planId}`.execute(db)
   expect(await claimCheck(db,folders)).toBeNull()
   expect((await plan(image.planId)).latest).toMatchObject({status:'failed',error:'ARCHIVE_KEY_REQUIRED',startedAt:null})
   await sql`UPDATE archive_check_plans SET next_due=(SELECT due_at FROM archive_checks
    WHERE plan_id=${image.planId} AND error_code='ARCHIVE_KEY_REQUIRED') WHERE plan_id=${image.planId}`.execute(db)
   expect(await claimCheck(db,profiles)).toBeNull()
   expect((await listChecks(db)).history).toHaveLength(7)
   expect((await sql`SELECT 1 FROM notification_deliveries`.execute(db)).rows).toHaveLength(7)
   // A manual request admitted before key removal must also fail at claim time.
   const pending=await requestCheck(db,'test',image.planId,randomUUID())
   expect(await claimCheck(db,folders)).toBeNull()
   expect((await plan(image.planId)).latest).toMatchObject({id:pending.id,status:'failed',error:'ARCHIVE_KEY_REQUIRED',startedAt:null})
   await sql`UPDATE file_jobs SET size=1073741825 WHERE id=${image.artifactId}`.execute(db)
   expect(await claimCheck(db,profiles)).toBeNull() // Key restored on the next poll.
   // Sizes above the previous caps reach the trusted runner. No files are
   // created by this scheduler test, and resource failures cannot attest a copy.
   await sql`UPDATE artifacts SET size=268435457 WHERE id=${mysql.artifactId}`.execute(db)
   for(const [target,size] of [[image,'1073741825'],[mysql,'268435457']] as const){
    expect((await plan(target.planId)).blocked).toBeNull()
    const large=await requestCheck(db,'test',target.planId,randomUUID())
    expect(await claimCheck(db,profiles)).toMatchObject({id:large.id,size})
    await finishCheck(db,large.id,{error:'INSUFFICIENT_SPACE'})
    expect((await plan(target.planId)).latest).toMatchObject({status:'failed',error:'INSUFFICIENT_SPACE',sha256:null})
   }
   expect(await verified()).toEqual([])
   await sql`UPDATE file_jobs SET manifest_sha256=NULL WHERE id=${folder.artifactId}`.execute(db)
   expect(await plan(folder.planId)).toMatchObject({artifactId:folder.artifactId,blocked:'SNAPSHOT_UNAVAILABLE'})
   await expect(requestCheck(db,'test',folder.planId,randomUUID())).rejects.toMatchObject({code:'SNAPSHOT_UNAVAILABLE'})
  })
 }finally{await connection.db.destroy()}
},20000)
