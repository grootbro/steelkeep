import {randomUUID} from 'node:crypto'
import {sql,type Kysely} from 'kysely'
import {z} from 'zod'
import {audit} from './agents'
import type {Schema} from './db'
import {AppError} from './security'
import {publishedFile} from './recovery-catalog'
import type {CheckEngine,CheckBlock,CheckReport,CheckResult,CheckSettings} from '../shared/restore-checks'

type DB=Kysely<Schema>
export type RestoreClaim={id:string;planId:string;artifactId:string;engine:CheckEngine;workerId:string|null;size:string;sha256:string;version:string|null}
const utc='YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
const online=sql`heartbeat_at > clock_timestamp()-interval '3 minutes'`
const jobs=sql`SELECT * FROM restore_checks UNION ALL SELECT * FROM archive_checks`
const schedules=sql`SELECT * FROM restore_check_plans UNION ALL SELECT * FROM archive_check_plans`
const archive=(engine:CheckEngine)=>engine==='restic-tar'||engine==='disk-image'
const jobTable=(file:boolean)=>sql.table(file?'archive_checks':'restore_checks')
const scheduleTable=(file:boolean)=>sql.table(file?'archive_check_plans':'restore_check_plans')

// One registry for both schedule admission and the dashboard. Select the latest
// successful publication first, then assess its readiness without falling back.
const registry=sql`
 SELECT p.id,p.name,c.name AS source,c.kind AS engine,NULL::uuid AS worker_id,
   a.id AS artifact_id,a.created_at,a.availability,a.server_version,a.size
 FROM plans p JOIN connections c ON c.id=p.source_id AND c.kind IN ('postgres','mysql','mongodb')
 LEFT JOIN LATERAL (
  SELECT a.id,a.created_at,a.availability,a.server_version,a.size FROM runs r JOIN artifacts a ON a.run_id=r.id AND a.id=r.artifact_id
  WHERE r.plan_id=p.id AND r.type='backup' AND r.status='succeeded' AND a.engine=c.kind
    AND a.source_id=p.source_id AND a.storage_id=p.storage_id AND a.deletion_state='active'
  ORDER BY a.created_at DESC,a.id DESC LIMIT 1
 ) a ON true
 UNION ALL
 SELECT p.id,p.name,w.name,coalesce(f.format,CASE WHEN w.version='2-image' THEN 'disk-image' ELSE 'restic-tar' END),
   w.id,f.id,f.finished_at,f.availability,NULL,f.size
 FROM file_plans p JOIN file_workers w ON w.id=p.worker_id
 LEFT JOIN LATERAL (
  SELECT j.id,j.format,j.finished_at,j.size,CASE WHEN ${publishedFile} THEN 'present' ELSE 'missing' END AS availability
  FROM file_jobs j WHERE j.plan_id=p.id AND j.status='succeeded' ORDER BY j.finished_at DESC NULLS LAST,j.id DESC LIMIT 1
 ) f ON true`

type Target={planId:string;engine:CheckEngine;workerId:string|null;artifactId:string|null;availability:string|null;version:string|null;size:string|null}
function block(t:Target,profiles:string[]):CheckBlock|null{
 if(t.artifactId&&t.availability!=='present')return 'SNAPSHOT_UNAVAILABLE'
 if(Number(t.size)>(archive(t.engine)?1024:256)*1024**2)return 'ARCHIVE_TOO_LARGE'
 if(archive(t.engine)){
  if(!profiles.includes(t.engine))return 'SANDBOX_UNAVAILABLE'
  return profiles.includes('plan:'+t.planId)||t.engine==='restic-tar'&&profiles.includes('worker:'+t.workerId)?null:'ARCHIVE_KEY_REQUIRED'
 }
 if(!t.version)return profiles.some(k=>k.startsWith(t.engine+':'))?null:'SANDBOX_UNAVAILABLE'
 const match=(t.engine==='postgres'?/^(17|18)(?:\.|$)/:t.engine==='mysql'?/^(8\.[04])(?:\.|$)/:/^(8\.0)(?:\.|$)/).exec(t.version)
 if(!match)return 'VERSION_MISMATCH'
 return profiles.includes(t.engine+':'+match[1])?null:'SANDBOX_UNAVAILABLE'
}
async function target(db:DB,planId:string){
 const result=await sql<Target & {profiles:string[]}>`
  SELECT id AS "planId",engine,worker_id AS "workerId",artifact_id AS "artifactId",availability,
   server_version AS version,size::text,coalesce((SELECT profiles FROM restore_check_runner),'{}') AS profiles
  FROM (${registry}) p WHERE id=${planId}`.execute(db)
 if(result.rows.length!==1)throw notFound()
 const row=result.rows[0]
 return {...row,file:archive(row.engine),blocked:block(row,row.profiles)}
}
function reject(code:CheckBlock){
 throw new AppError(code,{
  ARCHIVE_KEY_REQUIRED:'Install the recovery key on the isolated runner.',
  SANDBOX_UNAVAILABLE:'Configure the required restore tools on the isolated runner.',
  VERSION_MISMATCH:'No compatible sandbox for this backup version.',
  ARCHIVE_TOO_LARGE:'This snapshot exceeds the isolated check size limit.',
  SNAPSHOT_UNAVAILABLE:'Check the latest snapshot in storage before retrying.'
 }[code],409)
}

