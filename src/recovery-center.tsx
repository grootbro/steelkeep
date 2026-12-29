import {useEffect,useRef,useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {ArrowUpRight,Check,ChevronRight,Cloud,Copy,Database,Download,Folder,HardDrive,History,Search,X} from 'lucide-react'
import type {RecoveryCatalog} from '../server/recovery-catalog'
import {engineName} from '../shared/engines'
import {api,type Artifact,type ArtifactCheck} from './state'
import {RecoveryHolds} from './recovery-holds'
import {RestoreChecks} from './restore-checks'
import {Badge,bytes,date,Empty,Modal} from './ui'
import {restoreEvidence} from './restore-evidence'
import {Link} from '@tanstack/react-router'
import './recovery-center.css'

type Point=RecoveryCatalog['rows'][number]
const types={database:['Databases',Database],drive:['Google Drive',Cloud],folder:['Folders',Folder],image:['Disk images',HardDrive]} as const
const format=(p:Point)=>p.kind==='image'?'Disk image':p.kind==='folder'?'Server folder':engineName(p.engine)
const archived=(p:Point)=>p.kind==='image'||p.kind==='folder'
const utc=(v:string)=>new Date(v).toLocaleString('en-GB',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'UTC'})
const shortUTC=(v:string)=>new Date(v).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'})

