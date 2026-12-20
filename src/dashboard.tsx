import {useState} from 'react'
import {Activity,Archive,ArrowRight,CheckCircle2,Clock,Database,FileText,HardDrive,PieChart,Plus,ShieldCheck} from 'lucide-react'
import {Link} from '@tanstack/react-router'
import {keepPreviousData,useQuery} from '@tanstack/react-query'
import {dashboardRecoveryPageSize,type DashboardRecoveryPage} from '../shared/dashboard-recovery'
import {engineName} from '../shared/engines'
import {active,Badge,bytes,date,duration} from './ui'
import {activityDays,activityScale,recentStorage} from './dashboard-data'
import {isBackupPlanSource,isBackupPlanStorage} from './plan-connections'
import {api,ApiError,type Job,type Overview} from './state'
import {ScheduleSummary} from './schedule-health'
import './dashboard.css'

const statuses=['succeeded','failed','running','queued','cancelling','cancelled','interrupted'] as const

/** Overview shows operation history and recovery evidence from server data. */
export function Dashboard({data,jobs,name,onSelect,onConnection,onPlan}:{data:Overview;jobs:Job[];name:(id:string)=>string;onSelect:(id:string)=>void;onConnection?:()=>void;onPlan?:()=>void}){
  const [status,setStatus]=useState('all')
  const summary=data.jobSummary,terminal=jobs.filter(job=>['succeeded','failed'].includes(job.status))
  const outcomes=summary?summary.succeeded+summary.failed:terminal.length
  const successRate=outcomes?Math.round((summary?summary.succeeded:terminal.filter(job=>job.status==='succeeded').length)/outcomes*100):null
  const storage=recentStorage(data),sources=data.connections.filter(isBackupPlanSource)
  const volumes=data.connections.filter(isBackupPlanStorage)
  const hasSource=sources.some(connection=>connection.check_status==='available'&&!connection.blocked),hasStorage=volumes.some(connection=>connection.check_status==='available')
  const sourcesBlocked=sources.length>0&&sources.every(source=>source.blocked)
  const plansBlocked=data.plans.length>0&&data.plans.every(plan=>sources.find(source=>source.id===plan.source_id)?.blocked)
  const needsFirstBackup=data.backups.length===0
  const recentJobs=[...jobs].sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id))
  const statusJobs=recentJobs.slice(0,32)
  const selectedJobs=recentJobs.filter(job=>status==='all'||job.status===status)
    .sort((a,b)=>Number(active(b))-Number(active(a))).slice(0,8)
  const activeCount=summary?.active??jobs.filter(active).length

  return <div className="dashboard">
    <div className="dashboard-metrics">
      <section className="dashboard-metric dashboard-snapshots" aria-label="Snapshot summary">
        <div className="dashboard-metric-label"><h2>{data.storageSummary?'Snapshots':'Recent snapshots'}</h2><Archive size={17}/></div>
        <div className="dashboard-metric-value"><strong>{(data.storageSummary?.count??data.backups.filter(backup=>backup.deletion_state!=='deleted').length).toLocaleString()}</strong><span>retained</span></div>
        <div className="dashboard-metric-foot"><span>{data.storageSummary?'All recorded history':'Latest 100 records'}</span><Link to="/$section" params={{section:'backups'}} aria-label="Browse snapshots"><ArrowRight size={15}/></Link></div>
      </section>
      <section className="dashboard-metric">
        <span className="dashboard-metric-icon storage"><HardDrive size={23}/></span>
        <div className="dashboard-metric-content"><h2>Backup storage</h2><strong>{bytes(data.storageSummary?.bytes??storage.total.toString())}</strong><span>{data.storageSummary?'Retained artifact records':'Latest 100 artifact records'}</span></div>
      </section>
      <section className="dashboard-metric">
        <span className="dashboard-metric-icon success"><PieChart size={23}/></span>
        <div className="dashboard-metric-content"><h2>Success rate <span>({summary?`${summary.windowDays}d`:'recent'})</span></h2><div className="dashboard-rate"><strong>{successRate===null?'—':`${successRate}%`}</strong>{activeCount>0&&<span className="dashboard-active"><span aria-hidden="true"/>{activeCount} active</span>}</div><span>{outcomes?`${outcomes.toLocaleString()} succeeded or failed jobs`:'No completed outcomes yet'}</span></div>
      </section>
    </div>

    {needsFirstBackup&&<section className="first-backup"><div className="first-backup-heading"><div><h2>Set up your first backup</h2><p>{!sources.length?'Add the database or Drive folder you want to protect.':!volumes.length?'Add S3-compatible or Google Drive storage for your backup files.':sourcesBlocked?'The source is blocked pending operator review. Testing its connection cannot clear the safety block.':!hasSource||!hasStorage?'Check your source and storage before creating a plan.':!data.plans.length?'Your source and storage are checked. Create a backup plan.':plansBlocked?'Existing plans have blocked sources. Review them before starting another backup.':'Open a plan and run your first backup. Follow capture and upload in Jobs.'}</p></div>{!sources.length||!volumes.length?onConnection&&<button className="primary" onClick={onConnection}><Plus size={15}/>Add connection</button>:!hasSource||!hasStorage?<Link className="secondary" to="/$section" params={{section:'connections'}}>{sourcesBlocked?'Review blocked source':'Check connections'}<ArrowRight size={14}/></Link>:!data.plans.length?onPlan&&<button className="primary" onClick={onPlan}><Plus size={15}/>Create plan</button>:<Link className="primary" to="/$section" params={{section:'plans'}}>{plansBlocked?'Review plans':'Open plans'}<ArrowRight size={14}/></Link>}</div><ol className="first-backup-steps"><li className={hasSource?'ready':''}>{hasSource?<CheckCircle2 size={16}/>:<Database size={16}/>}<span>Backup source<small>{hasSource?'Connection checked':sourcesBlocked?'Blocked · operator review':sources.length?'Needs a connection check':'Not added yet'}</small></span></li><li className={hasStorage?'ready':''}>{hasStorage?<CheckCircle2 size={16}/>:<HardDrive size={16}/>}<span>Backup storage<small>{hasStorage?'Storage access checked':volumes.length?'Needs a connection check':'Not added yet'}</small></span></li><li className={data.plans.length&&!plansBlocked?'ready':''}>{data.plans.length&&!plansBlocked?<CheckCircle2 size={16}/>:<Clock size={16}/>}<span>Backup plan<small>{data.plans.length?(plansBlocked?'Source requires review':data.plans.every(plan=>!plan.enabled)?'Paused · manual runs available':'Plan created'):'Source, storage and schedule'}</small></span></li></ol></section>}

    <ScheduleSummary onSelect={onSelect}/>
    <ActivityChart data={data} jobs={jobs}/>

    <div className="dashboard-lower">
      <section className="panel dashboard-jobs"><div className="dashboard-heading"><div><h2>Latest jobs</h2><p>Latest 100 · active work first</p></div><select value={status} onChange={event=>setStatus(event.target.value)} aria-label="Filter latest jobs by status"><option value="all">All statuses</option>{statuses.map(value=><option key={value} value={value}>{value}</option>)}</select></div>
        {selectedJobs.length?<ul className="dashboard-job-list">{selectedJobs.map(job=>{
          const connectionId=job.type==='restore'?job.target_id??job.source_id:job.source_id
          const connection=data.connections.find(item=>item.id===connectionId),subject=name(connectionId)
          const database=connection?.config.database??(connection?.kind==='sqlite'?connection.config.path:connection?.kind==='redis'?`DB ${String(connection.config.dbIndex??0)}`:undefined)
          const context=connection?[engineName(connection.kind),database?String(database):null].filter(Boolean).join(' · '):job.id.slice(0,12)+'…'
          return <li className="dashboard-job-row" key={job.id}>
            <span className={`dashboard-operation ${job.type}`}>{job.type==='restore'?'Restore':'Backup'}</span>
            <span className="dashboard-job-connection">{connection?<Link to="/connections/$connectionId" params={{connectionId}} title={subject}>{subject}</Link>:<strong>{subject}</strong>}<span title={context}>{context}</span></span>
            <Badge status={job.status}/>
            <span className="dashboard-job-time"><time dateTime={job.created_at} title={date(job.created_at)}>{date(job.created_at)}</time><small>{duration(job)}</small></span>
            <button className="icon-button dashboard-job-log" type="button" onClick={()=>onSelect(job.id)} aria-label={`View ${job.type} log for ${subject}, ${date(job.created_at)}`} title="View job log"><FileText size={16} aria-hidden="true"/></button>
          </li>
        })}</ul>:<div className="dashboard-empty"><Archive size={23}/><h3>{jobs.length?'No jobs with this status':'Your operation history starts here'}</h3><p>{jobs.length?'Choose another status to browse recent work.':'Run a backup plan to record its stages and outcome.'}</p>{jobs.length&&status!=='all'&&<button className="secondary small" onClick={()=>setStatus('all')}>Show all statuses</button>}</div>}
        <div className="dashboard-panel-footer"><Link to="/$section" params={{section:'jobs'}}>All operations<ArrowRight size={14}/></Link><Link to="/$section" params={{section:'backups'}}>Snapshots<ArrowRight size={14}/></Link></div>
      </section>
      <div className="dashboard-side">
        <section className="panel dashboard-status">
          <div className="dashboard-heading"><div><h2>Job status</h2><p>{statusJobs.length.toLocaleString()} recent operations · newest first</p></div><Activity size={17} aria-hidden="true"/></div>
          {statusJobs.length?<><div className="dashboard-job-grid">{statusJobs.map(job=>{
            const subject=name(job.type==='restore'?job.target_id??job.source_id:job.source_id)
            const label=[subject,job.type,job.status,date(job.created_at),duration(job)].join(' · ')
            return <button type="button" className={`dashboard-job-square ${job.status}`} key={job.id} title={label} aria-label={`${label}. Open job log`} onClick={()=>onSelect(job.id)}/>
          })}</div><div className="dashboard-status-legend">{statuses.filter(value=>statusJobs.some(job=>job.status===value)).map(value=><span key={value}><i className={value} aria-hidden="true"/>{value}</span>)}</div></>:<p className="dashboard-side-empty">Job outcomes appear after the first operation.</p>}
        </section>
        <section className="panel dashboard-volumes"><div className="dashboard-heading"><div><h2>Storage by volume</h2><p>Latest 100 retained artifact records</p></div><HardDrive size={17}/></div>{storage.rows.length?<><VolumeChart storage={storage}/><div className="dashboard-volume-list">{storage.rows.map(({connection,size},index)=><div className="dashboard-volume" key={connection.id}><div className="dashboard-volume-name"><span className={`dashboard-volume-key volume-${index%4}`} aria-hidden="true"/><Link to="/connections/$connectionId" params={{connectionId:connection.id}} title={connection.name}>{connection.name}</Link><strong>{bytes(size.toString())}</strong></div><div className="dashboard-volume-meta"><span>{String(connection.config.bucket??'')}</span><span>{storage.share(size)}% of this window</span></div></div>)}</div></>:<p className="dashboard-side-empty">Add backup storage to see its recorded artifacts.</p>}<p className="dashboard-storage-scope">Recorded bytes; physical capacity is not measured.</p></section>
      </div>
    </div>
    {sources.length>0&&<RecoveryEvidence onSelect={onSelect}/>}
  </div>
}

