import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql,type Kysely} from 'kysely'
import {config} from '../server/config'
import {connectDb,type Schema} from '../server/db'
import {reconcileQueuedDeliveries,refreshWorkerHeartbeat} from '../server/worker-recovery'

const target=new URL(config.databaseUrl())
const local=process.env.STEELKEEP_ACCEPTANCE==='synthetic-local'&&target.port==='54371'&&target.pathname==='/steelkeep'&&target.username==='steelkeep'
const ci=process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE==='synthetic-ci'&&target.port==='5432'&&target.pathname==='/steelkeep_drive_ci'&&target.username==='steelkeep_drive_ci'
if(!['127.0.0.1','localhost'].includes(target.hostname)||!(local||ci))throw new Error('Worker recovery integration requires an isolated loopback Steelkeep metadata fixture.')

async function withWorkerFixture(run:(connection:Kysely<Schema>)=>Promise<void>){
 const {db}=connectDb()
 try{
  await db.connection().execute(async connection=>{
   // These temporary tables are private to this session and shadow the fixture tables.
   await sql`CREATE TEMP TABLE worker_state (singleton boolean PRIMARY KEY, epoch uuid NOT NULL, heartbeat_at timestamptz)`.execute(connection)
   await sql`CREATE TEMP TABLE runs (id uuid PRIMARY KEY, status text NOT NULL, phase text NOT NULL, execution_token uuid, attempt integer NOT NULL, finished_at timestamptz, error_code text, error_message text, cancel_requested boolean NOT NULL DEFAULT false)`.execute(connection)
   await sql`CREATE TEMP TABLE events (run_id uuid NOT NULL REFERENCES runs, phase text NOT NULL, message text NOT NULL)`.execute(connection)
   await sql`CREATE TEMP TABLE target_blocks (target_id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES runs)`.execute(connection)
   await sql`CREATE TEMP TABLE outbox (run_id uuid PRIMARY KEY REFERENCES runs, dispatched_at timestamptz)`.execute(connection)
   await run(connection)
  })
 }finally{await db.destroy()}
}

test('worker fences stale epochs and quarantines an unrecorded restore without touching a live claim or reservation',async()=>{
 const epoch=randomUUID(),otherEpoch=randomUUID(),abandoned=randomUUID(),live=randomUUID(),completed=randomUUID()
 const abandonedToken=randomUUID(),liveToken=randomUUID(),completedToken=randomUUID(),targetId=randomUUID()
 await withWorkerFixture(async connection=>{
  await sql`INSERT INTO worker_state (singleton,epoch) VALUES (true,${epoch}::uuid)`.execute(connection)
  await sql`INSERT INTO runs (id,status,phase,execution_token,attempt) VALUES
   (${abandoned}::uuid,'cancelling','restoring',${abandonedToken}::uuid,1),
   (${live}::uuid,'running','dumping',${liveToken}::uuid,1),
   (${completed}::uuid,'succeeded','completed',${completedToken}::uuid,1)`.execute(connection)
  await sql`INSERT INTO target_blocks (target_id,run_id) VALUES (${targetId}::uuid,${abandoned}::uuid)`.execute(connection)

  await expect(connection.transaction().execute(async trx=>{
   await trx.updateTable('runs').set({status:'failed',phase:'failed'}).where('id','=',abandoned).execute()
   await trx.insertInto('events').values({run_id:abandoned,phase:'failed',message:sql<string>`NULL`}).execute()
  })).rejects.toMatchObject({code:'23502'})
  expect((await connection.selectFrom('runs').select('status').where('id','=',abandoned).executeTakeFirstOrThrow()).status).toBe('cancelling')

  const denied=await refreshWorkerHeartbeat(connection,otherEpoch,()=>{throw new Error('A stale epoch cannot inspect live claims')})
  expect(denied.owned).toBe(false)
  expect((await connection.selectFrom('worker_state').select('heartbeat_at').executeTakeFirstOrThrow()).heartbeat_at).toBeNull()

  for(let retry=0;retry<2;retry++)expect(await refreshWorkerHeartbeat(connection,epoch,()=>liveToken)).toEqual({owned:true,recoveryRemaining:false})
  expect((await connection.selectFrom('worker_state').select('heartbeat_at').executeTakeFirstOrThrow()).heartbeat_at).toBeInstanceOf(Date)
  const final=await connection.selectFrom('runs').select(['status','phase','execution_token','attempt','error_code','finished_at']).where('id','=',abandoned).executeTakeFirstOrThrow()
  expect(final).toMatchObject({status:'interrupted',phase:'interrupted',execution_token:abandonedToken,attempt:1,error_code:'WORKER_RESULT_UNCONFIRMED'})
  expect(final.finished_at).toBeInstanceOf(Date)
  expect(await connection.selectFrom('events').select(['run_id','phase']).execute()).toEqual([{run_id:abandoned,phase:'interrupted'}])
  expect(await connection.selectFrom('target_blocks').select('run_id').where('target_id','=',targetId).executeTakeFirstOrThrow()).toEqual({run_id:abandoned})
  expect((await connection.selectFrom('runs').select('status').where('id','=',live).executeTakeFirstOrThrow()).status).toBe('running')
  expect((await connection.selectFrom('runs').select('status').where('id','=',completed).executeTakeFirstOrThrow()).status).toBe('succeeded')
 })
})