export function RecoveryCenter({actor,canRestore,canConfigure,onRestore,onJob,onChanged}:{actor:string;canRestore:boolean;canConfigure:boolean;onRestore:(a:Artifact)=>void;onJob:(id:string)=>void;onChanged:()=>void}){
 const [batch,setBatch]=useState<Point[]|null>(null)
 const [kind,setKind]=useState(''),[day,setDay]=useState(''),[text,setText]=useState(''),[search,setSearch]=useState('')
 const [source,setSource]=useState<Point|null>(null),[offset,setOffset]=useState(0),[selected,setSelected]=useState<Point|null>(null)
 useEffect(()=>{const timer=setTimeout(()=>{setSearch(text.trim());setOffset(0)},250);return ()=>clearTimeout(timer)},[text])
 const params=new URLSearchParams({offset:String(offset)})
 if(kind)params.set('kind',kind)
 if(day)params.set('day',day)
 if(source)params.set('sourceId',source.sourceId)
 if(search)params.set('search',search)
 const path='/recovery/catalog?'+params.toString()
 const list=useQuery({queryKey:['recovery-catalog',actor,path],queryFn:()=>api<RecoveryCatalog>(path),retry:false})
 const data=list.data,eligible=data?.rows.filter(p=>!archived(p))??[]
 const excluded=(data?.rows.length??0)-eligible.length
 function reset(){setOffset(0);setSource(null);setText('');setSearch('');setDay('');setKind('')}
 return <>
  <RecoveryHolds onSelectJob={onJob}/>
  <RestoreChecks actor={actor} canRun={canRestore} canEdit={canRestore&&canConfigure}/>
  <section className="panel rc-panel" aria-label="Recovery points">
   <div className="panel-heading"><div><h2>Recovery points</h2><p>Select a copy to review its checks and choose a destination.</p></div>
    <div className="actions rc-tools">
     {data&&<span className="rc-count" aria-live="polite">{data.total} {data.total===1?'copy':'copies'}</span>}
     {eligible.length>0&&<button type="button" className="secondary small" disabled={list.isFetching||!!list.error||text.trim()!==search} onClick={()=>setBatch(eligible)}>Check {eligible.length} {eligible.length===1?'snapshot':'snapshots'}</button>}
    </div>
   </div>
   <div className="rc-filters">
    <label className="rc-search"><Search size={16}/><input type="search" value={text} maxLength={100} aria-label="Search recovery points" placeholder="Search source, storage or SHA-256" onChange={e=>setText(e.target.value)}/></label>
    <select aria-label="Recovery type" value={kind} onChange={e=>{setKind(e.target.value);setSource(null);setOffset(0)}}>
      <option value="">All types</option>{Object.entries(types).map(([key,[title]])=><option value={key} key={key}>{title}</option>)}
    </select>
    <input type="date" aria-label="Backup day (UTC)" title="Backup day (UTC)" value={day} onChange={e=>{setDay(e.target.value);setOffset(0)}}/>
    {(text||kind||day||source)&&<button type="button" className="secondary small" onClick={reset}>Clear</button>}
   </div>
   {source&&<button className="secondary small rc-source" onClick={()=>{setSource(null);setOffset(0)}}>{source.name}<X size={14}/></button>}
   {list.error?<div className="notice error" role="alert">{list.error.message}<button className="secondary small" onClick={()=>void list.refetch()}>Retry</button></div>:
    !data?<p className="panel-empty" role="status">Loading recovery points…</p>:!data.rows.length?
     <Empty icon={<History size={22}/>} heading={kind||text||day||offset||source?'No matching copies':'No recovery points yet'} action={kind||text||day||offset||source?<button className="secondary" onClick={reset}>Show all copies</button>:undefined}>Retained snapshots and completed server archives appear here.</Empty>:
     <>
      {excluded>0&&<p className="rc-scope"><HardDrive size={14} aria-hidden="true"/>{excluded} server {excluded===1?'archive requires':'archives require'} offline verification. {eligible.length?'Excluded from this check.':'Open an archive for instructions.'}</p>}
      <div className="rc-grid rc-head" aria-hidden="true"><span>Source</span><span>Saved · UTC</span><span>Storage</span><span>Size</span><span>Availability</span><span>Restore evidence</span><span/></div>
      {data.rows.map(point=>{
       const Icon=types[point.kind][1]
       const checked=point.checkedAt&&point.checkedAt>point.createdAt?point.checkedAt:null
       return <button key={point.kind+point.id} className="rc-grid rc-row" onClick={()=>setSelected(point)}>
        <span className="rc-name"><span className={'rc-icon rc-'+point.kind}><Icon size={17}/></span><span><strong>{point.name}</strong><small>{format(point)}<span className="rc-inline-storage"> · {point.storage}</span></small></span></span>
        <time dateTime={point.createdAt}>{utc(point.createdAt)}</time><span className="rc-storage">{point.storage}</span>
        <span className="rc-size">{bytes(point.size)}</span>
        <span className="rc-status">{archived(point)?<span className="rc-published">Published</span>:<>
         <Badge status={point.availability??'unknown'}/>
         <small>{checked?<time dateTime={checked} title={utc(checked)+' UTC'}>Checked {shortUTC(checked)}</time>:'No separate check'}</small>
        </>}</span>
        <span className="rc-proof">{archived(point)&&!point.automatedCheckAt?'Not checked':<>
         {point.verifiedRestoreAt&&<><span><Check size={13} aria-hidden="true"/>Verified restore</span><time dateTime={point.verifiedRestoreAt} title={utc(point.verifiedRestoreAt)+' UTC'}>{shortUTC(point.verifiedRestoreAt)}</time></>}
         {point.automatedCheckAt&&<><span><Check size={13} aria-hidden="true"/>Isolated check</span><time dateTime={point.automatedCheckAt} title={utc(point.automatedCheckAt)+' UTC'}>{shortUTC(point.automatedCheckAt)}</time></>}
         {!point.verifiedRestoreAt&&!point.automatedCheckAt&&'No verified restore'}
        </>}</span>
        <ChevronRight size={16}/>
       </button>
      })}
      <div className="rc-footer"><span>Recorded status only · Times in UTC</span>
       {(offset>0||offset+data.rows.length<data.total)&&<div className="actions">
        <button className="secondary small" disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-12))}>Previous</button>
        <span>{offset+1}–{offset+data.rows.length} of {data.total}</span>
        <button className="secondary small" disabled={offset+data.rows.length>=data.total} onClick={()=>setOffset(offset+data.rows.length)}>Next</button>
       </div>}
      </div>
     </>}
  </section>
  {batch&&<CheckPage points={batch} onChanged={onChanged} close={()=>setBatch(null)}/>}
  {selected&&<Modal title={archived(selected)?'Recover on another server':'Review recovery point'} onClose={()=>setSelected(null)}>
    <PointDetails close={()=>setSelected(null)} point={data?.rows.find(row=>row.id===selected.id&&row.kind===selected.kind)??selected} actor={actor} canRestore={canRestore} onChanged={onChanged} onJob={id=>{setSelected(null);onJob(id)}} onRestore={a=>{setSelected(null);onRestore(a)}} onHistory={()=>{reset();setSource(selected);setSelected(null)}}/>
  </Modal>}
 </>
}

