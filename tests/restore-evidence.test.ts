import {expect,test} from 'bun:test'
import {restoreEvidence} from '../src/restore-evidence'

test('a passing comparison alone cannot confirm an interrupted restore',()=>{
 const validation={passed:true,status:'passed',restore:'completed',integrity:'sha256-matched'}
 const proof={validation,finished_at:'2026-12-20T00:00:00Z',status:'succeeded'}
 expect(restoreEvidence(proof)).toEqual({confirmed:true,validation:'passed'})
 for(const status of ['cancelled','failed','interrupted','running']){
  expect(restoreEvidence({...proof,status})).toEqual({confirmed:false,validation:'passed'})
 }
 expect(restoreEvidence({...proof,finished_at:null}).confirmed).toBe(false)
 for(const field of ['passed','integrity','restore','status']){
  expect(restoreEvidence({...proof,validation:{...validation,[field]:null}}).confirmed).toBe(false)
 }
 expect(restoreEvidence(null)).toEqual({confirmed:false,validation:'unconfirmed'})
 expect(restoreEvidence({...proof,status:'interrupted',validation:{status:'running'}}).validation).toBe('unconfirmed')
})
