import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {createApp} from '../server/app'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {Services} from '../server/services'
import {scheduleHealth} from '../server/schedule-health'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Schedule tests require the disposable loopback CI database.')

test('the dashboard and MCP separate missed slots from retained manual copies',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   for(const name of ['plans','runs','artifacts','schedule_occurrences','file_workers','file_plans','file_jobs']){
    await sql`CREATE TEMP TABLE ${sql.table(name)} (LIKE public.${sql.table(name)} INCLUDING ALL)`.execute(db)
   }
   const app=createApp(new Services(db))
   const url='http://localhost/api/v1/dashboard/schedules'
   const headers={authorization:'Bearer '+config.token()}
   expect((await app.handle(new Request(url))).status).toBe(401)
   expect((await app.handle(new Request(url+'?offset=-1',{headers}))).status).toBe(422)
   expect(await scheduleHealth(db)).toEqual({total:0,offset:0,attention:0,pending:0,running:0,rows:[]})
   const source=randomUUID(),storage=randomUUID(),plan=randomUUID(),worker=randomUUID(),folder=randomUUID()
   const manual=randomUUID(),snapshot=randomUUID()
   await sql`INSERT INTO plans(id,name,source_id,storage_id,cron,timezone,next_due,enabled) VALUES
    (${plan},'Production',${source},${storage},'0 3 * * *','UTC',now()+interval '1 day',true),
    (gen_random_uuid(),'Paused',${source},${storage},'0 2 * * *','UTC',null,false),
    (gen_random_uuid(),'Manual',${source},${storage},null,'UTC',null,true)`.execute(db)
   await sql`INSERT INTO schedule_occurrences(plan_id,due_at,outcome) VALUES (${plan},now()-interval '1 hour','skipped_missed')`.execute(db)
   await sql`INSERT INTO runs(id,plan_id,type,status,idempotency_key,source_id,storage_id,artifact_id)
    VALUES (${manual},${plan},'backup','succeeded','manual',${source},${storage},${snapshot})`.execute(db)
   await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version)
    VALUES (${snapshot},${manual},${source},${storage},'fixture',13,repeat('a',64),'postgres','17','17')`.execute(db)
   await sql`INSERT INTO file_workers(id,name,token_hash,heartbeat_at,roots) VALUES (${worker},'File worker','synthetic',now(),ARRAY['docs'])`.execute(db)
   await sql`INSERT INTO file_plans(id,name,root,storage_id,worker_id,timezone,cron,next_due)
    VALUES (${folder},'Documents','docs',${storage},${worker},'Asia/Bangkok','30 2 * * *',now()+interval '12 hours')`.execute(db)
   await sql`INSERT INTO file_jobs(id,plan_id,request_key,status,due_at,finished_at,file_id,sha256,size,error_code) VALUES
    (gen_random_uuid(),${folder},'slot','failed',now()-interval '2 hours',now()-interval '1 hour',null,null,null,'DISK_SPACE'),
    (gen_random_uuid(),${folder},'manual','succeeded',null,now(),'test-object',repeat('b',64),42,null)`.execute(db)
   const report=await scheduleHealth(db)
   expect(report).toMatchObject({total:2,attention:2,pending:0,running:0})
   expect(report.rows[0]).toMatchObject({planId:folder,status:'failed',errorCode:'DISK_SPACE',manual:true})
   expect(report.rows[1]).toMatchObject({planId:plan,status:'skipped_missed',manual:true,copyJobId:manual})
   const response=await app.handle(new Request(url,{headers}))
   expect(response.status).toBe(200)
   expect(await response.json()).toEqual(report)
   const rpc=await app.handle(new Request('http://localhost/mcp',{method:'POST',headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_schedule_health',arguments:{}}})}))
   const text=await rpc.text()
   const result=JSON.parse(text.startsWith('{')?text:text.split('\n').find(line=>line.startsWith('data:'))!.slice(5))
   expect(result.result.structuredContent.data).toEqual(report)
   const journal='http://localhost/api/v1/operations'
   expect((await app.handle(new Request(journal))).status).toBe(401)
   expect((await app.handle(new Request(journal+'?offset=-1',{headers}))).status).toBe(422)
   for(const [query,total] of [['',3],['?kind=server',2],['?kind=database',1],['?search=Documents&status=failed',1],['?search=%25',0]] as const){
    const response=await app.handle(new Request(journal+query,{headers}))
    expect(response.status).toBe(200)
    const page=await response.json() as {total:number;rows:unknown[]}
    expect(page.total).toBe(total)
    expect(page.rows).toHaveLength(total)
   }
   const scheduled=randomUUID()
   await sql`INSERT INTO runs(id,plan_id,type,status,idempotency_key,source_id,storage_id)
    VALUES (${scheduled},${plan},'backup','succeeded','slot',${source},${storage})`.execute(db)
   await sql`INSERT INTO schedule_occurrences(plan_id,due_at,outcome,run_id)
    VALUES (${plan},now(),'queued',${scheduled})`.execute(db)
   expect((await scheduleHealth(db)).rows[1]).toMatchObject({problem:'scheduled_copy_unavailable',manual:true,status:'succeeded'})
   const automatic=randomUUID()
   await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,created_at)
    VALUES (${automatic},${scheduled},${source},${storage},'scheduled',15,repeat('c',64),'postgres','17','17',now()-interval '10 minutes')`.execute(db)
   await sql`UPDATE runs SET artifact_id=${automatic} WHERE id=${scheduled}`.execute(db)
   expect((await scheduleHealth(db)).rows[1]).toMatchObject({problem:null,manual:true,status:'succeeded'})
   await sql`UPDATE artifacts SET availability='missing' WHERE id=${automatic}`.execute(db)
   expect((await scheduleHealth(db)).rows[1]).toMatchObject({problem:'scheduled_copy_unavailable',manual:true,availability:'present'})
   await sql`UPDATE artifacts SET deletion_state='deleted'`.execute(db)
   await sql`UPDATE plans SET next_due=now()-interval '61 seconds' WHERE id=${plan}`.execute(db)
   await sql`UPDATE file_workers SET heartbeat_at=now()-interval '2 minutes'`.execute(db)
   const stale=await scheduleHealth(db)
   expect(stale.rows[0]).toMatchObject({problem:'overdue',copyAt:null})
   expect(stale.rows[1].problem).toBe('worker_offline')
   await sql`INSERT INTO plans(id,name,source_id,storage_id,cron,timezone,next_due)
    SELECT gen_random_uuid(),'Waiting '||n,${source},${storage},'0 4 * * *','UTC',now()+interval '2 days' FROM generate_series(1,10) n`.execute(db)
   const last=await scheduleHealth(db,10)
   expect(last).toMatchObject({attention:2,total:12,pending:10})
   expect(last.rows).toHaveLength(2)
   expect((await scheduleHealth(db,12)).rows).toEqual([])
  })
 }finally{await connection.db.destroy()}
})
