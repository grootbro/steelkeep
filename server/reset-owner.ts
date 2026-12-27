// Administrative stdin only. No HTTP or MCP handler can call this command.
import {sql,type Kysely} from 'kysely'
import {connectDb,type Schema} from './db'
import {validateOwnerPassword} from './owner-auth'
import {audit} from './agents'

export async function resetOwner(db:Kysely<Schema>,password:string){
 validateOwnerPassword(password)
 const hash=await Bun.password.hash(password,{algorithm:'argon2id',memoryCost:65536,timeCost:2})
 await db.transaction().execute(async trx=>{
  const owner=await trx.selectFrom('owner_account').select(['id','auth_version']).where('singleton','=',true).forUpdate().executeTakeFirstOrThrow()
  await trx.updateTable('owner_account').set({password_hash:hash,auth_version:owner.auth_version+1,updated_at:sql`now()`}).where('id','=',owner.id).execute()
  await trx.updateTable('browser_sessions').set({revoked_at:sql`now()`}).where('revoked_at','is',null)
   .where(eb=>eb.or([eb('owner_id','=',owner.id),eb('issuer_kind','=','installation')])).execute()
  await audit(trx,'local-administrator','owner.password_reset',owner.id)
 })
}

if(import.meta.main){
 if(process.argv.length!==3||process.argv[2]!=='--stdin'||process.stdin.isTTY)throw Error('Use the administrator terminal helper.')
 const {db}=connectDb()
 try{
  const value=await Bun.stdin.text()
  if(/[\r\n\0]/.test(value))throw Error()
  await resetOwner(db,value)
 }catch{console.error('Owner password was not confirmed. Check that the owner exists and use 12–128 characters.');process.exitCode=1}
 finally{await db.destroy()}
}
