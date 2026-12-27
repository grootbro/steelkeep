import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {processNotification} from '../server/notifications-worker'
import {scheduleDue} from '../server/scheduler'
import {scheduleFiles} from '../server/server-files'
import {PlanHistoryServices} from '../server/plan-history'
import {Services} from '../server/services'
import {seal} from '../server/security'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Schedule alerts require the isolated loopback CI metadata fixture.')

test('skipped slots atomically queue one alert per failure channel without creating a job, and reach the loopback webhook',async()=>{
 const received:Record<string,unknown>[]=[]
 const sink=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
  received.push(await request.json() as Record<string,unknown>)
  return Response.json({accepted:true})
 }})
 const {db}=connectDb()
 try{
  await db.connection().execute(async connection=>{
   // Session-local tables shadow the migrated fixture, including during worker claims.
   for(const table of ['connections','plans','runs','artifacts','schedule_occurrences','source_blocks','outbox','notification_channels','notification_deliveries','notification_attempts','worker_state']){
    await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(connection)
   }
   await sql`CREATE TEMP TABLE events (run_id uuid,phase text,message text)`.execute(connection)
   await sql`CREATE TEMP TABLE audit_events (actor text,action text,subject_id uuid)`.execute(connection)
   const services=new Services(connection),epoch=randomUUID(),planId=randomUUID(),source=randomUUID(),storage=randomUUID()
   const secret=seal({url:'http://127.0.0.1:'+sink.port,bearerToken:'never-send-this'})
   await sql`INSERT INTO worker_state(singleton,epoch) VALUES(true,${epoch})`.execute(connection)
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
    (${source},'Source','postgres','{"database":"never-send-db"}','never-send-this'),
    (${storage},'Destination','s3','{}','never-send-this')`.execute(connection)
   const missed=new Date(Date.now()-120000)
   // Keep this alert-only case away from a valid daily slot, even at midnight.
   const cron='0 '+((missed.getUTCHours()+12)%24)+' * * *'
   await sql`INSERT INTO plans(id,name,source_id,storage_id,cron,timezone,next_due)
    VALUES(${planId},'Daily <@everyone> runs',${source},${storage},${cron},'UTC',${missed})`.execute(connection)
   for(const name of ['ops','backup','disabled','success-only','deleted']){
    await connection.insertInto('notification_channels').values({
     id:randomUUID(),name,kind:'webhook',enabled:name!=='disabled',events:{success:true,failure:name!=='success-only'},
     config:{},secret,deleted_at:name==='deleted'?new Date():null
    }).execute()
   }
   const tick=()=>scheduleDue(services)
   const due=(value:Date)=>connection.updateTable('plans').set({next_due:value}).where('id','=',planId).execute()
   const deliveries=()=>services.notifications.deliveries()
   await sql`ALTER TABLE notification_deliveries ADD CONSTRAINT reject_test CHECK(false)`.execute(connection)
   await expect(tick()).rejects.toMatchObject({code:'23514'})
   expect(await connection.selectFrom('schedule_occurrences').selectAll().execute()).toHaveLength(0)
   await sql`ALTER TABLE notification_deliveries DROP CONSTRAINT reject_test`.execute(connection)
   expect(await tick()).toEqual({queued:0,processed:1})
   await due(missed)
   expect(await tick()).toEqual({queued:0,processed:1})
   expect(await connection.selectFrom('runs').selectAll().execute()).toHaveLength(0)
   const history=new PlanHistoryServices(connection)
   const readPlan=async()=>(await history.browse({id:planId})).items[0]
   expect(await readPlan()).toMatchObject({latest_snapshot:null,latest_occurrence:{due_at:missed.toISOString(),outcome:'skipped_missed',run_id:null,status:null}})
   const alerts=await deliveries()
   expect(alerts.map(row=>row.channelName).sort()).toEqual(['backup','ops'])
   for(const alert of alerts){
    expect(alert).toMatchObject({runId:null,event:'failure',status:'queued',schedule:{planId,dueAt:missed.toISOString(),outcome:'skipped_missed'}})
   }
   expect(received).toHaveLength(0)
   await due(new Date(Date.now()-30000))
   expect(await tick()).toEqual({queued:1,processed:1})
   const run=await connection.selectFrom('runs').select('id').executeTakeFirstOrThrow()
   expect((await readPlan()).latest_occurrence).toMatchObject({run_id:run.id,status:'queued',outcome:'queued'})
   expect(await deliveries()).toHaveLength(2)
   await due(new Date(Date.now()-20000))
   expect(await tick()).toEqual({queued:0,processed:1})
   await sql`INSERT INTO source_blocks(resource_key,server_identity,run_id,execution_token,owner_token,state)
    SELECT 'postgres:never-send-db','synthetic',id,gen_random_uuid(),gen_random_uuid(),'uncertain' FROM runs`.execute(connection)
   await due(new Date(Date.now()-10000))
   expect(await tick()).toEqual({queued:0,processed:1})
   expect(await connection.selectFrom('runs').selectAll().execute()).toHaveLength(1)
   const all=await deliveries()
   expect(all).toHaveLength(6)
   const signal=new AbortController().signal
   for(const _ of all)expect(await processNotification(connection,epoch,signal)).toBe(true)
   expect(await processNotification(connection,epoch,signal)).toBe(false)
   expect(received.map(item=>item.deliveryId).sort()).toEqual(all.map(item=>item.id).sort())
   expect(received.map(item=>item.status).sort()).toEqual(['skipped_missed','skipped_missed','skipped_overlap','skipped_overlap','skipped_source_blocked','skipped_source_blocked'])
   expect(JSON.stringify(received)).not.toMatch(/never-send|@everyone/)
   expect((await deliveries()).every(row=>row.status==='succeeded'&&row.attempt===1)).toBe(true)
   // A later skip must remain visible alongside an earlier successful backup.
   const artifact=randomUUID(),created=new Date()
   await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,created_at)
    VALUES(${artifact},${run.id},${source},${storage},'test',1,repeat('0',64),'postgres','17','17',${created})`.execute(connection)
   await connection.updateTable('runs').set({artifact_id:artifact,status:'succeeded'}).where('id','=',run.id).execute()
   expect(await readPlan()).toMatchObject({latest_snapshot:{created_at:created.toISOString(),availability:'present'},latest_occurrence:{outcome:'skipped_source_blocked',status:null}})
   await connection.updateTable('artifacts').set({deletion_state:'queued'}).where('id','=',artifact).execute()
   expect((await readPlan()).latest_snapshot).toBeNull()
  })
 }finally{sink.stop(true);await db.destroy()}
})