function RecoveryEvidence({onSelect}:{onSelect:(id:string)=>void}){
  const [offset,setOffset]=useState(0)
  const page=useQuery({
    queryKey:['overview','recovery-evidence',offset],
    queryFn:()=>api<DashboardRecoveryPage>(`/dashboard/recovery?offset=${offset}`),
    placeholderData:keepPreviousData,
    refetchInterval:query=>query.state.error?false:30000,
    retry:false,
  })
  const data=page.data
  if((page.error instanceof ApiError&&page.error.status===404)||(data?.total===0&&offset===0))return null
  return <section className="panel dashboard-recovery" aria-labelledby="recovery-evidence-title">
    <div className="dashboard-heading"><div><h2 id="recovery-evidence-title">Recovery evidence</h2><p>Object checks report availability. Verified restores of retained snapshots match the archive SHA-256 and validate restored data.</p></div><ShieldCheck size={17} aria-hidden="true"/></div>
    {page.isPending&&<p className="dashboard-side-empty" role="status">Loading recovery evidence…</p>}
    {page.error&&<div className="dashboard-recovery-error" role="alert"><span>{data?'Displayed evidence may be stale. ':''}{page.error.message}</span><button type="button" className="secondary small" onClick={()=>void page.refetch()}>Retry</button></div>}
    {data&&data.rows.length>0&&<div className="table-wrap dashboard-recovery-table" role="region" aria-label="Recovery evidence by source" tabIndex={0}><table>
      <thead><tr><th scope="col">Source</th><th scope="col">Latest retained snapshot</th><th scope="col">Object check</th><th scope="col">Latest verified restore</th></tr></thead>
      <tbody>{data.rows.map(({sourceId,sourceName,sourceKind,backup,verifiedRestore})=><tr key={sourceId}>
        <th scope="row"><Link to="/connections/$connectionId" params={{connectionId:sourceId}} className="dashboard-evidence-link">{sourceName}</Link><small>{engineName(sourceKind)}</small></th>
        <td>{backup?<button type="button" className="dashboard-evidence-link" onClick={()=>onSelect(backup.jobId)} aria-label={`View snapshot job for ${sourceName}, ${date(backup.createdAt)}`}><time dateTime={backup.createdAt}>{date(backup.createdAt)}</time></button>:<span className="dashboard-evidence-muted">No retained snapshot</span>}</td>
        <td>{backup?.checkedAt?<><Badge status={backup.availability}/><small><time dateTime={backup.checkedAt}>{date(backup.checkedAt)}</time></small></>:<span className="dashboard-evidence-muted">{backup?'No separate check':'—'}</span>}</td>
        <td>{verifiedRestore?<><button type="button" className="dashboard-evidence-link" onClick={()=>onSelect(verifiedRestore.jobId)} aria-label={`View verified restore job for ${sourceName}, ${date(verifiedRestore.finishedAt)}`}><time dateTime={verifiedRestore.finishedAt}>{date(verifiedRestore.finishedAt)}</time></button><small>{verifiedRestore.artifactId===backup?.artifactId?'Latest snapshot':<>Snapshot from <time dateTime={verifiedRestore.snapshotCreatedAt}>{date(verifiedRestore.snapshotCreatedAt)}</time></>}</small></>:<span className="dashboard-evidence-muted">No verified restore</span>}</td>
      </tr>)}</tbody>
    </table></div>}
    {data&&!data.rows.length&&offset>0&&<p className="dashboard-side-empty">This page has no sources.</p>}
    {((data&&data.total>dashboardRecoveryPageSize)||offset>0)&&<div className="dashboard-recovery-pages">
      <span aria-live="polite">{data&&data.rows.length>0?`${data.offset+1}–${data.offset+data.rows.length} of ${data.total} sources`:null}</span>
      <div><button type="button" className="secondary small" disabled={offset===0||page.isPlaceholderData} onClick={()=>setOffset(Math.max(0,offset-dashboardRecoveryPageSize))}>Previous</button><button type="button" className="secondary small" disabled={!data||page.isPlaceholderData||offset+dashboardRecoveryPageSize>=data.total} onClick={()=>setOffset(offset+dashboardRecoveryPageSize)}>Next</button></div>
    </div>}
  </section>
}

