import {test,expect} from 'bun:test'
import {changePreset,initial,presetKey,presetLimit,readPresets} from '../src/history-presets'

function browserStorage():Storage{
 const data=new Map<string,string>()
 return {get length(){return data.size},clear:()=>data.clear(),getItem:key=>data.get(key)??null,key:index=>[...data.keys()][index]??null,removeItem:key=>{data.delete(key)},setItem:(key,value)=>{data.set(key,value)}}
}

test('history sets isolate actors and pages, and never store search text or unknown fields',()=>{
 const tab=browserStorage()
 expect(readPresets(tab,'a','jobs')).toEqual([])
 expect(tab.length).toBe(0)
 const filters={...initial,search:'private search',status:'failed',type:'backup',sourceId:'00000000-0000-4000-8000-000000000001',from:'2026-10-01',cursor:'private cursor'}
 changePreset(tab,'a','jobs','save',filters)
 expect(tab.getItem(presetKey('a','jobs'))).not.toContain('private')
 expect(readPresets(tab,'b','jobs')).toEqual([])
 expect(readPresets(tab,'a','snapshots')).toEqual([])
 expect(changePreset(tab,'a','jobs','save',{...filters,search:'anything'})).toHaveLength(1)
 expect(readPresets(tab,'a','jobs')[0]).toEqual({...initial,status:'failed',type:'backup',sourceId:filters.sourceId,from:'2026-10-01'})
 expect(changePreset(tab,'a','jobs','remove',filters)).toEqual([])
 expect(tab.length).toBe(0)
})

test('saved history rejects invalid dates, selectors, cross-page values, oversized or malformed data without overwriting it',()=>{
 const tab=browserStorage(),key=presetKey('a','jobs')
 for(const bad of [{search:'secret'},{availability:'present'},{order:'descending'},{storageId:'not-a-uuid'},{status:42},{type:'edit'},{from:'2026-02-30'},{from:'2026-01-02',until:'2026-01-01'},{cursor:'no'}]){
  const raw=JSON.stringify([bad])
  tab.setItem(key,raw)
  expect(()=>readPresets(tab,'a','jobs')).toThrow()
  expect(tab.getItem(key)).toBe(raw)
 }
 for(const raw of ['bad json',' '.repeat(4097),JSON.stringify(Array(presetLimit+1).fill({status:'failed'}))]){
  tab.setItem(key,raw)
  expect(()=>readPresets(tab,'a','jobs')).toThrow()
 }
 expect(()=>changePreset(tab,'a','snapshots','save',{...initial,status:'failed'})).toThrow()
 expect(()=>changePreset(tab,'a','snapshots','save',{...initial,search:'only private text'})).toThrow()
})

test('saving a new filter does not evict another set at the browser limit',()=>{
 const tab=browserStorage()
 for(let day=1;day<=presetLimit;day++){
  changePreset(tab,'a','snapshots','save',{...initial,engine:'google_drive',availability:'unknown',from:'2026-10-'+String(day).padStart(2,'0')})
 }
 expect(()=>changePreset(tab,'a','snapshots','save',{...initial,engine:'postgres'})).toThrow()
 expect(readPresets(tab,'a','snapshots')).toHaveLength(presetLimit)
})