export async function listChecks(db:DB):Promise<CheckReport>{
 type Report=Omit<CheckReport,'plans'>&{profiles:string[];plans:(CheckReport['plans'][number]&Target)[]}
 const {rows}=await sql<Report>`
 WITH jobs AS NOT MATERIALIZED (
   SELECT id,plan_id AS "planId",artifact_id AS "artifactId",status,
    to_char(created_at AT TIME ZONE 'UTC',${utc}) AS "createdAt",
    to_char(started_at AT TIME ZONE 'UTC',${utc}) AS "startedAt",
    to_char(finished_at AT TIME ZONE 'UTC',${utc}) AS "finishedAt",
    error_code AS error,sha256,size::text,tables,rows
   FROM (${jobs}) checks
 )
 SELECT coalesce((SELECT ${online} FROM restore_check_runner),false) AS online,
   coalesce((SELECT profiles FROM restore_check_runner),'{}') AS profiles,
   (SELECT to_char(heartbeat_at AT TIME ZONE 'UTC',${utc}) FROM restore_check_runner) AS "heartbeatAt",
   coalesce((SELECT json_agg(x) FROM (
    SELECT p.id AS "planId",p.name,p.source AS "sourceName",p.engine,p.worker_id AS "workerId",p.size::text,
     p.availability,p.server_version AS version,coalesce(s.enabled,false) AS enabled,
     coalesce(s.revision,0) AS revision,coalesce(s.frequency,'weekly') AS frequency,
     coalesce(s.weekday,0) AS weekday,coalesce(s.hour,4) AS hour,
     to_char(s.next_due AT TIME ZONE 'UTC',${utc}) AS "nextDue",p.artifact_id AS "artifactId",
     to_char(p.created_at AT TIME ZONE 'UTC',${utc}) AS "artifactAt",
     (SELECT row_to_json(j) FROM jobs j JOIN LATERAL
       (SELECT id FROM (${jobs}) q WHERE plan_id=p.id ORDER BY created_at DESC,id DESC LIMIT 1) last_job
       ON j.id=last_job.id) AS latest
    FROM (${registry}) p LEFT JOIN (${schedules}) s ON s.plan_id=p.id
    ORDER BY p.worker_id IS NOT NULL,lower(p.name),p.id
   ) x),'[]'::json) AS plans,
   coalesce((SELECT json_agg(x) FROM (
    SELECT j.* FROM (SELECT id,created_at FROM (${jobs}) q ORDER BY created_at DESC,id DESC LIMIT 50) recent
    JOIN jobs j USING(id) ORDER BY recent.created_at DESC,recent.id DESC
   ) x),'[]'::json) AS history
 `.execute(db)
 const {profiles,plans,...report}=rows[0]
 return {...report,plans:plans.map(item=>{
  const {workerId,availability,version,size,...plan}=item
  return {...plan,blocked:block(item,profiles)}
 })}
}

