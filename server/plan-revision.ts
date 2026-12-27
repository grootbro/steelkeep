import {createHash} from 'node:crypto'

// Compare only user-editable settings, never the scheduler's moving next_due.
export function planRevision(plan:{id:string;name:string;cron:string|null;timezone:string;enabled:boolean}){
 const {id,name,cron,timezone,enabled}=plan
 return createHash('sha256').update(JSON.stringify([id,name,cron,timezone,enabled])).digest('hex')
}
