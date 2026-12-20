import {useEffect,useId,useRef,useState} from 'react'
import {useNavigate} from '@tanstack/react-router'
import {ArrowUpRight,Search} from 'lucide-react'
import type {Job,Overview} from './state'
import {Modal} from './ui'
import './quick-search.css'

type Props={data?:Overview;jobs:Job[];servers:boolean;onJob:(id:string)=>void;sections:Record<string,string>}
type Result={id:string;title:string;note:string;open:()=>void}

export function QuickSearch(props:Props){
 const [open,setOpen]=useState(false)
 useEffect(()=>{
  function shortcut(event:KeyboardEvent){
   if(event.defaultPrevented||event.isComposing||event.altKey||event.shiftKey||
     !(event.metaKey||event.ctrlKey)||event.key.toLowerCase()!=='k')return
   if(!open&&document.querySelector('dialog[open],.sidebar.open'))return
   event.preventDefault()
   if(!event.repeat)setOpen(!open)
  }
  window.addEventListener('keydown',shortcut)
  return ()=>window.removeEventListener('keydown',shortcut)
 },[open])
 return <>
  <button type="button" className="icon-button quick-trigger" title="Search workspace (⌘K / Ctrl+K)" aria-label="Search workspace" aria-keyshortcuts="Meta+k Control+k" onClick={()=>setOpen(true)}><Search size={17}/></button>
  {open&&<Modal title="Search workspace" onClose={()=>setOpen(false)}>
   <SearchResults {...props} close={()=>setOpen(false)}/>
  </Modal>}
 </>
}

function SearchResults({data,jobs,servers,onJob,sections,close}:Props&{close:()=>void}){
 const [text,setText]=useState(''),[index,setIndex]=useState(0)
 const list=useId(),box=useRef<HTMLDivElement>(null),navigate=useNavigate()
 const query=text.trim().toLowerCase()
 const results:Result[]=[]
 for(const [section,title] of Object.entries(sections)){
  if(section==='servers'&&!servers)continue
  if((section+' '+title).toLowerCase().includes(query))results.push({
   id:section,title,note:'Page',open:()=>{void navigate({to:'/$section',params:{section}})}
  })
 }
 if(query&&data){
  const names=new Map(data.connections.map(c=>[c.id,c.name]))
  for(const c of data.connections){
   if([c.name,c.kind,c.id].join(' ').toLowerCase().includes(query))results.push({
    id:c.id,title:c.name,note:'Connection · '+c.kind,open:()=>{void navigate({to:'/connections/$connectionId',params:{connectionId:c.id}})}
   })
  }
  if(servers)for(const job of data.serverJobs??[]){
   if([job.name,job.id,job.kind,job.status].join(' ').toLowerCase().includes(query))results.push({
    id:job.id,title:job.name,note:[job.kind,job.status,job.id.slice(0,8)].join(' · '),
    open:()=>{void navigate({to:'/$section',params:{section:'servers'},hash:'server-job-'+job.id})}
   })
  }
  for(const job of jobs){
   const subject=names.get(job.target_id??job.source_id)??job.id
   if([subject,job.id,job.type,job.status].join(' ').toLowerCase().includes(query))results.push({
    id:job.id,title:subject,note:[job.type,job.status,job.id.slice(0,8)].join(' · '),open:()=>onJob(job.id)
   })
  }
 }
 const active=Math.min(index,results.length-1)
 useEffect(()=>{box.current?.children[active]?.scrollIntoView({block:'nearest'})},[active,text])
 function choose(result:Result){close();result.open()}
 return <div className="quick-search">
  <input type="search" role="combobox" aria-label="Pages, connections and recent jobs" aria-controls={list} aria-expanded="true" aria-autocomplete="list"
   aria-activedescendant={active>=0?list+'-'+active:undefined} placeholder="Pages, connections and recent jobs" value={text}
   onChange={event=>{setText(event.target.value);setIndex(0)}} onKeyDown={event=>{
     if(!results.length||event.nativeEvent.isComposing)return
     if(event.key==='Enter'){event.preventDefault();choose(results[active])}
     if(event.key==='ArrowUp'||event.key==='ArrowDown'){
      event.preventDefault()
      setIndex((active+(event.key==='ArrowUp'?-1:1)+results.length)%results.length)
     }
   }}/>
  <div ref={box} role="listbox" aria-label="Search results" id={list}>
   {results.map((result,i)=><div key={result.id} id={list+'-'+i} role="option" aria-selected={i===active} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(result)}>
    <span>{result.title}<small>{result.note}</small></span><ArrowUpRight size={15}/>
   </div>)}
  </div>
  <small role="status">{results.length?'↑ ↓ to move · Enter to open · Esc to close':'No matching page, connection or recent job.'}</small>
 </div>
}
