import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {createApp} from '../server/app'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {Services} from '../server/services'
import {allScopes} from '../server/auth'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Drive retention tests require the disposable loopback CI database.')

test('Drive retention reviews match restore evidence, REST and MCP, never enqueue cleanup',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   for(const table of ['connections','plans','runs','artifacts','restore_checks','restore_intents','target_blocks','retention_jobs','retention_requests']){
    await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(db)
   }
   await sql`CREATE TEMP TABLE audit_events(actor text,action text,subject_id uuid)`.execute(db)
   const source=randomUUID(),storage=randomUUID(),plan=randomUUID(),digest='a'.repeat(64)
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
    (${source},'Source','postgres','{}','fixture'),(${storage},'Vault','google_drive_storage','{}','fixture')`.execute(db)
   await sql`INSERT INTO plans(id,name,source_id,storage_id,timezone) VALUES
    (${plan},'Test',${source},${storage},'UTC')`.execute(db)
   async function publish(days:number){
    const run=randomUUID(),id=randomUUID()
    await sql`INSERT INTO runs(id,plan_id,type,status,idempotency_key,source_id,storage_id,artifact_id)
     VALUES(${run},${plan},'backup','succeeded',${randomUUID()},${source},${storage},${id})`.execute(db)
    await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,created_at)
     VALUES(${id},${run},${source},${storage},${randomUUID()},123,${digest},'postgres','17','17',now()-make_interval(days=>${days}))`.execute(db)
    return id
   }
   const old=await publish(60),proven=await publish(40),latest=await publish(1)
   const services=new Services(db),retention=services.retention,principal={actor:'test',scopes:allScopes}
   const policy={mode:'days' as const,days:14}
   expect(await retention.preview(plan,policy)).toMatchObject({candidateCount:0,driveReview:{verifiedId:null,latestId:latest}})
   await sql`INSERT INTO restore_checks(id,plan_id,artifact_id,actor,request_key,status,started_at,finished_at,sha256,size,tables,rows)
    VALUES(gen_random_uuid(),${plan},${proven},'test',gen_random_uuid(),'succeeded',now(),now(),${digest},125,2,42)`.execute(db)
   expect((await retention.preview(plan,policy)).candidateCount).toBe(0)
   await sql`UPDATE restore_checks SET size=123 WHERE artifact_id=${proven}`.execute(db)
   const saved=await retention.update(principal,plan,{policy,enabled:false,revision:1})
   expect(saved.enabled).toBe(false)
   const expected={driveReview:{verifiedId:proven,latestId:latest},bytes:'123',candidateCount:1,
    candidates:[{id:old,reason:'expired_days'}],protected:[{id:proven,reason:'last_verified'}]}
   const app=createApp(services),headers={authorization:'Bearer '+config.token(),'content-type':'application/json'}
   const response=await app.handle(new Request('http://localhost/api/v1/plans/'+plan+'/retention/preview',{method:'POST',headers,body:'{}'}))
   expect(response.status).toBe(200)
   expect(await response.json()).toMatchObject(expected)
   const reply=await app.handle(new Request('http://localhost/mcp',{method:'POST',headers:{...headers,accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'preview_retention',arguments:{planId:plan}}})}))
   const body=await reply.text()
   const envelope=JSON.parse(body.startsWith('{')?body:body.split('\n').find(line=>line.startsWith('data:'))!.slice(5))
   expect(envelope.result.structuredContent.data).toMatchObject(expected)
   await expect(retention.update(principal,plan,{policy,enabled:true,revision:saved.revision,confirmDeletion:true})).rejects.toMatchObject({code:'DRIVE_RETENTION_UNSUPPORTED'})
   await expect(retention.queue(plan,saved.revision,randomUUID(),principal)).rejects.toMatchObject({code:'RETENTION_DISABLED'})
   await retention.lock(principal,old,true)
   expect((await retention.preview(plan)).candidateCount).toBe(0)
   // Simulate a stale enabled policy. Admission must still reject Drive.
   await sql`UPDATE plans SET retention_enabled=true WHERE id=${plan}`.execute(db)
   await expect(retention.queue(plan,saved.revision,randomUUID(),principal)).rejects.toMatchObject({code:'DRIVE_RETENTION_UNSUPPORTED'})
   expect((await sql`SELECT 1 FROM retention_jobs`.execute(db)).rows).toHaveLength(0)
  })
 }finally{await connection.db.destroy()}
},20000)
