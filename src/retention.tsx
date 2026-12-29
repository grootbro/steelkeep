import {useEffect,useId,useState} from 'react'
import {useQuery,useQueryClient} from '@tanstack/react-query'
import {Archive,Check,Clock,LockKeyhole,RefreshCw,ShieldAlert,Trash2,UnlockKeyhole} from 'lucide-react'
import {api,ApiError} from './state'
import {Badge,bytes,date,Empty} from './ui'
import {readPendingRetention,retentionCommandId,retentionRequestWasRejected,writePendingRetention,type PendingRetention,type RetentionCommand} from './retention-requests'
import './retention.css'

export type {RetentionPolicy,RetentionSettings,RetentionPreview,RetentionJob,RetentionRun,RetentionLock} from './retention-types'
import type {RetentionPolicy,RetentionSettings,RetentionPreview,RetentionJob,RetentionRun,RetentionLock} from './retention-types'
const policyKey=(policy:RetentionPolicy)=>JSON.stringify(policy)
const reasonLabels:Record<string,string>={expired_days:'Older than retention period',outside_gfs:'Outside the retained tiers',locked:'Snapshot locked',restore_review:'Reserved for restore review',restore_active:'Restore in progress',restore_uncertain:'Restore outcome requires review',availability_unconfirmed:'Availability not confirmed',last_available:'Last available snapshot',last_verified:'Newest restore-tested snapshot',verification_required:'Restore test required',deletion_reserved:'Cleanup already reserved'}
const canDelete=(scopes:readonly string[])=>scopes.includes('backup:delete')
function errorMessage(error:unknown){if(error instanceof ApiError&&error.status===403)return 'Your current session does not have permission for this action. Sign in again if an owner session predates cleanup permissions; agent permissions must be granted explicitly.';return error instanceof Error?error.message:'The server did not return a result.'}
function uncertain(error:unknown){return !(error instanceof ApiError)||error.status>=500}
function policyError(policy:RetentionPolicy){
  if(policy.mode==='days'&&(!Number.isInteger(policy.days)||policy.days<1||policy.days>36500))return 'Choose a whole number of days between 1 and 36,500.'
  if(policy.mode==='gfs'&&([policy.keepDaily,policy.keepWeekly,policy.keepMonthly].some(n=>!Number.isInteger(n)||n<0)||policy.keepDaily>1000||policy.keepWeekly>520||policy.keepMonthly>240||policy.keepDaily+policy.keepWeekly+policy.keepMonthly===0))return 'Use whole numbers within the tier limits and keep at least one tier above zero.'
  return ''
}
function useRetentionCommands(actor:string){
  const queryClient=useQueryClient()
  const key=['pending-retention',actor]
  const pending=useQuery({queryKey:key,queryFn:()=>readPendingRetention(window.sessionStorage,actor),staleTime:Infinity,gcTime:Infinity})
  function update(change:(previous:PendingRetention)=>PendingRetention){
    if(pending.isPending||pending.error)throw new Error('Saved cleanup requests must load before another cleanup can start.')
    const next=change(queryClient.getQueryData<PendingRetention>(key)??{})
    writePendingRetention(window.sessionStorage,actor,next);queryClient.setQueryData(key,next)
  }
  async function execute<T>(command:RetentionCommand,path:string):Promise<T>{
    const commandId=retentionCommandId(command),saved=queryClient.getQueryData<PendingRetention>(key)?.[commandId]??command
    update(previous=>({...previous,[commandId]:saved}))
    let value:T
    try{value=await api<T>(path,saved.kind==='run'?{revision:saved.revision,idempotencyKey:saved.key}:{idempotencyKey:saved.key})}catch(error){if(error instanceof ApiError&&retentionRequestWasRejected(error))update(previous=>{const next={...previous};delete next[commandId];return next});throw error}
    try{update(previous=>{const next={...previous};delete next[commandId];return next})}catch{throw new Error('The server accepted this request, but its recovery bookmark could not be cleared. Inspect cleanup history before another run.')}
    return value
  }
  return {pending:pending.data??{},loading:pending.isPending,error:pending.error,execute}
}

