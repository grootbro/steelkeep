import {expect,test} from 'bun:test'
import {rememberFolder,takeFolder} from '../src/server-plan-intent'

const choice={actor:'owner-1',workerId:'00000000-0000-4000-8000-000000000001',root:'uploads'}
function memoryStorage():Storage{
 const values=new Map<string,string>()
 return {get length(){return values.size},clear:()=>values.clear(),getItem:key=>values.get(key)??null,key:index=>[...values.keys()][index]??null,removeItem:key=>{values.delete(key)},setItem:(key,value)=>{values.set(key,value)}}
}

test('OAuth return restores only an owner-scoped folder hint once',()=>{
 const tab=memoryStorage()
 rememberFolder({...choice,...{url:'https://example.org',secret:'test-only'}},tab)
 expect(tab.getItem(tab.key(0)!)).not.toContain('test-only')
 expect(takeFolder(choice.actor,tab)).toEqual(choice)
 expect(takeFolder(choice.actor,tab)).toBeUndefined()
 rememberFolder(choice,tab)
 expect(takeFolder('owner-2',tab)).toBeUndefined()
 expect(tab.length).toBe(0)
 rememberFolder(choice,tab)
 rememberFolder(undefined,tab)
 expect(tab.length).toBe(0)
})

test('malformed or expired hints never offer a plan',()=>{
 const tab=memoryStorage()
 rememberFolder(choice,tab)
 const key=tab.key(0)!
 for(const record of [{...choice,root:'../db'},{...choice,workerId:'invalid'},{...choice,created:1},{...choice,created:Date.now()+60000}]){
  tab.setItem(key,JSON.stringify({created:Date.now(),...record}))
  expect(takeFolder(choice.actor,tab)).toBeUndefined()
 }
 tab.setItem(key,'bad')
 expect(takeFolder(choice.actor,tab)).toBeUndefined()
})
