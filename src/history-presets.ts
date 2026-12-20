import {engineProfiles} from '../shared/engines'
import {historyDateBoundary} from './history-dates'

export type HistoryKind='jobs'|'snapshots'
export const initial={search:'',sourceId:'',storageId:'',status:'',type:'',engine:'',availability:'',deletionState:'',from:'',until:'',order:'newest'}
export type Filters=typeof initial
export const presetLimit=6
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i
const engines:string[]=[...engineProfiles.map(p=>p.kind),'google_drive']
const invalid=()=>new Error('Saved filters are invalid. Remove them to start again.')

// Free text can contain pasted credentials. Keep only known selector values and local calendar days.
function selection(input:unknown,kind:HistoryKind):Filters{
 if(!input||typeof input!=='object'||Array.isArray(input))throw invalid()
 const record=input as Record<string,unknown>
 const filters={...initial}
 for(const [key,value] of Object.entries(record)){
  if(!Object.hasOwn(initial,key)||key==='search'||typeof value!=='string'||value.length>36)throw invalid()
  filters[key as keyof Filters]=value
 }
 const {sourceId,storageId,status,type,engine,availability,deletionState,from,until,order}=filters
 if(sourceId&&!uuid.test(sourceId)||storageId&&!uuid.test(storageId)||!['newest','oldest'].includes(order))throw invalid()
 if(kind==='jobs'){
  if(engine||availability||deletionState||!['','backup','restore'].includes(type)||
    !['','queued','running','cancelling','succeeded','failed','cancelled','interrupted'].includes(status))throw invalid()
 }else if(type||status||engine&&!engines.includes(engine)||!['','present','missing','changed','unknown'].includes(availability)||
    !['','active','queued','deleting','held','deleted'].includes(deletionState))throw invalid()
 if(from)historyDateBoundary(from,'from')
 if(until)historyDateBoundary(until,'until')
 if(from&&until&&from>until)throw invalid()
 return filters
}
export function presetKey(actor:string,kind:HistoryKind){
 return 'steelkeep.history.filters.v1.'+kind+'.'+encodeURIComponent(actor)
}
export function readPresets(storage:Storage,actor:string,kind:HistoryKind):Filters[]{
 const raw=storage.getItem(presetKey(actor,kind))
 if(raw===null)return []
 if(raw.length>4096)throw invalid()
 try{
  const list:unknown=JSON.parse(raw)
  if(!Array.isArray(list)||list.length>presetLimit)throw invalid()
  return list.map(entry=>selection(entry,kind))
 }catch{throw invalid()}
}
function withoutSearch({sourceId,storageId,status,type,engine,availability,deletionState,from,until,order}:Filters){
 return {sourceId,storageId,status,type,engine,availability,deletionState,from,until,order}
}

export function changePreset(storage:Storage,actor:string,kind:HistoryKind,action:'save'|'remove',filters:Filters){
 const selectionToSave=selection(withoutSearch(filters),kind)
 const identity=JSON.stringify(selectionToSave)
 const rows=readPresets(storage,actor,kind).filter(item=>JSON.stringify(item)!==identity)
 if(action==='save'){
  if(identity===JSON.stringify(initial))throw new Error('Choose a filter or change the sort order first.')
  if(rows.length>=presetLimit)throw new Error('Remove a saved filter to make room for another.')
  rows.unshift(selectionToSave)
 }
 if(rows.length)storage.setItem(presetKey(actor,kind),JSON.stringify(rows.map(withoutSearch)))
 else storage.removeItem(presetKey(actor,kind))
 return rows
}