/** A complete retention editor; mount only after the retention migration/API are active. */
export function PlanRetention({planId,planName,retention,actor,scopes,onChanged,drive=false}:{planId:string;drive?:boolean;planName:string;retention:RetentionSettings;actor:string;scopes:readonly string[];onChanged:()=>void}){
  const id=useId(),commands=useRetentionCommands(actor),queryClient=useQueryClient()
  const [saved,setSaved]=useState(retention),[policy,setPolicy]=useState(retention.policy),[enabled,setEnabled]=useState(retention.enabled)
  const [preview,setPreview]=useState<{key:string;value:RetentionPreview}|null>(null),[busy,setBusy]=useState<'preview'|'save'|'run'|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[acknowledged,setAcknowledged]=useState(false),[runAcknowledged,setRunAcknowledged]=useState(false)
  const dirty=policyKey(policy)!==policyKey(saved.policy)||enabled!==saved.enabled
  useEffect(()=>{setSaved(retention);if(!dirty){setPolicy(retention.policy);setEnabled(retention.enabled)}setPreview(null);setAcknowledged(false);setRunAcknowledged(false)},[planId,retention.revision])
  // Worker evaluation metadata can change without a policy edit. Preserve the user's draft and acknowledgement.
  useEffect(()=>{setSaved(previous=>({...previous,lastEvaluatedAt:retention.lastEvaluatedAt,lastErrorCode:retention.lastErrorCode,lastErrorMessage:retention.lastErrorMessage}))},[planId,retention.lastEvaluatedAt,retention.lastErrorCode,retention.lastErrorMessage])
  const allowed=canDelete(scopes),editable=allowed&&scopes.includes('configure'),validation=policyError(policy),draftKey=policyKey(policy),currentPreview=preview?.key===draftKey&&preview.value.revision===saved.revision?preview.value:null
  const reviewOnly=drive||!!currentPreview?.driveReview
  const requiresAcknowledgement=!reviewOnly&&enabled&&(!saved.enabled||draftKey!==policyKey(saved.policy)),pending=commands.pending[`run:${planId}`]
  function change(next:RetentionPolicy){setPolicy(next);if(next.mode==='keep_all')setEnabled(false);setPreview(null);setAcknowledged(false);setRunAcknowledged(false);setNotice('')}
  async function inspect(){if(busy||validation)return;setBusy('preview');setError('');setNotice('');setPreview(null);setRunAcknowledged(false);setAcknowledged(false)
    try{
      const value=await api<RetentionPreview>(`/plans/${planId}/retention/preview`,{policy})
      if(value.planId!==planId||value.revision!==saved.revision||value.timezone!==saved.timezone){onChanged();throw new Error('The saved plan changed. Refresh and preview your draft again.')}
      if(drive&&!value.driveReview)throw new Error('Drive retention review requires an updated Steelkeep server.')
      setPreview({key:draftKey,value})
    }catch(error){setError(errorMessage(error))}finally{setBusy(null)}}
  async function save(){if(busy||validation||!editable||reviewOnly&&!currentPreview||requiresAcknowledgement&&(!acknowledged||!currentPreview))return;setBusy('save');setError('');setNotice('');try{const value=await api<RetentionSettings>(`/plans/${planId}/retention`,{policy,enabled:reviewOnly?false:enabled,revision:saved.revision,...(requiresAcknowledgement?{confirmDeletion:true}:{})},'PATCH');setSaved(value);setPolicy(value.policy);setEnabled(value.enabled);setPreview(null);setAcknowledged(false);setRunAcknowledged(false);setNotice(reviewOnly?'Review policy saved. All files stay in Google Drive.':'Retention settings saved. No deletion outcome is implied by saving settings.');onChanged()}catch(error){setError(error instanceof ApiError&&error.code==='REVISION_CONFLICT'?'These settings changed elsewhere. Your edits are preserved. Refresh saved settings, review the new revision and preview again before saving.':errorMessage(error));if(error instanceof ApiError&&error.code==='REVISION_CONFLICT')onChanged()}finally{setBusy(null)}}
  async function run(){if(reviewOnly||busy||!allowed||commands.loading||commands.error)return;setBusy('run');setError('');setNotice('');try{const value=await commands.execute<RetentionRun>({kind:'run',id:planId,revision:saved.revision,key:crypto.randomUUID()},`/plans/${planId}/retention/run`);setNotice(`Cleanup request accepted: ${value.queued} object deletion${value.queued===1?'':'s'} queued; ${value.skipped} skipped. Inspect cleanup history for actual outcomes.`);setPreview(null);setRunAcknowledged(false);onChanged();void queryClient.invalidateQueries({queryKey:['retention-jobs',actor]})}catch(error){setError(uncertain(error)?'The cleanup request result is unknown. Use Recover cleanup result to retrieve the same request; its original revision and key are preserved.':errorMessage(error))}finally{setBusy(null)}}
  return <section className="retention-editor" aria-label={`Retention for ${planName}`}><div className="retention-heading"><div><h3><Archive size={17}/>Snapshot retention</h3><p>{reviewOnly?'Compare policies without moving or deleting files in Google Drive.':'How long this plan keeps stored snapshots.'}</p></div>{reviewOnly?<span className="retention-review-label">Review only</span>:<Badge status={saved.enabled?'enabled':'paused'}/>}</div><fieldset disabled={!!busy||(!editable&&!(reviewOnly&&scopes.includes('read')))} className="retention-fields"><legend className="sr-only">Retention policy</legend><div className="retention-options">{([['keep_all','Keep everything','No automatic removal'],['days','Keep for a period','Snapshots newer than N days'],['gfs','Keep selected tiers','Recent, weekly and monthly']] as const).map(([mode,label,hint])=><label key={mode} className={policy.mode===mode?'selected':''}><input type="radio" name={`${id}-policy`} checked={policy.mode===mode} onChange={()=>change(mode==='days'?{mode,days:30}:mode==='gfs'?{mode,keepDaily:7,keepWeekly:4,keepMonthly:12}:{mode})}/><span><strong>{label}</strong><small>{hint}</small></span></label>)}</div>
    {policy.mode==='keep_all'&&<p className="retention-explanation">Keep every snapshot. Storage use continues to grow; cleanup stays disabled.</p>}
    {policy.mode==='days'&&<div className="retention-period"><label>Retention period<input type="number" min={1} max={36500} step={1} value={policy.days} onChange={event=>change({...policy,days:Number(event.target.value)})}/><span>days</span></label><div className="retention-presets" role="group" aria-label="Retention period presets">{[7,14,30,90,365].map(days=><button type="button" key={days} aria-pressed={policy.days===days} onClick={()=>change({...policy,days})}>{days} days</button>)}</div><p>Older snapshots appear in the preview. Protected snapshots remain excluded.</p></div>}
    {policy.mode==='gfs'&&<div className="retention-tiers"><p>Grandfather–Father–Son keeps a combined set across time periods. A snapshot in more than one tier is kept once. Set a tier to zero to disable it.</p><div>{([['keepDaily','Recent snapshots',1000,'Keep the latest N eligible snapshots'],['keepWeekly','Weekly snapshots',520,'One snapshot per week in the latest N weeks; starts Monday'],['keepMonthly','Monthly snapshots',240,'One snapshot per month in the latest N months']] as const).map(([field,label,max,hint])=><label key={field}>{label}<input type="number" min={0} max={max} step={1} value={policy[field]} onChange={event=>change({...policy,[field]:Number(event.target.value)})}/><small>{hint}</small></label>)}</div><p>Weekly and monthly boundaries use {saved.timezone}.</p></div>}
    {!reviewOnly&&<><label className="checkbox retention-enable"><input type="checkbox" checked={enabled} disabled={policy.mode==='keep_all'} onChange={event=>{setEnabled(event.target.checked);setAcknowledged(false)}}/>Enable cleanup for this plan</label><p className="form-hint">The worker evaluates enabled policies about every minute, independently of the backup schedule. Disabling cleanup cancels only jobs that have not started; started or uncertain deletions remain reserved.</p></>}</fieldset>
    {!editable&&<p className="form-hint">Read-only settings. Changes require configure and backup:delete permissions.</p>}{validation&&<p className="form-error" role="alert">{validation}</p>}
    <div className="retention-actions"><span className="form-hint">Revision {saved.revision} · {saved.timezone}{dirty?' · unsaved changes':''}</span><button type="button" className="secondary small" disabled={!!busy||!!validation||!scopes.includes('read')} onClick={()=>void inspect()}><RefreshCw size={14} className={busy==='preview'?'spin':undefined}/>{busy==='preview'?'Calculating…':reviewOnly?'Preview policy':'Preview cleanup'}</button></div>
    {currentPreview&&<RetentionPreviewResult preview={currentPreview} unsaved={dirty} lockScopes={!busy&&allowed?scopes:undefined} onLock={()=>{setPreview(null);setNotice('Snapshot locked. Preview again to see the updated selection.');onChanged()}}/>}
    {requiresAcknowledgement&&editable&&<label className="checkbox retention-confirm"><input type="checkbox" checked={acknowledged} disabled={!!busy||!currentPreview} onChange={event=>setAcknowledged(event.target.checked)}/><span>I reviewed the preview and allow permanent deletion of eligible stored snapshots under this policy. Protected objects and eligibility are checked again at execution.</span></label>}
    {editable&&<div className="retention-save"><button type="button" className="primary small" disabled={!!busy||!dirty||!!validation||reviewOnly&&!currentPreview||requiresAcknowledgement&&(!currentPreview||!acknowledged)} onClick={()=>void save()}><Check size={14}/>{busy==='save'?'Saving…':reviewOnly?'Save review policy':'Save retention'}</button></div>}
    {!reviewOnly&&saved.enabled&&saved.policy.mode!=='keep_all'&&allowed&&!pending&&<label className="checkbox retention-confirm"><input type="checkbox" checked={runAcknowledged} disabled={!!busy||dirty||!currentPreview} onChange={event=>setRunAcknowledged(event.target.checked)}/><span>Run cleanup now and permanently delete currently eligible objects. The preview is an estimate; the worker rechecks every object.</span></label>}
    {!reviewOnly&&allowed&&(saved.enabled&&saved.policy.mode!=='keep_all'||pending)&&<div className="retention-run"><button type="button" className="secondary small" disabled={!!busy||commands.loading||!!commands.error||!pending&&(dirty||!currentPreview||!runAcknowledged)} onClick={()=>void run()}><Trash2 size={14}/>{busy==='run'?'Submitting…':pending?'Recover cleanup result':'Run cleanup now'}</button>{pending&&<p className="form-hint">An earlier request is unresolved. Recovery reuses revision {pending.kind==='run'?pending.revision:'—'} and its original request key.</p>}</div>}
    {!reviewOnly&&<p className="retention-evaluation form-hint">Last policy evaluation: {date(saved.lastEvaluatedAt)}. Successful cleanup confirms the owned stored object or version is absent; its history record is retained.</p>}{saved.lastErrorMessage&&<p className="retention-warning" role="alert"><ShieldAlert size={15}/><span>Automatic evaluation failed{saved.lastErrorCode?` (${saved.lastErrorCode})`:''}: {saved.lastErrorMessage}</span></p>}{commands.error&&<p role="alert" className="form-error">{errorMessage(commands.error)}</p>}{error&&<p role="alert" className="form-error">{error}</p>}{notice&&<p role="status" className="retention-notice">{notice}</p>}
  </section>
}

