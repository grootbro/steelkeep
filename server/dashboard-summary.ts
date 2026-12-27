import {sql,type Kysely} from 'kysely'
import type {Schema} from './db'
import {publishedFile} from './recovery-catalog'
import {dashboardSources,verifiedRestore} from './dashboard-recovery'

type Counts=Record<'queued'|'running'|'cancelling'|'succeeded'|'failed'|'cancelled'|'interrupted',number>&{skipped?:number}
type Day={date:string;backup:number;restore:number;failed:number;statusCounts:Counts}
type Totals={total:number;succeeded:number;failed:number;interrupted:number;cancelled:number;active:number;statusCounts:Counts}
type Storage={count:number;bytes:string;servers:number;verified:number;sources:number;byVolume:Record<string,string>}
type ServerJob={id:string;planId:string;name:string;kind:'image'|'folder';status:string;created_at:string;finished_at:string|null;errorCode:string|null}

// File jobs have a distinct lifecycle. Preserve skipped slots and treat an upload as running.
const operations=sql`
 SELECT created_at,type,status FROM runs
 UNION ALL
 SELECT created_at,'backup',CASE WHEN status='uploading' THEN 'running' ELSE status END FROM file_jobs`
const counts=sql`jsonb_strip_nulls(jsonb_build_object(
 'queued',count(*) FILTER(WHERE status='queued'),'running',count(*) FILTER(WHERE status='running'),
 'cancelling',count(*) FILTER(WHERE status='cancelling'),'succeeded',count(*) FILTER(WHERE status='succeeded'),
 'failed',count(*) FILTER(WHERE status='failed'),'cancelled',count(*) FILTER(WHERE status='cancelled'),
 'interrupted',count(*) FILTER(WHERE status='interrupted'),'skipped',nullif(count(*) FILTER(WHERE status='skipped'),0)))`

export async function dashboardSummary(db:Kysely<Schema>){
 const [activity,summary,storage,servers]=await Promise.all([
  sql<Day>`WITH operations AS NOT MATERIALIZED (${operations}), daily AS (
    SELECT (created_at AT TIME ZONE 'UTC')::date AS day,
      count(*) FILTER(WHERE type='backup')::int AS backup,count(*) FILTER(WHERE type='restore')::int AS restore,
      count(*) FILTER(WHERE status='failed')::int AS failed,${counts} AS statuses
    FROM operations WHERE created_at>=(((now() AT TIME ZONE 'UTC')::date-29)::timestamp AT TIME ZONE 'UTC') GROUP BY 1
   ) SELECT to_char(days.day,'YYYY-MM-DD') AS date,coalesce(backup,0) AS backup,coalesce(restore,0) AS restore,
    coalesce(failed,0) AS failed,coalesce(statuses,(SELECT ${counts} FROM operations WHERE false)) AS "statusCounts"
   FROM (SELECT (now() AT TIME ZONE 'UTC')::date-i AS day FROM generate_series(0,29) i) days
   LEFT JOIN daily USING(day) ORDER BY days.day`.execute(db),
  sql<Totals>`WITH operations AS NOT MATERIALIZED (${operations})
   SELECT count(*)::int AS total,count(*) FILTER(WHERE status='succeeded')::int AS succeeded,
    count(*) FILTER(WHERE status='failed')::int AS failed,count(*) FILTER(WHERE status='cancelled')::int AS cancelled,
    count(*) FILTER(WHERE status='interrupted')::int AS interrupted,
    count(*) FILTER(WHERE status IN ('queued','running','cancelling'))::int AS active,${counts} AS "statusCounts"
   FROM operations WHERE created_at>=now()-interval '30 days'`.execute(db),
  sql<Storage>`WITH sources AS (${dashboardSources}), copies AS (
    SELECT storage_id,size,false AS server FROM artifacts WHERE deletion_state='active'
    UNION ALL SELECT p.storage_id,j.size,true FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id WHERE ${publishedFile}
   ), volumes AS (
    SELECT storage_id,sum(size) AS bytes,count(*) AS n,count(*) FILTER(WHERE server) AS servers FROM copies GROUP BY storage_id
   ) SELECT coalesce(sum(n),0)::int AS count,coalesce(sum(bytes),0)::text AS bytes,coalesce(sum(servers),0)::int AS servers,
    coalesce(jsonb_object_agg(storage_id,bytes::text),'{}') AS "byVolume",
    (SELECT count(*)::int FROM sources) AS sources,
    (SELECT count(DISTINCT a.source_id)::int FROM artifacts a JOIN sources s ON s.id=a.source_id
      JOIN runs r ON r.artifact_id=a.id AND r.source_id=a.source_id WHERE a.deletion_state='active' AND ${verifiedRestore}) AS verified
   FROM volumes`.execute(db),
  sql<ServerJob>`SELECT j.id,p.id AS "planId",p.name,CASE WHEN w.version='2-image' OR j.format='disk-image' THEN 'image' ELSE 'folder' END AS kind,
    j.status,j.created_at,j.finished_at,j.error_code AS "errorCode" FROM file_jobs j
    JOIN file_plans p ON p.id=j.plan_id JOIN file_workers w ON w.id=p.worker_id ORDER BY j.created_at DESC,j.id DESC LIMIT 100`.execute(db)
 ])
 return {
  serverJobs:servers.rows.map(job=>({...job,created_at:new Date(job.created_at).toISOString(),finished_at:job.finished_at?new Date(job.finished_at).toISOString():null})),
  activity30:activity.rows,activity:activity.rows.slice(-14),activityWindow:{from:activity.rows.at(-14)!.date,to:activity.rows.at(-1)!.date,timezone:'UTC' as const},
  jobSummary:{...summary.rows[0],windowDays:30,scope:'all installation jobs'},
  storageSummary:{...storage.rows[0],scope:'Active snapshots and published server archives. Verified sources count database and Drive sources with a tested retained snapshot.'}
 }
}
