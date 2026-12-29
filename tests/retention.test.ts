import {test,expect} from 'bun:test'
import {retentionPolicy,selectRetention,selectDriveReview,type RetentionRow} from '../server/retention-policy'

const row=(id:string,created:string,extra:Partial<RetentionRow>={}):RetentionRow=>({id,created_at:new Date(created),size:'10',retention_locked:false,deletion_state:'active',availability:'present',pin:null,...extra})
const now=new Date('2026-10-31T10:00:00Z'),cutoff=new Date('2026-10-17T10:00:00Z')

test('Drive review keeps the latest present and latest restore-tested copy without consuming an extra keep slot',()=>{
 const snapshots=[row('old','2026-09-01',{verified:true}),row('locked','2026-09-03',{retention_locked:true}),
  row('new','2026-10-01'),row('proof','2026-09-30',{verified:true}),row('pending','2026-09-02',{pin:'restore_active'})]
 for(const policy of [{mode:'gfs' as const,keepDaily:1,keepWeekly:0,keepMonthly:0},{mode:'days' as const,days:14}]){
  const result=selectDriveReview(snapshots,policy,now,'UTC',cutoff)
  expect(result.driveReview).toEqual({verifiedId:'proof',latestId:'new'})
  expect(result.candidates.map(r=>r.id)).toEqual(['old'])
  expect(result.bytes).toBe('10')
  expect(result.protectedRows).toContainEqual({id:'proof',reason:'last_verified'})
  expect(result.kept+result.candidates.length+result.protectedRows.length).toBe(snapshots.length)
 }
})
test('Drive review requires retained proof for the exact plan and refuses missing or reserved proof',()=>{
 for(const state of [{availability:'missing'},{availability:'changed'},{deletion_state:'held'},{deletion_state:'queued'}]){
  const result=selectDriveReview([row('new','2026-10-31'),row('proof','2026-10-10',{verified:true,...state}),row('old','2026-10-01')],{mode:'days',days:14},now,'UTC',cutoff)
  expect(result.driveReview).toEqual({latestId:'new',verifiedId:null})
  expect(result.protectedRows).toContainEqual({id:'old',reason:'verification_required'})
  expect(result.candidates).toEqual([])
  expect(result.bytes).toBe('0')
 }
})

