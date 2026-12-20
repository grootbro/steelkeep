import {t} from 'elysia'
import {sql,type Kysely} from 'kysely'
import {sourceKinds} from '../shared/connections'
import {dashboardRecoveryPageSize,type DashboardRecoveryPage} from '../shared/dashboard-recovery'
import type {Schema} from './db'

export const dashboardRecoveryQuery=t.Object({offset:t.Optional(t.Numeric({minimum:0,maximum:2147483647,multipleOf:1}))},{additionalProperties:false})
export const dashboardRecoveryResponse=t.Object({offset:t.Integer(),total:t.Integer(),rows:t.Array(t.Object({
 sourceId:t.String(),sourceName:t.String(),sourceKind:t.String(),
 backup:t.Nullable(t.Object({artifactId:t.String(),jobId:t.String(),createdAt:t.String(),availability:t.String(),checkedAt:t.Nullable(t.String())})),
 verifiedRestore:t.Nullable(t.Object({artifactId:t.String(),jobId:t.String(),finishedAt:t.String(),snapshotCreatedAt:t.String()})),
}),{maxItems:dashboardRecoveryPageSize})})

export const verifiedRestore=sql`r.type='restore' AND r.status='succeeded' AND r.finished_at IS NOT NULL
       AND r.validation @> '{"status":"passed","passed":true,"restore":"completed","integrity":"sha256-matched"}'::jsonb`
export const dashboardSources=sql`SELECT id,name,kind FROM connections
     WHERE kind IN (${sql.join([...sourceKinds])})
       AND config->'restoreTarget' IS DISTINCT FROM 'true'::jsonb
       AND config->'importedArchive' IS DISTINCT FROM 'true'::jsonb`

export async function dashboardRecovery(db:Kysely<Schema>,offset:number):Promise<DashboardRecoveryPage>{
 type Row={total:number;sourceId:string|null;sourceName:string;sourceKind:string;backup:DashboardRecoveryPage['rows'][number]['backup'];verifiedRestore:DashboardRecoveryPage['rows'][number]['verifiedRestore']}
 const utc='YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
 // Publication writes the same database timestamp to created_at and checked_at. Only a later probe is shown as a separate check.
 const {rows}=await sql<Row>`
   WITH sources AS (${dashboardSources}), page AS (
     SELECT * FROM sources ORDER BY lower(name),id LIMIT ${dashboardRecoveryPageSize} OFFSET ${offset}
   ), latest AS (
     SELECT DISTINCT ON (a.source_id) a.source_id,a.id,a.run_id,a.created_at,a.availability,
       CASE WHEN a.checked_at>a.created_at THEN a.checked_at END AS checked_at
     FROM artifacts a JOIN page ON page.id=a.source_id
     WHERE a.deletion_state='active'
     ORDER BY a.source_id,a.created_at DESC,a.id DESC
   ), proof AS (
     SELECT DISTINCT ON (a.source_id) a.source_id,a.id AS artifact_id,r.id AS job_id,r.finished_at,a.created_at
     FROM runs r JOIN page ON page.id=r.source_id JOIN artifacts a ON a.id=r.artifact_id AND a.source_id=page.id
     WHERE a.deletion_state='active' AND ${verifiedRestore}
     ORDER BY a.source_id,r.finished_at DESC,r.id DESC
   )
   SELECT counts.total, source.id AS "sourceId", source.name AS "sourceName", source.kind AS "sourceKind",
     CASE WHEN latest.id IS NOT NULL THEN json_build_object('artifactId',latest.id,'jobId',latest.run_id,
       'createdAt',to_char(latest.created_at AT TIME ZONE 'UTC',${utc}),'availability',latest.availability,
       'checkedAt',to_char(latest.checked_at AT TIME ZONE 'UTC',${utc})) END AS backup,
     CASE WHEN proof.job_id IS NOT NULL THEN json_build_object('artifactId',proof.artifact_id,'jobId',proof.job_id,
       'finishedAt',to_char(proof.finished_at AT TIME ZONE 'UTC',${utc}),
       'snapshotCreatedAt',to_char(proof.created_at AT TIME ZONE 'UTC',${utc})) END AS "verifiedRestore"
   FROM (SELECT count(*)::integer AS total FROM sources) counts
   LEFT JOIN page source ON true
   LEFT JOIN latest ON latest.source_id=source.id
   LEFT JOIN proof ON proof.source_id=source.id
   ORDER BY lower(source.name),source.id`.execute(db)
 return {offset,total:rows[0]?.total??0,rows:rows.flatMap(({total:_,...row})=>row.sourceId===null?[]:[{...row,sourceId:row.sourceId}])}
}
