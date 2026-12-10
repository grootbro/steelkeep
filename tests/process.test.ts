import {expect,test} from 'bun:test'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runTool,toolEnv} from '../server/process'

test('native tool capture preserves characters split between stdout chunks',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'steelkeep-native-stdout-'))
  try{
    await writeFile(join(dir,'prlimit'),"#!/bin/sh\nprintf '{\"value\":\"\\360\\237'\n/bin/sleep 0.15\nprintf '\\232\\200\"}\\n'\n",{mode:0o700})
    const result=await runTool('sqlite3',['--version'],{env:toolEnv({PATH:dir}),signal:new AbortController().signal,capture:true})
    expect(JSON.parse(result)).toEqual({value:'🚀'})
  }finally{await rm(dir,{recursive:true,force:true})}
})
