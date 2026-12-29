import {useEffect,useId,useRef,useState} from 'react'
import {useLocation} from '@tanstack/react-router'
import {useQuery,useQueryClient} from '@tanstack/react-query'
import {CalendarClock,ChevronDown,DatabaseBackup,Pause,Play,ShieldCheck} from 'lucide-react'
import {checkLabels} from '../shared/restore-checks'
import type {CheckEngine,CheckJob,CheckPlan,CheckReport,CheckSettings} from '../shared/restore-checks'
import {api,ApiError} from './state'
import {Badge,bytes,duration} from './ui'
import './restore-checks.css'

type Access={actor:string;canRun:boolean;canEdit:boolean}
const path='/restore-checks'
const days=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
const hour=(value:number)=>String(value).padStart(2,'0')+':00'
const active=(job:CheckJob|null)=>job?.status==='queued'||job?.status==='running'
const description:Record<CheckEngine,string>={
 postgres:'Restore into a disposable database and count rows in every table.',
 mysql:'Restore into a disposable database and compare table counts and digests with the backup manifest.',
 mongodb:'Restore into a disposable database and compare documents and indexes with the backup manifest.',
 'restic-tar':'Decrypt the archive in a temporary workspace and read the recovered files. Live folders stay untouched.',
 'disk-image':'Decrypt and decompress the image in a temporary workspace and read it back. No disk is overwritten or booted.'
}
const errors:Record<string,string>={
 ARCHIVE_KEY_REQUIRED:'Install a matching recovery key on the runner to check this archive.',
 NO_SNAPSHOT:'Run a backup first. No retained snapshot was found.',
 SNAPSHOT_UNAVAILABLE:'Check the latest snapshot in storage before retrying.',
 SIZE_MISMATCH:'The archive size differs from the backup record.',
 CHECKSUM_MISMATCH:'The downloaded archive failed SHA-256 verification.',
 DOWNLOAD_FAILED:'The archive could not be downloaded. Check storage access.',
 INSUFFICIENT_SPACE:'There is too little free space to preserve the runner’s disk reserve. Make room on the runner and retry.',
 INSUFFICIENT_MEMORY:'The runner needs more available memory. Retry when host load is lower.',
 RESOURCE_LIMIT:'The isolated restore ran out of resources. Check the runner’s free space and memory.',
 MANIFEST_MISMATCH:'The restored data differs from the backup manifest.',
 NO_DATA:'No restored data was available to verify.',
 VERSION_MISMATCH:'The checker needs a compatible engine version.',
 SANDBOX_UNAVAILABLE:'The isolated restore environment is unavailable.',
 SANDBOX_CLEANUP_FAILED:'The checker could not remove the temporary workspace. Inspect the runner.',
 RUNNER_TIMEOUT:'The runner stopped reporting before the check finished.',
 SANDBOX_TIMEOUT:'The isolated restore timed out.',
 SANDBOX_FAILED:'The isolated restore environment could not finish the check.',
 ARCHIVE_TOO_LARGE:'This earlier check exceeded the previous size limit. Run a new check.',
 RESTORE_FAILED:'The runner could not restore the archive.',
 VALIDATION_FAILED:'The restored data failed validation.'
}

function Time({value}:{value:string}){
 return <time dateTime={value}>{new Date(value).toLocaleString('en-GB',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'UTC'})} UTC</time>
}

