import {randomUUID} from 'node:crypto'
import {sql,type Kysely} from 'kysely'
import {z} from 'zod'
import {audit} from './agents'
import type {Schema} from './db'
import {AppError} from './security'
import type {CheckReport,CheckResult,CheckSettings} from '../shared/restore-checks'

type DB=Kysely<Schema>
type Claim={id:string;artifactId:string;size:string;sha256:string}
const utc='YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
const online=sql`heartbeat_at > clock_timestamp()-interval '3 minutes'`
// Keep the snapshot tied to the plan AND the successful run. Never silently
// substitute another plan's copy or skip a recent, unavailable snapshot.
const latest=sql`
 SELECT a.id,a.created_at,a.availability FROM runs r JOIN artifacts a ON a.run_id=r.id AND a.id=r.artifact_id
 WHERE r.plan_id=p.id AND r.type='backup' AND r.status='succeeded' AND a.engine='postgres'
   AND a.source_id=p.source_id AND a.storage_id=p.storage_id AND a.deletion_state='active'
 ORDER BY a.created_at DESC,a.id DESC LIMIT 1`

export async function listChecks(db:DB):Promise<CheckReport>{
 const {rows}=await sql<CheckReport>`
 WITH jobs AS NOT MATERIALIZED (
   SELECT id,plan_id AS "planId",artifact_id AS "artifactId",status,
    to_char(created_at AT TIME ZONE 'UTC',${utc}) AS "createdAt",
    to_char(started_at AT TIME ZONE 'UTC',${utc}) AS "startedAt",
    to_char(finished_at AT TIME ZONE 'UTC',${utc}) AS "finishedAt",
    error_code AS error,sha256,size::text,tables,rows
   FROM restore_checks
 )
 SELECT coalesce((SELECT ${online} FROM restore_check_runner),false) AS online,
   (SELECT to_char(heartbeat_at AT TIME ZONE 'UTC',${utc}) FROM restore_check_runner) AS "heartbeatAt",
   coalesce((SELECT json_agg(x) FROM (
    SELECT p.id AS "planId",p.name,c.name AS "sourceName",coalesce(s.enabled,false) AS enabled,
     coalesce(s.revision,0) AS revision,coalesce(s.frequency,'weekly') AS frequency,
     coalesce(s.weekday,0) AS weekday,coalesce(s.hour,4) AS hour,
     to_char(s.next_due AT TIME ZONE 'UTC',${utc}) AS "nextDue",a.id AS "artifactId",
     to_char(a.created_at AT TIME ZONE 'UTC',${utc}) AS "artifactAt",
     (SELECT row_to_json(j) FROM jobs j JOIN LATERAL
       (SELECT id FROM restore_checks WHERE plan_id=p.id ORDER BY created_at DESC,id DESC LIMIT 1) last_job
       ON j.id=last_job.id) AS latest
    FROM plans p JOIN connections c ON c.id=p.source_id AND c.kind='postgres'
    LEFT JOIN restore_check_plans s ON s.plan_id=p.id LEFT JOIN LATERAL (${latest}) a ON true
    ORDER BY lower(p.name),p.id
   ) x),'[]'::json) AS plans,
   coalesce((SELECT json_agg(x) FROM (
    SELECT j.* FROM (SELECT id,created_at FROM restore_checks ORDER BY created_at DESC,id DESC LIMIT 50) recent
    JOIN jobs j USING(id) ORDER BY recent.created_at DESC,recent.id DESC
   ) x),'[]'::json) AS history
 `.execute(db)
 return rows[0]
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
function notFound(){return new AppError('CHECK_PLAN_NOT_FOUND','Choose a PostgreSQL backup plan.',404)}
export async function saveCheck(db:DB,actor:string,planId:string,input:CheckSettings){
 if(!z.uuid().safeParse(planId).success)throw notFound()
 if(!z.strictObject({enabled:z.boolean(),revision:z.int().min(0),frequency:z.enum(['daily','weekly']),hour:z.int().min(0).max(23),weekday:z.int().min(0).max(6)}).safeParse(input).success)
  throw new AppError('INVALID_INPUT','Choose a valid UTC restore check schedule.',422)
 return locked(db,async(trx,now)=>{
  const {rows}=await sql<{revision:number}>`
   SELECT coalesce(s.revision,0) AS revision FROM plans p JOIN connections c ON c.id=p.source_id
   LEFT JOIN restore_check_plans s ON s.plan_id=p.id WHERE p.id=${planId} AND c.kind='postgres'`.execute(trx)
  if(!rows.length)throw notFound()
  if(input.revision!==rows[0].revision)throw new AppError('PLAN_CHANGED','Restore check settings changed. Reload and review the current schedule.',409)
  if(input.enabled)await requireOnline(trx)
  await sql`INSERT INTO restore_check_plans(plan_id,revision,enabled,frequency,weekday,hour,next_due)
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
 const payload={title:'steelkeep: PostgreSQL restore check '+status,operation:'restore_check',status,
  runId:null,checkId:job.id,planId:job.plan_id,errorCode:job.error_code,
  text:['Plan: '+job.plan_id,'Check: '+job.id,...(job.error_code?['Reason: '+job.error_code]:[])].join('\n')}
 await sql`INSERT INTO notification_deliveries(id,channel_id,channel_revision,channel_name,kind,event,payload,status,next_attempt_at)
  SELECT gen_random_uuid(),id,revision,name,kind,${event},${JSON.stringify(payload)}::jsonb,'queued',clock_timestamp()
  FROM notification_channels WHERE enabled AND deleted_at IS NULL AND events->>${event}::text='true'`.execute(db)
}

async function enqueue(db:DB,actor:string,planId:string,key:string|null,due:Date|null){
 const {rows}=await sql<{active:boolean;id:string|null;availability:string|null}>`
  SELECT a.id,a.availability,EXISTS(SELECT 1 FROM restore_checks WHERE plan_id=p.id AND status IN ('running','queued')) AS active
  FROM plans p JOIN connections c ON c.id=p.source_id LEFT JOIN LATERAL (${latest}) a ON true
  WHERE p.id=${planId} AND c.kind='postgres'`.execute(db)
 const snapshot=rows[0]
 if(!snapshot)throw notFound()
 if(snapshot.active){
  if(due)return null // An already pending check covers this tick.
  throw new AppError('CHECK_IN_PROGRESS','A restore check is already in progress for this plan.',409)
 }
 // Serialize admission with manual deletion and retention reservations.
 // Never substitute an older copy if the selected one was reserved while waiting.
 const current=snapshot.id?await db.selectFrom('artifacts').select(['availability','deletion_state'])
  .where('id','=',snapshot.id).forUpdate().executeTakeFirst():null
 const error=!snapshot.id?'NO_SNAPSHOT':current?.deletion_state==='active'&&current.availability==='present'?null:'SNAPSHOT_UNAVAILABLE'
 if(error&&key)throw new AppError(error,'The latest PostgreSQL snapshot is not available. Check the backup first.',409)
 const id=randomUUID()
 const inserted=await sql`INSERT INTO restore_checks(id,plan_id,artifact_id,actor,request_key,due_at,status,error_code,finished_at)
  VALUES(${id},${planId},${snapshot.id},${actor},${key},${due},${error?'failed':'queued'},${error},${error?sql`clock_timestamp()`:null})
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
  const existing=(await sql<{id:string;plan_id:string}>`SELECT id,plan_id FROM restore_checks WHERE actor=${actor} AND request_key=${key}`.execute(trx)).rows[0]
  if(existing){
   if(existing.plan_id!==planId.toLowerCase())throw new AppError('IDEMPOTENCY_CONFLICT','That request key already belongs to another plan.',409)
   return {id:existing.id}
  }
  await requireOnline(trx)
  return (await enqueue(trx,actor,planId,key,null))!
 })
}

export async function claimCheck(db:DB):Promise<Claim|null>{
 return locked(db,async(trx,now)=>{
  await sql`INSERT INTO restore_check_runner(heartbeat_at) VALUES(${now})
   ON CONFLICT(singleton) DO UPDATE SET heartbeat_at=excluded.heartbeat_at`.execute(trx)
  const expired=await sql<Terminal>`UPDATE restore_checks SET status='failed',finished_at=clock_timestamp(),error_code='RUNNER_TIMEOUT'
   WHERE status='running' AND started_at<=clock_timestamp()-interval '1 hour' RETURNING id,plan_id,error_code`.execute(trx)
  for(const job of expired.rows)await notify(trx,job)
  // Collapse missed intervals to a single check of the latest retained copy.
  const due=await sql<CheckSettings&{plan_id:string;next_due:Date}>`
   SELECT * FROM restore_check_plans WHERE enabled AND next_due<=${now}
   ORDER BY next_due,plan_id LIMIT 50`.execute(trx)
  for(const plan of due.rows){
   await enqueue(trx,'restore-check-scheduler',plan.plan_id,null,plan.next_due)
   await sql`UPDATE restore_check_plans SET next_due=${nextDue(plan,now)} WHERE plan_id=${plan.plan_id}`.execute(trx)
  }
  if((await sql`SELECT 1 FROM restore_checks WHERE status='running'`.execute(trx)).rows.length)return null
  const first=(await sql<Claim&{plan_id:string;available:boolean}>`
   SELECT j.id,j.plan_id,j.artifact_id AS "artifactId",a.size::text,a.sha256,
    (a.availability='present' AND a.engine='postgres' AND a.deletion_state='active') AS available
   FROM restore_checks j JOIN artifacts a ON a.id=j.artifact_id
   WHERE j.status='queued' ORDER BY j.created_at,j.id LIMIT 1`.execute(trx)).rows[0]
  if(!first)return null
  const {id,plan_id,artifactId,size,sha256}=first
  if(!first.available){
   await sql`UPDATE restore_checks SET status='failed',finished_at=clock_timestamp(),error_code='SNAPSHOT_UNAVAILABLE' WHERE id=${id}`.execute(trx)
   await notify(trx,{id,plan_id,error_code:'SNAPSHOT_UNAVAILABLE'})
   return null
  }
  await sql`UPDATE restore_checks SET status='running',started_at=clock_timestamp() WHERE id=${id}`.execute(trx)
  await audit(trx,'restore-check-runner','restore_check.started',id)
  return {id,artifactId,size,sha256}
 })
}

const runnerErrors=new Set(['DOWNLOAD_FAILED','RESOURCE_LIMIT','RUNNER_TIMEOUT','ARCHIVE_TOO_LARGE','SANDBOX_UNAVAILABLE',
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
  const job=(await sql<{plan_id:string;sha256:string;size:string;expired:boolean}>`
   SELECT j.plan_id,a.sha256,a.size::text,j.started_at<=clock_timestamp()-interval '1 hour' AS expired
   FROM restore_checks j JOIN artifacts a ON a.id=j.artifact_id WHERE j.id=${id} AND j.status='running'`.execute(trx)).rows[0]
  // Terminal checks are immutable. Lost finish replies can be retried without
  // replaying a restore or sending a duplicate notification.
  if(!job)return
  const error=job.expired?'RUNNER_TIMEOUT':failure(result,job)
  const proof=!error&&'sha256' in result?result:null
  await sql`UPDATE restore_checks SET finished_at=clock_timestamp(),status=${error?'failed':'succeeded'},
   error_code=${error},sha256=${proof?.sha256??null},size=${proof?.size??null},
   tables=${proof?.tables??null},rows=${proof?.rows??null} WHERE id=${id}`.execute(trx)
  await notify(trx,{id,plan_id:job.plan_id,error_code:error})
 })
}
