import {isStorageKind,isSourceKind} from '../shared/connections'
import {storageClient,openStoredArchive,storedHead,driveClient,assertDriveStorageOutsideSource,type StorageConfig,type S3Secret} from './storage'
import {GoogleDriveOAuth} from './google-drive/oauth'
import {createBackupAdapter} from './source-adapter'
import {assertBackupSourceDatabase} from './engines/database'
export {storageClient,type StorageConfig,type S3Secret} from './storage'
import { createHash,randomUUID } from 'node:crypto'
import pg from 'pg'
import {realpath,stat} from 'node:fs/promises'
import {isAbsolute,relative} from 'node:path'
import { S3Client, HeadBucketCommand, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3'
import {Readable} from 'node:stream'
import type {ReadableStream as NodeReadableStream} from 'node:stream/web'
import { CronExpressionParser } from 'cron-parser'
import { sql, type Kysely, type Selectable } from 'kysely'
import type { Schema } from './db'
import type { ConnectionInput, ConnectionUpdateInput, PlanInput, PlanUpdateInput } from './contracts'
import { allowedHost, databaseName, identifier, seal, unseal, AppError, safeFailure } from './security'
import {config} from './config'
import {resourceKey,sourceAdmissionKey,sourceBlockMatches} from './resources'
import {sourceBlocked} from './source-locks'
import {probeArtifactAvailability,availabilityStates,type Availability} from './artifact-availability'
import {AgentServices,audit} from './agents'
import {authenticateRequest,authorize,type Principal} from './auth'
import {RetentionServices,retainedPlanDto} from './retention'
import {NotificationServices} from './notifications'
import {WorkerProbes} from './worker-probes'
import {ConnectionHistoryServices} from './connection-history'
import {ArtifactCommentServices} from './artifact-comments'
import {ArtifactDownloadServices,type DownloadOpen} from './artifact-downloads'
import {ArtifactDeletionServices} from './artifact-deletions'
export {authenticateRequest,authorize,validateScopedTokens,type Principal,type Scope} from './auth'

export {engineProfiles} from '../shared/engines'
export type DatabaseConfig={engine?:'postgres'|'mysql'|'mariadb'|'mongodb'|'clickhouse'|'mssql';host:string;port:number;database:string;user:string;tls:boolean;restoreTarget:boolean;authDatabase?:string;allowGlobalReadLock?:boolean;backupDisk?:string;sharedBackupRoot?:string;quiescentSource?:boolean}
export type RedisConfig={engine:'redis';host:string;port:number;database:string;dbIndex:number;user:string;tls:boolean;restoreTarget:boolean;allowGlobalReadLock:boolean}
export type SQLiteConfig={engine:'sqlite';path:string;database:string;restoreTarget:boolean}
export type SourceConfig=DatabaseConfig|RedisConfig|SQLiteConfig
export type DbSecret={password:string}
export function databaseClient(c:DatabaseConfig,s:DbSecret){
  allowedHost(c.host)
  return new pg.Client({host:c.host,port:c.port,database:c.database,user:c.user,password:s.password,ssl:c.tls?{rejectUnauthorized:true}:false,connectionTimeoutMillis:5000,statement_timeout:10000,query_timeout:12500})
}
async function databaseClock(db:Kysely<Schema>){
 return (await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(db)).rows[0].now
}
export function nextOccurrence(cron:string,timezone:string,after=new Date()):Date{
  try{
   const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
   const localKey=(date:Date)=>formatter.format(date)
   const offset=(date:Date)=>{
    const parts=Object.fromEntries(formatter.formatToParts(date).map(part=>[part.type,part.value]))
    return Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day),Number(parts.hour),Number(parts.minute),Number(parts.second))-Math.floor(date.getTime()/1000)*1000
   }
   const expression=CronExpressionParser.parse(cron,{tz:timezone,currentDate:after})
   for(let i=0;i<10000;i++){
    const candidate=expression.next().toDate()
    // cron-parser can shift a nonexistent wall time forward; our policy skips it.
    if(!expression.includesDate(candidate))continue
    const currentOffset=offset(candidate)
    let earlier:Date|undefined
    // Recover the earlier copy even when a fresh parser starts inside a DST fold.
    for(const hours of [3,6,12,24,48]){
     const delta=offset(new Date(candidate.getTime()-hours*3600000))-currentOffset
     if(delta<=0)continue
     const alternative=new Date(candidate.getTime()-delta)
     if(localKey(alternative)===localKey(candidate)&&expression.includesDate(alternative)&&(!earlier||alternative<earlier))earlier=alternative
    }
    if(earlier){if(earlier>after)return earlier;continue}
    return candidate
   }
   throw new Error('Schedule search exhausted')
  }catch{throw new AppError('INVALID_SCHEDULE','Check the cron expression and IANA timezone.')}
}
export function upcomingOccurrences(cron:string|null,timezone:string,after=new Date()):string[]{
  if(!cron)return [];const result:string[]=[];let date=after
  for(let i=0;i<3;i++){date=nextOccurrence(cron,timezone,date);result.push(date.toISOString())}return result
}
export function safeRun(run:Selectable<Schema['runs']>){const {execution_token:_,review_fingerprint:__,...safe}=run;return safe}
export function validId(id:string){if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new AppError('INVALID_ID','Use a valid UUID.');return id}
function requestKey(key:string){if(key.length<16||key.length>160||/[\r\n\0]/.test(key))throw new AppError('INVALID_REQUEST_KEY','Use a request key of 16 to 160 characters.');if(key.startsWith('schedule:'))throw new AppError('INVALID_REQUEST_KEY','Use a request key outside the reserved scheduler namespace.');return key}

