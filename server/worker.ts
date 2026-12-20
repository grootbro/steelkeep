import {randomUUID} from 'node:crypto'
import {PgBoss} from 'pg-boss'
import {fromKysely} from 'pg-boss/dist/adapters/kysely.js'
import {sql,type Kysely} from 'kysely'
import pino from 'pino'
import {connectDb,type Schema} from './db'
import {Services} from './services'
import {scheduleDue} from './scheduler'
import {scheduleFiles} from './server-files'
import {config} from './config'
import {executeBackup,isRetryableBackupError} from './backup'
import {executeRestore,finishUnwrittenRestore} from './restore'
import {AppError,safeFailure} from './security'
import {evaluateRetention,processRetentionJob,recoverRetentionClaims} from './retention-worker'
import {processNotification,recoverNotificationClaims} from './notifications-worker'
import {reconcileQueuedDeliveries,refreshWorkerHeartbeat} from './worker-recovery'

const log=pino({name:'steelkeep-worker'}),{db,pool}=connectDb(),services=new Services(db)
const boss=new PgBoss(config.databaseUrl())
boss.on('error',()=>log.error('Queue connection failed; durable dispatch state is retained'))
const lock=await pool.connect()
const held=await lock.query<{held:boolean}>('SELECT pg_try_advisory_lock(4356543) AS held')
if(!held.rows[0].held){lock.release();await db.destroy();throw new Error('Another Steelkeep worker owns the installation lock')}

let closing=false,ownershipLost=false,stopping:Promise<void>|undefined
let active:{token:string;controller:AbortController;done:Promise<void>}|undefined
let dispatching=false
const epoch=randomUUID()
let dispatchTimer:ReturnType<typeof setInterval>|undefined
let workerHeartbeatTimer:ReturnType<typeof setInterval>|undefined,workerHeartbeatDone:Promise<void>|undefined
let recoveryNeeded=false
let deliveryCursor:string|undefined
let retentionTimer:ReturnType<typeof setInterval>|undefined,retentionDone:Promise<void>|undefined
const retentionAbort=new AbortController()
let notificationTimer:ReturnType<typeof setInterval>|undefined,notificationDone:Promise<void>|undefined
const notificationAbort=new AbortController()
let probeTimer:ReturnType<typeof setInterval>|undefined,probeDone:Promise<void>|undefined
const probeAbort=new AbortController()
lock.on('error',()=>{
  ownershipLost=true;active?.controller.abort();retentionAbort.abort();notificationAbort.abort();probeAbort.abort()
  log.error('Execution ownership connection lost; stopping native processes')
  void stop()
})

await boss.start()
// Queue retries recover undelivered work. Domain CAS prevents replaying an interrupted restore.
await boss.createQueue('operations',{retryLimit:2,retryDelay:10,retryBackoff:true,expireInSeconds:7500})
async function readDelivery(id:string,trx:Kysely<Schema>){
  const [delivery]=await boss.findJobs<{runId:string}>('operations',{id,limit:1,db:fromKysely(trx)})
  return delivery
}

// An old subprocess may have written before losing its connection. Quarantine, never replay.
await db.transaction().execute(async trx=>{
  // Claims hold a shared lock on this row. A new epoch waits for every old claim to commit,
  // then quarantines it; an old callback can never claim after this ownership transfer.
  await trx.insertInto('worker_state').values({singleton:true,epoch,heartbeat_at:null}).onConflict(c=>c.column('singleton').doUpdateSet({epoch,started_at:sql`now()`,heartbeat_at:null})).execute()
  await recoverRetentionClaims(trx,epoch)
  await recoverNotificationClaims(trx,epoch)
  await trx.updateTable('worker_probes').set({status:'failed',error_code:'WORKER_INTERRUPTED',finished_at:sql`clock_timestamp()`})
    .where('status','=','running').where('expires_at','>',sql<Date>`clock_timestamp()`).execute()
  const interrupted=await trx.updateTable('runs').set({status:'interrupted',phase:'interrupted',error_code:'WORKER_INTERRUPTED',error_message:'The previous worker stopped before confirming completion. Review the operation; restore targets remain reserved.',finished_at:sql`now()`}).where('status','in',['running','cancelling']).returning('id').execute()
  for(const run of interrupted)await trx.insertInto('events').values({run_id:run.id,phase:'interrupted',message:'Worker restart detected an unknown execution outcome. Automatic replay is blocked.'}).execute()
  const pending=await trx.selectFrom('runs').innerJoin('outbox','outbox.run_id','runs.id').select('runs.id').where('runs.status','=','queued').where('runs.cancel_requested','=',false).where('runs.execution_token','is',null).where('outbox.dispatched_at','is not',null).execute()
  const queueDb={db:fromKysely(trx)}
  for(const run of pending){
    const delivery=await readDelivery(run.id,trx)
    if(delivery?.state==='active'&&delivery.data?.runId===run.id){
      // The durable run is still unclaimed, so no native effect was authorized. Old epoch is fenced.
      await boss.cancel('operations',run.id,queueDb);await boss.resume('operations',run.id,queueDb)
      await trx.insertInto('events').values({run_id:run.id,phase:'queued',message:'Recovered a queue delivery interrupted before execution claim.'}).execute()
    }
  }
})