export function RetentionPreviewResult({preview,unsaved=false,lockScopes,onLock}:{preview:RetentionPreview;unsaved?:boolean;lockScopes?:readonly string[];onLock?:()=>void}){
  const drive=preview.driveReview
  const canProtect=!!drive&&!!lockScopes&&!!onLock
  return <section className="retention-preview" aria-label={drive?'Drive retention preview':'Cleanup preview'}>
    <div className="retention-preview-heading"><h4>{unsaved?'Unsaved policy preview':drive?'Drive retention preview':'Cleanup preview'}</h4><span>{date(preview.evaluatedAt)}</span></div>
    {drive&&<div className="retention-drive-proof">
      <dl><div><dt>Newest recorded as present</dt><dd>{drive.latestId?<code>{drive.latestId}</code>:'None'}</dd></div>
        <div><dt>Newest restore-tested copy</dt><dd>{drive.verifiedId?<code>{drive.verifiedId}</code>:'None'}</dd></div>
      </dl>
      {drive.verifiedId?<p>{drive.latestId===drive.verifiedId?'The newest copy has passed a restore test and stays protected.':'Both recovery points stay protected.'} Sizes reflect recorded archives. This review does not check current Drive contents or change files.</p>
        :<p role="status">All snapshots stay protected. Validate a restore in Recovery Center before reviewing older copies.</p>}
    </div>}
    <dl className="retention-counts">
      <div><dt>{drive?'For review':'Eligible for removal'}</dt><dd>{preview.candidateCount} · {bytes(preview.bytes)}</dd></div>
      <div><dt>Kept by policy</dt><dd>{preview.kept}</dd></div>
      <div><dt>Protected</dt><dd>{preview.protectedCount}</dd></div>
      <div><dt>Snapshots evaluated</dt><dd>{preview.scanned}</dd></div>
    </dl>
    <p className="form-hint">Calculated in {preview.timezone}. The limit is {preview.limit.toLocaleString()} snapshots. Each list shows up to 100 records. {drive?'Keep each archive together with its .recovery.json file. Locks apply within Steelkeep only.':'Locked and restore-reserved objects are checked again before deletion.'}</p>
    {preview.candidates.length>0&&<details>
      <summary>{drive?'Review snapshots':'Candidate objects'} ({preview.candidates.length} shown)</summary>
      <div className="table-wrap"><table><thead><tr><th>Snapshot / created</th><th>Size</th><th>Reason</th>{canProtect&&<th>Protection</th>}</tr></thead>
        <tbody>{preview.candidates.map(item=><tr key={item.id}>
          <td><code>{drive?item.id:item.id.slice(0,12)+'…'}</code><small>{date(item.createdAt)}</small></td>
          <td>{bytes(item.size)}</td><td>{reasonLabels[item.reason]}</td>
          {canProtect&&<td><ArtifactRetentionLock artifactId={item.id} locked={false} deletionState="active" scopes={lockScopes} onChanged={onLock}/></td>}
        </tr>)}</tbody>
      </table></div>
    </details>}
    {preview.protected.length>0&&<details><summary>Protected snapshots ({preview.protected.length} shown)</summary>
      <ul className="retention-protected">{preview.protected.map(item=><li key={item.id}><LockKeyhole size={13}/><code>{item.id.slice(0,12)}…</code><span>{reasonLabels[item.reason]}</span></li>)}</ul>
    </details>}
  </section>
}

