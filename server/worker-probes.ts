import {randomUUID} from 'node:crypto'
import {sql,type Kysely} from 'kysely'
import {audit} from './agents'
import type {Schema} from './db'
import type {ConnectionRow} from './services'
import {AppError,safeFailure} from './security'

const missing=()=>new AppError('NOT_FOUND','Connection not found.',404)
const clock=sql<Date>`clock_timestamp()`

async function latest(db:Kysely<Schema>,id:string){
 const row=await db.selectFrom('connections as c').leftJoin('worker_probes as p','p.connection_id','c.id')
  .selectAll('p').select(['c.revision as current',clock.as('now')]).where('c.id','=',id).executeTakeFirst()
 if(!row)throw missing()
 if(!row.id||!row.revision||!row.status||!row.requested_at||!row.expires_at||!row.connection_id)return {probe:null}
 // Evaluate expiry on reads too, including while the worker is offline.
 const status=row.current!==row.revision?'stale' as const:
  !row.finished_at&&row.expires_at<=row.now?'expired' as const:row.status
 return {probe:{id:row.id,connectionId:row.connection_id,revision:row.revision,executor:'local_worker' as const,status,
  requestedAt:row.requested_at.toISOString(),expiresAt:row.expires_at.toISOString(),
  startedAt:row.started_at?.toISOString()??null,finishedAt:row.finished_at?.toISOString()??null,
  errorCode:status==='failed'?row.error_code:null}}
}

async function owned(db:Kysely<Schema>,epoch:string){
 const current=await db.selectFrom('worker_state').select('epoch').where('singleton','=',true).forShare().executeTakeFirst()
 return current?.epoch===epoch
}

export class WorkerProbes {
 constructor(private db:Kysely<Schema>,private check:(row:ConnectionRow,signal:AbortSignal)=>Promise<void>){}
 get(id:string){return latest(this.db,id)}
 request(connectionId:string,revision:number,actor:string){
  return this.db.transaction().execute(async trx=>{
   const profile=await trx.selectFrom('connections').select('revision').where('id','=',connectionId).forUpdate().executeTakeFirst()
   if(!profile)throw missing()
   if(profile.revision!==revision)throw new AppError('REVISION_CONFLICT','Reload the connection before testing its current revision.',409)
   const previous=await latest(trx,connectionId)
   if(previous.probe?.status==='queued'||previous.probe?.status==='running')return previous
   const next={id:randomUUID(),revision,status:'queued' as const,requested_at:clock,expires_at:sql<Date>`clock_timestamp()+interval '60 seconds'`,
    started_at:null,finished_at:null,error_code:null,worker_epoch:null}
   await trx.insertInto('worker_probes').values({connection_id:connectionId,...next})
    .onConflict(c=>c.column('connection_id').doUpdateSet(next)).execute()
   await audit(trx,actor,'worker.probe.requested',connectionId)
   return latest(trx,connectionId)
  })
 }
 // A claim is never requeued. An old process cannot publish into a replacement row or a new epoch.
 async processNext(epoch:string,signal:AbortSignal){
  if(signal.aborted)return
  const next=await this.db.selectFrom('worker_probes as p').innerJoin('connections as c','c.id','p.connection_id')
   .select(['p.id','p.connection_id','p.revision']).where('p.status','=','queued').where('p.expires_at','>',clock)
   .whereRef('p.revision','=','c.revision').orderBy('p.requested_at').limit(1).executeTakeFirst()
  if(!next)return
  const profile=await this.db.transaction().execute(async trx=>{
   if(!await owned(trx,epoch))return
   const row=await trx.selectFrom('connections').selectAll().where('id','=',next.connection_id).where('revision','=',next.revision).forShare().executeTakeFirst()
   if(!row||signal.aborted)return
   const claim=await trx.updateTable('worker_probes').set({status:'running',worker_epoch:epoch,started_at:clock})
    .where('id','=',next.id).where('status','=','queued').where('expires_at','>',clock).returning('id').executeTakeFirst()
   if(claim)return row
  })
  if(!profile||signal.aborted)return
  let errorCode:string|null=null
  try{await this.check(profile,signal)}catch(error){
   const {code}=safeFailure(error)
   errorCode=code==='OPERATION_FAILED'||!/^[A-Z0-9_]{1,80}$/.test(code)?'CONNECTION_CHECK_FAILED':code
  }
  await this.db.transaction().execute(async trx=>{
   if(signal.aborted||!await owned(trx,epoch))return
   const current=await trx.selectFrom('connections').select('revision').where('id','=',next.connection_id).forShare().executeTakeFirst()
   if(signal.aborted||current?.revision!==next.revision)return
   await trx.updateTable('worker_probes').set({status:errorCode?'failed':'available',finished_at:clock,error_code:errorCode})
    .where('id','=',next.id).where('worker_epoch','=',epoch).where('status','=','running').where('expires_at','>',clock).execute()
  })
 }
}