await boss.work<{runId:string}>('operations',{batchSize:1,localConcurrency:1,pollingIntervalSeconds:1},async jobs=>{
  for(const job of jobs){
    if(closing)throw new Error('Worker stopping before claim')
    if(active)throw new Error('Previous native operation has not exited')
    const id=job.data.runId,token=randomUUID(),controller=new AbortController()
    if(job.id!==id)throw new Error('Queue delivery does not match the operation ID')
    let releaseActive!:()=>void
    const done=new Promise<void>(resolve=>{releaseActive=resolve})
    // Protect the token before claim starts so a lost claim acknowledgement also goes through reconciliation.
    active={token,controller,done}
    let ticking=false,userCancelled=false,heartbeatLost=false,heartbeatDone:Promise<void>|undefined
    let timer:ReturnType<typeof setInterval>|undefined,persistenceUnconfirmed=false,retry=false
    async function heartbeat(){
      ticking=true
      try{
        const row=await db.selectFrom('runs').select(['execution_token','cancel_requested','status']).where('id','=',id).executeTakeFirst()
        if(row?.cancel_requested){userCancelled=true;controller.abort();return}
        if(!row||row.execution_token!==token||!['running','cancelling'].includes(row.status)||closing){heartbeatLost=true;controller.abort();return}
        await db.updateTable('runs').set({heartbeat_at:sql`now()`}).where('id','=',id).where('execution_token','=',token).execute()
      }catch{heartbeatLost=true;controller.abort()}finally{ticking=false}
    }
    try{
      const claimed=await db.transaction().execute(async trx=>{
        const owner=await trx.selectFrom('worker_state').select('epoch').where('singleton','=',true).forShare().executeTakeFirstOrThrow()
        if(owner.epoch!==epoch||closing||ownershipLost)throw new Error('Worker epoch no longer owns execution')
        return trx.updateTable('runs').set({status:'running',phase:'preflight',started_at:sql`now()`,heartbeat_at:sql`now()`,finished_at:null,error_code:null,error_message:null,execution_token:token,attempt:sql`attempt + 1`}).where('id','=',id).where('status','=','queued').where('cancel_requested','=',false).returningAll().executeTakeFirst()
      })
      if(!claimed)continue
      if(closing||ownershipLost)controller.abort()
      timer=setInterval(()=>{
        if(!ticking)heartbeatDone=heartbeat()
      },1000)
      try{
        if(claimed.type==='backup')await executeBackup(services,id,token,controller.signal)
        else await executeRestore(services,id,token,controller.signal)
      }catch(error){
        const failure=safeFailure(error)
        const status=await db.transaction().execute(async trx=>{
          if(claimed.type==='restore'&&!closing&&!ownershipLost&&!heartbeatLost&&!userCancelled&&
            await finishUnwrittenRestore(trx,id,token,epoch,error,controller.signal))return 'failed'
          const current=await trx.selectFrom('runs').selectAll().where('id','=',id).where('execution_token','=',token).forUpdate().executeTakeFirst()
          if(!current||!['running','cancelling'].includes(current.status))return current?.status
          const nativeUncertain=error instanceof AppError&&['NATIVE_OPERATION_UNCERTAIN','SOURCE_LOCK_UNCERTAIN'].includes(error.code)
          const interrupted=ownershipLost||heartbeatLost||closing||nativeUncertain
          const restoreMayHaveWritten=claimed.type==='restore'&&['restoring','validating-data'].includes(current.phase)
          const cancelled=userCancelled||current.cancel_requested
          const retry=claimed.type==='backup'&&!cancelled&&!interrupted&&claimed.attempt<3&&isRetryableBackupError(error)
          const knownValidationFailure=error instanceof AppError&&error.code==='VALIDATION_FAILED'
          const status=retry?'queued':interrupted||(restoreMayHaveWritten&&!knownValidationFailure)?'interrupted':cancelled?'cancelled':'failed'
          const message=retry?'Temporary storage failure. A new immutable backup attempt will retry after backoff.':status==='interrupted'?(nativeUncertain?failure.message:'Operation interrupted before a safe final result was confirmed. Review source and target reservations before a new operation; it will not be retried automatically.'):failure.message
          await trx.updateTable('runs').set({status,phase:retry?'retry_wait':status,error_code:failure.code,error_message:message,finished_at:retry?null:sql`now()`,execution_token:retry?null:token}).where('id','=',id).where('execution_token','=',token).execute()
          await trx.insertInto('events').values({run_id:id,phase:retry?'retry_wait':status,message}).execute()
          return status
        })
        log.warn({runId:id,code:failure.code,status},'Operation did not complete')
        retry=status==='queued'
      }
    }catch(error){
      persistenceUnconfirmed=true
      log.error({runId:id},'Operation metadata outcome unconfirmed; worker will reconcile after execution exits')
      throw error
    }finally{
      clearInterval(timer);await heartbeatDone
      active=undefined
      if(persistenceUnconfirmed)recoveryNeeded=true
      releaseActive()
    }
    if(retry)throw new Error('Retryable backup storage failure')
  }
})

