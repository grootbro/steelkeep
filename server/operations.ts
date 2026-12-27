import {sql,type Kysely} from 'kysely'
import {z} from 'zod'
import {t} from 'elysia'
import type {Schema} from './db'
import {operationKinds,operationStates,type OperationRow,type OperationPage} from '../shared/operations'

export const operationsInput=z.strictObject({
 kind:z.enum(operationKinds).optional(),status:z.enum(operationStates).optional(),
 search:z.string().max(100).optional(),offset:z.number().int().min(0).max(2147483647).optional()
})
export const operationsQuery=t.Object({
 kind:t.Optional(t.UnionEnum(operationKinds)),status:t.Optional(t.UnionEnum(operationStates)),
 search:t.Optional(t.String({maxLength:100})),offset:t.Optional(t.Numeric({minimum:0,maximum:2147483647,multipleOf:1}))
},{additionalProperties:false})

export async function operations(db:Kysely<Schema>,input:z.infer<typeof operationsInput>):Promise<OperationPage>{
 const {kind='all',status='all',offset=0}=input,limit=25
 const search=input.search?.trim()
 const result=await sql<{total:number;item:OperationRow|null}>`
 WITH combined AS (
  SELECT r.id,false AS server,r.type,coalesce(s.name,'Unknown source') AS name,
   coalesce(d.name,'Unknown destination') AS destination,r.status,r.phase,r.created_at AS created,
   r.started_at AS started,r.finished_at AS finished,r.error_code AS error,null::text AS uploaded,null::text AS size
  FROM runs r LEFT JOIN connections s ON s.id=r.source_id
   LEFT JOIN connections d ON d.id=CASE WHEN r.type='restore' THEN r.target_id ELSE r.storage_id END
  UNION ALL
  SELECT j.id,true,CASE WHEN w.version='2-image' OR j.format='disk-image' THEN 'image' ELSE 'folder' END,
   p.name,coalesce(d.name,'Google Drive'),CASE WHEN j.status='uploading' THEN 'running' ELSE j.status END,
   j.status,j.created_at,null::timestamptz,j.finished_at,j.error_code,j.uploaded_bytes::text,j.size::text
  FROM file_jobs j JOIN file_plans p ON p.id=j.plan_id JOIN file_workers w ON w.id=p.worker_id
   LEFT JOIN connections d ON d.id=p.storage_id
 ), filtered AS (
  SELECT * FROM combined WHERE ${kind==='all'?sql`true`:sql`server=${kind==='server'}`}
   AND ${status==='all'?sql`true`:sql`status=${status}`}
   AND ${search?sql`strpos(lower(concat_ws(' ',name,destination,type,id,error)),lower(${search}::text))>0`:sql`true`}
 ), page AS (
  SELECT * FROM filtered ORDER BY (status IN ('queued','running','cancelling')) DESC,created DESC,id DESC,server DESC
   LIMIT ${limit} OFFSET ${offset}
 )
 SELECT totals.total,row_to_json(page) AS item FROM (SELECT count(*)::int AS total FROM filtered) totals
 LEFT JOIN page ON true ORDER BY (page.status IN ('queued','running','cancelling')) DESC,page.created DESC,page.id DESC,page.server DESC
 `.execute(db)
 return {total:result.rows[0].total,rows:result.rows.flatMap(r=>r.item?[r.item]:[]),offset,limit}
}
