import {t} from 'elysia'
import {sql,type Kysely} from 'kysely'
import {z} from 'zod'
import type {Schema} from './db'
import {AppError} from './security'
import {verifiedChecks,verifiedRestore} from './dashboard-recovery'

const kinds=['database','drive','folder','image'] as const
const pageSize=12
const maxOffset=2147483647
export const recoveryCatalogInput=z.strictObject({
 offset:z.number().int().min(0).max(maxOffset).optional(),
 kind:z.enum(kinds).optional(),sourceId:z.uuid().optional(),
 search:z.string().max(100).regex(/^[^\0]*$/).optional(),
 day:z.iso.date().refine(value=>!value.startsWith('0000')).optional()
})
const kind=t.UnionEnum(kinds)
// An omitted filter must include every kind, including file archives.
delete kind.default
export const recoveryCatalogQuery=t.Object({
 offset:t.Optional(t.Numeric({minimum:0,maximum:maxOffset,multipleOf:1})),
 kind:t.Optional(kind),sourceId:t.Optional(t.String({format:'uuid'})),
 search:t.Optional(t.String({maxLength:100})),day:t.Optional(t.String({pattern:'^[0-9]{4}-[0-9]{2}-[0-9]{2}$'}))
},{additionalProperties:false})
const nullable=t.Nullable(t.String())
export const recoveryCatalogResponse=t.Object({
 total:t.Integer(),offset:t.Integer(),rows:t.Array(t.Object({
  kind,id:t.String(),sourceId:t.String(),name:t.String(),storage:t.String(),engine:t.String(),
  createdAt:t.String(),size:t.Integer(),sha256:t.String(),availability:nullable,checkedAt:nullable,
  fileId:nullable,manifestSha256:nullable,partCount:t.Integer(),verifiedRestoreAt:nullable,automatedCheckAt:nullable
 }),{maxItems:pageSize})
})
export type RecoveryCatalog=typeof recoveryCatalogResponse.static

export const publishedFile=sql`j.status='succeeded' AND j.finished_at IS NOT NULL AND j.size>0
   AND j.file_id ~ '^[A-Za-z0-9_-]{10,200}$' AND j.sha256 ~ '^[a-f0-9]{64}$'
   AND ((j.part_count=0 AND j.format IS NULL AND j.manifest_sha256 IS NULL)
    OR (j.part_count>0 AND j.format IS NOT NULL AND j.manifest_sha256 ~ '^[a-f0-9]{64}$'))`

// Use the publication time for both kinds of archive. File jobs have no live
// availability probe. Older single-upload jobs stored a Restic tar without a format.
export async function recoveryCatalog(db:Kysely<Schema>,query:z.infer<typeof recoveryCatalogInput>={}):Promise<RecoveryCatalog>{
 const input=recoveryCatalogInput.safeParse(query)
 if(!input.success)throw new AppError('INVALID_INPUT','Check the recovery filters and UTC date.',422)
 const {offset=0,kind,sourceId,day}=input.data
 const search=input.data.search?.trim()
 const utc='YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
 type Result={total:number;item:RecoveryCatalog['rows'][number]|null}
 const {rows}=await sql<Result>`
 WITH copies AS (
  SELECT CASE WHEN a.engine='google_drive' THEN 'drive' ELSE 'database' END AS kind,
   a.id,a.source_id,s.name,d.name AS storage,a.engine,a.created_at,a.size,a.sha256,a.availability,a.checked_at,
   NULL::text AS file_id,NULL::text AS manifest_sha256,0 AS part_count
  FROM artifacts a JOIN connections s ON s.id=a.source_id JOIN connections d ON d.id=a.storage_id
  WHERE a.deletion_state='active'
  UNION ALL
  SELECT CASE WHEN j.format='disk-image' THEN 'image' ELSE 'folder' END,
   j.id,p.id,p.name,d.name,coalesce(j.format,'restic-tar'),j.finished_at,j.size,j.sha256,NULL,NULL,
   j.file_id,j.manifest_sha256,j.part_count
  FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id JOIN file_workers w ON w.id=p.worker_id
   JOIN connections d ON d.id=p.storage_id
  WHERE ${publishedFile}
 ), filtered AS (
  SELECT * FROM copies WHERE true
   ${kind?sql`AND kind=${kind}`:sql``}
   ${sourceId?sql`AND source_id=${sourceId}::uuid`:sql``}
   ${day?sql`AND created_at >= (${day}::timestamp AT TIME ZONE 'UTC')
    AND created_at < ((${day}::date+1)::timestamp AT TIME ZONE 'UTC')`:sql``}
   ${search?sql`AND strpos(lower(concat_ws(chr(10),name,storage,engine,id,source_id,file_id,sha256,manifest_sha256)),lower(${search}))>0`:sql``}
 )
 SELECT counts.total,row_to_json(page) AS item FROM (SELECT count(*)::int AS total FROM filtered) counts
 LEFT JOIN LATERAL (
  SELECT kind,id,source_id AS "sourceId",name,storage,engine,
   CASE WHEN kind IN ('database','drive') THEN (
    SELECT to_char(max(r.finished_at) AT TIME ZONE 'UTC',${utc}) FROM runs r
    WHERE r.artifact_id=visible.id AND r.source_id=visible.source_id AND ${verifiedRestore}
   ) END AS "verifiedRestoreAt",
   CASE WHEN kind='database' AND engine IN ('postgres','mongodb','mysql') THEN (
    SELECT to_char(max(c.finished_at) AT TIME ZONE 'UTC',${utc}) FROM (${verifiedChecks}) c
    WHERE c.artifact_id=visible.id AND c.source_id=visible.source_id
   ) WHEN kind IN ('folder','image') THEN (
    SELECT to_char(max(c.finished_at) AT TIME ZONE 'UTC',${utc}) FROM archive_checks c
    WHERE c.artifact_id=visible.id AND c.plan_id=visible.source_id AND c.status='succeeded'
      AND c.sha256=visible.sha256 AND c.size=visible.size AND c.rows>0 AND c.tables>0
   ) END AS "automatedCheckAt",
   to_char(created_at AT TIME ZONE 'UTC',${utc}) AS "createdAt",size,sha256,availability,
   to_char(checked_at AT TIME ZONE 'UTC',${utc}) AS "checkedAt",
   file_id AS "fileId",manifest_sha256 AS "manifestSha256",part_count AS "partCount"
  FROM (SELECT * FROM filtered ORDER BY created_at DESC,id DESC,kind LIMIT ${pageSize} OFFSET ${offset}) visible
 ) page ON true ORDER BY page."createdAt" DESC,page.id DESC,page.kind`.execute(db)
 return {total:rows[0].total,offset,rows:rows.flatMap(row=>row.item?[row.item]:[])}
}
