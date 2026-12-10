import {test,expect} from 'bun:test'
import {boundedReadiness} from '../server/readiness'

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
