import {nextOccurrence} from './services'

// Collapse a long outage to one missed record anchored at the oldest due time.
// Search only the inclusive grace window, even after years of downtime. The
// parser accepts second-level schedules. Only the newest live slot can run.
export function dueSlots(cron:string,timezone:string,due:Date,now:Date){
 const limit=now.getTime()-60000
 let latest:Date|undefined=due.getTime()>=limit?due:undefined
 let next=nextOccurrence(cron,timezone,new Date(Math.max(due.getTime(),limit-1)))
 while(next<=now){
   latest=next
   next=nextOccurrence(cron,timezone,next)
 }
 return {slots:latest&&latest>due?[due,latest]:[due],next}
}
