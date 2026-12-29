import {expect,test} from 'bun:test'
import {capacityReport,hostCapacitySchema} from '../server/host-capacity'

const gib=2**30,now=1800000000,day=86400
function report(available=30,usedPerDay=1){
  const samples=Array.from({length:169},(_,i)=>[now-(168-i)*3600,Math.round((available+(168-i)*usedPerDay/24)*gib)])
  return {sampledAt:now,diagnostics:{journal:400,logs:700,other:'/sensitive/path'},volumes:[
    {device:6,roles:['root','docker'],totalBytes:120*gib,availableBytes:available*gib,minimumBytes:24*gib,samples},
  ]}
}

test('capacity counts a shared disk once, bounds history and projects reserve using same-hour data',()=>{
  const fixture=report()
  fixture.volumes[0].samples[35][1]-=10*gib
  const result=capacityReport(fixture,now*1000)
  expect(hostCapacitySchema.parse(result)).toEqual(result)
  expect(result.status).toBe('warning')
  expect(result.volumes).toHaveLength(1)
  expect(result.volumes[0]).toMatchObject({headroomBytes:6*gib,growthBytesPerDay:gib,daysUntilMinimum:6})
  expect(result.volumes[0].history.length).toBeLessThanOrEqual(29)
  expect(result.diagnostics.map(d=>d.bytes)).toEqual([700,400])
  expect(JSON.stringify(result)).not.toContain('/sensitive')
})

test('capacity never assigns an operational budget to stale measurements',()=>{
  const stale=capacityReport(report(),(now+901)*1000)
  expect(stale.status).toBe('stale')
  expect(stale.volumes[0]).toMatchObject({headroomBytes:0,growthBytesPerDay:null,daysUntilMinimum:null})
  expect(capacityReport(report(),(now-61)*1000).status).toBe('unknown')
  expect(capacityReport({},now*1000).status).toBe('unknown')
})

test('invalid, duplicated and conflicting device samples fail closed',()=>{
  const duplicate=report()
  duplicate.volumes.push({...duplicate.volumes[0],roles:['staging']})
  expect(capacityReport(duplicate,now*1000).status).toBe('unknown')
  const wrong=report()
  wrong.volumes[0].availableBytes=31*gib
  expect(capacityReport(wrong,now*1000).status).toBe('unknown')
  const unordered=report()
  unordered.volumes[0].samples[1][0]=unordered.volumes[0].samples[0][0]
  expect(capacityReport(unordered,now*1000).status).toBe('unknown')
})

test('low, near-reserve and stable or declining usage have distinct projections',()=>{
  expect(capacityReport(report(23),now*1000).status).toBe('low')
  expect(capacityReport(report(25,0),now*1000).status).toBe('warning')
  expect(capacityReport(report(30,-1),now*1000).volumes[0]).toMatchObject({status:'ok',growthBytesPerDay:-gib,daysUntilMinimum:null})
  const young=report()
  young.volumes[0].samples=young.volumes[0].samples.filter(([at])=>at>now-day)
  expect(capacityReport(young,now*1000).volumes[0].growthBytesPerDay).toBeNull()
})
