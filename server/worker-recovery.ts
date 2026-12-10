import {sql,type Kysely} from 'kysely'
import type {Schema} from './db'

const recoveryBatchSize=20
type Delivery={state:'created'|'retry'|'active'|'completed'|'cancelled'|'failed';data:{runId:string}}

export async function reconcileQueuedDeliveries(db:Kysely<Schema>,epoch:string,after:string|undefined,readDelivery:(id:string,trx:Kysely<Schema>)=>Promise<Delivery|undefined>){
 return db.transaction().execute(async trx=>{
  const owner=await trx.selectFrom('worker_state').select('epoch').where('singleton','=',true).forShare().executeTakeFirst()
  if(owner?.epoch!==epoch)return undefined

  let pending=trx.selectFrom('runs').innerJoin('outbox','outbox.run_id','runs.id').select(['runs.id','runs.attempt'])
   .where('runs.status','=','queued').where('runs.cancel_requested','=',false).where('runs.execution_token','is',null)
   .where('outbox.dispatched_at','is not',null)
  if(after)pending=pending.where('runs.id','>',after)
  const candidates=await pending.orderBy('runs.id').limit(recoveryBatchSize).forUpdate('runs').skipLocked().execute()
  for(const run of candidates){
   // A rejected lookup rolls back this page. Only an authoritative same-transaction result can end a queued run.
   const delivery=await readDelivery(run.id,trx)
   const state=delivery?.data?.runId===run.id?delivery.state:undefined
   if(state==='created'||state==='retry'||state==='active')continue

   const exhausted=state==='failed'
   const status=exhausted?'failed':'interrupted'
   const code=exhausted?'DELIVERY_EXHAUSTED':delivery?'DELIVERY_STATE_CONFLICT':'DELIVERY_MISSING'
   const message=exhausted?'The queue ended delivery without a completed operation. Existing reservations are retained.':'The queue delivery could not be matched to a live operation. Review its state and existing reservations before starting another.'
   const changed=await trx.updateTable('runs').set({status,phase:status,error_code:code,error_message:message,finished_at:sql`clock_timestamp()`})
    .where('id','=',run.id).where('status','=','queued').where('cancel_requested','=',false)
    .where('execution_token','is',null).where('attempt','=',run.attempt).returning('id').executeTakeFirst()
   if(changed)await trx.insertInto('events').values({run_id:run.id,phase:status,message}).execute()
  }
  return candidates.length===recoveryBatchSize?candidates.at(-1)?.id:undefined
 })
}

export async function refreshWorkerHeartbeat(db:Kysely<Schema>,epoch:string,liveExecution?:()=>string|undefined){
 return db.transaction().execute(async trx=>{
  // This UPDATE locks the epoch row against the FOR SHARE lock taken during a native claim.
  const owner=await trx.updateTable('worker_state').set({heartbeat_at:sql`clock_timestamp()`})
   .where('singleton','=',true).where('epoch','=',epoch).returning('epoch').executeTakeFirst()
  if(!owner)return {owned:false,recoveryRemaining:false}
  if(!liveExecution)return {owned:true,recoveryRemaining:false}
  // Read after acquiring the epoch lock. A new callback cannot commit its claim while this transaction holds it.
  const activeToken=liveExecution()??null
  const result=await sql<{run_id:string}>`
   WITH abandoned AS (
    SELECT id, execution_token FROM runs
    WHERE status IN ('running','cancelling')
     AND (${activeToken}::uuid IS NULL OR execution_token IS DISTINCT FROM ${activeToken}::uuid)
    ORDER BY id LIMIT ${recoveryBatchSize} FOR UPDATE
   ), quarantined AS (
    UPDATE runs AS r
    SET status='interrupted', phase='interrupted', finished_at=clock_timestamp(),
     error_code='WORKER_RESULT_UNCONFIRMED',
     error_message='The worker could not record the operation result. Review the operation and its reservations before starting another.'
    FROM abandoned
    WHERE r.id=abandoned.id AND r.execution_token IS NOT DISTINCT FROM abandoned.execution_token
    RETURNING r.id
   )
   INSERT INTO events (run_id,phase,message)
   SELECT id,'interrupted','The execution ended without a confirmed result. Automatic replay is blocked; existing reservations are retained.'
   FROM quarantined
   RETURNING run_id
  `.execute(trx)
  return {owned:true,recoveryRemaining:result.rows.length===recoveryBatchSize}
 })
}
