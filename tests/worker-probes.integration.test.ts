import {test,expect} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {createApp} from '../server/app'
import {Services} from '../server/services'
import {seal} from '../server/security'
import {WorkerProbes} from '../server/worker-probes'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Worker probes require the isolated loopback CI metadata fixture.')

test('worker checks are independent of API status, deduplicated, revision and epoch fenced, and expire without replay',async()=>{
 const methods:string[]=[]
 const bucket=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
  methods.push(request.method)
  return new Response(null,{status:200})
 }})
 const {db}=connectDb()
 try{
  await db.connection().execute(async connection=>{
   for(const table of ['connections','worker_probes','worker_state']){
    await sql`CREATE TEMP TABLE ${sql.table(table)} (LIKE public.${sql.table(table)} INCLUDING ALL)`.execute(connection)
   }
   await sql`CREATE TEMP TABLE audit_events (actor text,action text,subject_id uuid)`.execute(connection)
   const id=randomUUID(),epoch=randomUUID(),other=randomUUID(),signal=new AbortController().signal
   const services=new Services(connection),probes=services.workerProbes
   await sql`INSERT INTO worker_state(singleton,epoch) VALUES(true,${epoch})`.execute(connection)
   await connection.insertInto('connections').values({
    id,name:'Synthetic bucket',kind:'s3',check_status:'failed',checked_at:null,
    config:{bucket:'test-bucket',region:'us-east-1',endpoint:'http://127.0.0.1:'+bucket.port,prefix:'probes/'},
    secret:seal({accessKey:'synthetic-only',secretKey:'never-return-this'})
   }).execute()
   const app=createApp(services),authorization='Bearer '+config.token()
   const request=(revision?:number)=>app.handle(new Request('http://localhost/api/v1/connections/'+id+'/worker-probe',{
    method:revision?'POST':'GET',headers:{authorization,...(revision?{'content-type':'application/json'}:{})},
    body:revision?JSON.stringify({revision}):undefined
   }))
   expect(await (await request()).json()).toEqual({probe:null})
   expect((await request(2)).status).toBe(409)
   const accepted=await request(1)
   expect(accepted.status).toBe(202)
   const first=await accepted.json() as {probe:{id:string}}
   expect(first).toMatchObject({probe:{status:'queued',revision:1,executor:'local_worker',connectionId:id}})
   const mcp=new Client({name:'worker-probes-ci',version:'1'})
   const mcpFetch=Object.assign(async(...[input,init]:Parameters<typeof globalThis.fetch>)=>app.handle(input instanceof Request?input:new Request(input,init)),{preconnect:globalThis.fetch.preconnect})
   try{
    await mcp.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'),{requestInit:{headers:{authorization}},fetch:mcpFetch}))
    const duplicate=await mcp.callTool({name:'request_worker_probe',arguments:{id,revision:1}})
    expect(duplicate.structuredContent).toEqual({data:first})
    await probes.processNext(other,signal)
    expect(methods).toEqual([])
    await probes.processNext(epoch,signal)
    await probes.processNext(epoch,signal)
    expect(methods).toEqual(['HEAD'])
    const latest=await mcp.callTool({name:'get_worker_probe',arguments:{id}})
    expect(latest.structuredContent).toMatchObject({data:{probe:{id:first.probe.id,status:'available',errorCode:null}}})
    expect(latest.structuredContent).toEqual({data:await (await request()).json()})
    expect(JSON.stringify(latest.structuredContent)).not.toContain('never-return-this')
   }finally{await mcp.close()}
   expect(await connection.selectFrom('connections').select(['check_status','checked_at']).executeTakeFirstOrThrow()).toEqual({check_status:'failed',checked_at:null})

   const expire=()=>sql`UPDATE worker_probes SET expires_at=clock_timestamp()-interval '1 second'`.execute(connection)
   await probes.request(id,1,'ci')
   await expire()
   await probes.processNext(epoch,signal)
   expect(methods).toEqual(['HEAD'])
   expect((await probes.get(id)).probe?.status).toBe('expired')
   const pending=await probes.request(id,1,'ci')
   const rotate=new WorkerProbes(connection,async()=>{
    expect((await probes.request(id,1,'ci')).probe).toMatchObject({id:pending.probe?.id,status:'running'})
    await connection.updateTable('connections').set({revision:2}).execute()
   })
   await rotate.processNext(epoch,signal)
   expect((await probes.get(id)).probe?.status).toBe('stale')
   const next=await probes.request(id,2,'ci')
   expect(next.probe?.id).not.toBe(pending.probe?.id)
   const replace=new WorkerProbes(connection,async()=>{
    await expire()
    await probes.request(id,2,'ci')
   })
   await replace.processNext(epoch,signal)
   expect((await probes.get(id)).probe?.status).toBe('queued')
   const fence=new WorkerProbes(connection,async()=>{
    await connection.updateTable('worker_state').set({epoch:other}).execute()
   })
   await fence.processNext(epoch,signal)
   await probes.processNext(other,signal)
   expect((await probes.get(id)).probe?.status).toBe('running')
   expect(methods).toEqual(['HEAD'])
   await expire()
   await probes.request(id,2,'ci')
   await new WorkerProbes(connection,async()=>{throw new Error('never-return-this')}).processNext(other,signal)
   const failure=await probes.get(id)
   expect(failure.probe).toMatchObject({status:'failed',errorCode:'CONNECTION_CHECK_FAILED'})
   expect(JSON.stringify(failure)).not.toContain('never-return-this')
  })
 }finally{bucket.stop(true);await db.destroy()}
})