// Only short metadata transactions take this lock. No downloads or container
// work inside transactions. A claimed job is never re-issued, even on timeout.
async function locked<T>(db:DB,fn:(trx:DB,now:Date)=>Promise<T>){
 return db.transaction().execute(async trx=>{
  await sql`SELECT pg_advisory_xact_lock(4356542,21)`.execute(trx)
  const {rows}=await sql<{now:Date}>`SELECT clock_timestamp() AS now`.execute(trx)
  return fn(trx,rows[0].now)
 })
}
async function requireOnline(db:DB){
 if(!(await sql`SELECT 1 FROM restore_check_runner WHERE ${online}`.execute(db)).rows.length)
  throw new AppError('CHECK_RUNNER_OFFLINE','The isolated restore runner is offline. Start the runner and retry.',409)
}
function nextDue(input:Pick<CheckSettings,'hour'|'frequency'|'weekday'>,now:Date){
 const next=new Date(now)
 next.setUTCHours(input.hour,0,0,0)
 if(input.frequency==='weekly')next.setUTCDate(next.getUTCDate()+(input.weekday-next.getUTCDay()+7)%7)
 if(next<=now)next.setUTCDate(next.getUTCDate()+(input.frequency==='daily'?1:7))
 return next
}
function notFound(){return new AppError('CHECK_PLAN_NOT_FOUND','Choose a supported database or server backup plan.',404)}
export async function saveCheck(db:DB,actor:string,planId:string,input:CheckSettings){
 if(!z.uuid().safeParse(planId).success)throw notFound()
 if(!z.strictObject({enabled:z.boolean(),revision:z.int().min(0),frequency:z.enum(['daily','weekly']),hour:z.int().min(0).max(23),weekday:z.int().min(0).max(6)}).safeParse(input).success)
  throw new AppError('INVALID_INPUT','Choose a valid UTC restore check schedule.',422)
 return locked(db,async(trx,now)=>{
  const t=await target(trx,planId)
  const table=scheduleTable(t.file)
  const {rows}=await sql<{revision:number}>`SELECT coalesce((SELECT revision FROM ${table} WHERE plan_id=${planId}),0) AS revision`.execute(trx)
  if(input.revision!==rows[0].revision)throw new AppError('PLAN_CHANGED','Restore check settings changed. Reload and review the current schedule.',409)
  if(input.enabled){await requireOnline(trx);if(t.blocked)reject(t.blocked)}
  await sql`INSERT INTO ${table}(plan_id,revision,enabled,frequency,weekday,hour,next_due)
   VALUES (${planId},${input.revision+1},${input.enabled},${input.frequency},${input.weekday},${input.hour},${input.enabled?nextDue(input,now):null})
   ON CONFLICT(plan_id) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,
    frequency=excluded.frequency,weekday=excluded.weekday,hour=excluded.hour,next_due=excluded.next_due`.execute(trx)
  await audit(trx,actor,input.enabled?'restore_check.scheduled':'restore_check.paused',planId)
  return {ok:true as const}
 })
}

type Terminal={id:string;plan_id:string;error_code:string|null}
async function notify(db:DB,job:Terminal){
 const event=job.error_code?'failure':'success',status=job.error_code?'failed':'succeeded'
 await audit(db,'restore-check-runner','restore_check.'+status,job.id)
 // No archive names, SQL, stderr or other runner-provided text enters notifications.
 const payload={title:'steelkeep: Restore check '+status,operation:'restore_check',status,
  runId:null,checkId:job.id,planId:job.plan_id,errorCode:job.error_code,
  text:['Plan: '+job.plan_id,'Check: '+job.id,...(job.error_code?['Reason: '+job.error_code]:[])].join('\n')}
 await sql`INSERT INTO notification_deliveries(id,channel_id,channel_revision,channel_name,kind,event,payload,status,next_attempt_at)
  SELECT gen_random_uuid(),id,revision,name,kind,${event},${JSON.stringify(payload)}::jsonb,'queued',clock_timestamp()
  FROM notification_channels WHERE enabled AND deleted_at IS NULL AND events->>${event}::text='true'`.execute(db)
}

