import {expect,spyOn,test} from 'bun:test'
import {createHash,randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {GoogleDriveClient,type DriveFile} from '../server/google-drive/client'
import {streamArchive} from '../server/archive-check-stream'

const target=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||target.hostname!=='127.0.0.1'||target.port!=='5432'||target.pathname!=='/steelkeep_drive_ci'||target.username!=='steelkeep_drive_ci'||target.search||target.hash)throw new Error('Archive streaming tests require the isolated Drive CI database.')
const hash=(data:string)=>createHash('sha256').update(data).digest('hex')

test('server verification reads every encrypted byte, binds the exact Drive manifest and refuses mismatched metadata',async()=>{
 const connection=connectDb()
 try{
  await connection.db.connection().execute(async db=>{
   for(const name of ['connections','file_plans','file_jobs','file_parts']){
    await sql`CREATE TEMP TABLE ${sql.table(name)} (LIKE public.${sql.table(name)} INCLUDING ALL)`.execute(db)
   }
   const storage=randomUUID(),plan=randomUUID(),folder='synthetic-folder'
   await sql`INSERT INTO connections(id,name,kind,config,secret) VALUES(${storage},'Storage','google_drive_storage',${JSON.stringify({folderId:folder})}::jsonb,'fixture')`.execute(db)
   await sql`INSERT INTO file_plans(id,name,worker_id,root,storage_id,timezone) VALUES(${plan},'Files',gen_random_uuid(),'app',${storage},'UTC')`.execute(db)
   const objects=new Map<string,{file:DriveFile;bytes:string}>()
   const metadata=spyOn(GoogleDriveClient.prototype,'metadata').mockImplementation(async id=>objects.get(id)!.file)
   const download=spyOn(GoogleDriveClient.prototype,'download').mockImplementation(async file=>{
    const bytes=Buffer.from(objects.get(file.id)!.bytes)
    return {size:bytes.length,body:(async function*(){yield bytes.subarray(0,1);yield bytes.subarray(1)})(),close(){}}
   })
   try{
    for(const format of [null,'restic-tar','disk-image']){
     const jobId=randomUUID(),fileId=randomUUID()
     function add(id:string,name:string,mimeType:string,bytes:string,tags:Record<string,string>){
      const sha256=hash(bytes)
      objects.set(id,{file:{id,name,mimeType,version:'1',trashed:false,parents:[folder],size:String(bytes.length),
       capabilities:{canDownload:true},appProperties:{...tags,jobId,sha256},sha256Checksum:sha256},bytes})
     }
     const raw='abcdef',sha256=hash(raw)
     const parts:{index:number;id:string;size:number;sha256:string;name:string}[]=[]
     let digest:string|null=null
     if(format){
      for(const [index,payload] of ['abc','def'].entries()){
       const id=randomUUID(),name='steelkeep-'+jobId+'-00000'+index+'.part'
       parts.push({index,id,size:3,sha256:hash(payload),name})
       add(id,name,!index&&format==='restic-tar'?'application/x-tar':'application/octet-stream',payload,{steelkeepPart:'1',index:String(index)})
       await sql`INSERT INTO file_parts(job_id,part_index,file_id,sha256,size,verified_at)
        VALUES(${jobId},${index},${id},${hash(payload)},3,now())`.execute(db)
      }
      const manifest=JSON.stringify({version:1,jobId,format,size:raw.length,sha256,parts})
      digest=hash(manifest)
      add(fileId,'steelkeep-'+jobId+'.json','application/json',manifest,{steelkeepManifest:'1'})
     }else add(fileId,'steelkeep-files-'+jobId+'.tar','application/x-tar',raw,{steelkeepFiles:'1'})
     await sql`INSERT INTO file_jobs(id,plan_id,request_key,status,finished_at,file_id,sha256,size,format,part_count,manifest_sha256)
        VALUES(${jobId},${plan},${jobId},'succeeded',now(),${fileId},${sha256},6,${format},${parts.length},${digest})`.execute(db)
     let output=''
     const stream=()=>streamArchive(db,jobId,async chunk=>{output+=Buffer.from(chunk).toString()})
     await stream()
     expect(output).toBe(raw)
     const last=objects.get(parts.at(-1)?.id??fileId)!
     const original=last.bytes
     last.bytes='x'.repeat(original.length)
     await expect(stream()).rejects.toThrow('Archive verification failed')
     last.bytes=original
     last.file.parents=['wrong']
     await expect(stream()).rejects.toThrow('Archive verification failed')
     last.file.parents=[folder]
     if(format){
      const manifest=objects.get(fileId)!
      const content=manifest.bytes
      manifest.bytes='x'.repeat(content.length)
      await expect(stream()).rejects.toThrow('Archive verification failed')
      manifest.bytes=content
      await sql`UPDATE file_parts SET verified_at=NULL WHERE job_id=${jobId} AND part_index=1`.execute(db)
      await expect(stream()).rejects.toThrow('Archive verification failed')
      await sql`UPDATE file_parts SET verified_at=now() WHERE job_id=${jobId}`.execute(db)
     }
     objects.get(fileId)!.file.trashed=true
     await expect(stream()).rejects.toThrow('Archive verification failed')
    }
   }finally{metadata.mockRestore();download.mockRestore()}
  })
 }finally{await connection.db.destroy()}
})
