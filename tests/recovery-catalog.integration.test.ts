import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {createApp} from '../server/app'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {dashboardSummary} from '../server/dashboard-summary'
import {recoveryCatalog} from '../server/recovery-catalog'
import {Services} from '../server/services'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Recovery catalog tests require the disposable loopback CI database.')

test('REST and MCP list retained snapshots and published file archives on the same UTC timeline',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   for(const name of ['connections','artifacts','runs','file_workers','file_plans','file_jobs']){
    await sql`CREATE TEMP TABLE ${sql.table(name)} (LIKE public.${sql.table(name)} INCLUDING ALL)`.execute(db)
   }
   await sql`SET TIME ZONE 'Asia/Bangkok'`.execute(db)
   const app=createApp(new Services(db))
   const url='http://localhost/api/v1/recovery/catalog'
   const headers={authorization:'Bearer '+config.token()}
   const get=(query='')=>app.handle(new Request(url+query,{headers}))
   expect((await app.handle(new Request(url))).status).toBe(401)
   for(const filter of ['offset=-1','offset=1.5','kind=unknown','search='+'a'.repeat(101),'day=2025-02-29','day=0000-01-01','sourceId=no']){
    expect((await get('?'+filter)).status).toBe(422)
   }
   expect(await recoveryCatalog(db)).toEqual({total:0,offset:0,rows:[]})
   expect((await dashboardSummary(db)).storageSummary).toMatchObject({count:0,bytes:'0',byVolume:{},verified:0,sources:0,servers:0})
   const source=randomUUID(),drive=randomUUID(),storage=randomUUID(),worker=randomUUID()
   const database=randomUUID(),snapshot=randomUUID(),folder=randomUUID(),image=randomUUID()
   const legacy=randomUUID(),multipart=randomUUID(),disk=randomUUID()
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
    (${source},'Customers 100%','postgres','{}','private-source'),
    (${drive},'Photos','google_drive','{}','private-drive'),
    (${storage},'Offsite','google_drive_storage','{}','private-storage')`.execute(db)
   await sql`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,
     created_at,checked_at,availability,deletion_state) VALUES
    (${database},gen_random_uuid(),${source},${storage},'private-key',13,repeat('a',64),'postgres','17','17',
     '2024-02-29 00:00:00Z','2024-03-01 10:00:00Z','missing','active'),
    (${snapshot},gen_random_uuid(),${drive},${storage},'private-drive-key',14,repeat('b',64),'google_drive','v3','1',
     '2024-03-01 00:00:00Z',null,'present','active'),
    (gen_random_uuid(),gen_random_uuid(),${source},${storage},'private-deleted',15,repeat('c',64),'postgres','17','17',
     now(),null,'present','deleted')`.execute(db)
   await sql`INSERT INTO file_workers(id,name,token_hash,revoked_at) VALUES (${worker},'Archive worker',NULL,now())`.execute(db)
   await sql`INSERT INTO file_plans(id,name,root,storage_id,worker_id,timezone,enabled) VALUES
    (${folder},'Documents','docs',${storage},${worker},'Asia/Bangkok',false),
    (${image},'Disk set','disks',${storage},${worker},'UTC',false)`.execute(db)
   await sql`INSERT INTO file_jobs(id,plan_id,request_key,status,finished_at,file_id,sha256,size,format,part_count,manifest_sha256) VALUES
    (${legacy},${folder},'old','succeeded','2024-02-28 23:59:59Z','legacy-file',repeat('d',64),20,null,0,null),
    (${multipart},${folder},'new','succeeded','2024-02-29 23:59:59.999999Z','folder-file',repeat('e',64),21,'restic-tar',2,repeat('f',64)),
    (${disk},${image},'disk','succeeded','2024-02-29 14:00:00Z','image-file',repeat('1',64),4294967296,'disk-image',32,repeat('2',64)),
    (gen_random_uuid(),${folder},'failed','failed',now(),'failed-file',repeat('a',64),10,null,0,null),
    (gen_random_uuid(),${folder},'incomplete','succeeded',null,'incomplete-file',repeat('a',64),10,null,0,null),
    (gen_random_uuid(),${folder},'missing','succeeded',now(),null,repeat('a',64),10,null,0,null),
    (gen_random_uuid(),${folder},'empty','succeeded',now(),'empty-file',repeat('a',64),0,null,0,null),
    (gen_random_uuid(),${folder},'digest','succeeded',now(),'wrong-file','invalid',10,null,0,null),
    (gen_random_uuid(),${image},'manifest','succeeded',now(),'wrong-hash',repeat('a',64),10,'disk-image',2,'invalid')`.execute(db)
   const all=await recoveryCatalog(db)
   expect(all.total).toBe(5)
   expect(all.rows.map(row=>row.id)).toEqual([snapshot,multipart,disk,database,legacy])
   expect(all.rows[0]).toMatchObject({kind:'drive',engine:'google_drive',sourceId:drive,name:'Photos'})
   expect(all.rows[2]).toEqual({kind:'image',engine:'disk-image',id:disk,sourceId:image,name:'Disk set',storage:'Offsite',
    createdAt:'2024-02-29T14:00:00.000000Z',size:4294967296,sha256:'1'.repeat(64),availability:null,checkedAt:null,
    fileId:'image-file',manifestSha256:'2'.repeat(64),partCount:32,verifiedRestoreAt:null,automatedCheckAt:null})
   expect(all.rows[3]).toEqual({kind:'database',engine:'postgres',id:database,sourceId:source,name:'Customers 100%',storage:'Offsite',
    createdAt:'2024-02-29T00:00:00.000000Z',size:13,sha256:'a'.repeat(64),availability:'missing',checkedAt:'2024-03-01T10:00:00.000000Z',
    fileId:null,manifestSha256:null,partCount:0,verifiedRestoreAt:null,automatedCheckAt:null})
   expect(all.rows[4]).toMatchObject({kind:'folder',engine:'restic-tar',partCount:0,manifestSha256:null})
   expect(await (await get()).json()).toEqual(all)
   expect((await recoveryCatalog(db,{day:'2024-02-29'})).rows).toEqual(all.rows.slice(1,4))
   expect((await recoveryCatalog(db,{sourceId:folder})).rows).toEqual([all.rows[1],all.rows[4]])
   expect((await recoveryCatalog(db,{sourceId:source})).rows).toEqual([all.rows[3]])
   expect((await recoveryCatalog(db,{search:'%'})).rows).toEqual([all.rows[3]])
   expect((await recoveryCatalog(db,{search:'private'})).total).toBe(0)
   expect((await recoveryCatalog(db,{search:' OFFsite '})).total).toBe(5)
   expect((await recoveryCatalog(db,{search:'f'.repeat(64)})).rows).toEqual([all.rows[1]])
   const filters={kind:'folder',sourceId:folder,day:'2024-02-29',search:'doc'}
   const filtered={total:1,offset:0,rows:[all.rows[1]]}
   expect(await (await get('?'+new URLSearchParams(filters))).json()).toEqual(filtered)
   const rpc=await app.handle(new Request('http://localhost/mcp',{method:'POST',headers:{...headers,'content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_recovery_points',arguments:filters}})}))
   const text=await rpc.text()
   const result=JSON.parse(text.startsWith('{')?text:text.split('\n').find(line=>line.startsWith('data:'))!.slice(5))
   expect(result.result.structuredContent.data).toEqual(filtered)

   // Activity uses creation time. Freeze now() across the midnight boundary and
   // place jobs on the previous UTC day, already today in the session timezone.
   await db.transaction().execute(async trx=>{
    const s3=randomUUID(),upload=randomUUID(),skip=randomUUID()
    const stamp=(await sql<{stamp:Date}>`SELECT date_trunc('day',now(),'UTC')-interval '30 minutes' AS stamp`.execute(trx)).rows[0].stamp
    await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES
     (${s3},'Secondary','s3','{}','private-bucket'),
     (gen_random_uuid(),'Unused target','postgres','{"restoreTarget":true}','private-target')`.execute(trx)
    await sql`UPDATE artifacts SET storage_id=${s3} WHERE id=${database}`.execute(trx)
    // Retained copies outside the chart window still contribute bytes.
    await sql`UPDATE file_jobs SET created_at=now()-interval '31 days'`.execute(trx)
    await sql`UPDATE file_jobs SET created_at=${stamp} WHERE id=${multipart} OR status='failed'`.execute(trx)
    await sql`INSERT INTO file_jobs(id,plan_id,request_key,status,created_at,error_code) VALUES
     (${upload},${image},'busy','uploading',${stamp},NULL),
     (${skip},${folder},'missed','skipped',${stamp},'MISSED_SLOT'),
     (gen_random_uuid(),${folder},'lost','interrupted',now()-interval '20 days','LEASE_EXPIRED')`.execute(trx)
    await sql`UPDATE file_jobs SET format='disk-image' WHERE id=${upload}`.execute(trx)
    const proof={status:'passed',passed:true,restore:'completed',integrity:'sha256-matched'}
    await sql`INSERT INTO runs(id,type,status,idempotency_key,source_id,storage_id,artifact_id,created_at,finished_at,validation) VALUES
     (gen_random_uuid(),'backup','succeeded','backup',${drive},${storage},${snapshot},${stamp},${stamp},NULL),
     (gen_random_uuid(),'restore','succeeded','checked',${drive},${storage},${snapshot},${stamp},${stamp},${JSON.stringify(proof)}::jsonb),
     (gen_random_uuid(),'restore','succeeded','again',${drive},${storage},${snapshot},now()-interval '20 days',now(),${JSON.stringify(proof)}::jsonb),
     (gen_random_uuid(),'restore','succeeded','partial',${source},${s3},${database},${stamp},${stamp},'{"passed":true}')`.execute(trx)
    const report=await dashboardSummary(trx),catalog=await recoveryCatalog(trx)
    expect(catalog.total).toBe(5)
    expect(catalog.rows.filter(row=>row.verifiedRestoreAt).map(row=>row.id)).toEqual([snapshot])
    const latestProof=catalog.rows.find(row=>row.id===snapshot)?.verifiedRestoreAt
    expect(Date.parse(latestProof!)).toBe((await sql<{now:Date}>`SELECT now() AS now`.execute(trx)).rows[0].now.getTime())
    expect(report.storageSummary).toMatchObject({
     count:catalog.total,bytes:String(catalog.rows.reduce((sum,r)=>sum+r.size,0)),servers:3,sources:2,verified:1,
     byVolume:{[s3]:'13',[storage]:String(14+20+21+4294967296)}
    })
    expect(report.activity).toHaveLength(14)
    expect(report.activity.at(-2)).toMatchObject({date:stamp.toISOString().slice(0,10),backup:5,restore:2,failed:1,
     statusCounts:{failed:1,succeeded:4,skipped:1,running:1}})
    expect(report.activity.at(-1)).toMatchObject({backup:0,restore:0,statusCounts:{running:0,succeeded:0}})
    expect(report.jobSummary).toMatchObject({total:9,active:1,failed:1,interrupted:1,succeeded:5,windowDays:30,
     statusCounts:{skipped:1,running:1,failed:1,interrupted:1,succeeded:5}})
    expect(report.serverJobs.find(j=>j.id===upload)).toMatchObject({kind:'image',status:'uploading',created_at:stamp.toISOString()})
    expect(report.serverJobs.find(j=>j.id===skip)).toMatchObject({kind:'folder',status:'skipped',errorCode:'MISSED_SLOT'})
    await sql`UPDATE artifacts SET deletion_state='deleted' WHERE id=${snapshot}`.execute(trx)
    expect((await dashboardSummary(trx)).storageSummary).toMatchObject({count:4,verified:0})
   })

   const ties=await sql<{id:string}>`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,created_at)
    SELECT gen_random_uuid(),gen_random_uuid(),${source},${storage},'tie-'||n,42,repeat('3',64),'postgres','17','17','2024-03-02 00:00:00Z'
    FROM generate_series(1,13) n RETURNING id`.execute(db)
   const first=await recoveryCatalog(db,{kind:'database'}),last=await recoveryCatalog(db,{kind:'database',offset:12})
   expect(first.total).toBe(14)
   expect(first.rows).toHaveLength(12)
   expect(last.total).toBe(14)
   expect([...first.rows,...last.rows].map(row=>row.id)).toEqual([...ties.rows.map(row=>row.id).sort().reverse(),database])
   expect(await (await get('?kind=database&offset=14')).json()).toEqual({total:14,offset:14,rows:[]})
  })
 }finally{await connection.db.destroy()}
})
