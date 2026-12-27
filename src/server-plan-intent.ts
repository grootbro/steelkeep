export type FolderChoice={workerId:string;root:string}
export type ServerPlanIntent=FolderChoice&{actor:string}
export type ServerPlanReview=ServerPlanIntent&{storageId:string}

// Only explicit service rejections prove there is no job for this request key.
export const fileRunRefused=(status:number,code?:string)=>
  status===409&&(code==='PLAN_BUSY'||code==='PLAN_DISABLED')

const slot='steelkeep.server-folder.oauth.v1'
const lifetime=10*60*1000

// Only a short-lived UI hint for this tab. No URL, token, password or automatic write.
export function rememberFolder(intent?:ServerPlanIntent,storage?:Storage){
  try{
    const tab=storage??sessionStorage
    tab.removeItem(slot)
    if(intent)tab.setItem(slot,JSON.stringify({actor:intent.actor,workerId:intent.workerId,root:intent.root,created:Date.now()}))
  }catch{/* Storage can be disabled. The normal connection flow remains usable. */}
}

export function takeFolder(actor:string,storage?:Storage):ServerPlanIntent|undefined{
  try{
    const tab=storage??sessionStorage
    const value=tab.getItem(slot)
    tab.removeItem(slot)
    if(!value||value.length>1024)return
    const item=JSON.parse(value)
    if(!actor||item?.actor!==actor||!Number.isSafeInteger(item.created))return
    const age=Date.now()-item.created
    if(age<0||age>lifetime)return
    if(typeof item.workerId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.workerId))return
    if(typeof item.root!=='string'||!/^[a-z][a-z0-9_-]{0,47}$/.test(item.root))return
    return {actor,workerId:item.workerId,root:item.root}
  }catch{return}
}
