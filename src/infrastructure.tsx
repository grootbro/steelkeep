import {useState} from 'react'
import {Link} from '@tanstack/react-router'
import {useQuery} from '@tanstack/react-query'
import {ArrowUpRight,ChevronDown,Database,Server,ShieldCheck} from 'lucide-react'
import {checkLabels,type CheckReport} from '../shared/restore-checks'
import {engineName} from '../shared/engines'
import type {FileOverview} from './server-files'
import {isBackupPlanSource,scheduleCoverage} from './plan-connections'
import {api,type Overview} from './state'
import {Badge,date} from './ui'

type Props={actor?:string;servers?:boolean;checks?:boolean;data:Overview}
type Worker=FileOverview['workers'][number]
type FilePlan=FileOverview['plans'][number]

function workerCoverage(worker:Worker,plans:FilePlan[]){
 const own=plans.filter(p=>p.workerId===worker.id)
 const roots=[...new Set([...worker.roots,...own.map(p=>p.root)])].map(root=>{
  const routes=own.filter(p=>p.root===root)
  const reason=!worker.roots.includes(root)?'Unavailable':
   worker.discovery?.folders.some(f=>f.root===root&&f.kinds.includes('database'))?'Use database connection':
   !routes.length?'No plan':!routes.some(p=>p.enabled)?'Paused':
   !routes.some(p=>p.enabled&&p.cron)?'Manual only':null
  return {root,routes,reason}
 })
 const gaps=roots.filter(root=>root.reason!==null)
 return {worker,roots,gaps,attention:worker.status!=='online'||!!gaps.length||!roots.length}
}

