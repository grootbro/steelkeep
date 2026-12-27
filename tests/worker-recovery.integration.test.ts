import {expect,test} from 'bun:test'
import {randomUUID} from 'node:crypto'
import {sql,type Kysely} from 'kysely'
import {config} from '../server/config'
import {connectDb,type Schema} from '../server/db'
import {reconcileQueuedDeliveries,refreshWorkerHeartbeat} from '../server/worker-recovery'
import {finishUnwrittenRestore} from '../server/restore'
import {AppError} from '../server/security'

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

test('a confirmed pre-write failure releases only its own hold and protects damaged bytes atomically',async()=>{
 await withWorkerFixture(async connection=>{
  await sql`ALTER TABLE runs ADD COLUMN type text DEFAULT 'restore', ADD COLUMN target_id uuid, ADD COLUMN artifact_id uuid`.execute(connection)
  await sql`CREATE TEMP TABLE artifacts (id uuid PRIMARY KEY, availability text DEFAULT 'present', checked_at timestamptz, retention_locked boolean NOT NULL DEFAULT false, deletion_state text DEFAULT 'active')`.execute(connection)
  await sql`CREATE TEMP TABLE audit_events (actor text, action text, subject_id uuid)`.execute(connection)
  const epoch=randomUUID(),token=randomUUID(),id=randomUUID(),targetId=randomUUID(),artifactId=randomUUID()
  await sql`INSERT INTO worker_state (singleton,epoch) VALUES (true,${epoch}::uuid)`.execute(connection)
  await sql`INSERT INTO artifacts (id) VALUES (${artifactId}::uuid)`.execute(connection)
  await sql`INSERT INTO runs (id,target_id,artifact_id,status,phase,attempt,execution_token) VALUES
   (${id}::uuid,${targetId}::uuid,${artifactId}::uuid,'running','verifying',1,${token}::uuid)`.execute(connection)
  await sql`INSERT INTO target_blocks (target_id,run_id) VALUES (${targetId}::uuid,${id}::uuid)`.execute(connection)
  const mismatch=new AppError('CHECKSUM_MISMATCH','Synthetic integrity failure.')
  const signal=new AbortController().signal
  const finish=(claim:string,owner:string,error:unknown=mismatch,abort=signal)=>connection.transaction().execute(trx=>
    finishUnwrittenRestore(trx,id,claim,owner,error,abort))
  expect(await finish(token,randomUUID())).toBe(false)
  expect(await finish(randomUUID(),epoch)).toBe(false)
  expect(await finish(token,epoch,mismatch,AbortSignal.abort())).toBe(false)
  expect(await finish(token,epoch,new Error('unknown failure'))).toBe(false)
  expect(await finish(token,epoch,new AppError('NATIVE_OPERATION_UNCERTAIN','Keep the target.'))).toBe(false)
  for(const phase of ['restoring','validating-data','unknown']){
   await connection.updateTable('runs').set({phase}).where('id','=',id).execute()
   expect(await finish(token,epoch)).toBe(false)
  }
  await connection.updateTable('runs').set({phase:'verifying',cancel_requested:true}).where('id','=',id).execute()
  expect(await finish(token,epoch)).toBe(false)
  await connection.updateTable('runs').set({cancel_requested:false}).where('id','=',id).execute()
  await connection.insertInto('events').values({run_id:id,phase:'restoring',message:'Earlier write boundary'}).execute()
  expect(await finish(token,epoch)).toBe(false)
  await connection.deleteFrom('events').where('run_id','=',id).execute()
  const snapshot=()=>connection.selectFrom('artifacts').select(['retention_locked','availability']).where('id','=',artifactId).executeTakeFirstOrThrow()
  // A failed audit must roll back the release, run status and artifact pin together.
  await sql`ALTER TABLE audit_events ADD CONSTRAINT synthetic_audit_failure CHECK (action <> 'restore.target.released.before_write')`.execute(connection)
  await expect(finish(token,epoch)).rejects.toMatchObject({code:'23514'})
  expect(await snapshot()).toEqual({retention_locked:false,availability:'present'})
  expect(await connection.selectFrom('target_blocks').select('run_id').execute()).toEqual([{run_id:id}])
  expect(await connection.selectFrom('audit_events').select('action').execute()).toEqual([])
  await sql`ALTER TABLE audit_events DROP CONSTRAINT synthetic_audit_failure`.execute(connection)
  expect(await finish(token,epoch)).toBe(true)
  expect(await finish(token,epoch)).toBe(false)
  expect(await snapshot()).toEqual({retention_locked:true,availability:'changed'})
  expect(await connection.selectFrom('target_blocks').select('run_id').execute()).toEqual([])
  expect(await connection.selectFrom('runs').select(['status','error_code']).where('id','=',id).executeTakeFirst()).toEqual({status:'failed',error_code:'CHECKSUM_MISMATCH'})
  expect(await connection.selectFrom('audit_events').select(['action','subject_id']).orderBy('action').execute()).toEqual([
   {action:'backup.integrity.locked',subject_id:artifactId},{action:'restore.target.released.before_write',subject_id:id}
  ])
  const next=randomUUID(),other=randomUUID()
  await sql`INSERT INTO artifacts (id) VALUES (${other}::uuid)`.execute(connection)
  await sql`INSERT INTO runs (id,target_id,artifact_id,status,phase,attempt,execution_token) VALUES
   (${next}::uuid,${targetId}::uuid,${other}::uuid,'running','preflight',1,${token}::uuid)`.execute(connection)
  await sql`INSERT INTO target_blocks (target_id,run_id) VALUES (${targetId}::uuid,${next}::uuid)`.execute(connection)
  expect(await connection.transaction().execute(trx=>finishUnwrittenRestore(trx,next,token,epoch,new AppError('DISK_SPACE','Insufficient scratch.'),signal))).toBe(true)
  expect(await connection.selectFrom('artifacts').select(['retention_locked','availability']).where('id','=',other).executeTakeFirst()).toEqual({retention_locked:false,availability:'present'})
  expect(await connection.selectFrom('target_blocks').select('run_id').execute()).toEqual([])
  const denied=new AppError('GOOGLE_DRIVE_ACCESS_DENIED','Access denied.',403)
  for(const phase of ['downloading','restoring']){
   const job=randomUUID()
   await sql`INSERT INTO runs (id,target_id,artifact_id,status,phase,attempt,execution_token) VALUES
    (${job}::uuid,${targetId}::uuid,${other}::uuid,'running',${phase},1,${token}::uuid)`.execute(connection)
   await sql`INSERT INTO target_blocks (target_id,run_id) VALUES (${targetId}::uuid,${job}::uuid)`.execute(connection)
   const released=await connection.transaction().execute(trx=>finishUnwrittenRestore(trx,job,token,epoch,denied,signal))
   expect(released).toBe(phase==='downloading')
   expect(await connection.selectFrom('target_blocks').select('run_id').execute()).toEqual(released?[]:[{run_id:job}])
  }
 })
})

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
