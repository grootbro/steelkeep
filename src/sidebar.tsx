import {useEffect,useRef,useState,type CSSProperties,type ReactNode} from 'react'
import {Link} from '@tanstack/react-router'
import {Activity,Archive,Clock,Database,ExternalLink,Home,KeyRound,LogOut,PanelLeftClose,PanelLeftOpen,RotateCcw,Server,Settings,Terminal,X} from 'lucide-react'
import {Brand,BrandMark} from './brand'
import {lockPageScroll} from './ui'
import type {OwnerUser} from './auth-ui'
import './sidebar.css'

const navigation=[['overview','Dashboard',Home],['connections','Connections',Database],['servers','Servers',Server],['plans','Backup plans',Clock],['backups','Snapshots',Archive],['recovery','Recovery Center',RotateCcw],['jobs','Jobs',Activity],['settings','Configuration',Settings]] as const
const preferenceKey='steelkeep-sidebar'
const minimumWidth=220,maximumWidth=340
const bounded=(value:number)=>Math.min(maximumWidth,Math.max(minimumWidth,Math.round(value)))
export function Sidebar({section,servers,user,open,onClose,onNavigate,onAccount,onSignOut,signingOut,activeJobs,themeButton}:{section:string;servers:boolean;user:OwnerUser|null;open:boolean;onClose:()=>void;onNavigate:()=>void;onAccount:()=>void;onSignOut:()=>void;signingOut:boolean;activeJobs:number;themeButton:ReactNode}){
 const [width,setWidth]=useState(250),[collapsed,setCollapsed]=useState(false),[ready,setReady]=useState(false),[resizing,setResizing]=useState(false)
 const drag=useRef<{pointer:number;left:number}|null>(null),sidebar=useRef<HTMLElement>(null)
 useEffect(()=>{try{const saved:unknown=JSON.parse(localStorage.getItem(preferenceKey)??'null');if(saved&&typeof saved==='object'){if('width'in saved&&typeof saved.width==='number'&&Number.isFinite(saved.width))setWidth(bounded(saved.width));if('collapsed'in saved&&typeof saved.collapsed==='boolean')setCollapsed(saved.collapsed)}}catch{/* Storage is optional. */}setReady(true)},[])
 useEffect(()=>{if(ready&&!resizing)try{localStorage.setItem(preferenceKey,JSON.stringify({width,collapsed}))}catch{/* Navigation remains usable when storage is unavailable. */}},[width,collapsed,ready,resizing])
 function finish(){drag.current=null;setResizing(false)}
 const content=<aside id="workspace-navigation" ref={sidebar} className={`sidebar ${open?'open ':''}${collapsed?'collapsed ':''}${resizing?'resizing':''}`} style={{'--sidebar-width':`${collapsed?72:width}px`} as CSSProperties} aria-label="Workspace navigation">
  <div className="sidebar-header"><Link to="/" className="brand" aria-label="Steelkeep dashboard" onClick={onNavigate}><span className="sidebar-lockup"><Brand size={27}/></span><span className="sidebar-mark"><BrandMark size={30}/></span></Link><button type="button" className="icon-button sidebar-collapse" aria-label={collapsed?'Expand sidebar':'Collapse sidebar'} aria-expanded={!collapsed} onClick={()=>setCollapsed(value=>!value)}>{collapsed?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</button><button type="button" className="mobile-close icon-button" aria-label="Close navigation" onClick={onClose}><X size={18}/></button></div>
  <nav aria-label="Main navigation">{navigation.filter(([key])=>key!=='servers'||servers).map(([key,label,Icon])=><Link key={key} to="/$section" params={{section:key}} onClick={onNavigate} className={section===key?'active':''} aria-current={section===key?'page':undefined} title={collapsed?label:undefined} aria-label={label}><Icon size={18}/><span className="sidebar-label">{label}</span>{key==='jobs'&&activeJobs>0&&<span className="nav-count">{activeJobs}</span>}</Link>)}</nav>
  <div className="sidebar-links"><a href="/openapi" target="_blank" rel="noreferrer" title={collapsed?'API documentation':undefined} aria-label="API documentation"><Terminal size={17}/><span className="sidebar-label">API documentation</span><ExternalLink className="sidebar-external" size={12}/></a></div>
  <div className="sidebar-bottom"><Link to="/$section" params={{section:'settings'}} className="sidebar-identity" aria-label="Open account settings" title={user?.name??'Private installation'} onClick={onAccount}><span className="installation-avatar">{user?user.name.slice(0,1).toUpperCase():<KeyRound size={17}/>}</span><span className="sidebar-account"><strong>{user?.name??'Private installation'}</strong><span>{user?'Owner account':'Scoped API session'}</span></span></Link><div className="sidebar-utilities">{themeButton}<button type="button" className="icon-button" disabled={signingOut} aria-label="Sign out" title="Sign out" onClick={onSignOut}><LogOut size={16}/></button></div></div>
  <div className="sidebar-resize" role="separator" aria-label="Resize sidebar" aria-orientation="vertical" aria-controls="main-content" aria-valuetext={`${width} pixels`} aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width} tabIndex={collapsed?-1:0} onPointerDown={event=>{if(event.button!==0||collapsed)return;event.preventDefault();drag.current={pointer:event.pointerId,left:sidebar.current?.getBoundingClientRect().left??0};event.currentTarget.setPointerCapture(event.pointerId);setResizing(true)}} onPointerMove={event=>{if(drag.current?.pointer===event.pointerId)setWidth(bounded(event.clientX-drag.current.left))}} onPointerUp={event=>{if(drag.current?.pointer===event.pointerId){finish();event.currentTarget.releasePointerCapture(event.pointerId)}}} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={event=>{const step=event.shiftKey?32:16;if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();setWidth(value=>bounded(value+(event.key==='ArrowRight'?step:-step)))}else if(event.key==='Home'||event.key==='End'){event.preventDefault();setWidth(event.key==='Home'?minimumWidth:maximumWidth)}}}/>
 </aside>
 return open?<MobileDrawer onClose={onClose}>{content}</MobileDrawer>:content
}

function MobileDrawer({onClose,children}:{onClose:()=>void;children:ReactNode}){
 const ref=useRef<HTMLDialogElement>(null)
 useEffect(()=>{
  const dialog=ref.current
  if(!dialog)return
  const trigger=document.querySelector<HTMLElement>('button[aria-controls="workspace-navigation"]')
  const unlock=lockPageScroll()
  dialog.showModal()
  dialog.querySelector<HTMLElement>('.mobile-close')?.focus({preventScroll:true})
  return ()=>{
   dialog.close()
   unlock()
   trigger?.focus({preventScroll:true})
  }
 },[])
 useEffect(()=>{
  const desktop=window.matchMedia('(min-width:681px)')
  function sync(){if(desktop.matches)onClose()}
  sync()
  desktop.addEventListener('change',sync)
  return ()=>desktop.removeEventListener('change',sync)
 },[onClose])
 return <dialog ref={ref} className="sidebar-drawer" aria-label="Workspace menu"
  onCancel={event=>{event.preventDefault();onClose()}}
  onClick={event=>{if(event.currentTarget===event.target)onClose()}}>
  {children}
 </dialog>
}
