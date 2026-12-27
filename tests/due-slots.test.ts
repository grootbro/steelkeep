import {expect,test} from 'bun:test'
import {dueSlots} from '../server/due-slots'

const hour=(time:string)=>new Date('2026-12-28T'+time+'Z')
test('both schedulers keep a timely slot after a long outage without a backlog',()=>{
 const old=new Date('2025-01-01T09:00:00Z')
 for(const offset of [0,20,59,60,61]){
  const now=new Date(hour('10:00:00').getTime()+offset*1000)
  const {slots,next}=dueSlots('0 * * * *','UTC',old,now)
  expect(slots).toEqual(offset<=60?[old,hour('10:00:00')]:[old])
  expect(next).toEqual(hour('11:00:00'))
  expect(next>now).toBe(true)
 }
})
test('a slot is never issued twice and a DST fold does not re-run it',()=>{
 const due=hour('10:00:00')
 expect(dueSlots('0 * * * *','UTC',due,hour('10:00:40')).slots).toEqual([due])
 const first=new Date('2026-11-01T05:30:00Z')
 expect(dueSlots('30 1 * * *','America/New_York',first,new Date('2026-11-01T06:30:10Z'))).toEqual({
  slots:[first],next:new Date('2026-11-02T06:30:00Z')
 })
})
