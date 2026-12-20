import {useState} from 'react'
import {Link} from '@tanstack/react-router'
import {keepPreviousData,useQuery} from '@tanstack/react-query'
import {CalendarClock,ChevronDown,TriangleAlert} from 'lucide-react'
import type {ScheduleHealth} from '../server/schedule-health'
import {api,ApiError} from './state'
import {planTime} from './plan-connections'

const labels:Record<string,string>={
  skipped:'Skipped',worker_offline:'Worker offline',folder_unavailable:'Folder unavailable',
  waiting:'No run recorded',skipped_missed:'Missed',skipped_overlap:'Skipped · overlap',
  skipped_source_blocked:'Source blocked',missing_due_time:'No next run',lease_expired:'Worker lease expired',
  scheduled_copy_unavailable:'Scheduled copy unavailable',copy_unknown:'Copy unconfirmed',copy_missing:'Copy missing',copy_changed:'Copy changed'
}
const label=(key:string)=>labels[key]??(key[0].toUpperCase()+key.slice(1).replaceAll('_',' '))

export function useSchedules(offset:number){
  return useQuery({
    queryKey:['overview','schedules',offset],queryFn:()=>api<ScheduleHealth>('/dashboard/schedules?offset='+offset),
    placeholderData:keepPreviousData,refetchInterval:q=>q.state.error?false:30000,retry:false
  })
}

export function ScheduleSummary({onSelect}:{onSelect:(id:string)=>void}){
  const [offset,setOffset]=useState(0)
  const page=useSchedules(offset)
  const data=page.data
  if(page.error instanceof ApiError&&[401,403,404].includes(page.error.status))return null
  if(page.error)return <div className="dashboard-recovery-error" role="alert">Could not refresh schedules.<button className="secondary small" onClick={()=>void page.refetch()}>Retry</button></div>
  if(!data||!data.total)return null
  const {total,attention,pending,running,rows}=data
  const succeeded=total-attention-pending-running
  return <details id="schedule-detail" className="panel schedule-summary">
    <summary>
      {attention?<TriangleAlert className="schedule-warning" size={16}/>:<CalendarClock size={16}/>}
      <strong>{total} active {total===1?'schedule':'schedules'}</strong>
      <span className="schedule-totals">
        {attention>0&&<b className="schedule-warning">{attention} need{attention===1?'s':''} attention</b>}
        {running>0&&<span>{running} in progress</span>}
        {pending>0&&<span>{pending} without a recorded run</span>}
        {succeeded>0&&<span>{succeeded} succeeded</span>}
      </span>
      <ChevronDown size={16} aria-hidden="true"/>
    </summary>
    <div className="table-wrap dashboard-recovery-table" role="region" aria-label="Enabled schedules by plan" tabIndex={0} aria-busy={page.isFetching}>
      <table>
        <thead><tr><th scope="col">Plan</th><th scope="col">Last scheduled run</th><th scope="col">Latest recorded copy</th><th scope="col">Next run</th></tr></thead>
        <tbody>{rows.map(row=>{
          const when=(value:string|null)=>value?<time dateTime={value}>{planTime(value,row.timezone)}</time>:'—'
          return <tr key={(row.sourceId?'source':'folder')+row.planId}>
            <th scope="row">{row.sourceId?
              <Link className="dashboard-evidence-link" to="/connections/$connectionId" params={{connectionId:row.sourceId}}>{row.name}</Link>:
              <Link className="dashboard-evidence-link" to="/$section" params={{section:'servers'}} hash={'plan-'+row.planId}>{row.name}</Link>}
              {row.problem&&<small className="schedule-warning">{label(row.problem)}</small>}
            </th>
            <td>{row.sourceId&&row.jobId?
              <button type="button" className="dashboard-evidence-link" onClick={()=>onSelect(row.jobId!)} aria-label={'Open scheduled job for '+row.name}>{label(row.status)}</button>:
              label(row.status)}
              {row.dueAt&&<small>{when(row.dueAt)}</small>}{row.errorCode&&<small>{row.errorCode}</small>}
            </td>
            <td>{row.sourceId&&row.copyJobId?
              <button type="button" className="dashboard-evidence-link" onClick={()=>onSelect(row.copyJobId!)} aria-label={'Open latest backup for '+row.name}>{when(row.copyAt)}</button>:
              when(row.copyAt)}
              {row.copyAt&&<small>{row.manual?'Manual':'Scheduled'}{row.availability&&row.availability!=='present'?' · '+label(row.availability):''}</small>}
            </td>
            <td>{when(row.nextDue)}<small>{row.timezone}</small></td>
          </tr>
        })}</tbody>
      </table>
    </div>
    <div className="dashboard-recovery-pages">
      <span>Times follow each plan’s timezone. A manual backup does not clear a missed run.</span>
      {(offset>0||total>rows.length)&&<div>
        <button className="secondary small" disabled={!offset||page.isPlaceholderData} onClick={()=>setOffset(Math.max(0,offset-10))}>Previous</button>
        <button className="secondary small" disabled={offset+rows.length>=total||page.isPlaceholderData} onClick={()=>setOffset(offset+10)}>Next</button>
      </div>}
    </div>
  </details>
}