test('database and file schedulers admit only the latest timely slot after downtime and deduplicate replays',async()=>{
 const {db}=connectDb()
 try{
  await db.connection().execute(async connection=>{
   for(const table of ['connections','plans','runs','schedule_occurrences','source_blocks','outbox','notification_channels','notification_deliveries','file_workers','file_plans','file_jobs']){
    await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(connection)
   }
   await sql`CREATE TEMP TABLE events (run_id uuid,phase text,message text)`.execute(connection)
   await sql`CREATE TEMP TABLE audit_events (actor text,action text,subject_id uuid)`.execute(connection)
   await sql`CREATE TRIGGER steelkeep_file_notifications AFTER INSERT OR UPDATE OF status ON file_jobs
    FOR EACH ROW EXECUTE FUNCTION steelkeep_queue_file_notifications()`.execute(connection)
   await connection.insertInto('notification_channels').values({id:randomUUID(),name:'Test only',kind:'webhook',enabled:true,
    events:{success:false,failure:true},config:{},secret:'unused',deleted_at:null}).execute()
   const oldest=new Date('2026-12-28T09:00:00Z'),latest=new Date('2026-12-28T10:00:00Z'),next=new Date('2026-12-28T11:00:00Z')
   for(const seconds of [59,60,61]){
    // Freeze the SQL clock only on the fixture's scheduler queries. Keep the
    // real transaction, uniqueness constraints, outbox and delivery trigger.
    const now=new Date(latest.getTime()+seconds*1000)
    const fixed=connection.withPlugin({
     transformQuery({node}){
      if(node.kind!=='RawNode')return node
      return {...node,sqlFragments:node.sqlFragments.map(fragment=>fragment.replaceAll('clock_timestamp()',`TIMESTAMPTZ '${now.toISOString()}'`))}
     },
     async transformResult({result}){return result}
    })
    const services=new Services(fixed),plan=randomUUID(),filePlan=randomUUID(),source=randomUUID(),storage=randomUUID(),worker=randomUUID(),drive=randomUUID()
    await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
     (${source},${'Source '+seconds},'postgres',${JSON.stringify({database:'db_'+seconds})}::jsonb,'unused'),
     (${storage},${'Storage '+seconds},'s3','{}','unused'),
     (${drive},${'Drive '+seconds},'google_drive_storage','{}','unused')`.execute(connection)
    await sql`INSERT INTO plans(id,name,source_id,storage_id,cron,timezone,next_due)
     VALUES(${plan},${'Database '+seconds},${source},${storage},'0 * * * *','UTC',${oldest})`.execute(connection)
    await sql`INSERT INTO file_workers(id,name,roots,heartbeat_at)
     VALUES(${worker},${'Worker '+seconds},ARRAY['uploads'],${now})`.execute(connection)
    await sql`INSERT INTO file_plans(id,name,root,storage_id,worker_id,cron,timezone,next_due)
     VALUES(${filePlan},${'Folder '+seconds},'uploads',${drive},${worker},'0 * * * *','Asia/Bangkok',${oldest})`.execute(connection)
    const timely=seconds<=60
    expect(await scheduleDue(services)).toEqual({processed:1,queued:timely?1:0})
    await scheduleFiles(fixed)
    // Rewind the due pointers to force each unique-key path to run again.
    await sql`UPDATE plans SET next_due=${oldest} WHERE id=${plan}`.execute(connection)
    await sql`UPDATE file_plans SET next_due=${oldest} WHERE id=${filePlan}`.execute(connection)
    expect(await scheduleDue(services)).toEqual({processed:1,queued:0})
    await scheduleFiles(fixed)
    expect(await connection.selectFrom('schedule_occurrences').select(['due_at','outcome']).where('plan_id','=',plan).orderBy('due_at').execute())
     .toEqual([{due_at:oldest,outcome:'skipped_missed'},...(timely?[{due_at:latest,outcome:'queued'}]:[])])
    expect((await sql`SELECT due_at,status,error_code FROM file_jobs WHERE plan_id=${filePlan} ORDER BY due_at`.execute(connection)).rows)
     .toEqual([{due_at:oldest,status:'skipped',error_code:'MISSED_SLOT'},...(timely?[{due_at:latest,status:'queued',error_code:null}]:[])])
    expect((await sql`SELECT next_due FROM plans WHERE id=${plan} UNION ALL SELECT next_due FROM file_plans WHERE id=${filePlan}`.execute(connection)).rows)
     .toEqual([{next_due:next},{next_due:next}])
    expect((await sql`SELECT run_id FROM outbox JOIN runs ON runs.id=outbox.run_id WHERE runs.plan_id=${plan}`.execute(connection)).rows).toHaveLength(timely?1:0)
    const alerts=(await services.notifications.deliveries()).filter(row=>row.schedule?.planId===plan||row.schedule?.planId===filePlan)
    expect(alerts.map(row=>row.schedule?.planId).sort()).toEqual([plan,filePlan].sort())
    for(const alert of alerts)expect(alert.schedule).toMatchObject({dueAt:oldest.toISOString(),outcome:'skipped_missed'})
   }
  })
 }finally{await db.destroy()}
},15000)
