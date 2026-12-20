import {t} from 'elysia'
import {sql,type Kysely} from 'kysely'
import type {Schema} from './db'

const nullable=t.Nullable(t.String())
export const scheduleHealthResponse=t.Object({
 offset:t.Integer(),total:t.Integer(),attention:t.Integer(),pending:t.Integer(),running:t.Integer(),
 rows:t.Array(t.Object({
  planId:t.String(),name:t.String(),sourceId:nullable,timezone:t.String(),nextDue:nullable,
  dueAt:nullable,jobId:nullable,status:t.String(),errorCode:nullable,problem:nullable,
  copyAt:nullable,copyJobId:nullable,manual:t.Boolean(),availability:nullable
 }),{maxItems:10})
})
export type ScheduleHealth=typeof scheduleHealthResponse.static

// Slot history and retained copies are independent. A manual success must never
// change the outcome of an automatic run. Keep counts and rows on one DB snapshot.
export async function scheduleHealth(db:Kysely<Schema>,offset=0):Promise<ScheduleHealth>{
 type Row=ScheduleHealth['rows'][number]
 type Result=Omit<ScheduleHealth,'offset'|'rows'>&{item:Row|null}
 const result=await sql<Result>`
 WITH scheduled AS (
  SELECT p.id,p.name,p.timezone,p.next_due,p.source_id,o.due_at,r.id AS job_id,
   CASE WHEN o.outcome='queued' THEN coalesce(r.status,'unknown')
    ELSE coalesce(o.outcome,'waiting') END AS status,r.error_code,
   c.created_at AS copy_at,c.run_id AS copy_job_id,c.availability,
   c.run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM schedule_occurrences s WHERE s.plan_id=p.id AND s.run_id=c.run_id
   ) AS manual,
   NULL::text AS worker_issue,
   EXISTS(SELECT 1 FROM artifacts a WHERE a.id=r.artifact_id AND a.run_id=r.id
    AND a.source_id=p.source_id AND a.storage_id=p.storage_id AND a.deletion_state='active' AND a.availability='present') AS slot_copy
  FROM plans p
  LEFT JOIN LATERAL (
   SELECT due_at,outcome,run_id FROM schedule_occurrences WHERE plan_id=p.id ORDER BY due_at DESC LIMIT 1
  ) o ON true
  LEFT JOIN runs r ON r.id=o.run_id AND r.plan_id=p.id AND r.type='backup'
  LEFT JOIN LATERAL (
   SELECT a.created_at,a.run_id,a.availability FROM runs b JOIN artifacts a ON a.run_id=b.id AND a.id=b.artifact_id
   WHERE b.plan_id=p.id AND b.type='backup' AND b.status='succeeded' AND a.deletion_state='active'
    AND a.source_id=p.source_id AND a.storage_id=p.storage_id
   ORDER BY a.created_at DESC,a.id DESC LIMIT 1
  ) c ON true
  WHERE p.enabled AND p.cron IS NOT NULL
  UNION ALL
  SELECT p.id,p.name,p.timezone,p.next_due,NULL,j.due_at,j.id,coalesce(j.status,'waiting'),j.error_code,
   c.finished_at,c.id,NULL,c.id IS NOT NULL AND c.due_at IS NULL,
   CASE WHEN w.revoked_at IS NOT NULL OR w.heartbeat_at IS NULL OR w.heartbeat_at<=statement_timestamp()-interval '60 seconds' THEN 'worker_offline'
    WHEN NOT p.root=ANY(w.roots) THEN 'folder_unavailable'
    WHEN j.status IN ('queued','running','uploading') AND j.expires_at<=statement_timestamp() THEN 'lease_expired' END,
   j.file_id IS NOT NULL AND j.finished_at IS NOT NULL AND j.size>0 AND j.sha256 ~ '^[a-f0-9]{64}$'
    AND (j.part_count=0 OR j.manifest_sha256 ~ '^[a-f0-9]{64}$')
  FROM file_plans p JOIN file_workers w ON w.id=p.worker_id
  LEFT JOIN LATERAL (
   SELECT * FROM file_jobs WHERE plan_id=p.id AND due_at IS NOT NULL ORDER BY due_at DESC LIMIT 1
  ) j ON true
  LEFT JOIN LATERAL (
   SELECT id,due_at,finished_at FROM file_jobs WHERE plan_id=p.id AND status='succeeded'
    AND file_id IS NOT NULL AND finished_at IS NOT NULL AND size>0 AND sha256 ~ '^[a-f0-9]{64}$'
    AND (part_count=0 OR manifest_sha256 ~ '^[a-f0-9]{64}$')
   ORDER BY finished_at DESC,id DESC LIMIT 1
  ) c ON true
  WHERE p.enabled AND p.cron IS NOT NULL
 ), health AS (
  SELECT *,CASE
   WHEN next_due IS NULL THEN 'missing_due_time'
   WHEN next_due<statement_timestamp()-interval '60 seconds' THEN 'overdue'
   WHEN worker_issue IS NOT NULL THEN worker_issue
   WHEN status NOT IN ('waiting','queued','running','uploading','cancelling','succeeded') THEN status
   WHEN availability IS NOT NULL AND availability<>'present' THEN 'copy_'||availability
   WHEN status='succeeded' AND slot_copy IS NOT TRUE THEN 'scheduled_copy_unavailable'
  END AS problem
  FROM scheduled
 )
 SELECT counts.*,row_to_json(page) AS item FROM (
  SELECT count(*)::int AS total,count(problem)::int AS attention,
   count(*) FILTER (WHERE problem IS NULL AND status='waiting')::int AS pending,
   count(*) FILTER (WHERE problem IS NULL AND status IN ('queued','running','uploading','cancelling'))::int AS running
  FROM health
 ) counts LEFT JOIN LATERAL (
  SELECT id AS "planId",name,timezone,source_id AS "sourceId",next_due AS "nextDue",due_at AS "dueAt",
   job_id AS "jobId",status,error_code AS "errorCode",problem,copy_at AS "copyAt",copy_job_id AS "copyJobId",availability,manual
  FROM health ORDER BY problem IS NULL,next_due NULLS FIRST,name,id,source_id NULLS FIRST
  LIMIT 10 OFFSET ${offset}
 ) page ON true`.execute(db)
 const {total,attention,pending,running}=result.rows[0]
 return {offset,total,attention,pending,running,rows:result.rows.flatMap(row=>row.item?[row.item]:[])}
}
