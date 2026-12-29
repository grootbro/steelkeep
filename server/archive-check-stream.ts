import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import {sql,type Kysely} from 'kysely'
import type {Schema} from './db'
import {publishedFile} from './recovery-catalog'
import {driveClient} from './storage'

type Archive={
 id:string;storage:string;fileId:string;size:number;sha256:string;format:'restic-tar'|'disk-image'|null
 manifestSha256:string|null;partCount:number
}
type Part={index:number;id:string;size:number;sha256:string}
type Send=(chunk:Uint8Array)=>Promise<void>
function requireMatch(ok:unknown):asserts ok{
 if(!ok)throw new Error('Archive verification failed.')
}

// The local check runner authorizes the running check and passes its immutable
// file job ID. Neither an object ID nor a folder can be supplied by a caller.
export async function streamArchive(db:Kysely<Schema>,jobId:string,send:Send){
 const job=(await sql<Archive>`
  SELECT j.id,p.storage_id AS storage,j.file_id AS "fileId",j.size::float8 AS size,j.sha256,
    j.format,j.manifest_sha256 AS "manifestSha256",j.part_count AS "partCount"
  FROM file_jobs j JOIN file_plans p ON j.plan_id=p.id WHERE j.id=${jobId} AND ${publishedFile}
 `.execute(db)).rows[0]
 requireMatch(job&&Number.isSafeInteger(job.size)&&job.size>0)
 const storage=await db.selectFrom('connections').selectAll().where('id','=',job.storage)
   .where('kind','=','google_drive_storage').executeTakeFirstOrThrow()
 const folder=storage.config.folderId
 requireMatch(typeof folder==='string'&&folder.length>0)
 const signal=AbortSignal.timeout(60*60*1000),client=driveClient(db,storage,signal)
 const hash=createHash('sha256')
 let total=0

 async function read(id:string,name:string,mime:string,size:number|null,digest:string,tags:Record<string,string>,sink:Send){
  const file=await client.metadata(id)
  const expected=size??Number(file.size)
  requireMatch(Number.isSafeInteger(expected)&&expected>0&&(size!==null||expected<=24*1024**2))
  requireMatch(file.id===id&&!file.trashed&&file.name===name&&file.mimeType===mime&&file.size===String(expected)
   &&file.parents.length===1&&file.parents[0]===folder&&(!file.sha256Checksum||file.sha256Checksum===digest)
   &&Object.entries({...tags,jobId,sha256:digest}).every(([key,value])=>file.appProperties?.[key]===value))
  // Always read all bytes even when Drive supplies a matching SHA-256.
  const content=await client.download(file,expected),check=createHash('sha256')
  let received=0
  try{
   for await(const chunk of content.body){
    signal.throwIfAborted()
    received+=chunk.byteLength
    requireMatch(received<=expected)
    check.update(chunk)
    await sink(chunk)
   }
  }finally{content.close()}
  requireMatch(received===expected&&check.digest('hex')===digest)
 }
 async function emit(chunk:Uint8Array){
  total+=chunk.byteLength
  requireMatch(total<=job.size)
  hash.update(chunk)
  await send(chunk)
 }
 if(!job.partCount){
  await read(job.fileId,'steelkeep-files-'+jobId+'.tar','application/x-tar',job.size,job.sha256,{steelkeepFiles:'1'},emit)
 }else{
  requireMatch(job.manifestSha256&&job.format)
  const {rows}=await sql<Part>`
   SELECT part_index AS "index",file_id AS id,size,sha256 FROM file_parts
   WHERE job_id=${jobId} AND verified_at IS NOT NULL ORDER BY part_index
  `.execute(db)
  requireMatch(rows.length===job.partCount&&rows.every((r,i)=>r.index===i&&r.id!==job.fileId)
    &&rows.reduce((sum,r)=>sum+r.size,0)===job.size)
  const parts=rows.map(r=>({...r,name:'steelkeep-'+jobId+'-'+String(r.index).padStart(6,'0')+'.part'}))
  const chunks:Uint8Array[]=[]
  await read(job.fileId,'steelkeep-'+jobId+'.json','application/json',null,job.manifestSha256,
    {steelkeepManifest:'1'},async chunk=>{chunks.push(chunk)})
  const manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
  requireMatch(isDeepStrictEqual(manifest,{version:1,jobId,format:job.format,size:job.size,sha256:job.sha256,parts}))
  for(const part of parts){
   const mime=part.index===0&&job.format==='restic-tar'?'application/x-tar':'application/octet-stream'
   await read(part.id,part.name,mime,part.size,part.sha256,{steelkeepPart:'1',index:String(part.index)},emit)
  }
 }
 requireMatch(total===job.size&&hash.digest('hex')===job.sha256)
}