export function RetentionHistory({planId,actor,scopes,onChanged}:{planId?:string;actor:string;scopes:readonly string[];onChanged?:()=>void}){
  const commands=useRetentionCommands(actor),history=useQuery({queryKey:['retention-jobs',actor],queryFn:()=>api<RetentionJob[]>('/retention-jobs'),enabled:scopes.includes('read'),refetchInterval:5000})
  const [busy,setBusy]=useState<string|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState('')
  const jobs=(history.data??[]).filter(job=>!planId||job.planId===planId)
  async function retry(job:Pick<RetentionJob,'id'>){if(busy)return;setBusy(job.id);setError('');setNotice('');try{const result=await commands.execute<RetentionJob>({kind:'retry',id:job.id,key:crypto.randomUUID()},`/retention-jobs/${job.id}/retry`);setNotice(`Cleanup retry request returned ${result.status.replaceAll('_',' ')}. Object deletion is confirmed only by a succeeded outcome.`);await history.refetch();onChanged?.()}catch(error){setError(uncertain(error)?'The retry result is unknown. Recover the retry result to retrieve the same request without adding a second retry.':errorMessage(error))}finally{setBusy(null)}}
  return <section className="retention-history"><div className="retention-heading"><div><h3><Clock size={17}/>Cleanup history</h3><p>Latest 100 cleanup records. Stored object deletion has its own outcomes and retry history.</p></div><button type="button" className="icon-button" aria-label="Refresh cleanup history" disabled={history.isFetching||!scopes.includes('read')} onClick={()=>void history.refetch()}><RefreshCw size={15} className={history.isFetching?'spin':undefined}/></button></div>{!scopes.includes('read')?<p className="form-hint">Viewing cleanup history requires read permission.</p>:history.isPending&&<p className="form-hint" role="status">Loading cleanup history…</p>}{history.error&&<p className="form-error" role="alert">{errorMessage(history.error)}</p>}{!history.isPending&&!history.error&&(jobs.length?<div className="table-wrap"><table className="retention-job-table"><thead><tr><th>Snapshot / cleanup job</th><th>Outcome</th><th>Attempts</th><th>Created / next attempt</th><th><span className="sr-only">Retry</span></th></tr></thead><tbody>{jobs.map(job=><tr key={job.id}><td><code>{job.artifactId.slice(0,12)}…</code><small>Job {job.id.slice(0,12)}…</small><small>{job.kind==='manual'?'Explicit deletion · no retry':'Retention cleanup'}</small></td><td><Badge status={job.status}/>{job.errorMessage&&<small className="retention-job-error">{job.errorMessage}</small>}{job.errorCode&&<small>{job.errorCode}</small>}</td><td className="numeric">{job.attempt} / {job.maxAttempts}</td><td>{date(job.createdAt)}{job.nextAttemptAt&&<small>Next {date(job.nextAttemptAt)}</small>}{job.finishedAt&&<small>Finished {date(job.finishedAt)}</small>}</td><td>{canDelete(scopes)&&job.kind!=='manual'&&(commands.pending[`retry:${job.id}`]||job.status==='held')&&<button type="button" className="secondary small" disabled={!!busy||commands.loading||!!commands.error} onClick={()=>void retry(job)}>{busy===job.id?'Submitting…':commands.pending[`retry:${job.id}`]?'Recover retry result':'Retry eligible object'}</button>}</td></tr>)}</tbody></table></div>:<Empty compact icon={<Archive size={23}/>} heading="No cleanup jobs">Retention previews and saved policies do not count as deleted objects.</Empty>)}{canDelete(scopes)&&Object.values(commands.pending).filter(command=>command.kind==='retry'&&!jobs.some(job=>job.id===command.id)).map(command=><div className="retention-pending-retry" key={command.id}><p className="form-hint">An unresolved retry is outside this loaded history: <code>{command.id}</code>.</p><button type="button" className="secondary small" disabled={!!busy||commands.loading||!!commands.error} onClick={()=>void retry({id:command.id})}>Recover retry result</button></div>)}{commands.error&&<p className="form-error" role="alert">{errorMessage(commands.error)}</p>}{error&&<p className="form-error" role="alert">{error}</p>}{notice&&<p className="retention-notice" role="status">{notice}</p>}</section>
}

