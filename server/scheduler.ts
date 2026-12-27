import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import type {Services} from './services'
import {dueSlots} from './due-slots'
import {lockConnections} from './services'
import {sourceAdmissionKey} from './resources'
import {sourceBlocked} from './source-locks'
import {audit} from './agents'
import {queueSkippedSchedule} from './notifications'

// The worker calls this tick. PostgreSQL time and row locks make replicas safe.
// Missed slots over 60 seconds old are recorded and skipped; no catch-up flood.
export async function scheduleDue(services:Services){
 return services.db.transaction().execute(async trx=>{
  const clock=await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(trx)
  const plans=await trx.selectFrom('plans').selectAll().where('enabled','=',true).where('cron','is not',null).where('next_due','<=',clock.rows[0].now).orderBy('next_due').forUpdate().skipLocked().limit(50).execute()
  if(!plans.length)return {queued:0,processed:0}
  // Retain one global row order across the entire batch, not just each plan.
  const connections=await lockConnections(trx,plans.flatMap(plan=>[plan.source_id,plan.storage_id]))
  const sourceKeys=[...new Set(plans.map(plan=>sourceAdmissionKey(connections.get(plan.source_id)!)))].sort()
  for(const key of sourceKeys)await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},1))`.execute(trx)
  let queued=0
  for(const plan of plans){
   if(!plan.cron||!plan.next_due)continue
   // Lock waits must not preserve a stale transaction-start scheduling window.
   const clock=await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(trx),now=clock.rows[0].now
   const {slots,next}=dueSlots(plan.cron,plan.timezone,new Date(plan.next_due),now)
   for(const due of slots){
    const occurrence=await trx.selectFrom('schedule_occurrences').select('plan_id').where('plan_id','=',plan.id).where('due_at','=',due).executeTakeFirst()
    if(occurrence)continue
    let outcome:'queued'|'skipped_missed'|'skipped_source_blocked'|'skipped_overlap'='skipped_missed'
    // A collapsed outage record never competes for the source. Avoid scanning
    // active work twice per plan while a batch recovers from downtime.
    if(due===slots.at(-1)&&now.getTime()-due.getTime()<=60000){
     const source=connections.get(plan.source_id)!,sourceKey=sourceAdmissionKey(source)
     if(await sourceBlocked(trx,source))outcome='skipped_source_blocked'
     else{
      const active=await trx.selectFrom('runs').innerJoin('connections','connections.id','runs.source_id').select(['connections.kind','connections.config']).where('runs.status','in',['queued','running','cancelling']).execute()
      outcome=active.some(row=>sourceAdmissionKey(row)===sourceKey)?'skipped_overlap':'queued'
     }
    }
    let id:string|null=null
    if(outcome==='queued'){
     id=randomUUID()
     await trx.insertInto('runs').values({id,plan_id:plan.id,type:'backup',status:'queued',phase:'queued',idempotency_key:`schedule:${plan.id}:${due.toISOString()}`,source_id:plan.source_id,storage_id:plan.storage_id,target_id:null,artifact_id:null,started_at:null,finished_at:null,heartbeat_at:null,error_code:null,error_message:null,validation:null,cancel_requested:false,attempt:0,execution_token:null,review_fingerprint:null}).execute()
     await trx.insertInto('outbox').values({run_id:id,dispatched_at:null}).execute()
     await trx.insertInto('events').values({run_id:id,phase:'queued',message:'Scheduled backup accepted and waiting for a worker.'}).execute();await audit(trx,'scheduler','backup.queued',id);queued++
    }
    await trx.insertInto('schedule_occurrences').values({plan_id:plan.id,due_at:due,outcome,run_id:id}).execute()
    // The unique (plan_id,due_at) insertion gates the entire fan-out in this transaction.
    if(outcome!=='queued')await queueSkippedSchedule(trx,plan,due,outcome,now)
   }
   await trx.updateTable('plans').set({next_due:next}).where('id','=',plan.id).execute()
  }
  return {queued,processed:plans.length}
 })
}