export function Infrastructure({actor,servers,checks,data}:Props){
 const [issues,setIssues]=useState(false)
 const files=useQuery({queryKey:['server-files',actor],queryFn:()=>api<FileOverview>('/server-files'),
  enabled:!!actor&&servers===true,retry:false,refetchInterval:q=>q.state.error?false:30000})
 const runs=useQuery({queryKey:['restore-checks',actor],queryFn:()=>api<CheckReport>('/restore-checks'),
  enabled:!!actor&&checks===true,retry:false,refetchInterval:q=>q.state.error?false:30000})
 const report=checks&&!runs.error?runs.data:undefined
 const workers=servers&&!files.error?files.data:undefined
 const hosts=workers?.workers.filter(w=>w.status!=='revoked').map(w=>workerCoverage(w,workers.plans))
  .sort((a,b)=>Number(b.attention)-Number(a.attention)||a.worker.name.localeCompare(b.worker.name))
 const coverage=scheduleCoverage(data.connections,data.plans)
 const sources=data.connections.filter(isBackupPlanSource).map(source=>{
  const plans=data.plans.filter(p=>p.source_id===source.id)
  const count=plans.filter(p=>p.enabled&&p.cron).length
  const reason=source.blocked?'Blocked':!plans.length?'No plan':!plans.some(p=>p.enabled)?'Paused':!count?'Manual only':null
  return {source,count,reason}
 }).sort((a,b)=>Number(!!b.reason)-Number(!!a.reason)||a.source.name.localeCompare(b.source.name))
 const visibleSources=sources.filter(s=>!issues||s.reason)
 const visibleHosts=hosts?.filter(h=>!issues||h.attention)
 const visibleChecks=report?.plans.filter(p=>!issues||p.blocked||!p.enabled||!p.artifactId||p.latest?.status!=='succeeded'||p.latest.artifactId!==p.artifactId)
 return <>
  <div className="ops-filter">
   <div className="activity-period" role="group" aria-label="Infrastructure filter">
    <button type="button" aria-pressed={!issues} onClick={()=>setIssues(false)}>All</button>
    <button type="button" aria-pressed={issues} onClick={()=>setIssues(true)}>Review gaps</button>
   </div>
   <span>Includes paused and manual plans</span>
  </div>
  <div className="ops-layout infra">
   <div className="ops-stack">
    {servers&&<section className="panel">
     <div className="dashboard-heading"><div><h2>Remote workers</h2>
      {hosts&&<p>{hosts.filter(h=>h.worker.status==='online').length} of {hosts.length} online · {hosts.filter(h=>h.attention).length} to review</p>}</div><Server size={17}/></div>
     {files.error?<Retry reload={()=>void files.refetch()}/>:!visibleHosts?<p className="ops-note">Checking workers…</p>:
      !visibleHosts.length?<p className="ops-note">{hosts?.length?'No reported worker gaps.':'No active workers registered.'}</p>:
       visibleHosts.map(({worker,roots,gaps})=><details className="ops-worker" key={worker.id}>
        <summary><span><strong>{worker.name}</strong><small>{roots.length} {worker.version==='2-image'?'disk set':'folder'}{roots.length===1?'':'s'}{gaps.length?' · '+gaps.length+' to review':''}</small></span>
         <Badge status={worker.status}/><ChevronDown size={15}/></summary>
        <div className="ops-worker-body">
         <p>Last seen {date(worker.heartbeatAt)}</p>
         {worker.discovery&&<p>{worker.discovery.containers} visible container{worker.discovery.containers===1?'':'s'}{worker.discovery.partial?' · Partial report':''}
          {worker.discovery.engines.length?' · '+worker.discovery.engines.map(k=>engineName(k)).join(', '):''} · {date(worker.discovery.observedAt)}</p>}
         {roots.map(({root,routes,reason})=><div key={root} className="ops-root">
          <strong>{root}</strong>{reason&&<span className="ops-caution">{reason}</span>}
          {routes.map(p=><div key={p.id}>
           <Link to="/$section" params={{section:'servers'}} hash={'plan-'+p.id}>{p.name} <ArrowUpRight size={12}/></Link>
           {p.latest?<Link to="/$section" params={{section:'servers'}} hash={'server-job-'+p.latest.id}>{p.latest.status} · {date(p.latest.finishedAt??p.latest.createdAt)}</Link>:<small>No recorded job</small>}
          </div>)}
         </div>)}
         <Link className="ops-action" to="/$section" params={{section:'servers'}} hash={'worker-'+worker.id}>Review worker <ArrowUpRight size={13}/></Link>
        </div>
       </details>)}
     <div className="dashboard-panel-footer"><Link to="/$section" params={{section:'servers'}}>Manage servers <ArrowUpRight size={13}/></Link></div>
    </section>}
    {checks&&<section className="panel">
     <div className="dashboard-heading"><div><h2>Restore checks</h2>
      {report&&<p><span className={report.online?'ops-good':'ops-caution'}>Runner {report.online?'online':'offline'}</span> · {report.plans.filter(p=>p.enabled).length} scheduled</p>}
     </div><ShieldCheck size={17}/></div>
     {runs.error?<Retry reload={()=>void runs.refetch()}/>:!visibleChecks?<p className="ops-note">Reading checks…</p>:!visibleChecks.length?
      <p className="ops-note">{report?.plans.length?'Every plan has a scheduled check and a passing result for its latest snapshot.':'No supported plans.'}</p>:
      visibleChecks.map(p=><Link key={p.planId} className="ops-row" to="/$section" params={{section:'recovery'}} hash={'check-'+p.planId}>
       <div><strong>{p.name}</strong><small>{checkLabels[p.engine]} · {p.enabled?'Next check '+date(p.nextDue):'Not scheduled'}</small></div>
       <div>{p.blocked?<span className="ops-caution">Blocked</span>:p.latest?<Badge status={p.latest.status}/>:'No check'}<small>{!p.artifactId?'No snapshot':!p.latest?.artifactId?'':p.latest.artifactId===p.artifactId?'Latest snapshot':'Earlier snapshot'}</small></div>
      </Link>)}
    </section>}
   </div>
   <section className="panel">
    <div className="dashboard-heading"><div><h2>Source coverage</h2><p>{coverage.scheduled} of {coverage.total} scheduled · {coverage.blocked} blocked</p></div><Database size={17}/></div>
    {!visibleSources.length&&<p className="ops-note">{sources.length?'All sources have an active schedule.':'No database or Drive sources.'}</p>}
    {visibleSources.map(({source,count,reason})=><Link className="ops-row" key={source.id} to="/connections/$connectionId" params={{connectionId:source.id}}>
     <div><strong>{source.name}</strong><small>{engineName(source.kind)}</small></div>
     <span className={reason?'ops-caution':'ops-good'}>{reason??(count===1?'Scheduled':count+' schedules')} <ArrowUpRight size={13}/></span>
    </Link>)}
    <div className="dashboard-panel-footer"><Link to="/$section" params={{section:'plans'}}>Review backup plans <ArrowUpRight size={13}/></Link></div>
   </section>
  </div>
 </>
}

function Retry({reload}:{reload:()=>void}){
 return <div className="dashboard-recovery-error" role="alert">Status unavailable<button className="secondary small" onClick={reload}>Retry</button></div>
}