export type ConnectionRow=Selectable<Schema['connections']>
export async function lockConnections(db:Kysely<Schema>,ids:string[]){
 const unique=[...new Set(ids.map(id=>validId(id).toLowerCase()))].sort()
 const rows=await db.selectFrom('connections').selectAll().where('id','in',unique).orderBy('id','asc').forShare().execute()
 if(rows.length!==unique.length)throw new AppError('NOT_FOUND','Connection not found.',404)
 return new Map(rows.map(row=>[row.id,row]))
}
function connectionDto(row:ConnectionRow,blocked:boolean){return {id:row.id,name:row.name,kind:row.kind,config:row.config,check_status:row.check_status,checked_at:row.checked_at,created_at:row.created_at,updated_at:row.updated_at,revision:row.revision,blocked}}
function validateConnectionUpdate(input:ConnectionUpdateInput){
 if(!input||typeof input!=='object'||Array.isArray(input))throw new AppError('INVALID_CONNECTION_UPDATE','Supply a connection revision and name.')
 const allowed=['revision','name','user','password','accessKey','secretKey','tls','allowGlobalReadLock','quiescentSource']
 if(Object.keys(input).some(key=>!allowed.includes(key)))throw new AppError('IMMUTABLE_CONNECTION','Create another connection to change its database, endpoint, engine or restore designation.')
 if(!Number.isSafeInteger(input.revision)||input.revision<1||typeof input.name!=='string'||!input.name.trim()||input.name.length>80)throw new AppError('INVALID_CONNECTION_UPDATE','Supply a positive revision and a name of 1 to 80 characters.')
 for(const key of ['user','password','accessKey','secretKey'] as const){if(Object.hasOwn(input,key)&&(typeof input[key]!=='string'||!input[key]!.length||input[key]!.length>(key==='user'?80:1024)||/[\r\n\0]/.test(input[key]!)))throw new AppError('INVALID_CONNECTION_UPDATE','Credential fields must be nonempty strings without line breaks or NUL characters.')}
 for(const key of ['tls','allowGlobalReadLock','quiescentSource'] as const){if(Object.hasOwn(input,key)&&typeof input[key]!=='boolean')throw new AppError('INVALID_CONNECTION_UPDATE','Connection options must be booleans.')}
}

