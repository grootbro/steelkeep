import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {ArrowRight,HardDrive,TriangleAlert} from 'lucide-react'
import {Link} from '@tanstack/react-router'
import type {CapacityReport} from '../server/host-capacity'
import {api,ApiError} from './state'
import {bytes,date} from './ui'

type Volume=CapacityReport['volumes'][number]
export const gib=(n:number)=>`${(n/1024**3).toLocaleString(undefined,{maximumFractionDigits:2})} GiB`

export function useCapacity(actor?:string){
 return useQuery({
  queryKey:['overview','capacity',actor],queryFn:()=>api<CapacityReport>('/storage/capacity'),
  enabled:!!actor,retry:false,
  refetchInterval:q=>q.state.error instanceof ApiError&&[401,403,404].includes(q.state.error.status)?false:60000
 })
}

const severity={low:2,warning:1,ok:0}
export function tightestVolume(report?:CapacityReport){
 if(!report||report.status==='stale'||report.status==='unknown'||report.status==='unconfigured')return
 return [...report.volumes].sort((a,b)=>severity[b.status]-severity[a.status]||a.headroomBytes-b.headroomBytes)[0]
}

function forecast(v:Volume){
 if(v.availableBytes<=v.minimumBytes)return 'Reserve reached'
 if(v.daysUntilMinimum!==null)return v.daysUntilMinimum<1?'Under a day':Math.ceil(v.daysUntilMinimum).toLocaleString()+(Math.ceil(v.daysUntilMinimum)===1?' day':' days')
 return v.growthBytesPerDay===null?'Collecting history':'No decline measured'
}

export function StorageDashboard({query}:{query:ReturnType<typeof useCapacity>}){
 const [selected,setSelected]=useState('')
 const report=query.error?undefined:query.data
 const stale=report?.status==='stale'
 const volume=report?.volumes.find(item=>item.id===selected)??tightestVolume(report)??report?.volumes[0]
 const unsupported=query.error instanceof ApiError&&[403,404].includes(query.error.status)
 return <div className="ops-stack">
  <section className="panel">
   <div className="dashboard-heading"><div><h2>Host storage</h2>
    <p>{report?.sampledAt?'Measured '+date(report.sampledAt):'Space available for local backup work'}</p></div><HardDrive size={18} aria-hidden/>
   </div>
   {unsupported||report?.status==='unconfigured'?<p className="dashboard-side-empty">Host measurements are not available on this installation.</p>:
    query.error||report?.status==='unknown'?<div className="dashboard-recovery-error" role="alert">Could not read host measurements.<button className="secondary small" onClick={()=>void query.refetch()}>Retry</button></div>:
     !volume?<p className="dashboard-side-empty" role="status">{query.isPending?'Reading volumes…':'No volumes reported.'}</p>:<>
      {stale&&<p className="ops-warning" role="status"><TriangleAlert size={15}/>Measurements are stale. Check the collector before starting a large job.</p>}
      <div className="ops-disks" role="group" aria-label="Select volume">
       {report?.volumes.map(v=>{
        const used=v.totalBytes?100*(1-v.availableBytes/v.totalBytes):0
        return <button type="button" key={v.id} aria-pressed={volume.id===v.id} onClick={()=>setSelected(v.id)}>
         <span><strong>{v.label}</strong><b className={stale?'':v.status==='low'?'ops-bad':v.status==='warning'?'ops-caution':'ops-good'}>
          {stale?'Last seen':v.status==='ok'?'Healthy':v.status==='warning'?'Watch':'Low space'}
         </b></span>
         <span className="ops-meter" aria-hidden><i className={stale?'':v.status} style={{width:Math.min(100,Math.max(0,used))+'%'}}/></span>
         <span>{gib(v.availableBytes)} free <small>of {gib(v.totalBytes)}</small></span>
        </button>
       })}
      </div>
      <div className="ops-storage-detail">
       <h3>{volume.label}</h3>
       <dl className="ops-stats">
        <div><dt>Minimum free</dt><dd>{gib(volume.minimumBytes)}</dd></div>
        <div><dt>Above reserve</dt><dd>{stale?'—':gib(volume.headroomBytes)}</dd></div>
        <div><dt>Daily usage change</dt><dd>{stale||volume.growthBytesPerDay===null?'—':(volume.growthBytesPerDay>0?'+':volume.growthBytesPerDay<0?'−':'')+bytes(Math.abs(volume.growthBytesPerDay))}</dd></div>
        <div><dt>Time to reserve</dt><dd>{stale?'—':forecast(volume)}</dd></div>
       </dl>
       <Preflight volume={volume} stale={stale}/>
       <History key={volume.id} volume={volume}/>
      </div>
     </>}
  </section>
  {report&&report.diagnostics.length>0&&<section className="panel">
    <div className="dashboard-heading"><div><h2>Space review</h2><p>{stale?'Last known measurements. ':''}Inspect these items before cleanup.</p></div></div>
    {report.diagnostics.map(item=><div className="ops-row" key={item.label}><div><strong>{item.label}</strong><small>{item.advice}</small></div><b>{bytes(item.bytes)}</b></div>)}
   </section>}
  <Link className="ops-action" to="/$section" params={{section:'plans'}}>Review retention in backup plans <ArrowRight size={14}/></Link>
 </div>
}

