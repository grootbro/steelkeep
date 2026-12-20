import {test,expect} from 'bun:test'
import {boundedReadiness} from '../server/readiness'
import {dataCapacity,requireCapacity} from '../server/capacity'

test('the optional shared volume guard fails closed below 8 GiB and on probe errors',async()=>{
  expect(await dataCapacity('')).toBeNull()
  const sample=(bavail:number)=>dataCapacity('/synthetic',async()=>({bavail,bsize:1024**3}))
  const low=await sample(7),ok=await sample(8)
  expect(()=>requireCapacity(low)).toThrow('8 GiB')
  expect(()=>requireCapacity(ok)).not.toThrow()
  const unknown=await dataCapacity('/synthetic',async()=>{throw new Error('probe failed')})
  expect(unknown?.status).toBe('unknown')
  expect(()=>requireCapacity(unknown)).toThrow('mount')
})

test('readiness fails closed and can recover after a metadata error',async()=>{
  let available=false
  const ready=boundedReadiness(async()=>{
    if(!available)throw new Error('metadata unavailable')
    return true
  })
  expect(await ready()).toBe(false)
  available=true
  expect(await ready()).toBe(true)
})

test('timed out probes share the same pending metadata query',async()=>{
  let resolve!:(value:boolean)=>void
  const pending=new Promise<boolean>(done=>{resolve=done})
  let calls=0
  const ready=boundedReadiness(()=>{calls++;return pending},10)
  expect(await Promise.all([ready(),ready()])).toEqual([false,false])
  const recovered=ready()
  resolve(true)
  expect(await recovered).toBe(true)
  expect(calls).toBe(1)
  expect(await ready()).toBe(true)
  expect(calls).toBe(2)
})
