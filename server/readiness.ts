import {sql,type Kysely} from 'kysely'
import {metadataSchemaVersion,type Schema} from './db'
import {dataCapacity} from './capacity'

export function boundedReadiness(check:()=>Promise<boolean>,timeoutMs=1200){
  let pending:Promise<boolean>|undefined
  return async()=>{
    // Reuse a slow probe until it settles so repeated requests cannot flood the metadata pool.
    pending??=Promise.resolve().then(check).catch(()=>false).finally(()=>{pending=undefined})
    let timer:ReturnType<typeof setTimeout>|undefined
    const deadline=new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),timeoutMs)})
    try{return await Promise.race([pending,deadline])}finally{clearTimeout(timer)}
  }
}

export function metadataReadiness(db:Kysely<Schema>){
  return boundedReadiness(async()=>{
    const {rows}=await sql`SELECT 1 FROM steelkeep_migrations WHERE version = ${metadataSchemaVersion}`.execute(db)
    return rows.length===1
  })
}

export async function workerStatus(db:Kysely<Schema>){
  const row=await db.selectFrom('worker_state').select(['heartbeat_at',
    sql<boolean>`heartbeat_at BETWEEN clock_timestamp() - interval '30 seconds' AND clock_timestamp()`.as('fresh')
  ]).where('singleton','=',true).executeTakeFirst()
  const heartbeatAt=row?.heartbeat_at?.toISOString()??null
  return {status:heartbeatAt===null?'offline' as const:row?.fresh?'online' as const:'stale' as const,heartbeatAt,dataVolume:await dataCapacity()}
}