test('queue reconciliation ends exhausted delivery, retains restore reservations and rolls back ambiguous inspection',async()=>{
 const epoch=randomUUID(),targetId=randomUUID()
 const [failed,retry,missing,mismatch,undispatched]=Array.from({length:5},()=>randomUUID()).sort()
 await withWorkerFixture(async connection=>{
  await sql`INSERT INTO worker_state (singleton,epoch) VALUES (true,${epoch}::uuid)`.execute(connection)
  for(const id of [failed,retry,missing,mismatch,undispatched]){
   await sql`INSERT INTO runs (id,status,phase,attempt) VALUES (${id}::uuid,'queued','retry_wait',1)`.execute(connection)
   await connection.insertInto('outbox').values({run_id:id,dispatched_at:id===undispatched?null:new Date()}).execute()
  }
  await sql`INSERT INTO target_blocks (target_id,run_id) VALUES (${targetId}::uuid,${failed}::uuid)`.execute(connection)
  const failMessage='Synthetic queue read interruption',failedDelivery={state:'failed' as const,data:{runId:failed}}
  const readOrder:string[]=[]
  await expect(reconcileQueuedDeliveries(connection,epoch,undefined,async id=>{
   readOrder.push(id)
   if(id===failed)return failedDelivery
   throw new Error(failMessage)
  })).rejects.toThrow(failMessage)
  expect(readOrder).toEqual([failed,retry])
  expect(await connection.selectFrom('events').select('run_id').execute()).toEqual([])
  expect((await connection.selectFrom('runs').select('status').where('id','=',failed).executeTakeFirstOrThrow()).status).toBe('queued')

  const readDelivery=async(id:string)=>{
   if(id===failed)return failedDelivery
   if(id===retry)return {state:'retry' as const,data:{runId:retry}}
   if(id===mismatch)return {state:'active' as const,data:{runId:undispatched}}
   if(id!==missing)throw new Error('An undispatched operation must remain eligible for dispatch')
  }
  for(let pass=0;pass<2;pass++)expect(await reconcileQueuedDeliveries(connection,epoch,undefined,readDelivery)).toBeUndefined()
  const outcomes=await connection.selectFrom('runs').select(['id','status','attempt','error_code']).orderBy('id').execute()
  expect(outcomes).toEqual([
   {id:failed,status:'failed',attempt:1,error_code:'DELIVERY_EXHAUSTED'},
   {id:retry,status:'queued',attempt:1,error_code:null},
   {id:missing,status:'interrupted',attempt:1,error_code:'DELIVERY_MISSING'},
   {id:mismatch,status:'interrupted',attempt:1,error_code:'DELIVERY_STATE_CONFLICT'},
   {id:undispatched,status:'queued',attempt:1,error_code:null}
  ])
  expect(await connection.selectFrom('events').select('run_id').orderBy('run_id').execute()).toEqual([failed,missing,mismatch].map(run_id=>({run_id})))
  expect(await connection.selectFrom('target_blocks').select('run_id').where('target_id','=',targetId).executeTakeFirstOrThrow()).toEqual({run_id:failed})
 })
})
