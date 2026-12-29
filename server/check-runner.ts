// Invoked only through the host's local container runtime. Never expose a
// claim, archive, result or Docker endpoint through the public application.
import {sql} from 'kysely'
import {once} from 'node:events'
import {connectDb} from './db'
import {claimCheck,finishCheck} from './restore-checks'
import {openStoredArchive} from './storage'
import {verifiedArchive} from './artifact-downloads'
import {streamArchive} from './archive-check-stream'
import {audit} from './agents'
import {z} from 'zod'

const {db}=connectDb()
const [command,key]=process.argv.slice(2)
async function job(id:string){
 const row=await sql<{artifact_id:string}>`SELECT artifact_id FROM restore_checks WHERE id=${id} AND status='running'`.execute(db)
 return db.selectFrom('artifacts').selectAll().where('id','=',row.rows[0].artifact_id).where('engine','in',['postgres','mysql','mongodb'])
  .where('deletion_state','=','active').where('availability','=','present').executeTakeFirstOrThrow()
}
async function send(chunk:Uint8Array|string){
 if(!process.stdout.write(chunk))await once(process.stdout,'drain')
}
async function stream(id:string){
 const file=await sql<{artifact_id:string}>`SELECT q.artifact_id FROM archive_checks q
  JOIN file_jobs j ON j.id=q.artifact_id AND j.plan_id=q.plan_id
  WHERE q.id=${id} AND q.status='running'`.execute(db)
 if(file.rows.length){
  await streamArchive(db,file.rows[0].artifact_id,send)
  await audit(db,'restore-check-runner','restore_check.download_verified',id)
  return
 }
 const a=await job(id)
 const size=Number(a.size)
 if(!a.manifest?.data||!Number.isSafeInteger(size)||size<1)throw Error()
 const storage=await db.selectFrom('connections').selectAll().where('id','=',a.storage_id).executeTakeFirstOrThrow()
 const signal=AbortSignal.timeout(60*60*1000)
 const source=await openStoredArchive(db,storage,a.object_key,signal,size)
 try{
  if(source.length!==Number(a.size))throw Error()
  const {format,engine,serverVersion,data}=a.manifest
  if(engine!==a.engine||serverVersion!==a.server_version)throw Error()
  const extra=engine==='mongodb'?{objects:a.manifest.objects,database:a.manifest.database}:{}
  const header=JSON.stringify({format,engine,serverVersion,data,...extra})
  if(Buffer.byteLength(header)>=2*1024**2)throw Error()
  await send(header+'\n')
  for await(const chunk of verifiedArchive(source.body,a,signal,size))await send(chunk)
  await audit(db,'restore-check-runner','restore_check.download_verified',id)
 }finally{source.close()}
}

try{
 if(command==='claim'){
  const profiles=z.array(z.string().max(56)).max(4096).parse(JSON.parse(await Bun.stdin.text()))
  const claim=await claimCheck(db,profiles)
  if(!claim)console.log('null')
  else if(claim.workerId)console.log(JSON.stringify(claim))
  else{
   const snapshot=await job(claim.id)
   const version=claim.engine==='postgres'?/^(17|18)(?:\.|$)/:/^(8\.[04])(?:\.|$)/
   console.log(JSON.stringify({...claim,major:version.exec(snapshot.server_version)?.[1]??null,manifest:!!snapshot.manifest?.data}))
  }
 }else{
  const id=z.uuid().parse(key)
  if(command==='stream')await stream(id)
  else if(command==='heartbeat'){
   await sql`UPDATE restore_check_runner SET heartbeat_at=clock_timestamp()
    WHERE EXISTS(SELECT 1 FROM restore_checks WHERE id=${id} AND status='running')
    OR EXISTS(SELECT 1 FROM archive_checks WHERE id=${id} AND status='running')`.execute(db)
  }else if(command==='finish'){
   const result=z.union([z.strictObject({error:z.string().max(64)}),z.strictObject({size:z.int(),sha256:z.string(),tables:z.int(),rows:z.int()})])
    .parse(JSON.parse(await Bun.stdin.text()))
   await finishCheck(db,id,result)
  }else throw Error()
 }
}catch{
 console.error('Restore check runner command failed.')
 process.exitCode=1
}finally{await db.destroy()}