test('unavailable snapshots never displace the last available snapshot, including at execution time',()=>{
 const policy={mode:'gfs' as const,keepDaily:1,keepWeekly:0,keepMonthly:0}
 for(const availability of ['missing','unknown','changed']){
  const recent=row('new','2026-10-30',{availability}),older=row('old','2026-10-29')
  for(const state of ['active','queued','deleting']){
   const result=selectRetention([recent,{...older,deletion_state:state}],policy,now,'UTC',cutoff,'old')
   expect(result.candidates).toEqual([])
   expect(result.protectedRows).toEqual([{id:'new',reason:'availability_unconfirmed'}])
   expect(result.survivorId).toBe('old')
  }
 }
})
test('expired snapshots retain a live fallback outside calendar windows and pending deletions',()=>{
 const snapshots=[row('reserved','2025-10-02',{deletion_state:'queued'}),row('a','2025-10-01'),row('b','2025-09-28')]
 for(const policy of [{mode:'days' as const,days:14},{mode:'gfs' as const,keepDaily:0,keepWeekly:1,keepMonthly:0}]){
  const result=selectRetention(snapshots,policy,now,'UTC',cutoff)
  expect(result.candidates.map(r=>r.id)).toEqual(['b'])
  expect(result.protectedRows).toContainEqual({id:'a',reason:'last_available'})
  expect(result.survivorId).toBe('a')
 }
})
test('retention defaults retain all and invalid or empty destructive policies are refused',()=>{
 expect(retentionPolicy({mode:'keep_all'})).toEqual({mode:'keep_all'})
 expect(selectRetention([row('old','2020-01-01')],{mode:'keep_all'},now,'UTC',cutoff).candidates).toEqual([])
 for(const policy of [null,{},[],{mode:'keep_all',enabled:true},{mode:'days',days:0},{mode:'days',days:1.5},{mode:'days',days:36501},{mode:'gfs',keepDaily:0,keepWeekly:0,keepMonthly:0},{mode:'gfs',keepDaily:1001,keepWeekly:0,keepMonthly:0}])expect(()=>retentionPolicy(policy)).toThrow()
})
test('days retention expires only strictly older snapshots and protects locks and restore pins',()=>{
 const selected=selectRetention([row('old','2026-10-01'),row('boundary',cutoff.toISOString()),row('locked','2026-10-01',{retention_locked:true}),row('review','2026-10-01',{pin:'restore_review'}),row('active','2026-10-01',{pin:'restore_active'}),row('uncertain','2026-10-01',{pin:'restore_uncertain'}),row('deleting','2026-10-01',{deletion_state:'held'})],{mode:'days',days:14},now,'UTC',cutoff)
 expect(selected.candidates.map(r=>r.id)).toEqual(['old']);expect(selected.kept).toBe(1);expect(selected.bytes).toBe('10')
 expect(selected.protectedRows.map(r=>r.reason)).toEqual(['locked','restore_review','restore_active','restore_uncertain','deletion_reserved'])
})
test('GFS daily is the latest N snapshots, while weekly and monthly tiers add their newest snapshots',()=>{
 const snapshots=[row('a','2026-10-31T09:00Z'),row('b','2026-10-31T08:00Z'),row('c','2026-10-27'),row('d','2026-10-25'),row('e','2026-10-20'),row('f','2026-09-30'),row('g','2026-08-31')]
 const selected=selectRetention(snapshots,{mode:'gfs',keepDaily:2,keepWeekly:2,keepMonthly:2},now,'UTC',cutoff)
 expect(selected.candidates.map(r=>r.id)).toEqual(['c','e','g']);expect(selected.kept).toBe(4)
 snapshots[0].retention_locked=true
 const locked=selectRetention(snapshots,{mode:'gfs',keepDaily:2,keepWeekly:2,keepMonthly:2},now,'UTC',cutoff)
 expect(locked.candidates.map(r=>r.id)).toEqual(['e','g']);expect(locked.protectedRows).toEqual([{id:'a',reason:'locked'}])
})
test('GFS calendar weeks begin Monday and use the explicit plan timezone',()=>{
 const date=new Date('2026-10-25T20:00Z'),snapshots=[row('a','2026-10-25T19:00Z'),row('b','2026-10-25T16:00Z'),row('c','2026-10-18T10:00Z')],policy={mode:'gfs' as const,keepDaily:0,keepWeekly:2,keepMonthly:0}
 expect(selectRetention(snapshots,policy,date,'Asia/Bangkok',cutoff).candidates.map(r=>r.id)).toEqual(['c'])
 expect(selectRetention(snapshots,policy,date,'UTC',cutoff).candidates.map(r=>r.id)).toEqual(['b'])
})
test('GFS calendar month windows do not collapse at month-end or count protected keep slots',()=>{
 const date=new Date('2026-10-31T20:00Z'),snapshots=[row('a','2026-10-31T19:00Z'),row('b','2026-10-31T16:00Z'),row('c','2026-09-30T10:00Z')],policy={mode:'gfs' as const,keepDaily:0,keepWeekly:0,keepMonthly:2}
 expect(selectRetention(snapshots,policy,date,'Asia/Bangkok',cutoff).candidates.map(r=>r.id)).toEqual(['c'])
 expect(selectRetention(snapshots,policy,date,'UTC',cutoff).candidates.map(r=>r.id)).toEqual(['b'])
 snapshots[0].deletion_state='queued'
 const selected=selectRetention(snapshots,{mode:'gfs',keepDaily:1,keepWeekly:0,keepMonthly:0},date,'UTC',cutoff)
 expect(selected.protectedRows).toEqual([{id:'a',reason:'deletion_reserved'}]);expect(selected.candidates.map(r=>r.id)).toEqual(['c'])
})
