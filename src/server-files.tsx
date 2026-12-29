import {useEffect,useState,type FormEvent} from 'react'
import {useQuery} from '@tanstack/react-query'
import {Link,useLocation} from '@tanstack/react-router'
import {Archive,ArrowUpRight,Check,ChevronDown,Clock,Copy,Database,ExternalLink,Folder,HardDrive,KeyRound,LoaderCircle,Play,Plus,ScanSearch,Server} from 'lucide-react'
import {engineName} from '../shared/engines'
import type {Discovery} from '../shared/server-discovery'
import {api,ApiError,type Connection} from './state'
import {readPendingBackups,writePendingBackups,type PendingBackups} from './pending-backups'
import {planTime} from './plan-connections'
import {Badge,bytes,date,Empty,Modal,Submit} from './ui'
import {fileRunRefused,type FolderChoice,type ServerPlanReview} from './server-plan-intent'
import './server-files.css'

type Worker={id:string;name:string;roots:string[];status:'online'|'offline'|'revoked';heartbeatAt:string|null;version:string|null;discovery?:Discovery|null}
type OpenConnection=(kind:Connection['kind'],choice?:FolderChoice)=>void
type FilePlan={id:string;name:string;workerId:string;root:string;storageId:string;cron:string|null;timezone:string;enabled:boolean;nextDue:string|null;latest?:FileJob|null;active?:FileJob|null}
type FileJob={id:string;format:'restic-tar'|'disk-image'|null;manifestSha256:string|null;partCount:number;uploadedBytes:number;planId:string;status:'queued'|'running'|'uploading'|'succeeded'|'failed'|'interrupted'|'skipped';createdAt:string;finishedAt:string|null;dueAt:string|null;sha256:string|null;size:number|null;fileId:string|null;errorCode:string|null}
export type FileOverview={owner:boolean;workers:Worker[];plans:FilePlan[];jobs:FileJob[]}
type Editor={kind:'worker'}|{kind:'plan';plan?:FilePlan;choice?:FolderChoice&{storageId?:string}}|{kind:'archive';job:FileJob}
const base='/server-files',guide='https://github.com/grootbro/steelkeep/blob/main/docs/server-file-recovery.md'
const imageGuide='https://github.com/grootbro/steelkeep/blob/main/docs/disk-images.md'
const imageWorker=(w?:Worker)=>w?.version==='2-image'
const databaseFolder=(worker:Worker|undefined,root:string)=>worker?.discovery?.folders.some(f=>f.root===root&&f.kinds.includes('database'))===true
const active=(job:FileJob)=>['queued','running','uploading'].includes(job.status)
const confirmed=(error:unknown)=>error instanceof ApiError&&error.status>=400&&error.status<500&&error.status!==408
const rejectedRun=(error:unknown)=>error instanceof ApiError&&fileRunRefused(error.status,error.code)
function phase(job:FileJob){
  if(job.status==='queued')return 'Waiting for worker'
  if(job.status==='uploading'&&job.sha256)return 'Verifying archive'
  if(job.partCount)return `${bytes(job.uploadedBytes)} · ${job.partCount} ${job.partCount===1?'part':'parts'} verified`
  return job.status==='uploading'?'Sending to Drive':'Preparing archive'
}
const message=(error:unknown)=>error instanceof Error?error.message:'Request failed.'
const canRecover=(job:FileJob)=>job.status==='succeeded'&&!!job.fileId&&!!job.sha256&&/^[0-9a-f]{64}$/i.test(job.sha256)

