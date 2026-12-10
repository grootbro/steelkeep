import {useId,useState} from 'react'
import {Archive,ArrowDownToLine,ArrowRight,FileText,LoaderCircle} from 'lucide-react'
import type {Job} from './state'
import {active,Badge,date,duration,ValidationDetails} from './ui'
import './operations.css'

export type InspectedJob=Job&{events:{id:string;phase:string;message:string;created_at:string}[]}

export function JobInspection({job,serverTime,name,busy,canCancel,onCancel}:{job:InspectedJob;serverTime?:number;name:(id:string|null|undefined)=>string;busy:boolean;canCancel:boolean;onCancel:()=>void}){
  const [metadataOpen,setMetadataOpen]=useState(false)
  const metadataId=useId()
  const restoring=job.type==='restore'
  const source=name(job.source_id),destination=name(restoring?job.target_id:job.storage_id)
  const stale=active(job)&&job.heartbeat_at&&serverTime!==undefined&&serverTime-Date.parse(job.heartbeat_at)>30000
  return <div className="job-inspection">
    <section className="job-inspection-summary" aria-label="Operation summary">
      <div className="job-inspection-heading">
        <span className={`operation-icon ${job.type}`} aria-hidden="true">{restoring?<ArrowDownToLine size={20}/>:<Archive size={20}/>}</span>
        <div className="job-inspection-subject">
          <span className="job-inspection-type">{restoring?'Restore':'Backup'}</span>
          <h3>{restoring?destination:source}</h3>
        </div>
        <div className="job-inspection-actions">
          <Badge status={job.status}/>
          <button type="button" className="secondary small" aria-expanded={metadataOpen} aria-controls={metadataId} onClick={()=>setMetadataOpen(open=>!open)}><FileText size={14} aria-hidden="true"/>Metadata</button>
          {canCancel&&['queued','running'].includes(job.status)&&<button type="button" className="secondary small" disabled={busy} onClick={onCancel}>Cancel job</button>}
        </div>
      </div>
      <div className="job-inspection-route"><span title={source}>{source}</span><ArrowRight size={13} aria-hidden="true"/><span title={destination}>{destination}</span></div>
      <dl className="job-inspection-facts">
        <div><dt>Phase</dt><dd aria-live="polite">{active(job)&&<LoaderCircle size={13} className="spin" aria-hidden="true"/>}{job.phase.replaceAll('_',' ')}</dd></div>
        <div><dt>Duration</dt><dd>{duration(job)}</dd></div>
        <div><dt>Created</dt><dd><time dateTime={job.created_at}>{date(job.created_at)}</time></dd></div>
      </dl>
      <div id={metadataId} className="job-inspection-metadata" hidden={!metadataOpen}>
        <dl>
          <dt>Job ID</dt><dd><code>{job.id}</code></dd>
          <dt>Started</dt><dd>{date(job.started_at)}</dd><dt>Finished</dt><dd>{date(job.finished_at)}</dd>
          <dt>Last heartbeat</dt><dd>{date(job.heartbeat_at)}</dd><dt>Attempt</dt><dd>{job.attempt}</dd>
        </dl>
      </div>
    </section>
    {stale&&<div className="notice warning" role="status">No heartbeat in over 30 seconds. The worker may be unavailable.</div>}
    {job.status==='cancelling'&&<div className="notice warning" role="status">Cancellation requested. Waiting for worker confirmation.</div>}
    {job.status==='interrupted'&&<div className="notice warning">{restoring?'Execution outcome is unknown. The restore target stays blocked until reviewed.':'Execution outcome is unknown. Review the job log before starting another backup.'}</div>}
    {job.error_message&&<p role="alert" className="notice error">{job.error_message}</p>}
    {job.validation&&<ValidationDetails value={job.validation}/>}
    <div className="job-inspection-log-heading"><h3>Job log</h3><span>{job.events.length} {job.events.length===1?'event':'events'}</span></div>
    <div className="job-inspection-log">{job.events.length?<ol>{job.events.map(event=><li key={event.id}>
      <time dateTime={event.created_at}>{date(event.created_at)}</time>
      <span className="job-event-phase">{event.phase.replaceAll('_',' ')}</span>
      <p>{event.message}</p>
    </li>)}</ol>:<p className="panel-empty">Waiting for the first worker event.</p>}</div>
  </div>
}
