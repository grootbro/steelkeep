import {isSourceKind,isStorageKind} from '../shared/connections'
import type {Connection,Plan} from './state'

export const isBackupPlanSource=({kind,config}:Connection)=>
  isSourceKind(kind)&&!config.restoreTarget&&!config.importedArchive

export const isBackupPlanStorage=({kind,config}:Connection)=>
  isStorageKind(kind)&&!config.readOnly

/** Coverage counts configured schedules once per source, independent of filters and job health. */
export function scheduleCoverage(connections:readonly Connection[],plans:readonly Plan[]){
  const bySource=new Map<string,Plan[]>()
  for(const plan of plans){
    const group=bySource.get(plan.source_id)
    if(group)group.push(plan)
    else bySource.set(plan.source_id,[plan])
  }
  const sources=connections.filter(isBackupPlanSource).map(source=>{
    const routes=bySource.get(source.id)??[]
    return {source,routes,scheduled:routes.some(plan=>plan.enabled&&!!plan.cron)}
  })
  const scheduled=sources.filter(row=>row.scheduled).length
  const blocked=sources.filter(row=>row.source.blocked).length
  return {total:sources.length,scheduled,blocked,attention:sources.filter(row=>!row.scheduled||row.source.blocked)}
}

export function planTime(value:string|null,timezone:string){
  if(!value)return '—'
  try{return new Date(value).toLocaleString(undefined,{timeZone:timezone,dateStyle:'medium',timeStyle:'short'})}
  catch{return value} // A browser may not yet recognize a timezone accepted by the server.
}