export function ServerFiles({actor,connections,canConfigure,canRun,onConnection,review,onReviewed,loadingConnections}:{review?:ServerPlanReview;onReviewed:()=>void;loadingConnections:boolean;actor:string;connections:Connection[];canConfigure:boolean;canRun:boolean;onConnection:OpenConnection}){
  const [editor,setEditor]=useState<Editor|null>(null)
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('')
  const query=useQuery({
    queryKey:['server-files',actor],queryFn:()=>api<FileOverview>(base),
    refetchInterval:q=>q.state.error instanceof ApiError&&[401,403,404].includes(q.state.error.status)?false:q.state.data?.jobs.some(active)||q.state.data?.plans.some(p=>p.active)?3000:15000,
  })
  // Keep these run keys separate from database plan requests across page reloads.
  const pendingActor='server-files/'+actor
  const pending=useQuery({queryKey:['pending-file-backups',actor],queryFn:()=>readPendingBackups(window.sessionStorage,pendingActor),enabled:canRun,staleTime:Infinity})
  const data=query.data
  const hash=useLocation({select:location=>location.hash.replace(/^#/,'')})
  const selectedId=/^server-job-([0-9a-f-]{36})$/i.exec(hash)?.[1]
  const outsideWindow=!!data&&!!selectedId&&!data.jobs.some(job=>job.id===selectedId)
  const detail=useQuery({
    queryKey:['server-files',actor,'job',selectedId],queryFn:()=>api<FileJob>(base+'/jobs/'+selectedId),
    enabled:outsideWindow&&!query.error,
    refetchInterval:q=>outsideWindow&&!q.state.error&&q.state.data&&active(q.state.data)?3000:false,
  })
  const pinned=outsideWindow&&!detail.error?detail.data:undefined
  const target=data?.workers.some(worker=>'worker-'+worker.id===hash)||data?.plans.some(plan=>'plan-'+plan.id===hash)||data?.jobs.some(job=>'server-job-'+job.id===hash)||pinned?hash:null
  useEffect(()=>{
    if(!target)return
    const frame=requestAnimationFrame(()=>document.getElementById(target)?.scrollIntoView({block:'center'}))
    return ()=>cancelAnimationFrame(frame)
  },[target])
  useEffect(()=>{
    if(!review||!canConfigure||loadingConnections||query.isFetching||!data||query.error||editor)return
    const worker=data.workers.find(item=>item.id===review.workerId)
    const store=connections.find(item=>item.id===review.storageId)
    onReviewed()
    if(!worker||worker.status!=='online'||imageWorker(worker)||!worker.roots.includes(review.root)||databaseFolder(worker,review.root)){
      setNotice('Storage saved. Check that the worker is online and still offers this folder before creating a plan.')
    }else if(store?.kind!=='google_drive_storage'||store.config.readOnly||store.config.readOnlyRecovery){
      setNotice('Storage saved. Refresh the workspace to check storage access before creating a plan.')
    }else if(data.plans.some(p=>p.workerId===review.workerId&&p.root===review.root&&p.storageId===review.storageId)){
      setNotice('A plan already exists for this folder and storage. Review it under Server backup plans.')
    }else setEditor({kind:'plan',choice:review})
  },[review,canConfigure,loadingConnections,query.isFetching,data,query.error,editor,connections,onReviewed])
  if(query.error&&(!data||query.error instanceof ApiError&&[401,403,404].includes(query.error.status)))return <div className="notice error" role="alert">{query.error.message}<button className="secondary small" onClick={()=>void query.refetch()}>Retry</button></div>
  if(!data)return <p className="panel-empty" role="status">Loading servers…</p>
  const {workers,plans}=data
  const jobs=pinned?[pinned,...data.jobs]:data.jobs
  const runningPlans=plans.filter(plan=>plan.active)
  const owner=data.owner&&canConfigure
  const devices=workers.filter(worker=>worker.status==='online'&&worker.roots.some(root=>!databaseFolder(worker,root)))
  const stores=connections.filter(row=>row.kind==='google_drive_storage'&&!row.config.readOnly&&!row.config.readOnlyRecovery)
  const close=()=>{if(!busy)setEditor(null)}
  const reload=()=>{void query.refetch()}
  const done=()=>{setEditor(null);reload()}
  async function revoke(worker:Worker){
    if(busy||!window.confirm(`Revoke access for “${worker.name}”? Linked plans will pause and pending jobs will be interrupted. Existing archives stay in Drive.`))return
    setBusy(true);setNotice('')
    try{await api(`${base}/workers/${worker.id}/revoke`,{})}
    catch(error){setNotice(message(error))}
    finally{setBusy(false);reload()}
  }
  async function run(plan:FilePlan){
    if(busy||!pending.data)return
    const id=plan.id
    let sent=false
    function update(change:(saved:PendingBackups)=>void){
      const saved=readPendingBackups(window.sessionStorage,pendingActor)
      change(saved)
      writePendingBackups(window.sessionStorage,pendingActor,saved)
      void pending.refetch()
    }
    setBusy(true);setNotice('')
    try{
      const key=pending.data[id]?.key??crypto.randomUUID()
      update(saved=>{saved[id]={key}})
      sent=true
      await api(`${base}/plans/${id}/run`,{idempotencyKey:key})
      update(saved=>{delete saved[id]})
    }catch(error){
      if(sent&&rejectedRun(error)){
        try{update(saved=>{delete saved[id]})}catch{/* Preserve the key if the browser refuses to clear it. */}
      }
      setNotice(sent&&!rejectedRun(error)?'Run result unconfirmed. Use Recover result to check the same request.':message(error))
    }finally{setBusy(false);reload()}
  }
  const planBlock=!devices.length?'An online worker must report an eligible folder or disk set.':!stores.length?'Connect writable Google Drive storage first.':null
  return <div className="server-files">
    {outsideWindow&&detail.error&&<div className="notice error" role="alert">Could not open the requested job. {detail.error.message}<button className="secondary small" onClick={()=>void detail.refetch()}>Retry</button></div>}
    {outsideWindow&&detail.isFetching&&!detail.data&&<p role="status" className="muted">Opening server job…</p>}
    {query.error&&<div className="notice error" role="alert">Displayed data may be stale. {query.error.message}<button className="secondary small" onClick={reload}>Retry</button></div>}
    {notice&&<div className="notice error" role="alert">{notice}<button className="secondary small" onClick={()=>setNotice('')}>Dismiss</button></div>}
    {runningPlans.length>0&&<section className="panel sf-live" aria-label="Active server backups">
      {runningPlans.map(plan=><Link key={plan.id} to="/$section" params={{section:'servers'}} hash={'server-job-'+plan.active!.id}>
        <LoaderCircle className="spin" size={15} aria-hidden="true"/><strong>{plan.name}</strong>
        <span>{phase(plan.active!)}</span><ArrowUpRight size={14} aria-hidden="true"/>
      </Link>)}
    </section>}
    <section className="panel">
      <div className="panel-heading"><div><h2>Remote workers</h2><p>{workers.filter(w=>w.status==='online').length} online · {workers.length} registered · Last checked {date(new Date(query.dataUpdatedAt).toISOString())}</p></div>
        <div className="actions"><Guide/><Guide image/>{owner&&<button className="primary small" onClick={()=>setEditor({kind:'worker'})}><Plus size={14}/>Add worker</button>}</div>
      </div>
      {!workers.length?<Empty compact icon={<Server size={22}/>} heading="Connect a Linux server">{owner?'Add a worker and select approved folders or read-only disk snapshots. The worker connects over HTTPS.':'An installation owner can enroll a worker to back up server files.'}</Empty>:
      <ul className="sf-list">{workers.map(worker=><li key={worker.id} id={'worker-'+worker.id} className="sf-worker">
        <div className="sf-name"><span className="connection-icon violet"><Server size={18}/></span><div><strong>{worker.name}</strong><small>{imageWorker(worker)?'Disk images':worker.version?'Folders · v'+worker.version:'Awaiting setup'} · {worker.id.slice(0,8)}</small></div></div>
        <div><Badge status={worker.status}/><small>{worker.heartbeatAt?'Last seen '+date(worker.heartbeatAt):'No heartbeat received'}</small></div>
        <div className="sf-roots">{worker.roots.length?worker.roots.map(root=>{
          const plan=plans.find(p=>p.workerId===worker.id&&p.root===root&&p.enabled)
          const label=<code>{imageWorker(worker)?<HardDrive size={12}/>:<Folder size={12}/>}{root}</code>
          return plan?<a className="sf-root" href={'#plan-'+plan.id} aria-label={root+' · Go to '+plan.name} key={root}>{label}</a>:<span key={root}>{label}</span>
        }):<span className="muted">No sources reported</span>}</div>
        {owner&&worker.status!=='revoked'&&<button className="secondary small" disabled={busy} onClick={()=>void revoke(worker)}>Revoke</button>}
        {!imageWorker(worker)&&worker.status!=='revoked'&&<DiscoveryReport worker={worker} plans={plans} hasStorage={!!stores.length} stale={!!query.error}
          canConfigure={canConfigure} busy={busy} onConnection={onConnection} onPlan={choice=>setEditor({kind:'plan',choice})}/>}
      </li>)}</ul>}
    </section>
    <section className="panel">
      <div className="panel-heading"><div><h2>Server backup plans</h2><p>Encrypted folders and disk images · Google Drive</p></div>
        {canConfigure&&<button className="secondary small" disabled={!!planBlock||busy} onClick={()=>setEditor({kind:'plan'})}><Plus size={14}/>Create server plan</button>}
      </div>
      {canConfigure&&planBlock&&<p className="sf-hint">{planBlock} {!stores.length&&<Link to="/$section" params={{section:'connections'}}>Open connections</Link>}</p>}
      {pending.error&&<p className="form-error" role="alert">{pending.error.message}</p>}
      {plans.length?<ul className="sf-list">{plans.map(plan=>{
        const worker=workers.find(w=>w.id===plan.workerId),storage=connections.find(c=>c.id===plan.storageId)
        const blocked=worker?.status!=='online'?'Worker '+(worker?.status??'unavailable'):!worker.roots.includes(plan.root)?'Source unavailable':databaseFolder(worker,plan.root)?'Database files detected. Use a database connection.':!storage?'Storage unavailable':''
        const latest=plan.latest??jobs.find(j=>j.planId===plan.id)
        const running=plan.active??jobs.find(j=>j.planId===plan.id&&active(j)),recover=!!pending.data?.[plan.id]
        return <li className="sf-plan" id={'plan-'+plan.id} key={plan.id}>
          <div className="sf-name"><span className="connection-icon blue">{imageWorker(worker)?<HardDrive size={18}/>:<Folder size={18}/>} </span><div><strong>{plan.name}</strong><small>{worker?.name??'Unknown worker'} / {plan.root} → {storage?.name??'Unknown storage'}</small></div></div>
          <div><div className="sf-label">{!plan.enabled&&<Badge status="paused"/>}{plan.cron?<code>{plan.cron}</code>:'Manual only'}</div>
            {plan.cron&&<small>{plan.enabled&&plan.nextDue?'Next '+planTime(plan.nextDue,plan.timezone)+' · ':''}{plan.timezone}</small>}
            {blocked&&<small className="sf-warning">{blocked}</small>}
            {latest&&<Link className="sf-activity" to="/$section" params={{section:'servers'}} hash={'server-job-'+latest.id}>Latest <Badge status={latest.status}/><span>{active(latest)?phase(latest):date(latest.finishedAt??latest.createdAt)}</span></Link>}
          </div>
          <div className="actions">
            {canConfigure&&!imageWorker(worker)&&<button className="secondary small" disabled={busy||!worker||worker.status==='revoked'} onClick={()=>setEditor({kind:'plan',plan})}><Clock size={14}/>Schedule</button>}
            {canRun&&<button className="primary small" disabled={busy||!pending.data||!!pending.error||(!recover&&(!plan.enabled||!!blocked||!!running))} onClick={()=>void run(plan)}>{running&&!recover?<LoaderCircle size={14} className="spin"/>:<Play size={14}/>}{recover?'Recover result':running?'In progress':'Run now'}</button>}
          </div>
        </li>
      })}</ul>:(!canConfigure||!planBlock)&&<p className="panel-empty">No server plans yet.</p>}
    </section>
    <section className="panel">
      <div className="panel-heading"><div><h2>Server backup history</h2><p>Latest 100 jobs · Archive checks and offline recovery</p></div><Archive size={18}/></div>
      {jobs.length?<ul className="sf-list">{jobs.map(job=><li className="sf-job" key={job.id} id={'server-job-'+job.id} tabIndex={-1}>
        <div>{pinned===job&&<small className="sf-pin">Selected job · outside recent history</small>}<a className="sf-link" href={'#plan-'+job.planId}><strong>{plans.find(p=>p.id===job.planId)?.name??job.planId}</strong></a><small>{job.dueAt?'Scheduled '+date(job.dueAt):'Manual · '+date(job.createdAt)} · <a className="sf-link" href={'#server-job-'+job.id}>{job.id.slice(0,8)}</a></small></div>
        <div><Badge status={job.status}/>{active(job)&&<small>{phase(job)}</small>}{job.errorCode&&<small className="sf-warning">{job.errorCode}</small>}</div>
        <div>{(job.size!==null||job.uploadedBytes>0)&&<span className="numeric">{bytes(job.size??job.uploadedBytes)}</span>}
          {job.partCount>0&&<small>{job.format==='disk-image'?'Disk image':'Folder'} · {job.partCount} {job.partCount===1?'part':'parts'} verified</small>}{job.finishedAt&&<small>Finished {date(job.finishedAt)}</small>}</div>
        {canRecover(job)&&<button className="secondary small" onClick={()=>setEditor({kind:'archive',job})}>View archive<ArrowUpRight size={14}/></button>}
      </li>)}</ul>:<p className="panel-empty">Run a server plan to see its status and archive here.</p>}
    </section>
    {editor?.kind==='worker'&&owner&&<Modal title="Add worker" onClose={close}><Enroll busy={busy} setBusy={setBusy} reload={reload} close={close}/></Modal>}
    {editor?.kind==='plan'&&canConfigure&&<Modal title={editor.plan?'Edit file schedule':'Create server plan'} onClose={close}><PlanForm plan={editor.plan} choice={editor.choice} devices={devices} stores={stores} busy={busy} setBusy={setBusy} done={done} reload={reload}/></Modal>}
    {editor?.kind==='archive'&&<Modal title={editor.job.format==='disk-image'?'Recover disk images':'Recover server files'} onClose={close}><ArchiveDetails job={editor.job}/></Modal>}
  </div>
}

const folderLabels={uploads:'Uploads',compose:'Compose',config:'Configuration',database:'Database files'}

function DiscoveryReport({worker,plans,hasStorage,stale,canConfigure,busy,onConnection,onPlan}:{
  worker:Worker;plans:FilePlan[];hasStorage:boolean;stale:boolean;canConfigure:boolean;busy:boolean;onConnection:OpenConnection;onPlan:(choice:FolderChoice)=>void
}){
  const report=worker.discovery
  const offline=worker.status!=='online'||stale
  const folders=report?.folders.filter(f=>worker.roots.includes(f.root))??[]
  const engines=report?.engines??[]
  const counts=report&&[
    engines.length&&`${engines.length} database engine${engines.length===1?'':'s'}`,
    folders.length&&`${folders.length} folder${folders.length===1?'':'s'}`,
    report.containers&&`${report.containers} visible container${report.containers===1?'':'s'}`,
  ].filter(Boolean).join(' · ')
  return <details className="sf-discovery">
    <summary>
      <ScanSearch size={15} aria-hidden="true"/>Discovery
      <span>{report?counts||'No matches':worker.version?'Off':'Waiting for first report'}</span>
      {report&&offline&&<span className="sf-warning">Last known report</span>}
      {report?.partial&&<span className="sf-warning">Partial</span>}
      <ChevronDown size={15} aria-hidden="true"/>
    </summary>
    {!report?<p>To opt in, add <code>--discover</code> to the updated folder worker’s start command on the server. It reports engine types, visible container counts and folder categories for approved aliases. <Guide/></p>:<>
      <p>Observed {date(report.observedAt)}. {offline?'Waiting for a fresh worker report. ':''}{report.partial?'Some resources were outside the worker’s view. ':''}
        {engines.length?'Review connection details before saving. An engine match cannot identify a specific database.':folders.length?'Check each folder before creating a plan.':'No database engines or folder categories were recognized in the worker’s view.'}
      </p>
      {engines.map(kind=><div className="sf-finding" key={kind}>
        <Database size={15} aria-hidden="true"/>
        <div><strong>{engineName(kind)}</strong><small>{kind==='sqlite'?'Confirm the database file on the backup worker.':'Confirm the database address and credentials.'}</small></div>
        {canConfigure&&<button className="secondary small" disabled={offline||busy} aria-label={'Add '+engineName(kind)+' connection'} onClick={()=>onConnection(kind)}>Add connection</button>}
      </div>)}
      {folders.map(({root,kinds})=>{
        const database=kinds.includes('database')
        const existing=plans.filter(p=>p.workerId===worker.id&&p.root===root)
        return <div className="sf-finding" key={'folder-'+root}>
          <Folder size={15} aria-hidden="true"/>
          <div><strong>{root}</strong><small>{kinds.map(kind=>folderLabels[kind]).join(' · ')}</small>
            {database&&<small className="sf-warning">Use a database connection to protect live data.</small>}
          </div>
          {database?<Link className="sf-guide" to="/$section" params={{section:'connections'}}>View connections</Link>:
            existing.length?<div className="sf-plan-links">{existing.map(p=><Link className="sf-guide" key={p.id} to="/$section" params={{section:'servers'}} hash={'plan-'+p.id}>{p.name}{!p.enabled?' · Paused':!p.cron?' · Manual':''}</Link>)}</div>:
            canConfigure&&(hasStorage?<button className="secondary small" disabled={offline||busy} aria-label={'Review plan for '+root} onClick={()=>onPlan({workerId:worker.id,root})}>Review plan</button>:
              <button className="secondary small" disabled={offline||busy} onClick={()=>onConnection('google_drive',{workerId:worker.id,root})}>Connect Drive</button>)}
        </div>
      })}
    </>}
  </details>
}

function Guide({image=false}:{image?:boolean}){return <a className="sf-guide" href={image?imageGuide:guide} target="_blank" rel="noreferrer">{image?'Disk images':'Folders'}<ExternalLink size={13}/></a>}
type FormActions={busy:boolean;setBusy:(busy:boolean)=>void;reload:()=>void}
const folder='/etc/steelkeep-worker'
function Enroll({busy,setBusy,close,reload}:FormActions&{close:()=>void}){
  const [issued,setIssued]=useState<{id:string;token:string}|null>(null),[error,setError]=useState(''),[copied,setCopied]=useState(false)
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault()
    if(busy||issued)return
    const name=String(new FormData(event.currentTarget).get('name')).trim()
    setBusy(true);setError('')
    try{setIssued(await api<{id:string;token:string}>(base+'/workers',{name}))}
    catch(error){setError(confirmed(error)?message(error):'Enrollment is unconfirmed. Check the worker list and revoke the new worker if its token was lost.')}
    finally{setBusy(false);reload()}
  }
  return issued?<div className="issued-token sf-credential">
    <h3><KeyRound size={17}/>Save the worker token now</h3>
    <p>Closing this window discards the token. On the server, save it in <code>{folder}/token</code> with mode 0600.</p>
    <label>Worker token<input className="mono" readOnly value={issued.token} autoComplete="off" spellCheck={false} onFocus={event=>event.currentTarget.select()}/></label>
    <button className="secondary small" onClick={async()=>{try{await navigator.clipboard.writeText(issued.token);setCopied(true);setError('')}catch{setError('Select the token and copy it manually.')}}}>{copied?<Check size={14}/>:<Copy size={14}/>}{copied?'Copied':'Copy token'}</button>
    {error&&<p role="alert" className="form-error">{error}</p>}
    <p>For folders, use Restic and a separate recovery password. For whole disks, use read-only snapshots and an age public key. Keep the decryption key off the server.</p>
    <p>In the worker configuration, set <code>origin</code> to <code>{window.location.protocol==='https:'?window.location.origin:'https://your-steelkeep-host'}</code> and choose the source aliases this worker can report.</p>
    <p>Optional discovery · Start the folder worker with <code>--discover</code> to review database engines, visible container counts and folder categories here.</p>
    <div className="actions"><Guide/><Guide image/></div>
    <div className="form-bottom"><span>Save the token before closing</span><button className="primary" onClick={close}>I saved the token</button></div>
  </div>:<form onSubmit={submit}>
    <label>Worker name<input name="name" maxLength={80} placeholder="Production uploads" required/></label>
    <p className="form-hint">Each Linux worker makes outbound HTTPS requests to Steelkeep. Choose folders or disk snapshots on the server. Only their aliases are shown here.</p>
    {error&&<p role="alert" className="form-error">{error}</p>}
    <div className="form-bottom"><span>Token shown once</span><Submit busy={busy}>Create worker</Submit></div>
  </form>
}

function PlanForm({plan,choice,devices,stores,busy,setBusy,done,reload}:FormActions&{plan?:FilePlan;choice?:FolderChoice&{storageId?:string};devices:Worker[];stores:Connection[];done:()=>void}){
  const [workerId,setWorkerId]=useState(choice?.workerId??(devices.length===1?devices[0].id:'')),[root,setRoot]=useState(choice?.root??'')
  const [storageId,setStorageId]=useState(choice?.storageId??(stores.length===1?stores[0].id:''))
  const [scheduled,setScheduled]=useState(!!plan?.cron),[cron,setCron]=useState(plan?.cron??'0 2 * * *')
  const [timezone,setTimezone]=useState(plan?.timezone??Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [error,setError]=useState(''),[uncertain,setUncertain]=useState(false)
  const worker=devices.find(w=>w.id===workerId)
  const image=!plan&&imageWorker(worker)
  const ready=!!plan||!!worker?.roots.includes(root)&&!databaseFolder(worker,root)&&stores.some(s=>s.id===storageId)
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault()
    if(busy||!ready||uncertain)return
    const form=new FormData(event.currentTarget),schedule={cron:scheduled&&!image?cron.trim():null,timezone:timezone.trim()}
    if(scheduled&&!schedule.cron){setError('Enter a cron expression or choose manual runs.');return}
    setBusy(true);setError('')
    try{
      if(plan)await api(`${base}/plans/${plan.id}/schedule`,{...schedule,enabled:form.has('enabled'),expected:{enabled:plan.enabled,cron:plan.cron,timezone:plan.timezone}})
      else await api(base+'/plans',{...schedule,name:String(form.get('name')).trim(),root,workerId,storageId})
      done()
    }catch(error){
      if(error instanceof ApiError&&error.code==='SCHEDULE_CHANGED'){setUncertain(true);setError(error.message);reload()}
      else if(confirmed(error))setError(message(error))
      else{setUncertain(true);setError('The save result is unknown. Close this dialog and check the plan list before trying again.');reload()}
    }finally{setBusy(false)}
  }
  return <form onSubmit={submit}>
    {plan?<h3>{plan.name}</h3>:<div className="form-section">
      <label>Plan name<input name="name" maxLength={80} required defaultValue={choice?.root} placeholder="Daily documents"/></label>
      <div className="field-pair">
        <label>Worker<select value={workerId} required onChange={e=>{setWorkerId(e.target.value);setRoot('');setScheduled(false)}}>{!worker&&<option value="">Choose an online worker</option>}{devices.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
        <label>{image?'Disk set':'Folder alias'}<select value={root} onChange={e=>setRoot(e.target.value)} required disabled={!worker}>{!worker?.roots.includes(root)&&<option value="">Choose source</option>}{worker?.roots.map(root=><option key={root} value={root} disabled={databaseFolder(worker,root)}>{root}{databaseFolder(worker,root)?' · Database files':''}</option>)}</select></label>
      </div>
      <label>Google Drive storage<select value={storageId} onChange={e=>setStorageId(e.target.value)} required>{!stores.some(s=>s.id===storageId)&&<option value="">Choose storage</option>}{stores.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      <p className="form-hint">{image?'Each run captures the prepared disk set once. Prepare fresh read-only snapshots before the next run.':'Use regular files. Keep live database directories outside the selected folder.'}</p>
    </div>}
    <div className="form-section">
      {plan&&<label className="checkbox"><input name="enabled" type="checkbox" defaultChecked={plan.enabled}/>Enable this plan</label>}
      {!image&&<label className="checkbox"><input type="checkbox" checked={scheduled} onChange={e=>setScheduled(e.target.checked)}/>Run on a schedule</label>}
      {scheduled&&<>
        <div className="schedule-presets" role="group" aria-label="Schedule presets">{[['Daily at 02:00','0 2 * * *'],['Sunday at 03:00','0 3 * * 0']].map(([label,value])=><button key={value} type="button" aria-pressed={cron===value} onClick={()=>setCron(value)}>{label}</button>)}</div>
        <div className="field-pair">
          <label>Cron expression<input required maxLength={80} value={cron} onChange={e=>setCron(e.target.value)}/></label>
          <label>Timezone<input required maxLength={80} value={timezone} onChange={e=>setTimezone(e.target.value)} placeholder="Asia/Bangkok"/></label>
        </div>
        <p className="form-hint">Five fields in the selected timezone — minute, hour, day, month, weekday.</p>
      </>}
    </div>
    {error&&<p className="form-error" role="alert">{error}</p>}
    <div className="form-bottom"><span>{!ready?'Choose a worker, source and storage':scheduled?'Schedule uses the selected timezone':'Manual runs only'}</span><Submit busy={busy} disabled={!ready||uncertain}>{plan?'Save schedule':'Create plan'}</Submit></div>
  </form>
}

function ArchiveDetails({job}:{job:FileJob}){
  if(job.manifestSha256&&job.partCount>0){
    const image=job.format==='disk-image'
    const command='python3 scripts/steelkeep-assemble.py --manifest manifest.json --manifest-sha256 '+job.manifestSha256+' --sha256 '+job.sha256+' --parts /recovery/parts '
    return <div className="sf-archive">
      <p>{job.partCount} verified parts · {bytes(job.size!)}. Save the manifest as <code>manifest.json</code> and place its parts in <code>/recovery/parts</code>. Keep both hashes with your recovery key.</p>
      <a className="primary small" href={'https://drive.google.com/open?id='+encodeURIComponent(job.fileId!)} target="_blank" rel="noreferrer">Open manifest in Drive<ArrowUpRight size={14}/></a>
      <div><strong>Archive SHA-256</strong><code>{job.sha256}</code></div>
      <div><strong>Manifest SHA-256</strong><code>{job.manifestSha256}</code></div>
      <p>{image?'Recover to a new private directory with your age identity. Boot only in an isolated network after verification.':'Reassemble the archive and restore to a fresh directory using the original Restic password.'}</p>
      <pre className="sf-command">{image?'set -o pipefail\n'+command+'--stdout | python3 scripts/steelkeep-image.py restore --identity /recovery/key.txt --sha256 '+job.sha256+' --target /recovery/disks':command+'--output /recovery/archive.tar &&\npython3 scripts/steelkeep-file-worker.py restore --archive /recovery/archive.tar --sha256 '+job.sha256+' --password-file /recovery/password --target /recovery/files'}</pre>
      <div className="actions"><Guide image={image}/><a className="sf-guide" href="https://github.com/grootbro/steelkeep/blob/main/docs/assemble.md" target="_blank" rel="noreferrer">Download by Drive ID<ExternalLink size={13}/></a></div>
    </div>
  }
  return <div className="sf-archive">
    <p>Download the encrypted archive and save it as <code>archive.tar</code>. Use the original recovery password on a trusted Linux machine with Restic installed.</p>
    <a className="primary small" href={'https://drive.google.com/open?id='+encodeURIComponent(job.fileId!)} target="_blank" rel="noreferrer">Open in Drive<ArrowUpRight size={14}/></a>
    <div><strong>Archive SHA-256</strong><code>{job.sha256}</code></div>
    <p>Choose a new recovery directory. The command checks the archive hash before restoring. Keep the recovered files separate from live data until you review them.</p>
    <pre className="sf-command">python3 scripts/steelkeep-file-worker.py restore --archive archive.tar --sha256 {job.sha256} --password-file {folder}/recovery-password --target /srv/restore-{job.id.slice(0,8)}</pre>
    <Guide/>
  </div>
}