function VolumeChart({storage}:{storage:ReturnType<typeof recentStorage>}){
  let offset=0
  return <div className="dashboard-volume-chart"><svg viewBox="0 0 140 140" role="img" aria-label="Storage volume shares of the latest retained artifact records; recorded bytes, not physical capacity"><circle className="dashboard-volume-empty-ring" cx="70" cy="70" r="53" fill="none" strokeWidth="15"/><g transform="rotate(-90 70 70)">{storage.rows.map(({connection,size},index)=>{const share=storage.share(size),start=offset;offset+=share;return share>0?<circle className={`dashboard-volume-segment volume-${index%4}`} key={connection.id} cx="70" cy="70" r="53" fill="none" strokeWidth="15" pathLength="100" strokeDasharray={`${share} ${100-share}`} strokeDashoffset={-start}><title>{connection.name}: {bytes(size.toString())} · {share}%</title></circle>:null})}</g></svg><div className="dashboard-volume-total"><strong>{bytes(storage.total.toString())}</strong><span>Recent bytes</span></div></div>
}

function ActivityChart({data,jobs}:{data:Overview;jobs:Job[]}){
  const days=activityDays(data,jobs)
  const statusCounts=new Map(data.activity?.map(day=>[day.date,day.statusCounts] as const))
  const byStatus=days.every(day=>statusCounts.get(day.key)!==undefined)
  const coverage=!statusCounts.size?' · latest 100 jobs only':days.every(day=>statusCounts.has(day.key))?'':' · recent jobs for missing days'
  const columns=days.map(day=>{
    const counts=statusCounts.get(day.key)
    const segments=byStatus&&counts?statuses.map(key=>({key,count:counts[key]})):[{key:'backup',count:day.backup},{key:'restore',count:day.restore}]
    return {...day,segments,total:segments.reduce((total,segment)=>total+segment.count,0)}
  })
  const legend=(byStatus?statuses:['backup','restore']).filter(key=>columns.some(day=>day.segments.some(segment=>segment.key===key&&segment.count>0)))
  const maxCount=Math.max(0,...columns.map(day=>day.total))
  const scale=activityScale(maxCount)
  const plotHeight=160,width=980,columnWidth=width/days.length,barWidth=columnWidth*.57
  return <section className="panel dashboard-activity"><div className="dashboard-heading"><div><h2>Jobs activity</h2><p>Last 14 days · UTC · {byStatus?'By job status':'By operation'}{coverage}</p></div><span className="dashboard-chart-range">{days[0]?.label} – {days.at(-1)?.label}</span></div>
    <div className="dashboard-chart"><div className="dashboard-chart-axis" aria-hidden="true">{scale.ticks.map(tick=><span key={tick}>{tick.toLocaleString()}</span>)}</div><div className="dashboard-chart-body"><svg viewBox={`0 0 ${width} ${plotHeight}`} preserveAspectRatio="none" role="img" aria-label={`${byStatus?'Job status':'Backup and restore jobs'} by UTC day. ${maxCount?'Exact counts are available in the chart data below.':'No jobs recorded in this period.'}`}>
      {scale.ticks.map((tick,index)=><line className="dashboard-chart-guide" key={tick} x1="0" x2={width} y1={index*plotHeight/4} y2={index*plotHeight/4}/>)}
      {columns.map((day,index)=>{
        let y=plotHeight
        const x=index*columnWidth+(columnWidth-barWidth)/2,segments=day.segments.filter(segment=>segment.count>0)
        return <g className="dashboard-chart-day" key={day.key}>
          <title>{`${day.label}: ${segments.map(segment=>`${segment.count} ${segment.key}`).join(', ')||'No jobs'}`}</title>
          {segments.map(segment=>{
            const height=segment.count/scale.maximum*plotHeight
            y-=height
            return <rect className={`dashboard-bar ${segment.key}`} key={segment.key} x={x} y={y} width={barWidth} height={height} rx={segments.length===1?3:0}/>
          })}
        </g>
      })}
    </svg>{!maxCount&&<div className="dashboard-chart-empty">No jobs recorded in this period</div>}<div className="dashboard-chart-dates" aria-hidden="true">{days.map(day=><span key={day.key}>{day.label}</span>)}</div></div></div>
    {legend.length>0&&<div className="dashboard-chart-key">{legend.map(key=><span key={key}><i className={key} aria-hidden="true"/>{key}</span>)}</div>}
    <details className="dashboard-chart-data"><summary>View chart data</summary><div className="table-wrap" role="region" aria-label="Daily job counts" tabIndex={0}><table>
      <thead><tr><th scope="col">Date (UTC)</th><th scope="col">Backup</th><th scope="col">Restore</th><th scope="col">Failed</th>{byStatus&&statuses.filter(key=>key!=='failed').map(key=><th scope="col" key={key}>{key}</th>)}</tr></thead>
      <tbody>{columns.map(day=><tr key={day.key}><th scope="row">{day.key}</th><td>{day.backup}</td><td>{day.restore}</td><td>{day.failed}</td>{byStatus&&day.segments.filter(segment=>segment.key!=='failed').map(segment=><td key={segment.key}>{segment.count}</td>)}</tr>)}</tbody>
    </table></div></details>
  </section>
}
