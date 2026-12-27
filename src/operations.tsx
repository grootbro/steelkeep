import {useEffect,useState} from 'react'
import {Link} from '@tanstack/react-router'
import {useQuery} from '@tanstack/react-query'
import {Archive,ArrowDownToLine,ChevronRight,Folder,HardDrive,Search} from 'lucide-react'
import {api,ApiError} from './state'
import {Badge,bytes,date,duration} from './ui'
import {operationKinds,operationStates,type OperationPage,type OperationRow} from '../shared/operations'
import './journal.css'

const labels={all:'All jobs',server:'Servers',database:'Databases & Drive'}
const icons={backup:Archive,restore:ArrowDownToLine,folder:Folder,image:HardDrive}

function Entry({row,onSelect}:{row:OperationRow;onSelect:(id:string)=>void}){
 const Icon=icons[row.type],restore=row.type==='restore'
 const content=<>
   <span className="journal-icon"><Icon size={17}/></span>
   <span className="journal-route"><strong>{restore?row.destination:row.name}</strong>
     <small>{restore?'Restore from '+row.name:(row.type==='image'?'Disk image':row.type==='folder'?'Folder':'Backup')+' → '+row.destination}</small>
   </span>
   <span className="journal-state"><Badge status={row.status}/>
     <small>{row.error??(row.phase==='uploading'&&Number(row.uploaded)>0?bytes(row.uploaded!)+' sent':row.phase!==row.status&&row.phase!=='completed'?row.phase.replaceAll('_',' '):'')}</small>
   </span>
   <span className="journal-date"><time dateTime={row.created}>{date(row.created)}</time>
     <small>{row.started?duration({started_at:row.started,finished_at:row.finished}):row.size?bytes(row.size):row.id.slice(0,8)}</small>
   </span>
   <ChevronRight size={16} aria-hidden/>
 </>
 return <li>{row.server?<Link className="journal-row" to="/$section" params={{section:'servers'}} hash={'server-job-'+row.id}>{content}</Link>:
   <button type="button" className="journal-row" onClick={()=>onSelect(row.id)}>{content}</button>}</li>
}

export function Operations({onSelect,actor}:{onSelect:(id:string)=>void;actor?:string}){
 const [kind,setKind]=useState<typeof operationKinds[number]>('all')
 const [status,setStatus]=useState('all'),[text,setText]=useState(''),[search,setSearch]=useState(''),[offset,setOffset]=useState(0)
 useEffect(()=>{
  const timer=setTimeout(()=>{setSearch(text.trim());setOffset(0)},220)
  return ()=>clearTimeout(timer)
 },[text])
 const params=new URLSearchParams({kind,status,offset:String(offset)})
 if(search)params.set('search',search)
 const query=useQuery({queryKey:['operations',actor,params.toString()],queryFn:()=>api<OperationPage>('/operations?'+params),
  refetchInterval:q=>q.state.error instanceof ApiError&&[401,403].includes(q.state.error.status)?false:5000})
 const page=query.data,denied=query.error instanceof ApiError&&[401,403].includes(query.error.status)
 return <section className="panel journal" aria-label="Operation history">
   <div className="journal-tools">
     <div className="journal-tabs" role="group" aria-label="Job type">
      {operationKinds.map(k=><button type="button" key={k} aria-pressed={k===kind} onClick={()=>{setKind(k);setOffset(0)}}>{labels[k]}</button>)}
     </div>
     <label className="journal-search"><Search size={16} aria-hidden/><input type="search" aria-label="Search jobs" placeholder="Search jobs" maxLength={100} value={text} onChange={e=>setText(e.target.value)}/></label>
     <select aria-label="Job status" value={status} onChange={e=>{setStatus(e.target.value);setOffset(0)}}>
      {operationStates.map(s=><option key={s} value={s}>{s==='all'?'All statuses':s[0].toUpperCase()+s.slice(1)}</option>)}
     </select>
   </div>
   {query.isPending&&<p role="status">Loading jobs…</p>}
   {query.error&&<p role="alert">{page&&!denied?'Showing the last successful refresh. ':''}{query.error.message} <button className="secondary small" onClick={()=>void query.refetch()}>Retry</button></p>}
   {page&&!denied&&<>
    {!!page.rows.length&&<div className="journal-head" aria-hidden><span>Operation & destination</span><span>Status</span><span>Created</span></div>}
    <ul>{page.rows.map(row=><Entry key={String(row.server)+row.id} row={row} onSelect={onSelect}/>)}</ul>
    {!page.rows.length&&<p>{offset?'No more jobs on this page.':status!=='all'||kind!=='all'||search?'No jobs match these filters.':'No operations recorded yet.'}</p>}
    <footer><span role="status">{page.rows.length?(offset+1)+'–'+(offset+page.rows.length)+' of ':''}{page.total} jobs · Active first</span>
     <button className="secondary small" disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-page.limit))}>Previous</button>
     <button className="secondary small" disabled={offset+page.limit>=page.total} onClick={()=>setOffset(offset+page.limit)}>Next</button></footer>
   </>}
 </section>
}