export class Services {
 readonly workerProbes:WorkerProbes
 readonly agents:AgentServices
 readonly retention:RetentionServices
 readonly notifications:NotificationServices
 readonly connectionHistory:ConnectionHistoryServices
 readonly artifactComments:ArtifactCommentServices
 readonly artifactDownloads:ArtifactDownloadServices
 readonly artifactDeletions:ArtifactDeletionServices
 constructor(public db:Kysely<Schema>,public oauthDb:Kysely<Schema>=db){this.workerProbes=new WorkerProbes(db,(row,signal)=>this.probeConnection(row,signal));this.agents=new AgentServices(db);this.retention=new RetentionServices(db);this.notifications=new NotificationServices(db);this.connectionHistory=new ConnectionHistoryServices(db);this.artifactComments=new ArtifactCommentServices(db);this.artifactDeletions=new ArtifactDeletionServices(db);this.artifactDownloads=new ArtifactDownloadServices(db,(artifact,signal)=>this.openArtifactDownload(artifact,signal))}
 protected openArtifactDownload:DownloadOpen=async(artifact,signal)=>openStoredArchive(this.db,await this.connection(artifact.storage_id),artifact.object_key,signal)
 authenticate(request:Request){return authenticateRequest(request,this.db)}
 sourceBlocks(){return this.db.selectFrom('source_blocks').innerJoin('runs','runs.id','source_blocks.run_id').innerJoin('connections','connections.id','runs.source_id')
  .select(['source_blocks.resource_key','source_blocks.server_identity','source_blocks.run_id','source_blocks.state','source_blocks.reason_code','source_blocks.created_at','source_blocks.updated_at','runs.source_id','connections.name as source_name','connections.kind as source_kind','runs.status as run_status','runs.phase as run_phase','runs.error_code as run_error_code','runs.finished_at as run_finished_at'])
  .orderBy('source_blocks.created_at','desc').orderBy('source_blocks.resource_key','desc').limit(100).execute()}
 targetBlocks(){return this.db.selectFrom('target_blocks').innerJoin('runs','runs.id','target_blocks.run_id').innerJoin('connections','connections.id','target_blocks.target_id')
  .select(['target_blocks.target_id','connections.name as target_name','connections.kind as target_kind','target_blocks.resource_key','target_blocks.run_id','target_blocks.reason','target_blocks.created_at','runs.status as run_status','runs.phase as run_phase','runs.error_code as run_error_code','runs.finished_at as run_finished_at',sql<'passed'|'failed'|'running'|null>`CASE WHEN runs.validation->>'status'='passed' AND runs.validation->'passed'='true'::jsonb THEN 'passed' WHEN runs.validation->>'status'='failed' OR runs.validation->'passed'='false'::jsonb THEN 'failed' WHEN runs.validation->>'status'='running' THEN 'running' ELSE NULL END`.as('validation_status')])
  .orderBy('target_blocks.created_at','desc').orderBy('target_blocks.run_id','desc').limit(100).execute()}
 async reconcileNativeOperation(connectionId:string,operationId:string,actor='installation-owner'){
  validId(operationId)
  const connection=await this.connection(connectionId)
  if(connection.kind!=='clickhouse')throw new AppError('INVALID_ENGINE','Native operation observation is available for the ClickHouse shared-disk profile.')
  const {reconcileClickHouseOperation}=await import('./engines/clickhouse')
  const result=await reconcileClickHouseOperation({config:connection.config,secret:unseal<Record<string,unknown>>(connection.secret),signal:AbortSignal.timeout(30000)},operationId)
  await audit(this.db,actor,'native.operation.observed',operationId)
  return result
 }
 async connections(){
  const [rows,blocks,sourceBlocks]=await Promise.all([this.db.selectFrom('connections').select(['id','name','kind','config','check_status','checked_at','created_at','updated_at','revision']).orderBy('created_at','desc').execute(),this.db.selectFrom('target_blocks').select(['target_id','resource_key']).execute(),this.db.selectFrom('source_blocks').select('resource_key').execute()])
  return rows.map(row=>({...row,blocked:!isStorageKind(row.kind)&&(blocks.some(b=>b.resource_key===resourceKey(row))||sourceBlocks.some(b=>sourceBlockMatches(row,b.resource_key)))}))
 }
 async connection(id:string){
  const row=await this.db.selectFrom('connections').selectAll().where('id','=',validId(id)).executeTakeFirst()
  if(!row)throw new AppError('NOT_FOUND','Connection not found.',404);return row
 }
 googleDriveAccounts(principal:Principal){authorize(principal,'configure');return new GoogleDriveOAuth(this.db).connectedAccounts()}
 private async createDriveConnection(input:Extract<ConnectionInput,{kind:'google_drive'|'google_drive_storage'}>,actor:string){
  const name=input.name.trim(),newFolder=input.folderId==='new'
  const restoreTarget=input.kind==='google_drive'&&input.restoreTarget===true
  const purpose=input.kind==='google_drive_storage'?(input.readOnlyRecovery?'recovery':'storage'):restoreTarget?'restore':'source'
  if(newFolder&&(purpose==='source'||purpose==='recovery'))throw new AppError('INVALID_SOURCE','Choose an existing Google Drive folder.')
  const key=input.idempotencyKey!==undefined?requestKey(input.idempotencyKey):newFolder?randomUUID():undefined
  const fingerprint=createHash('sha256').update(JSON.stringify([name,input.kind,input.grantId,input.folderId,purpose])).digest('hex')
  const reservationQuery=(db:Kysely<Schema>,idempotencyKey:string)=>db.selectFrom('google_drive_folder_requests').selectAll().where('actor','=',actor).where('idempotency_key','=',idempotencyKey)
  function checkReservation(reservation:{fingerprint:string}){if(reservation.fingerprint!==fingerprint)throw new AppError('IDEMPOTENCY_CONFLICT','This request key belongs to a different Google Drive connection.',409)}
  let reservation=key?await reservationQuery(this.db,key).executeTakeFirst():undefined
  if(reservation){checkReservation(reservation);if(reservation.completed_at)return {id:reservation.connection_id}}
  const id=reservation?.connection_id??randomUUID(),grant=await new GoogleDriveOAuth(this.db).grant(input.grantId,purpose)
  const initial={grantId:grant.id,grantRevision:grant.revision,grantPurpose:purpose,readOnly:purpose==='recovery',restoreTarget}
  const client=driveClient(this.db,{id,kind:input.kind,config:initial,secret:''},AbortSignal.timeout(30000))
  if(key&&!reservation){
   const folderId=newFolder?(await client.generateIds(1))[0]!:input.folderId
   await this.db.insertInto('google_drive_folder_requests').values({actor,idempotency_key:key,fingerprint,connection_id:id,folder_id:folderId,completed_at:null}).onConflict(conflict=>conflict.columns(['actor','idempotency_key']).doNothing()).execute()
   reservation=await reservationQuery(this.db,key).executeTakeFirstOrThrow()
   checkReservation(reservation)
   if(reservation.completed_at)return {id:reservation.connection_id}
  }
  const connectionId=reservation?.connection_id??id,folderId=reservation?.folder_id??input.folderId
  const folderRequest={id:folderId,parentId:'root',name,appProperties:{steelkeepRole:purpose,steelkeepConnectionId:connectionId}}
  const [folder,account]=await Promise.all([newFolder?client.ensureFolder(folderRequest):client.metadata(folderId),client.account()])
  if(folder.trashed||folder.mimeType!=='application/vnd.google-apps.folder')throw new AppError('INVALID_DRIVE_FOLDER','Choose an accessible Google Drive folder.')
  if(folder.driveId)throw new AppError('DRIVE_PROFILE_UNSUPPORTED','Shared Drives require a separately qualified profile; choose a My Drive folder.')
  return this.db.transaction().execute(async trx=>{
   const locked=key?await reservationQuery(trx,key).forUpdate().executeTakeFirstOrThrow():undefined
   if(locked?.completed_at)return {id:locked.connection_id}
   await new GoogleDriveOAuth(trx).assertCurrent(grant.id,grant.revision)
   await trx.insertInto('connections').values({id:connectionId,name,kind:input.kind,config:{...initial,database:folder.id,folderId:folder.id,folderName:folder.name,accountId:account.permissionId},secret:seal({}),check_status:'untested',checked_at:null}).execute()
   if(key)await trx.updateTable('google_drive_folder_requests').set({completed_at:sql`clock_timestamp()`}).where('actor','=',actor).where('idempotency_key','=',key).execute()
   await audit(trx,actor,'connection.created',connectionId)
   return {id:connectionId}
  })
 }
 async createConnection(input:ConnectionInput,actor='installation-owner'){
  const id=randomUUID();let safe:SourceConfig|StorageConfig|Record<string,unknown>,secret:DbSecret|S3Secret|Record<string,never>
  if(!input.name.trim())throw new AppError('INVALID_CONNECTION','Enter a connection name.')
  if(input.kind==='google_drive'||input.kind==='google_drive_storage')return this.createDriveConnection(input,actor)
  if(input.kind==='sqlite'){
   const {sqliteIdentity}=await import('./engines/sqlite'),identity=await sqliteIdentity(input.path,input.restoreTarget??false)
   safe={engine:'sqlite',path:identity.path,database:identity.path,restoreTarget:input.restoreTarget??false};secret={}
  }else if(input.kind==='redis'){
   allowedHost(input.host)
   if(!Number.isInteger(input.dbIndex)||input.dbIndex<0||input.dbIndex>15)throw new AppError('INVALID_DATABASE','Choose a Redis database index from 0 through 15.')
   safe={engine:'redis',host:input.host,port:input.port??6379,database:'redis:'+input.dbIndex,dbIndex:input.dbIndex,user:input.user??'default',tls:input.tls??true,restoreTarget:input.restoreTarget??false,allowGlobalReadLock:input.allowGlobalReadLock??false};secret={password:input.password}
  }else if(input.kind!=='s3'){
   if(!input.host||!input.database||!input.user||!input.password)throw new AppError('INVALID_CONNECTION','Host, database, user and password are required.')
   allowedHost(input.host);databaseName(input.database)
   if(input.port!==undefined&&(!Number.isInteger(input.port)||input.port<1||input.port>65535))throw new AppError('INVALID_PORT','Use a valid integer TCP port.')
   if(!/^[a-zA-Z_][a-zA-Z0-9_.@-]{0,79}$/.test(input.user))throw new AppError('INVALID_CONNECTION','Invalid database user.')
   const ports={postgres:5432,mysql:3306,mariadb:3306,mongodb:27017,mssql:1433,clickhouse:input.tls===false?8123:8443}
   safe={engine:input.kind,host:input.host,port:input.port??ports[input.kind],database:input.database,user:input.user,tls:input.tls??true,restoreTarget:input.restoreTarget??false}
   if(input.kind==='postgres'&&input.database.toLowerCase()==='postgres')assertBackupSourceDatabase(input.kind,safe)
   if(input.kind==='mongodb'){const authDatabase=input.authDatabase??'admin';databaseName(authDatabase);safe.authDatabase=authDatabase;safe.allowGlobalReadLock=input.allowGlobalReadLock??false}
   if(input.kind==='mysql'||input.kind==='mariadb')safe.allowGlobalReadLock=input.allowGlobalReadLock??false
   if(input.kind==='clickhouse'){
    identifier(input.backupDisk)
    if(!isAbsolute(input.sharedBackupRoot))throw new AppError('INVALID_BACKUP_PATH','Choose an absolute shared ClickHouse backup directory.')
    let path:string;try{path=await realpath(input.sharedBackupRoot);if(!(await stat(path)).isDirectory())throw new Error('Not a directory')}catch{throw new AppError('INVALID_BACKUP_PATH','The shared ClickHouse backup directory must already exist.')}
    let permitted=false
    for(const entry of (process.env.STEELKEEP_CLICKHOUSE_BACKUP_ROOTS??'').split(',').map(v=>v.trim()).filter(Boolean)){
     if(!isAbsolute(entry))continue
     let root:string;try{root=await realpath(entry)}catch{continue}
     const child=relative(root,path);if(root!=='/'&&(child===''||child!=='..'&&!child.startsWith('../')&&!isAbsolute(child)))permitted=true
    }
    if(!permitted)throw new AppError('ENDPOINT_NOT_ALLOWED','Configure an allowlisted shared ClickHouse backup directory.',403)
    safe.backupDisk=input.backupDisk;safe.sharedBackupRoot=path;safe.quiescentSource=input.quiescentSource??false
   }
   secret={password:input.password}
  }else{
   if(!input.endpoint||!input.bucket||!input.accessKey||!input.secretKey)throw new AppError('INVALID_CONNECTION','Endpoint, bucket and credentials are required.')
   let url:URL;try{url=new URL(input.endpoint)}catch{throw new AppError('INVALID_ENDPOINT','Enter a valid S3 endpoint.')}
   allowedHost(url.hostname)
   if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw new AppError('INVALID_ENDPOINT','Use an HTTP(S) origin without credentials or path.')
   if(url.protocol==='http:'&&!['127.0.0.1','localhost','s3'].includes(url.hostname))throw new AppError('TLS_REQUIRED','Remote storage requires HTTPS.')
   if(!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(input.bucket))throw new AppError('INVALID_BUCKET','Enter a valid bucket name.')
   const prefix=input.prefix??'steelkeep';if(!/^[a-zA-Z0-9/_-]*$/.test(prefix)||prefix.includes('..'))throw new AppError('INVALID_PREFIX','Use letters, digits, slash, underscore or hyphen.')
   safe={endpoint:url.origin,region:input.region??'us-east-1',bucket:input.bucket,prefix};secret={accessKey:input.accessKey,secretKey:input.secretKey}
  }
  await this.db.transaction().execute(async trx=>{await trx.insertInto('connections').values({id,name:input.name.trim(),kind:input.kind,config:safe,secret:seal(secret),check_status:'untested',checked_at:null}).execute();await audit(trx,actor,'connection.created',id)});return {id}
 }
 async updateConnection(id:string,input:ConnectionUpdateInput,actor='installation-owner'){
  validId(id);validateConnectionUpdate(input)
  return this.db.transaction().execute(async trx=>{
   const row=await trx.selectFrom('connections').selectAll().where('id','=',id).forUpdate().executeTakeFirst()
   if(!row)throw new AppError('NOT_FOUND','Connection not found.',404)
   if(row.revision!==input.revision)throw new AppError('REVISION_CONFLICT','This connection changed. Reload it before saving.',409)
   const allowed=new Set(['revision','name'])
   if(row.kind==='s3'){allowed.add('accessKey');allowed.add('secretKey')}
   else if(!['sqlite','google_drive','google_drive_storage'].includes(row.kind)){allowed.add('user');allowed.add('password');allowed.add('tls')}
   if(!row.config.restoreTarget&&['mysql','mariadb','mongodb','redis'].includes(row.kind))allowed.add('allowGlobalReadLock')
   if(!row.config.restoreTarget&&row.kind==='clickhouse')allowed.add('quiescentSource')
   if(Object.keys(input).some(key=>!allowed.has(key)))throw new AppError('INAPPLICABLE_FIELD','An edit field does not apply to this connection profile.')
   if(row.kind!=='redis'&&input.user!==undefined&&!/^[a-zA-Z_][a-zA-Z0-9_.@-]{0,79}$/.test(input.user))throw new AppError('INVALID_CONNECTION_UPDATE','Invalid database user.')
   const nextConfig={...row.config};let configChanged=false
   for(const key of ['user','tls','allowGlobalReadLock','quiescentSource'] as const){const previous=key==='allowGlobalReadLock'||key==='quiescentSource'?nextConfig[key]===true:nextConfig[key];if(Object.hasOwn(input,key)&&previous!==input[key]){nextConfig[key]=input[key];configChanged=true}}
   const secretFields=(['password','accessKey','secretKey'] as const).filter(key=>Object.hasOwn(input,key))
   let nextSecret=row.secret,secretChanged=false
   if(secretFields.length){
    const credentials=unseal<Record<string,unknown>>(row.secret)
    for(const key of secretFields)if(credentials[key]!==input[key]){credentials[key]=input[key];secretChanged=true}
    if(secretChanged)nextSecret=seal(credentials)
   }
   if(configChanged||secretChanged){
    const active=await trx.selectFrom('runs').select('id').where('status','in',['queued','running','cancelling']).where(eb=>eb.or([eb('source_id','=',id),eb('storage_id','=',id),eb('target_id','=',id)])).executeTakeFirst()
    const journal=await trx.selectFrom('source_blocks').innerJoin('runs','runs.id','source_blocks.run_id').select('source_blocks.run_id').where('runs.source_id','=',id).executeTakeFirst()
    if(active||journal||!isStorageKind(row.kind)&&await sourceBlocked(trx,row))throw new AppError('CONNECTION_BUSY','Credentials and operation settings cannot change while a job or uncertain source lock uses this connection.',409)
   }
   const changed=await trx.updateTable('connections').set({name:input.name.trim(),revision:row.revision+1,updated_at:sql`now()`,...(configChanged?{config:nextConfig}:{}),...(secretChanged?{secret:nextSecret}:{}),...(configChanged||secretChanged?{check_status:'untested',checked_at:null}:{})}).where('id','=',id).where('revision','=',input.revision).returningAll().executeTakeFirst()
   if(!changed)throw new AppError('REVISION_CONFLICT','This connection changed. Reload it before saving.',409)
   await audit(trx,actor,secretChanged?'connection.credentials.rotated':configChanged?'connection.options.updated':'connection.renamed',id)
   const blocked=!isStorageKind(row.kind)&&(Boolean(await trx.selectFrom('target_blocks').select('run_id').where('resource_key','=',resourceKey(row)).executeTakeFirst())||await sourceBlocked(trx,row))
   return connectionDto(changed,blocked)
  })
 }
 async deleteUnusedConnection(id:string,actor='installation-owner'){
  validId(id)
  return this.db.transaction().execute(async trx=>{
   const row=await trx.selectFrom('connections').select('id').where('id','=',id).forUpdate().executeTakeFirst()
   if(!row)throw new AppError('NOT_FOUND','Connection not found.',404)
   const references=await Promise.all([
    trx.selectFrom('plans').select('id').where(eb=>eb.or([eb('source_id','=',id),eb('storage_id','=',id)])).executeTakeFirst(),
    trx.selectFrom('runs').select('id').where(eb=>eb.or([eb('source_id','=',id),eb('storage_id','=',id),eb('target_id','=',id)])).executeTakeFirst(),
    trx.selectFrom('artifacts').select('id').where(eb=>eb.or([eb('source_id','=',id),eb('storage_id','=',id)])).executeTakeFirst(),
    trx.selectFrom('restore_intents').select('id').where('target_id','=',id).executeTakeFirst(),
    trx.selectFrom('target_blocks').select('run_id').where('target_id','=',id).executeTakeFirst()
   ])
   if(references.some(Boolean)||(await sql`SELECT 1 FROM file_plans WHERE storage_id=${id} LIMIT 1`.execute(trx)).rows.length)throw new AppError('CONNECTION_IN_USE','This connection is referenced by a plan, operation, artifact or recovery history and must be retained.',409)
   await trx.deleteFrom('connections').where('id','=',id).execute();await audit(trx,actor,'connection.unused.deleted',id)
   return {id,deleted:true as const}
  })
 }
 protected async probeConnection(row:ConnectionRow,cancel?:AbortSignal){
  const deadline=AbortSignal.timeout(isStorageKind(row.kind)?10000:30000)
  const signal=cancel?AbortSignal.any([cancel,deadline]):deadline
  signal.throwIfAborted()
  if(row.config.importedArchive)throw new AppError('IMPORTED_SOURCE_OFFLINE','This is an imported archive identity, not a live connection. Add a new connection to capture another backup.')
  if(row.kind==='google_drive_storage'){
   const client=driveClient(this.db,row,signal),folder=await client.metadata(String(row.config.folderId));if(folder.trashed||folder.mimeType!=='application/vnd.google-apps.folder')throw new AppError('INVALID_DRIVE_FOLDER','Storage folder is unavailable.')
  }else if(row.kind==='s3'){
   const client=storageClient(row.config as StorageConfig,unseal<S3Secret>(row.secret));try{await client.send(new HeadBucketCommand({Bucket:(row.config as StorageConfig).bucket}),{abortSignal:signal})}finally{client.destroy()}
  }else{
   if(!isSourceKind(row.kind))throw new AppError('INVALID_SOURCE','Unsupported source.')
   const client=createBackupAdapter(row.kind,{config:row.config,secret:unseal<Record<string,unknown>>(row.secret),signal},this.db)
   try{await client.connect()}finally{await client.close()}
  }
  signal.throwIfAborted()
 }
 async testConnection(id:string){
  const row=await this.connection(id)
  let result:{status:'available'|'failed';error?:string}
  try{await this.probeConnection(row);result={status:'available'}}catch(error){result={status:'failed',error:safeFailure(error).message}}
  const updated=await this.db.updateTable('connections').set({check_status:result.status,checked_at:sql`now()`}).where('id','=',id).where('revision','=',row.revision).returning('id').executeTakeFirst()
  if(!updated)return {status:'stale' as const,error:'The connection changed during this check. Test the current revision again.'}
  return result
 }
 async plans(){return (await this.db.selectFrom('plans').selectAll().orderBy('created_at','desc').execute()).map(row=>({...retainedPlanDto(row),upcoming:row.enabled?upcomingOccurrences(row.cron,row.timezone):[],missed_policy:'skip' as const,overlap_policy:'skip' as const}))}
 async scheduleOccurrences(planId:string){
  validId(planId)
  const plan=await this.db.selectFrom('plans').select('id').where('id','=',planId).executeTakeFirst()
  if(!plan)throw new AppError('NOT_FOUND','Plan not found.',404)
  return this.db.selectFrom('schedule_occurrences').selectAll().where('plan_id','=',planId).orderBy('due_at','desc').limit(30).execute()
 }
 async createPlan(input:PlanInput,actor='installation-owner'){
  if(!input.name.trim())throw new AppError('INVALID_PLAN','Enter a plan name.')
  try{new Intl.DateTimeFormat('en',{timeZone:input.timezone}).format()}catch{throw new AppError('INVALID_TIMEZONE','Choose an IANA timezone.')}
  const id=randomUUID(),cron=input.cron?.trim()||null
  return this.db.transaction().execute(async trx=>{
   const connections=await lockConnections(trx,[input.sourceId,input.storageId]),source=connections.get(input.sourceId.toLowerCase())!,storage=connections.get(input.storageId.toLowerCase())!
   if(!isSourceKind(source.kind)||!isStorageKind(storage.kind)||source.config.restoreTarget||source.config.importedArchive||storage.config.readOnly)throw new AppError('INVALID_PLAN','Choose an active backup source and S3 or Google Drive storage.')
   await assertDriveStorageOutsideSource(this.db,source,storage,AbortSignal.timeout(30000))
   const next=cron?nextOccurrence(cron,input.timezone,await databaseClock(trx)):null
   await trx.insertInto('plans').values({id,name:input.name.trim(),source_id:source.id,storage_id:storage.id,cron,timezone:input.timezone,enabled:true,next_due:next}).execute();await audit(trx,actor,'plan.created',id)
   return {id,nextDue:next}
  })
 }
 async updatePlan(id:string,input:PlanUpdateInput,actor='installation-owner'){
  if(!input.name.trim())throw new AppError('INVALID_PLAN','Enter a plan name.')
  validId(id);try{new Intl.DateTimeFormat('en',{timeZone:input.timezone}).format()}catch{throw new AppError('INVALID_TIMEZONE','Choose an IANA timezone.')}
  const cron=input.cron?.trim()||null
  const row=await this.db.transaction().execute(async trx=>{
   const current=await trx.selectFrom('plans').selectAll().where('id','=',id).forUpdate().executeTakeFirst()
   if(!current)throw new AppError('NOT_FOUND','Plan not found.',404)
   if(current.retention_enabled&&current.timezone!==input.timezone)throw new AppError('RETENTION_POLICY_ENABLED','Disable cleanup before changing the timezone used by its retention periods.',409)
   let next:Date|null=null
   if(input.enabled&&cron){
    // Preserve a due slot when saving a plan without changing its schedule.
    next=current.enabled&&current.cron===cron&&current.timezone===input.timezone&&current.next_due
      ?current.next_due
      :nextOccurrence(cron,input.timezone,await databaseClock(trx))
   }
   const updated=await trx.updateTable('plans').set({name:input.name.trim(),cron,timezone:input.timezone,enabled:input.enabled,next_due:next}).where('id','=',id).returningAll().executeTakeFirstOrThrow()
   await audit(trx,actor,input.enabled?'plan.updated':'plan.paused',id)
   return updated
  })
  return {...retainedPlanDto(row),upcoming:row.enabled?upcomingOccurrences(row.cron,row.timezone):[],missed_policy:'skip' as const,overlap_policy:'skip' as const}
 }
 async runBackup(planId:string,key:string,actor='installation-owner'){
  validId(planId);requestKey(key)
  return this.db.transaction().execute(async trx=>{
   // Request-key lock serializes conflicting retries even when no run exists yet.
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`.execute(trx)
   const existing=await trx.selectFrom('runs').selectAll().where('idempotency_key','=',key).executeTakeFirst()
   if(existing){if(existing.plan_id!==planId||existing.type!=='backup')throw new AppError('IDEMPOTENCY_CONFLICT','This request key belongs to a different operation.',409);return safeRun(existing)}
   const plan=await trx.selectFrom('plans').selectAll().where('id','=',planId).forUpdate().executeTakeFirst()
   if(!plan)throw new AppError('NOT_FOUND','Plan not found.',404)
   const connections=await lockConnections(trx,[plan.source_id,plan.storage_id]),source=connections.get(plan.source_id)!,sourceKey=sourceAdmissionKey(source)
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${sourceKey},1))`.execute(trx)
   if(await sourceBlocked(trx,source))throw new AppError('SOURCE_BLOCKED','An uncertain source lock requires operator reconciliation before another backup.',409)
   const active=await trx.selectFrom('runs').innerJoin('connections','connections.id','runs.source_id').select(['connections.kind','connections.config']).where('runs.status','in',['queued','running','cancelling']).execute()
   if(active.some(row=>sourceAdmissionKey(row)===sourceKey))throw new AppError('SOURCE_BUSY','An operation for this source is already active.',409)
   const id=randomUUID()
   await trx.insertInto('runs').values({id,plan_id:planId,type:'backup',status:'queued',phase:'queued',idempotency_key:key,source_id:plan.source_id,storage_id:plan.storage_id,target_id:null,artifact_id:null,started_at:null,finished_at:null,heartbeat_at:null,error_code:null,error_message:null,validation:null,cancel_requested:false,attempt:0,execution_token:null,review_fingerprint:null}).execute()
   await trx.insertInto('outbox').values({run_id:id,dispatched_at:null}).execute();await trx.insertInto('events').values({run_id:id,phase:'queued',message:'Backup accepted and waiting for a worker.'}).execute();await audit(trx,actor,'backup.queued',id)
   return safeRun(await trx.selectFrom('runs').selectAll().where('id','=',id).executeTakeFirstOrThrow())
  })
 }
 async prepareRestore(artifactId:string,targetId:string,actor='installation-owner'){
  validId(artifactId);validId(targetId)
  return this.db.transaction().execute(async trx=>{
   const artifact=await trx.selectFrom('artifacts').selectAll().where('id','=',artifactId).forUpdate().executeTakeFirst()
   if(!artifact)throw new AppError('NOT_FOUND','Backup not found.',404)
   if(artifact.deletion_state!=='active')throw new AppError('ARTIFACT_DELETION_RESERVED','This backup is reserved for cleanup or has been deleted. It cannot be reviewed for restore.',409)
   await lockConnections(trx,[artifact.source_id,artifact.storage_id,targetId])
   const {inspectRestore}=await import('./restore'),review=await inspectRestore(new Services(trx,this.oauthDb),artifactId,targetId)
   const id=randomUUID()
   const intent=await trx.insertInto('restore_intents').values({id,actor,artifact_id:artifactId,target_id:targetId,review:review as unknown as Record<string,unknown>,fingerprint:review.fingerprint,expires_at:sql<Date>`now()+interval '10 minutes'`,consumed_run_id:null,idempotency_key:null}).returning('expires_at').executeTakeFirstOrThrow()
   await audit(trx,actor,'restore.review.prepared',id)
   return {intentId:id,expiresAt:new Date(intent.expires_at).toISOString(),review}
  })
 }
 async startRestore(intentId:string,key:string,actor='installation-owner'){
  validId(intentId);requestKey(key)
  return this.db.transaction().execute(async trx=>{
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`.execute(trx)
   const intent=await trx.selectFrom('restore_intents').selectAll().where('id','=',intentId).forUpdate().executeTakeFirst()
   if(!intent||intent.actor!==actor)throw new AppError('NOT_FOUND','Restore review not found.',404)
   if(intent.consumed_run_id){if(intent.idempotency_key!==key)throw new AppError('RESTORE_REVIEW_CONSUMED','This review has already been used with another request key.',409);return safeRun(await trx.selectFrom('runs').selectAll().where('id','=',intent.consumed_run_id).executeTakeFirstOrThrow())}
   const clock=await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(trx)
   if(new Date(intent.expires_at)<=clock.rows[0].now)throw new AppError('RESTORE_REVIEW_EXPIRED','Prepare and review this restore again.',409)
   const reused=await trx.selectFrom('runs').select('id').where('idempotency_key','=',key).executeTakeFirst()
   if(reused)throw new AppError('IDEMPOTENCY_CONFLICT','This request key belongs to another operation.',409)
   const artifact=await trx.selectFrom('artifacts').selectAll().where('id','=',intent.artifact_id).forUpdate().executeTakeFirstOrThrow()
   if(artifact.deletion_state!=='active')throw new AppError('ARTIFACT_DELETION_RESERVED','This backup is reserved for cleanup or has been deleted. It cannot start a restore.',409)
   const connections=await lockConnections(trx,[artifact.source_id,artifact.storage_id,intent.target_id]),target=connections.get(intent.target_id)!
   const name=resourceKey(target)
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${name},2))`.execute(trx)
   const blocked=await trx.selectFrom('target_blocks').select('run_id').where('resource_key','=',name).executeTakeFirst()
   if(blocked)throw new AppError('TARGET_BLOCKED','This target is reserved or contains a previous restore. Prepare a new empty target.',409)
   const {inspectRestore}=await import('./restore'),review=await inspectRestore(new Services(trx,this.oauthDb),intent.artifact_id,intent.target_id)
   if(review.fingerprint!==intent.fingerprint)throw new AppError('RESTORE_REVIEW_CHANGED','The artifact or target changed. Prepare and review again.',409)
   // Locks and native preflight may outlive the reviewed deadline.
   const admissionClock=await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(trx)
   if(new Date(intent.expires_at)<=admissionClock.rows[0].now)throw new AppError('RESTORE_REVIEW_EXPIRED','Prepare and review this restore again.',409)
   const id=randomUUID()
   await trx.insertInto('runs').values({id,plan_id:null,type:'restore',status:'queued',phase:'queued',idempotency_key:key,source_id:artifact.source_id,storage_id:artifact.storage_id,target_id:target.id,artifact_id:artifact.id,started_at:null,finished_at:null,heartbeat_at:null,error_code:null,error_message:null,validation:null,cancel_requested:false,attempt:0,execution_token:null,review_fingerprint:intent.fingerprint}).execute()
   await trx.insertInto('target_blocks').values({target_id:target.id,resource_key:name,run_id:id,reason:'Restore reserved; target must not be reused automatically.'}).execute()
   await trx.updateTable('restore_intents').set({consumed_run_id:id,idempotency_key:key}).where('id','=',intentId).execute()
   await trx.insertInto('outbox').values({run_id:id,dispatched_at:null}).execute();await trx.insertInto('events').values({run_id:id,phase:'queued',message:'Reviewed restore accepted. Target reserved for this operation.'}).execute();await audit(trx,actor,'restore.queued',id)
   return safeRun(await trx.selectFrom('runs').selectAll().where('id','=',id).executeTakeFirstOrThrow())
  })
 }
 async jobs(){return (await this.db.selectFrom('runs').selectAll().orderBy('created_at','desc').limit(100).execute()).map(safeRun)}
 async job(id:string){const run=await this.db.selectFrom('runs').selectAll().where('id','=',validId(id)).executeTakeFirst();if(!run)throw new AppError('NOT_FOUND','Job not found.',404);return {...safeRun(run),events:await this.db.selectFrom('events').selectAll().where('run_id','=',id).orderBy('id','asc').limit(500).execute()}}
 protected async probeArtifactObject(artifact:Selectable<Schema['artifacts']>,storage:ConnectionRow){
  return probeArtifactAvailability({head:signal=>storedHead(this.db,storage,artifact.object_key,signal),destroy:()=>{}},{size:artifact.size,sha256:artifact.sha256})
 }
 async checkArtifactAvailability(id:string,actor='installation-owner'){
  validId(id)
  const artifact=await this.db.selectFrom('artifacts').selectAll().where('id','=',id).executeTakeFirst()
  if(!artifact)throw new AppError('NOT_FOUND','Backup not found.',404)
  if(artifact.deletion_state!=='active')throw new AppError('ARTIFACT_DELETION_RESERVED','This backup is reserved for cleanup or has been deleted.',409)
  const storage=await this.connection(artifact.storage_id)
  // Preserve the database timestamp's full precision for concurrent probe ordering.
  const clock=await sql<{started_at:string}>`SELECT clock_timestamp()::text AS started_at`.execute(this.db),startedAt=clock.rows[0].started_at
  const observation=await this.probeArtifactObject(artifact,storage)
  return this.db.transaction().execute(async trx=>{
   const currentArtifact=await trx.selectFrom('artifacts').select('deletion_state').where('id','=',id).forUpdate().executeTakeFirstOrThrow()
   if(currentArtifact.deletion_state!=='active')throw new AppError('ARTIFACT_DELETION_RESERVED','Cleanup reserved this backup during its availability check.',409)
   const connections=await lockConnections(trx,[storage.id]),storageUnchanged=connections.get(storage.id)!.revision===storage.revision
   const updated=storageUnchanged?await trx.updateTable('artifacts').set({availability:observation.availability,checked_at:startedAt}).where('id','=',id).where(eb=>eb.or([eb('checked_at','is',null),eb('checked_at','<=',sql<Date>`${startedAt}::timestamptz`)])).returning(['availability','checked_at']).executeTakeFirst():undefined
   if(updated){await audit(trx,actor,'backup.availability.checked',id);return {id,...observation,checkedAt:updated.checked_at?new Date(updated.checked_at).toISOString():null,stale:false}}
   const current=await trx.selectFrom('artifacts').select(['availability','checked_at']).where('id','=',id).executeTakeFirst()
   if(!current)throw new AppError('NOT_FOUND','Backup not found.',404)
   await audit(trx,actor,'backup.availability.stale',id)
   const availability=availabilityStates.includes(current.availability as Availability)?current.availability as Availability:'unknown' as const
   return {id,availability,checkedAt:current.checked_at?new Date(current.checked_at).toISOString():null,verification:'object-head-only' as const,checks:{objectExists:null,sizeMatches:null,metadataSha256Matches:null},reason:storageUnchanged?'stale_check':'storage_changed',message:storageUnchanged?'A newer check is already recorded. This response shows its stored availability; repeat the check to obtain fresh details.':'The storage connection changed during this check. The stored availability was preserved; check again with current credentials.',stale:true}
  })
 }
 async artifacts(){
  const rows=await this.db.selectFrom('artifacts').select(['id','run_id','source_id','storage_id','object_key','size','sha256','engine','server_version','tool_version','created_at','availability','checked_at','retention_locked','deletion_state','deleted_at','comment','comment_revision','commented_at']).orderBy('created_at','desc').limit(100).execute()
  if(!rows.length)return []
  const restores=await this.db.selectFrom('runs').distinctOn('artifact_id').select(['artifact_id','status','validation','finished_at'])
   .where('type','=','restore').where('artifact_id','in',rows.map(row=>row.id))
   .orderBy('artifact_id').orderBy('created_at','desc').orderBy('id','desc').execute()
  const latest=new Map(restores.map(({artifact_id,...restore})=>[artifact_id,restore]))
  return rows.map(row=>({...row,last_restore:latest.get(row.id)??null}))
 }
 async cancel(id:string,actor='installation-owner'){
  validId(id)
  await this.db.transaction().execute(async trx=>{
   const run=await trx.selectFrom('runs').selectAll().where('id','=',id).forUpdate().executeTakeFirst()
   if(!run)throw new AppError('NOT_FOUND','Job not found.',404)
   if(!['queued','running','cancelling'].includes(run.status))throw new AppError('JOB_FINISHED','This job has already finished.',409)
   if(run.status==='cancelling')return
   const queued=run.status==='queued'
   await trx.updateTable('runs').set({cancel_requested:true,status:queued?'cancelled':'cancelling',...(queued?{phase:'cancelled',finished_at:sql<Date>`clock_timestamp()`}:{})}).where('id','=',id).execute()
   if(queued)await trx.deleteFrom('target_blocks').where('run_id','=',id).execute()
   await trx.insertInto('events').values({run_id:id,phase:queued?'cancelled':'cancelling',message:queued?'Queued operation cancelled before execution.':'Cancellation requested; waiting for confirmed process termination.'}).execute();await audit(trx,actor,'job.cancel.requested',id)
  });return this.job(id)
 }
 async overview(){
  const [jobs,backups,plans,connections,activityRows,summary,storage]=await Promise.all([this.jobs(),this.artifacts(),this.plans(),this.connections(),
   sql<{date:string;backup:number;restore:number;failed:number;statusCounts:Record<'queued'|'running'|'cancelling'|'succeeded'|'failed'|'cancelled'|'interrupted',number>}>`SELECT to_char(d.day,'YYYY-MM-DD') AS date, count(r.id) FILTER(WHERE r.type='backup')::integer AS backup,count(r.id) FILTER(WHERE r.type='restore')::integer AS restore,count(r.id) FILTER(WHERE r.status='failed')::integer AS failed,json_build_object('queued',count(r.id) FILTER(WHERE r.status='queued'),'running',count(r.id) FILTER(WHERE r.status='running'),'cancelling',count(r.id) FILTER(WHERE r.status='cancelling'),'succeeded',count(r.id) FILTER(WHERE r.status='succeeded'),'failed',count(r.id) FILTER(WHERE r.status='failed'),'cancelled',count(r.id) FILTER(WHERE r.status='cancelled'),'interrupted',count(r.id) FILTER(WHERE r.status='interrupted')) AS "statusCounts" FROM generate_series((now() AT TIME ZONE 'UTC')::date-13,(now() AT TIME ZONE 'UTC')::date,interval '1 day') d(day) LEFT JOIN runs r ON (r.created_at AT TIME ZONE 'UTC')::date=d.day::date GROUP BY d.day ORDER BY d.day`.execute(this.db),
   sql<{total:number;succeeded:number;failed:number;cancelled:number;interrupted:number;active:number;statusCounts:Record<'queued'|'running'|'cancelling'|'succeeded'|'failed'|'cancelled'|'interrupted',number>}>`SELECT count(*)::integer AS total,count(*) FILTER(WHERE status='succeeded')::integer AS succeeded,count(*) FILTER(WHERE status='failed')::integer AS failed,count(*) FILTER(WHERE status='cancelled')::integer AS cancelled,count(*) FILTER(WHERE status='interrupted')::integer AS interrupted,count(*) FILTER(WHERE status IN ('queued','running','cancelling'))::integer AS active,json_build_object('queued',count(*) FILTER(WHERE status='queued'),'running',count(*) FILTER(WHERE status='running'),'cancelling',count(*) FILTER(WHERE status='cancelling'),'succeeded',count(*) FILTER(WHERE status='succeeded'),'failed',count(*) FILTER(WHERE status='failed'),'cancelled',count(*) FILTER(WHERE status='cancelled'),'interrupted',count(*) FILTER(WHERE status='interrupted')) AS "statusCounts" FROM runs WHERE created_at>=now()-interval '30 days'`.execute(this.db),
   sql<{bytes:string;count:number}>`SELECT coalesce(sum(size),0)::text AS bytes,count(*)::integer AS count FROM artifacts WHERE deletion_state<>'deleted'`.execute(this.db)])
  const activity=activityRows.rows
  return {jobs,backups,plans,connections,serverTime:new Date().toISOString(),activity,activityWindow:{from:activity[0]?.date??'',to:activity.at(-1)?.date??'',timezone:'UTC' as const},jobSummary:{...summary.rows[0],windowDays:30,scope:'all installation jobs'},storageSummary:{...storage.rows[0],scope:'retained artifact records; pending deletion is unconfirmed'}}
 }
}