export function ArtifactRetentionLock({artifactId,locked,deletionState,scopes,onChanged}:{artifactId:string;locked:boolean;deletionState:RetentionLock['deletion_state'];scopes:readonly string[];onChanged:(value:RetentionLock)=>void}){
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[unlocking,setUnlocking]=useState(false)
  const blocked=['deleting','held','deleted'].includes(deletionState)
  async function change(next:boolean){if(busy||!canDelete(scopes)||blocked)return;setBusy(true);setError('');setNotice('');try{const value=await api<RetentionLock>(`/backups/${artifactId}/retention-lock`,{locked:next},'PATCH');onChanged(value);setUnlocking(false);setNotice(value.retention_locked?'Snapshot protected from retention cleanup.':'Retention lock removed. Restore reservations and policy eligibility still apply.')}catch(error){setError(errorMessage(error))}finally{setBusy(false)}}
  return <div className="retention-lock"><button type="button" className="secondary small" disabled={busy||!canDelete(scopes)||blocked} onClick={()=>locked?setUnlocking(true):void change(true)}>{locked?<LockKeyhole size={14}/>:<UnlockKeyhole size={14}/>} {busy?'Saving…':locked?'Locked against cleanup':'Lock against cleanup'}</button>{unlocking&&<div className="retention-unlock"><p>Removing this lock allows an enabled retention policy to delete the snapshot if it is eligible.</p><button type="button" className="secondary small" disabled={busy} onClick={()=>void change(false)}>Remove retention lock</button><button type="button" className="text-button" disabled={busy} onClick={()=>setUnlocking(false)}>Keep locked</button></div>}{blocked&&<small>{deletionState==='deleted'?'Stored object has been deleted.':'Cleanup protection cannot be changed in this state. Inspect its cleanup job.'}</small>}{!canDelete(scopes)&&<small>Changing snapshot protection requires backup:delete permission.</small>}{error&&<small className="form-error" role="alert">{error}</small>}{notice&&<small className="retention-notice" role="status">{notice}</small>}</div>
}