function Preflight({volume,stale}:{volume:Volume;stale:boolean}){
 const [size,setSize]=useState('')
 const amount=Math.ceil(Number(size)*1024**3)
 const margin=volume.availableBytes-volume.minimumBytes-amount
 const valid=Number.isSafeInteger(amount)&&amount>0
 const format=(n:number)=>n<.01*1024**3?bytes(n):gib(n)
 return <div className="ops-preflight">
  <label>Staging size (GiB)
   <input type="number" inputMode="decimal" min="0" step="any" disabled={stale} placeholder="e.g. 8" value={size}
    onChange={event=>setSize(event.target.value)} aria-describedby="ops-preflight-result"/>
  </label>
  <div><strong>{volume.roles.includes('staging')?'Backup staging volume':'Space estimate'}</strong>
   <output id="ops-preflight-result" className={stale||size&&(!valid||margin<=0)?'ops-caution':size?'ops-good':''}>
    {stale?'Wait for a fresh reading to estimate space.':
     !size?'Include temporary files and concurrent jobs.':
     !valid?'Enter a positive size.':
     margin>0?format(margin)+' above reserve after staging':
     margin<0?format(-margin)+' short of reserve after staging':'No space left above reserve.'}
   </output>
   {size&&valid&&!stale&&<small>Estimate only · No space reserved</small>}
  </div>
 </div>
}

function History({volume}:{volume:Volume}){
 const [at,setAt]=useState<string>()
 const rows=volume.history
 const start=rows[0],end=rows.at(-1)
 if(!start||!end||rows.length<2)return <p className="ops-note">The chart needs two readings. The forecast needs at least a day of history.</p>
 const min=Math.min(...rows.map(r=>r.availableBytes),volume.minimumBytes)
 const max=Math.max(...rows.map(r=>r.availableBytes),volume.minimumBytes)
 const time=(v:string)=>Date.parse(v)-Date.parse(start.at)
 const x=(v:string)=>100*time(v)/Math.max(1,time(end.at))
 const y=(n:number)=>94-88*(n-min)/Math.max(1,max-min)
 const line=rows.map(r=>x(r.at)+','+y(r.availableBytes)).join(' ')
 const point=rows.find(r=>r.at===at)??end
 const detail=date(point.at)+' · '+gib(point.availableBytes)+' free'
 return <div className="ops-history">
  <div><h4>Free space</h4><output>{detail}</output></div>
  <div className="ops-chart" onPointerMove={e=>{
   const rect=e.currentTarget.getBoundingClientRect(),pos=100*(e.clientX-rect.left)/rect.width
   setAt(rows.reduce((a,b)=>Math.abs(x(a.at)-pos)<Math.abs(x(b.at)-pos)?a:b).at)
  }} onPointerLeave={()=>setAt(undefined)}>
   <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <polygon points={'0,100 '+line+' 100,100'} fill="currentColor" opacity=".1"/>
    <line x1="0" x2="100" y1={y(volume.minimumBytes)} y2={y(volume.minimumBytes)} stroke="var(--warning)" vectorEffect="non-scaling-stroke" strokeDasharray="4 4"/>
    <polyline points={line} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"/>
    <line x1={x(point.at)} x2={x(point.at)} y1="0" y2="100" stroke="var(--muted)" vectorEffect="non-scaling-stroke"/>
   </svg>
   <i style={{top:y(point.availableBytes)+'%',left:x(point.at)+'%'}}/>
   <input aria-label="Free space by sample" type="range" value={rows.indexOf(point)} min={0} max={rows.length-1} aria-valuetext={detail}
    onChange={e=>setAt(rows[Number(e.target.value)]?.at)} onBlur={()=>setAt(undefined)}/>
  </div>
  <div><span>{date(start.at)}</span><span className="ops-key">Reserve</span><span>{date(end.at)}</span></div>
 </div>
}
