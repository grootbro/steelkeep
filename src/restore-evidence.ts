import type {Artifact} from './state'

// Match the dashboard proof criteria even if the worker stopped after comparing data.
export function restoreEvidence(last:Artifact['last_restore']){
  const v=last?.validation
  const passed=v?.passed===true&&v.status==='passed'
  const confirmed=last?.status==='succeeded'&&!!last.finished_at&&passed&&
    v?.restore==='completed'&&v.integrity==='sha256-matched'
  const active=last&&['queued','running','cancelling'].includes(last.status)
  const validation=passed?'passed':v?.passed===false||v?.status==='failed'?'failed':
    active&&v?.status==='running'?'running':'unconfirmed'
  return {confirmed,validation}
}