export function RestoreChecks(access:Access){
 const hash=useLocation({select:location=>location.hash.replace(/^#/,'')})
 const match=/^check-([0-9a-f-]{36})(?:\.([0-9a-f-]{36}))?$/i.exec(hash)
 const target=match?.[1],jobId=match?.[2]
 const [open,setOpen]=useState(!!target),[selected,setSelected]=useState(target??'')
 const section=useRef<HTMLElement>(null)
 useEffect(()=>{
  if(!target)return
  setSelected(target)
  setOpen(true)
  section.current?.scrollIntoView({block:'start'})
 },[target,jobId])
 const content=useId(),client=useQueryClient()
 const report=useQuery({
  queryKey:['restore-checks',access.actor],queryFn:()=>api<CheckReport>(path),
  refetchInterval:q=>q.state.error instanceof ApiError&&[401,403].includes(q.state.error.status)?false:
    q.state.data?.plans.some(plan=>active(plan.latest))?4000:open?15000:30000
 })
 const data=report.data,plans=data?.plans??[]
 const checked=data?.history.find(job=>job.status==='succeeded')?.id
 const last=useRef<string|undefined>(undefined)
 useEffect(()=>{
  if(checked&&checked!==last.current){
   last.current=checked
   void client.invalidateQueries({queryKey:['recovery-catalog',access.actor]})
  }
 },[checked,client,access.actor])
 const failures=plans.filter(p=>p.latest?.status==='failed'),ongoing=plans.filter(p=>active(p.latest))
 const first=failures[0]??ongoing[0]??plans.find(p=>p.enabled)??plans[0]
 const plan=plans.find(p=>p.planId===selected)??first
 const missingTarget=!!target&&selected===target&&!plans.some(p=>p.planId===target)
 // Keep an open form pinned to the same plan as other checks finish.
 useEffect(()=>{if(open&&plan&&!missingTarget&&selected!==plan.planId)setSelected(plan.planId)},[open,plan,selected,missingTarget])
 const agent=report.error?'Status unavailable':!data?'Checking runner…':data.online?'Runner online':data.heartbeatAt?'Runner offline':'Runner not connected'
 function toggle(){if(!open&&plan)setSelected(plan.planId);setOpen(!open)}
 return <section ref={section} className="panel pg-checks" aria-label="Restore checks">
  <h2><button className="pg-toggle" type="button" aria-label="Restore checks" aria-controls={content} aria-expanded={open} onClick={toggle}>
   <span className="pg-title"><ShieldCheck size={18} aria-hidden/>Restore checks</span>
   <span className="pg-summary">
    <span className={report.error||!data?'':data.online?'pg-online':'pg-warning'}>{agent}</span>
    {data&&!report.error&&<><span>{plans.filter(p=>p.enabled).length} scheduled</span>
     {ongoing.length>0&&<span>{ongoing.length} active</span>}
     {failures.length>0&&<span className="pg-failure">{failures.length} failed</span>}</>}
   </span>
   <ChevronDown size={17} aria-hidden/>
  </button></h2>
  <div id={content} hidden={!open}>
   {report.error?<p role="alert" className="pg-note">{report.error.message} <button type="button" className="secondary small" onClick={()=>void report.refetch()}>Retry</button></p>:
    !data?<p role="status" className="pg-note">Loading restore checks…</p>:!plan?<p className="pg-note">Create a supported database or server backup plan to start checking restores.</p>:
    missingTarget?<p role="status" className="pg-note">The requested plan is no longer available. <button className="secondary small" onClick={()=>setSelected(first.planId)}>Browse checks</button></p>:
    <PlanChecks requested={target===plan.planId?jobId:undefined} key={plan.planId} {...access} plan={plan} report={data} select={setSelected} reload={async()=>{await report.refetch()}}/>}
  </div>
 </section>
}

function PlanChecks({actor,canRun,canEdit,plan,report,select,reload,requested}:Access&{
 requested?:string;
 plan:CheckPlan;report:CheckReport;select:(id:string)=>void;reload:()=>Promise<void>
}){
 const slot='steelkeep.pg-check.'+actor+'.'+plan.planId
 const [pending,setPending]=useState(()=>{try{return sessionStorage.getItem(slot)}catch{return null}})
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
 const [showAll,setShowAll]=useState(!!requested)
 const [draft,setDraft]=useState<CheckSettings|null>(null)
 const {planId,frequency,weekday,revision,hour:utcHour,enabled,latest}=plan
 const history=report.history.filter(job=>job.planId===planId)
 useEffect(()=>{
  if(!requested)return
  setShowAll(true)
  const frame=requestAnimationFrame(()=>{
   const details=document.getElementById('restore-check-'+requested)
   if(details instanceof HTMLDetailsElement){details.open=true;details.scrollIntoView({block:'nearest'})}
  })
  return ()=>cancelAnimationFrame(frame)
 },[requested])
 if(latest&&!history.some(job=>job.id===latest.id))history.unshift(latest)
 const stale=draft&&draft.revision!==revision
 const settings={frequency,weekday,revision,hour:utcHour,enabled}
 const schedule=(frequency==='daily'?'Daily':days[weekday])+' at '+hour(utcHour)+' UTC'
 const running=active(latest)
 function clearPending(){
  try{sessionStorage.removeItem(slot)}catch{/* Reusing a stored key remains safe. */}
  setPending(null)
 }
 function edit(){
  setError('');setNotice('')
  setDraft({...settings,enabled:true})
 }
 async function submit(change?:CheckSettings){
  if(busy)return
  setBusy(true);setError('');setNotice('')
  try{
   if(change){
    await api(path+'/'+planId,change,'PATCH')
    setDraft(null)
    setNotice(change.enabled?'Schedule saved.':running?'Schedule paused. The current check will continue.':'Schedule paused.')
   }else{
    // Persist before sending so a lost response can be reconciled with the same request.
    const idempotencyKey=pending??crypto.randomUUID()
    try{sessionStorage.setItem(slot,idempotencyKey)}catch{/* Keep the key for this view. */}
    setPending(idempotencyKey)
    const {id}=await api<{id:string}>(path+'/'+planId+'/run',{idempotencyKey})
    clearPending()
    setNotice('Check accepted · '+id.slice(0,8))
   }
  }catch(e){
   if(!change&&e instanceof ApiError&&e.status===409&&['ARCHIVE_KEY_REQUIRED','SANDBOX_UNAVAILABLE','VERSION_MISMATCH','CHECK_IN_PROGRESS','NO_SNAPSHOT','SNAPSHOT_UNAVAILABLE','CHECK_RUNNER_OFFLINE'].includes(e.code??''))clearPending()
   setError(e instanceof Error?e.message:'Request failed. Review the latest status.')
  }finally{
   await reload()
   setBusy(false)
  }
 }
 return <>
  <div className="pg-intro">
   <p><strong>{checkLabels[plan.engine]}</strong> · Verify the latest snapshot’s SHA-256 and preserve the runner’s free space. {description[plan.engine]}</p>
   {plan.blocked&&<p className="pg-warning" role="status">{errors[plan.blocked]}</p>}
   {!report.online&&<p className="pg-warning">New checks need an online runner. {report.heartbeatAt&&<>Last contact <Time value={report.heartbeatAt}/></>}</p>}
  </div>
  <div className="pg-layout">
   <div className="pg-settings">
    <label>Backup plan<select value={planId} disabled={busy||!!draft} onChange={event=>select(event.target.value)}>
     {Object.entries(checkLabels).map(([engine,label])=>{
      const group=report.plans.filter(p=>p.engine===engine)
      return group.length?<optgroup key={engine} label={label}>
       {group.map(p=><option key={p.planId} value={p.planId}>{p.name}{p.latest?.status==='failed'?' · Failed':active(p.latest)?' · In progress':p.enabled?' · Scheduled':''}</option>)}
      </optgroup>:null
     })}
    </select></label>
    <div className="pg-snapshot">
     <DatabaseBackup size={16} aria-hidden/>
     <div><strong>{plan.sourceName}</strong>
      {plan.artifactId?<><span>Latest snapshot{plan.artifactAt&&<> · <Time value={plan.artifactAt}/></>}</span><code>{plan.artifactId}</code></>:<span>No retained snapshot. Run a backup before checking.</span>}
     </div>
    </div>
    {draft?<form className="pg-edit" onSubmit={e=>{e.preventDefault();if(!stale&&!plan.blocked&&report.online)void submit(draft)}}>
     <div className="pg-fields">
      <label>Frequency<select disabled={busy} value={draft.frequency} onChange={e=>setDraft({...draft,frequency:e.target.value==='daily'?'daily':'weekly'})}>
       <option value="weekly">Weekly</option><option value="daily">Daily</option>
      </select></label>
      {draft.frequency==='weekly'&&<label>Day (UTC)<select disabled={busy} value={draft.weekday} onChange={e=>setDraft({...draft,weekday:Number(e.target.value)})}>
       {days.map((day,i)=><option key={day} value={i}>{day}</option>)}
      </select></label>}
      <label>Hour (UTC)<select disabled={busy} value={draft.hour} onChange={e=>setDraft({...draft,hour:Number(e.target.value)})}>
       {Array.from({length:24},(_,i)=><option key={i} value={i}>{hour(i)}</option>)}
      </select></label>
     </div>
     {stale&&<p role="alert" className="pg-warning">This schedule changed elsewhere. Cancel and reopen to review it.</p>}
     <div className="pg-actions">
      <button className="primary small" type="submit" disabled={busy||!!plan.blocked||!!stale||!report.online}>{enabled?'Save schedule':'Enable schedule'}</button>
      <button className="secondary small" type="button" disabled={busy} onClick={()=>{setDraft(null);setError('')}}>Cancel</button>
     </div>
    </form>:<>
     <div className="pg-snapshot">
      <CalendarClock size={16} aria-hidden/>
      <div><strong>{enabled?schedule:revision?'Paused · '+schedule:'No schedule'}</strong>
       {enabled&&plan.nextDue&&<span>Next check · <Time value={plan.nextDue}/></span>}
      </div>
     </div>
     <div className="pg-actions">
      {canRun&&<button type="button" className="primary small" disabled={busy||!report.online||(!pending&&(!!plan.blocked||running||!plan.artifactId))} onClick={()=>void submit()}>
       <Play size={13}/>{pending?'Retry request':'Run now'}
      </button>}
      {canEdit&&<>
       <button type="button" className="secondary small" disabled={busy||!!plan.blocked||!report.online} onClick={edit}>Edit schedule</button>
       {enabled&&<button type="button" className="secondary small" disabled={busy} onClick={()=>void submit({...settings,enabled:false})}><Pause size={13}/>Pause</button>}
      </>}
     </div>
     {pending&&!busy&&<p className="pg-warning">Retry uses the original request key. It can start the check if the first request never arrived.</p>}
    </>}
    {error&&<p className="pg-failure" role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
   </div>
   <div className="pg-history">
    <h3>Recent checks</h3>
    {requested&&!history.some(j=>j.id===requested)&&<p>The selected check is outside recent history.</p>}
    {!history.length?<p>No recent checks for this plan.</p>:
      <ul>{(showAll?history:history.slice(0,3)).map(job=><CheckRow key={job.id} engine={plan.engine} job={job} current={plan.artifactId}/>)}</ul>}
    {history.length>3&&<button className="secondary small" type="button" aria-expanded={showAll} onClick={()=>setShowAll(!showAll)}>
     {showAll?'Show latest three':'Show '+history.length+' recent checks'}
    </button>}
   </div>
  </div>
 </>
}

function CheckRow({job,current,engine}:{engine:CheckEngine;job:CheckJob;current:string|null}){
 const when=job.finishedAt??job.startedAt??job.createdAt
 const unit=(n:number,label:string)=>n.toLocaleString()+' '+label+(n===1?'':'s')
 const counts=job.tables===null||job.rows===null?null:
   engine==='restic-tar'?unit(job.rows,'file'):engine==='disk-image'?'Image read back':
   engine==='mongodb'?unit(job.tables,'collection')+' · '+unit(job.rows,'document'):
   unit(job.tables,'table')+' · '+unit(job.rows,'row')
 return <li>
  <details id={'restore-check-'+job.id}>
   <summary>
    <span><Time value={when}/><small>{job.artifactId?(job.artifactId===current?'Latest snapshot':'Previous snapshot')+' · '+job.artifactId.slice(0,8):'No snapshot'}</small>
     {job.status==='succeeded'&&job.sha256&&<small className="pg-online">SHA-256 matched{counts&&' · '+counts}</small>}
     {job.error&&<small className="pg-failure">{errors[job.error]??job.error.replaceAll('_',' ')}</small>}
    </span>
    <Badge status={job.status}/><ChevronDown aria-hidden size={15}/>
   </summary>
   <dl>
    <dt>Check ID</dt><dd><code>{job.id}</code></dd>
    {job.artifactId&&<><dt>Snapshot ID</dt><dd><code>{job.artifactId}</code></dd></>}
    {job.startedAt&&job.finishedAt&&<><dt>Duration</dt><dd>{duration({started_at:job.startedAt,finished_at:job.finishedAt})}</dd></>}
    {job.size!==null&&<><dt>Archive size</dt><dd>{bytes(job.size)}</dd></>}
    {job.status==='succeeded'&&job.sha256&&<><dt>SHA-256</dt><dd><code>{job.sha256}</code></dd></>}
    {job.error&&<><dt>Error</dt><dd><code>{job.error}</code></dd></>}
   </dl>
  </details>
 </li>
}
