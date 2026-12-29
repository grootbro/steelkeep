import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {dashboardRecovery} from '../server/dashboard-recovery'
import {dashboardSummary} from '../server/dashboard-summary'
import {createApp} from '../server/app'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {Services} from '../server/services'
import {claimCheck,finishCheck,listChecks,requestCheck,saveCheck} from '../server/restore-checks'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Restore check tests require the disposable loopback CI database.')

test('isolated checks are opt-in, serialized, artifact-specific, fenced and observable through REST/MCP',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   for(const table of ['connections','plans','runs','artifacts','restore_check_plans','restore_checks','restore_check_runner','notification_channels','notification_deliveries']){
    await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(db)
   }
   await sql`CREATE TEMP TABLE audit_events(actor text,action text,subject_id uuid)`.execute(db)
   await sql`INSERT INTO notification_channels(id,name,kind,config,secret,events,enabled) VALUES
    (gen_random_uuid(),'Test','webhook','{}','fixture','{"failure":true,"success":true}',true)`.execute(db)
   const a=randomUUID(),b=randomUUID(),other=randomUUID(),source=randomUUID(),mysql=randomUUID(),storage=randomUUID()
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
    (${source},'Source','postgres','{}','fixture'),(${storage},'Vault','s3','{}','fixture'),(${mysql},'Other','sqlite','{}','fixture')`.execute(db)
   await sql`INSERT INTO plans(id,name,source_id,storage_id,timezone) VALUES
    (${a},'A',${source},${storage},'UTC'),(${b},'B',${source},${storage},'UTC'),(${other},'Other',${mysql},${storage},'UTC')`.execute(db)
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
   await sql`UPDATE restore_checks SET started_at=now()-interval '61 minutes' WHERE id=${timed}`.execute(db)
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