async function enqueue(db:DB,actor:string,planId:string,key:string|null,due:Date|null){
 const snapshot=await target(db,planId)
 const table=jobTable(snapshot.file)
 if((await sql`SELECT 1 FROM ${table} WHERE plan_id=${planId} AND status IN ('running','queued')`.execute(db)).rows.length){
  if(due)return null // An already pending check covers this tick.
  throw new AppError('CHECK_IN_PROGRESS','A restore check is already in progress for this plan.',409)
 }
 // Serialize admission with manual deletion and retention reservations.
 // Never substitute an older copy if the selected one was reserved while waiting.
 let error:CheckBlock|'NO_SNAPSHOT'|null=snapshot.artifactId?snapshot.blocked:'NO_SNAPSHOT'
 if(snapshot.artifactId&&!snapshot.file){
  const current=await db.selectFrom('artifacts').select(['availability','deletion_state'])
   .where('id','=',snapshot.artifactId).forUpdate().executeTakeFirst()
  if(current?.deletion_state!=='active'||current.availability!=='present')error='SNAPSHOT_UNAVAILABLE'
 }
 if(error&&key){
  if(error==='NO_SNAPSHOT')throw new AppError(error,'No retained snapshot was found. Run a backup first.',409)
  reject(error)
 }
 const id=randomUUID()
 const inserted=await sql`INSERT INTO ${table}(id,plan_id,artifact_id,actor,request_key,due_at,status,error_code,finished_at)
  VALUES(${id},${planId},${snapshot.artifactId},${actor},${key},${due},${error?'failed':'queued'},${error},${error?sql`clock_timestamp()`:null})
  ON CONFLICT(plan_id,due_at) DO NOTHING RETURNING id`.execute(db)
 // Clock rollback must not re-run a completed slot or poison future heartbeats.
 if(!inserted.rows.length)return null
 await audit(db,actor,'restore_check.requested',id)
 if(error)await notify(db,{id,plan_id:planId,error_code:error})
 return {id}
}
export async function requestCheck(db:DB,actor:string,planId:string,key:string){
 if(!z.uuid().safeParse(planId).success)throw notFound()
 if(!z.uuid().safeParse(key).success)throw new AppError('INVALID_REQUEST_KEY','Use a UUID for the request key.',422)
 return locked(db,async trx=>{
  const existing=(await sql<{id:string;plan_id:string}>`SELECT id,plan_id FROM (${jobs}) q WHERE actor=${actor} AND request_key=${key}`.execute(trx)).rows[0]
  if(existing){
   if(existing.plan_id!==planId.toLowerCase())throw new AppError('IDEMPOTENCY_CONFLICT','That request key already belongs to another plan.',409)
   return {id:existing.id}
  }
  await requireOnline(trx)
  return (await enqueue(trx,actor,planId,key,null))!
 })
}

const claims=sql`
 SELECT j.id,j.created_at,j.plan_id AS "planId",j.artifact_id AS "artifactId",a.size::text,a.sha256,a.engine,
        NULL::uuid AS "workerId",a.server_version AS version,
        (a.availability='present' AND a.engine IN ('postgres','mysql','mongodb') AND a.deletion_state='active') AS available
 FROM restore_checks j JOIN artifacts a ON a.id=j.artifact_id WHERE j.status='queued'
 UNION ALL
 SELECT q.id,q.created_at,q.plan_id,q.artifact_id,j.size::text,j.sha256,coalesce(j.format,'restic-tar'),
        p.worker_id,NULL,(${publishedFile})
 FROM archive_checks q JOIN file_jobs j ON j.id=q.artifact_id AND j.plan_id=q.plan_id
 JOIN file_plans p ON p.id=j.plan_id WHERE q.status='queued'`