function CheckPage({points,onChanged,close}:{points:Point[];onChanged:()=>void;close:()=>void}){
 const stopped=useRef(false)
 const [started,setStarted]=useState(false)
 const [results,setResults]=useState<string[]>([])
 useEffect(()=>()=>{stopped.current=true},[])
 const complete=results.length===points.length
 async function check(){
   if(started)return
   stopped.current=false
   setStarted(true)
   try{
     for(const point of points){
       if(stopped.current)break
       let label:string
       try{
         const result=await api<ArtifactCheck>('/backups/'+point.id+'/check',{})
         label=result.stale?'Stale result':result.availability
       }catch(error){
         label='Check failed'
         if(error instanceof Error&&'status' in error&&[401,403].includes(Number(error.status)))stopped.current=true
       }
       setResults(previous=>[...previous,label])
     }
   }finally{onChanged()}
 }
 function dismiss(){stopped.current=true;close()}
 return <Modal title="Check storage on this page" onClose={dismiss}>
   <div className="rc-details">
    <p>Check the storage metadata for {points.length} {points.length===1?'snapshot':'snapshots'} without downloading or restoring data. Server archives are excluded.</p>
    <ul className="rc-checks">{points.map((p,i)=><li key={p.id}>
      <span>{p.name}<small>{utc(p.createdAt)} UTC · {p.storage}</small></span>
      <Badge status={results[i]??(started&&!stopped.current&&i===results.length?'checking':'pending')}/>
    </li>)}</ul>
    {started&&<p role="status">{results.length} of {points.length} checked · {results.filter(r=>r==='present').length} present{stopped.current&&!complete?' · Stopped':''}</p>}
    <div className="actions">
      {!started&&<button className="primary" onClick={()=>void check()}>Start check</button>}
      <button className="secondary" onClick={dismiss}>{started&&!complete&&!stopped.current?'Stop after current check':'Close'}</button>
    </div>
   </div>
 </Modal>
}

function PointDetails({point:p,close,actor,canRestore,onRestore,onChanged,onHistory,onJob}:{close:()=>void;onJob:(id:string)=>void;point:Point;actor:string;canRestore:boolean;onRestore:(a:Artifact)=>void;onChanged:()=>void;onHistory:()=>void}){
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState<ArtifactCheck>()
 const snapshot=useQuery({queryKey:['artifact',actor,p.id],queryFn:()=>api<Artifact>('/backups/'+p.id),enabled:!archived(p),retry:false})
 async function check(){
  setBusy(true);setError('');setResult(undefined)
  try{setResult(await api<ArtifactCheck>('/backups/'+p.id+'/check',{}));onChanged();await snapshot.refetch()}
  catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }
 const a=snapshot.data
 const last=a?.last_restore
 const evidence=restoreEvidence(last)
 return <div className="rc-details">
  <div><h3>{p.name}</h3><p>{format(p)} · {utc(p.createdAt)} UTC · {bytes(p.size)}</p><p>Stored in {p.storage}</p></div>
  <button className="rc-history" onClick={onHistory}><History size={14}/>All copies of this source</button>
  <div className="rc-hash"><span>Archive SHA-256</span><code>{p.sha256}</code>
   {p.manifestSha256&&<><span>Manifest SHA-256 · {p.partCount} parts</span><code>{p.manifestSha256}</code></>}
  </div>
  {archived(p)?<ServerRecovery point={p} close={close}/>:<>
   {snapshot.error?<p className="form-error" role="alert">{snapshot.error.message}</p>:!a?<p role="status">Loading snapshot…</p>:<>
    <p>Recorded availability · <strong>{a.availability}</strong>{a.checked_at?' · '+date(a.checked_at):' · No check recorded'}</p>
    <section className="rc-evidence" aria-label="Recovery evidence">
     <div><span>Backup</span><button className="rc-history" onClick={()=>onJob(a.run_id)}>View backup job<ChevronRight size={14}/></button></div>
     {p.automatedCheckAt&&<div><span>Isolated check passed</span><time dateTime={p.automatedCheckAt}>{utc(p.automatedCheckAt)} UTC</time></div>}
     <div><span>Last restore to a destination</span>{last?<Badge status={last.status}/>:<span>Never attempted</span>}</div>
     {p.verifiedRestoreAt&&<div><span>Last verified restore</span><time dateTime={p.verifiedRestoreAt}>{utc(p.verifiedRestoreAt)} UTC</time></div>}
     {last&&<div><span>Data validation</span><Badge status={evidence.validation}/></div>}
     {evidence.confirmed&&<p className="rc-confirmed">Restore completed with matching SHA-256 and validated data.</p>}
     {last&&!evidence.confirmed&&<p>Recovery is unconfirmed. Review the job and its destination before proceeding.</p>}
    </section>
    <p>Check storage verifies object metadata only.</p>
    {result&&<p role="status">{result.message}</p>}
    {error&&<p className="form-error" role="alert">{error}</p>}
    {a.deletion_state&&a.deletion_state!=='active'?<p role="alert">This snapshot is reserved for cleanup.</p>:
    <div className="actions"><button className="secondary" disabled={busy} onClick={()=>void check()}>{busy?'Checking…':'Check storage'}</button>
     {canRestore?<button className="primary" disabled={busy||snapshot.isFetching||a.availability!=='present'||!!error||!!result?.stale} onClick={()=>onRestore(a)}>Choose destination<ChevronRight size={15}/></button>:<span>Restore access required</span>}
    </div>}
   </>}
  </>}
 </div>
}