// Queue insertion and dispatched marker share one PostgreSQL transaction.
async function dispatch(){
  if(dispatching||closing)return;dispatching=true
  try{
    await scheduleDue(services)
    await scheduleFiles(db).catch(()=>log.error('File scheduling failed. Pending slots retained.'))
    await db.transaction().execute(async trx=>{
      const rows=await trx.selectFrom('outbox').selectAll().where('dispatched_at','is',null).forUpdate().skipLocked().limit(20).execute()
      for(const row of rows){
        await boss.send('operations',{runId:row.run_id},{id:row.run_id,retryLimit:2,retryDelay:10,retryBackoff:true,expireInSeconds:7500,db:fromKysely(trx)})
        await trx.updateTable('outbox').set({dispatched_at:sql`now()`}).where('run_id','=',row.run_id).execute()
      }
    })
  }catch{log.error('Schedule/dispatch failed; durable intent retained for next tick')}
  finally{dispatching=false}
}
await dispatch()
dispatchTimer=setInterval(()=>void dispatch(),1000)
function workerHeartbeatTick(){
  if(closing||ownershipLost||workerHeartbeatDone)return
  const recover=recoveryNeeded
  recoveryNeeded=false
  workerHeartbeatDone=refreshWorkerHeartbeat(db,epoch,recover?()=>active?.token:undefined).then(async result=>{
    if(result.recoveryRemaining)recoveryNeeded=true
    if(!result.owned&&!closing){
      ownershipLost=true
      log.error('Worker epoch changed; stopping native processes')
      void stop()
    }
    if(result.owned&&!closing){
      try{deliveryCursor=await reconcileQueuedDeliveries(db,epoch,deliveryCursor,readDelivery)}
      catch{log.warn('Queue delivery inspection failed; queued operations retained')}
    }
  }).catch(()=>{
    if(recover)recoveryNeeded=true
    log.error('Worker heartbeat or operation reconciliation could not be recorded')
  }).finally(()=>{workerHeartbeatDone=undefined})
}
workerHeartbeatTick();workerHeartbeatTimer=setInterval(workerHeartbeatTick,5000)
function retentionTick(){
  if(closing||ownershipLost||retentionDone)return
  retentionDone=(async()=>{await evaluateRetention(db);if(!closing&&!ownershipLost)await processRetentionJob(db,epoch,retentionAbort.signal)})().catch(()=>log.error('Cleanup tick failed; durable reservations retained')).finally(()=>{retentionDone=undefined})
}
retentionTick();retentionTimer=setInterval(retentionTick,1000)
function notificationTick(){
  if(closing||ownershipLost||notificationDone)return
  notificationDone=processNotification(db,epoch,notificationAbort.signal).then(()=>{}).catch(()=>log.error('Notification tick failed; durable delivery state retained')).finally(()=>{notificationDone=undefined})
}
notificationTick();notificationTimer=setInterval(notificationTick,1000)
function probeTick(){
  if(closing||ownershipLost||probeDone)return
  probeDone=services.workerProbes.processNext(epoch,probeAbort.signal)
    .catch(()=>log.error('Worker connection check could not be recorded'))
    .finally(()=>{probeDone=undefined})
}
probeTick();probeTimer=setInterval(probeTick,1000)
log.info('Worker ready; one native operation per installation')

function stop(){
  return stopping??=(async()=>{
    closing=true;clearInterval(dispatchTimer);clearInterval(workerHeartbeatTimer);clearInterval(retentionTimer);clearInterval(notificationTimer);active?.controller.abort();retentionAbort.abort();notificationAbort.abort()
    // Native tool runner resolves only after the process group exits. Do not transfer ownership early.
    clearInterval(probeTimer);probeAbort.abort()
    await Promise.all([active?.done,workerHeartbeatDone,retentionDone,notificationDone,probeDone])
    await boss.stop({graceful:true,timeout:15000})
    if(!ownershipLost){
      await db.updateTable('worker_state').set({heartbeat_at:null}).where('singleton','=',true).where('epoch','=',epoch).execute().catch(()=>log.warn('Worker heartbeat could not be cleared'))
      await lock.query('SELECT pg_advisory_unlock(4356543)')
    }
    lock.release();await db.destroy()
  })()
}
process.on('SIGTERM',()=>void stop())
process.on('SIGINT',()=>void stop())
