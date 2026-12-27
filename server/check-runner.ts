// Invoked only through the host's local container runtime. Never expose a
// claim, archive, result or Docker endpoint through the public application.
import {sql} from 'kysely'
import {once} from 'node:events'
import {connectDb} from './db'
import {claimCheck,finishCheck} from './restore-checks'
import {openStoredArchive} from './storage'
import {verifiedArchive} from './artifact-downloads'
import {audit} from './agents'
import {z} from 'zod'

const {db}=connectDb()
const [command,key]=process.argv.slice(2)
async function job(id:string){
 const row=await sql<{artifact_id:string}>`SELECT artifact_id FROM restore_checks WHERE id=${id} AND status='running'`.execute(db)
 return db.selectFrom('artifacts').selectAll().where('id','=',row.rows[0].artifact_id).where('engine','=','postgres')
  .where('deletion_state','=','active').where('availability','=','present').executeTakeFirstOrThrow()
}
async function send(chunk:Uint8Array|string){
 if(!process.stdout.write(chunk))await once(process.stdout,'drain')
}
async function stream(id:string){
 const a=await job(id)
 if(!a.manifest?.data||Number(a.size)>256*1024*1024)throw Error()
 const storage=await db.selectFrom('connections').selectAll().where('id','=',a.storage_id).executeTakeFirstOrThrow()
 const signal=AbortSignal.timeout(360000)
 const source=await openStoredArchive(db,storage,a.object_key,signal)
 try{
  if(source.length!==Number(a.size))throw Error()
  const {format,engine,serverVersion,data}=a.manifest
  await send(JSON.stringify({format,engine,serverVersion,data})+'\n')
  for await(const chunk of verifiedArchive(source.body,a,signal))await send(chunk)
  await audit(db,'restore-check-runner','restore_check.download_verified',id)
 }finally{source.close()}
}

try{
 if(command==='claim'){
  const claim=await claimCheck(db)
  if(!claim)console.log('null')
  else{
   const snapshot=await job(claim.id)
   console.log(JSON.stringify({...claim,major:/^(17|18)\./.exec(snapshot.server_version)?.[1]??null,manifest:!!snapshot.manifest?.data}))
  }
 }else{
  const id=z.uuid().parse(key)
  if(command==='stream')await stream(id)
  else if(command==='heartbeat'){
   await sql`UPDATE restore_check_runner SET heartbeat_at=clock_timestamp()
    WHERE EXISTS(SELECT 1 FROM restore_checks WHERE id=${id} AND status='running')`.execute(db)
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