function ServerRecovery({point:p,close}:{point:Point;close:()=>void}){
 const image=p.kind==='image',multi=p.partCount>0
 const [remote,setRemote]=useState(false),[error,setError]=useState(''),[copied,setCopied]=useState('')
 const command='python3 -I steelkeep-'+p.id+'.py --input '+(multi?'manifest.json':'archive.tar')+(multi?(remote?' --remote drive:backups':' --parts ./parts'):'')+' --key '+(image?'./identity.txt':'./password')+' --target ./recovered'
 async function download(){
  try{(await import('./recovery-kit')).recoveryKit(p);setError('')}catch(e){setError((e as Error).message)}
 }
 return <>
  {p.automatedCheckAt&&<section className="rc-evidence" aria-label="Recovery evidence">
   <div><span>Isolated check passed</span><time dateTime={p.automatedCheckAt}>{utc(p.automatedCheckAt)} UTC</time></div>
  </section>}
  <Link className="rc-history" to="/$section" params={{section:'recovery'}} hash={'check-'+p.sourceId} onClick={close}>Restore checks for this plan<ChevronRight size={14}/></Link>
  <Link className="rc-history" to="/$section" params={{section:'servers'}} hash={'plan-'+p.sourceId}>View server plan<ChevronRight size={14}/></Link>
  <p>Published means the upload completed. Check that the archive and all its parts are still available in Drive.</p>
  <ol>
   <li>Save the original <a href={'https://drive.google.com/open?id='+encodeURIComponent(p.fileId!)} target="_blank" rel="noreferrer">{multi?'manifest.json':'archive.tar'} <ArrowUpRight size={12}/></a> from Drive. Check the hashes above against your independent record.</li>
   <li>Use a private directory on an isolated Linux host with Python 3.10+, {image?'age and zstd':'Restic'}. Allow space for staging, restored data and 8 GiB free. Keep the {image?'age identity':'original password'} in a private file.</li>
   <li>{multi?(remote?'Set your rclone folder in the command.':'Place all original parts in ./parts. '):''} Run as a non-root user. The target must be new.</li>
  </ol>
  {multi&&<label>Archive parts <select value={remote?'remote':'local'} onChange={e=>setRemote(e.target.value==='remote')}><option value="local">Local directory</option><option value="remote">Google Drive via rclone</option></select></label>}
  <div className="rc-command"><pre>{command}</pre><button type="button" className="icon-button" aria-label={copied===command?'Command copied':'Copy recovery command'} onClick={async()=>{
    try{await navigator.clipboard.writeText(command);setCopied(command);setError('')}catch{setError('Select the command above to copy it manually.')}
  }}>{copied===command?<Check size={15}/>:<Copy size={15}/>}</button></div>
  <p>{image?'The kit writes verified raw files. Import copies to new volumes and test boot offline.':'Check the restored files before switching applications over.'} The kit contains tools and hashes only.</p>
  {error&&<p role="alert" className="form-error">{error}</p>}
  <div className="actions"><button className="primary" onClick={()=>void download()}><Download size={15}/>Download recovery kit</button>
   <a href={'https://github.com/grootbro/steelkeep/blob/main/docs/'+(image?'disk-images':'server-file-recovery')+'.md'} target="_blank" rel="noreferrer">Recovery guide <ArrowUpRight size={12}/></a>
  </div>
 </>
}
