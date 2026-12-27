import {test,expect} from 'bun:test'
import {sql} from 'kysely'
import {config} from '../server/config'
import {connectDb} from '../server/db'
import {resetOwner} from '../server/reset-owner'
import {randomUUID} from 'node:crypto'

const url=new URL(config.databaseUrl())
if(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE!=='synthetic-ci'||url.hostname!=='127.0.0.1'||url.port!=='5432'||url.pathname!=='/steelkeep_drive_ci'||url.username!=='steelkeep_drive_ci'||url.search||url.hash)throw Error('Use the isolated owner fixture.')
test('administrator reset rotates the password, revokes owner sessions and audits only the owner ID',async()=>{
 const {db}=connectDb()
 try{
  await db.connection().execute(async conn=>{
   await sql`CREATE TEMP TABLE owner_account (LIKE public.owner_account INCLUDING ALL)`.execute(conn)
   await sql`CREATE TEMP TABLE browser_sessions(owner_id uuid,issuer_kind text,revoked_at timestamptz)`.execute(conn)
   await sql`CREATE TEMP TABLE audit_events(actor text,action text,subject_id uuid)`.execute(conn)
   const id=randomUUID(),password=randomUUID()
   await sql`INSERT INTO owner_account(id,name,email,password_hash) VALUES(${id},'Operator','owner@example.test','fixture')`.execute(conn)
   await sql`INSERT INTO browser_sessions(owner_id,issuer_kind) VALUES(${id},'owner'),(null,'installation'),(null,'agent')`.execute(conn)
   await expect(resetOwner(conn,'short')).rejects.toThrow()
   await resetOwner(conn,password)
   const owner=await conn.selectFrom('owner_account').selectAll().executeTakeFirstOrThrow()
   expect(owner.auth_version).toBe(2)
   expect(await Bun.password.verify(password,owner.password_hash)).toBe(true)
   expect((await conn.selectFrom('browser_sessions').select('issuer_kind').where('revoked_at','is',null).execute())).toEqual([{issuer_kind:'agent'}])
   expect(await conn.selectFrom('audit_events').select('subject_id').execute()).toEqual([{subject_id:id}])
  })
 }finally{await db.destroy()}
})