export async function claimCheck(db:DB,profiles:string[]=['postgres:17','postgres:18']):Promise<RestoreClaim|null>{
 return locked(db,async(trx,now)=>{
  await sql`INSERT INTO restore_check_runner(heartbeat_at,profiles) VALUES(${now},${profiles}::text[])
   ON CONFLICT(singleton) DO UPDATE SET heartbeat_at=excluded.heartbeat_at,profiles=excluded.profiles`.execute(trx)
  for(const table of [jobTable(false),jobTable(true)]){
   const expired=await sql<Terminal>`UPDATE ${table} SET status='failed',finished_at=clock_timestamp(),error_code='RUNNER_TIMEOUT'
    WHERE status='running' AND started_at<=clock_timestamp()-interval '1 hour' RETURNING id,plan_id,error_code`.execute(trx)
   for(const job of expired.rows)await notify(trx,job)
  }
  // Both queues share a single sandbox. Collapse missed slots to one latest restore.
  const due=await sql<CheckSettings&{plan_id:string;next_due:Date;file:boolean}>`
   SELECT * FROM (SELECT *,false AS file FROM restore_check_plans UNION ALL SELECT *,true AS file FROM archive_check_plans) q
   WHERE enabled AND next_due<=${now} ORDER BY next_due,plan_id LIMIT 50`.execute(trx)
  for(const plan of due.rows){
   await enqueue(trx,'restore-check-scheduler',plan.plan_id,null,plan.next_due)
   await sql`UPDATE ${scheduleTable(plan.file)} SET next_due=${nextDue(plan,now)} WHERE plan_id=${plan.plan_id}`.execute(trx)
  }
  if((await sql`SELECT 1 FROM (${jobs}) q WHERE status='running'`.execute(trx)).rows.length)return null
  const first=(await sql<RestoreClaim&{available:boolean}>`
   SELECT * FROM (${claims}) q ORDER BY created_at,id LIMIT 1`.execute(trx)).rows[0]
  if(!first)return null
  const {id,planId,artifactId,size,sha256,engine,version,workerId}=first
  const table=jobTable(archive(engine))
  const blocked=block({...first,availability:first.available?'present':'missing'},profiles)
  if(blocked){
   await sql`UPDATE ${table} SET status='failed',finished_at=clock_timestamp(),error_code=${blocked} WHERE id=${id}`.execute(trx)
   await notify(trx,{id,plan_id:planId,error_code:blocked})
   return null
  }
  await sql`UPDATE ${table} SET status='running',started_at=clock_timestamp() WHERE id=${id}`.execute(trx)
  await audit(trx,'restore-check-runner','restore_check.started',id)
  return {id,planId,artifactId,size,sha256,engine,version,workerId}
 })
}

const runnerErrors=new Set(['ARCHIVE_KEY_REQUIRED','DOWNLOAD_FAILED','RESOURCE_LIMIT','RUNNER_TIMEOUT','ARCHIVE_TOO_LARGE','SANDBOX_UNAVAILABLE',
 'INVALID_ARCHIVE','CHECKSUM_MISMATCH','SIZE_MISMATCH','VERSION_MISMATCH','MANIFEST_MISMATCH','RESTORE_FAILED',
 'NO_DATA','VALIDATION_FAILED','SANDBOX_FAILED','SANDBOX_TIMEOUT','SANDBOX_CLEANUP_FAILED'])
function failure(result:CheckResult,snapshot:{sha256:string;size:string}){
 if('error' in result)return runnerErrors.has(result.error)?result.error:'SANDBOX_FAILED'
 if(!/^[a-f0-9]{64}$/.test(result.sha256)||result.sha256!==snapshot.sha256)return 'CHECKSUM_MISMATCH'
 if(!Number.isSafeInteger(result.size)||result.size<1||String(result.size)!==snapshot.size)return 'SIZE_MISMATCH'
 if(!Number.isSafeInteger(result.rows)||!Number.isSafeInteger(result.tables)||result.rows<1||result.tables<1||result.tables>500)return 'VALIDATION_FAILED'
 return null
}
export async function finishCheck(db:DB,id:string,result:CheckResult){
 return locked(db,async trx=>{
  const job=(await sql<{plan_id:string;sha256:string;size:string;file:boolean;expired:boolean}>`
   SELECT j.plan_id,a.sha256,a.size::text,false AS file,j.started_at<=clock_timestamp()-interval '1 hour' AS expired
   FROM restore_checks j JOIN artifacts a ON a.id=j.artifact_id WHERE j.id=${id} AND j.status='running'
   UNION ALL
   SELECT j.plan_id,a.sha256,a.size::text,true,j.started_at<=clock_timestamp()-interval '1 hour'
   FROM archive_checks j JOIN file_jobs a ON a.id=j.artifact_id AND a.plan_id=j.plan_id WHERE j.id=${id} AND j.status='running'`.execute(trx)).rows[0]
  // Terminal checks are immutable. Lost finish replies can be retried without
  // replaying a restore or sending a duplicate notification.
  if(!job)return
  const error=job.expired?'RUNNER_TIMEOUT':failure(result,job)
  const proof=!error&&'sha256' in result?result:null
  await sql`UPDATE ${jobTable(job.file)} SET finished_at=clock_timestamp(),status=${error?'failed':'succeeded'},
   error_code=${error},sha256=${proof?.sha256??null},size=${proof?.size??null},
   tables=${proof?.tables??null},rows=${proof?.rows??null} WHERE id=${id}`.execute(trx)
  await notify(trx,{id,plan_id:job.plan_id,error_code:error})
 })
}
