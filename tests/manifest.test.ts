import {test,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSession,digest,manifestComparison} from '../server/engines/database'
import {SQLiteAdapter} from '../server/engines/sqlite'
import type {Manifest} from '../server/engines/types'

const manifest:Manifest={format:1,engine:'postgres',database:'source',serverVersion:'17.11',objects:{schemas:'schema-hash',columns:'columns-hash'},data:{entries:{rows:'1000',hash_a:'12',hash_b:'34'}},sequences:{entries_id_seq:{last_value:'1000',is_called:true}}}

test('manifest comparison survives JSONB object-key ordering without losing mismatches',()=>{
  const stored={...manifest,objects:{columns:'columns-hash',schemas:'schema-hash'},data:{entries:{hash_b:'34',hash_a:'12',rows:'1000'}},sequences:{entries_id_seq:{is_called:true,last_value:'1000'}}}
  expect(manifestComparison(stored,manifest).checks).toEqual({schema:true,data:true,sequences:true})
  const nullMaps={...manifest,objects:Object.assign(Object.create(null),manifest.objects),data:Object.assign(Object.create(null),manifest.data)}
  expect(manifestComparison(stored,nullMaps).passed).toBe(true)
  expect(manifestComparison(nullMaps,stored).passed).toBe(true)
  expect(manifestComparison(stored,{...manifest,objects:{...manifest.objects,columns:'different'}}).checks.schema).toBe(false)
  expect(manifestComparison(stored,{...manifest,data:{entries:{rows:'999',hash_a:'12',hash_b:'34'}}}).checks.data).toBe(false)
  expect(manifestComparison(stored,{...manifest,sequences:{entries_id_seq:{last_value:'1001',is_called:true}}}).checks.sequences).toBe(false)
  expect(manifestComparison({...manifest,objects:{columns:['a','b']}},{...manifest,objects:{columns:['b','a']}}).checks.schema).toBe(false)
})

test('PostgreSQL sequence recheck preserves the manifest format and does not query table data',async()=>{
  const queries:string[]=[]
  class Fixture extends DatabaseSession {
    sequenceState(){return this.pgSequences()}
    async query(query:string){
      queries.push(query)
      if(query.startsWith('SELECT current_database'))return [{name:'fixture',version:'17.11'}]
      if(query.includes('FROM pg_sequence s'))return [{schema:'public',name:'entry_seq',seqstart:'1',seqincrement:'1',seqmax:'9223372036854775807',seqmin:'1',seqcache:'1',seqcycle:false}]
      if(query.startsWith('SELECT last_value'))return [{last_value:'12',is_called:true}]
      return []
    }
  }
  const session=new Fixture('postgres',{host:'fixture',port:5432,database:'fixture',user:'fixture',tls:false,restoreTarget:false},{password:'fixture'})
  const captured=await session.manifest()
  queries.length=0
  expect(await session.sequenceState()).toEqual(captured.sequences)
  expect(captured.sequences['"public"."entry_seq"']).toMatchObject({last_value:'12',is_called:true})
  expect(queries).toHaveLength(2)
})

test('SQLite includes ordinary tables with legacy-omitted names and validates old archives using their complete contents',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'steelkeep-sqlite-manifest-')),file=join(dir,'fixture.sqlite')
  const original=process.env.STEELKEEP_SQLITE_SOURCE_ROOTS
  const db=new Database(file)
  const adapter=new SQLiteAdapter({config:{path:file},secret:{},signal:new AbortController().signal})
  process.env.STEELKEEP_SQLITE_SOURCE_ROOTS=dir
  try{
    db.exec('CREATE TABLE regular(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO regular DEFAULT VALUES; CREATE TABLE sqliteXreal(value); INSERT INTO sqliteXreal VALUES (7); CREATE TABLE "__proto__"(value); INSERT INTO "__proto__" VALUES (8)')
    const oldSchema=db.query("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name IN ('regular','__proto__') ORDER BY type,name").all()
    await adapter.connect()
    const captured=await adapter.manifest()
    expect(Object.keys(captured.data).sort()).toEqual(['__proto__','regular','sqliteXreal'])
    expect(captured.data.sqliteXreal).toMatchObject({rows:'1'})
    expect(captured.data['__proto__']).toMatchObject({rows:'1'})
    expect(await adapter['inspectArchivedManifest'](file,captured)).toBeUndefined()
    const old={...captured,objects:{...captured.objects,schema:digest(oldSchema)},data:{regular:captured.data.regular}}
    const archiveManifest=await adapter['inspectArchivedManifest'](file,old)
    expect(archiveManifest).toEqual(captured)
    await expect(adapter['inspectArchivedManifest'](file,{...old,data:{regular:{rows:'2'}}})).rejects.toMatchObject({code:'INVALID_ARCHIVE'})
    adapter['verifiedLegacy']=archiveManifest
    expect(adapter.compare(old,captured).passed).toBe(true)
    expect(adapter.compare(old,{...captured,data:{...captured.data,sqliteXreal:{rows:'2'}}}).checks.data).toBe(false)
  }finally{
    if(original===undefined)delete process.env.STEELKEEP_SQLITE_SOURCE_ROOTS
    else process.env.STEELKEEP_SQLITE_SOURCE_ROOTS=original
    await adapter.close()
    db.close()
    await rm(dir,{recursive:true,force:true})
  }
})
