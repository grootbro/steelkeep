import {isStorageKind} from '../shared/connections'
import {useState,type FormEvent} from 'react'
import {useQuery} from '@tanstack/react-query'
import {Archive,Bookmark,ChevronDown,Filter,RefreshCw,Search} from 'lucide-react'
import {api,ApiError,type Connection,type ArtifactCheck,type Artifact} from './state'
import {Empty} from './ui'
import {OperationTable,type OperationRecord} from './operation-table'
import {SnapshotTable,type SnapshotRecord} from './snapshot-table'
import type {RetentionLock} from './retention-types'
import {engineProfiles,engineName} from '../shared/engines'
import {changePreset,initial,presetKey,presetLimit,readPresets,type Filters,type HistoryKind} from './history-presets'
import {historyDateBoundary} from './history-dates'
import {ListPagination} from './list-pagination'
import './history.css'

type Page<T>={items:T[];nextCursor:string|null;limit:number;order:'newest'|'oldest'}
const additionalKeys=['sourceId','storageId','type','engine','deletionState','from','until'] as const

export function HistoryBrowser({kind,actor,connections,scopes,busy,checks,checkingBackup,onJob,onCheck,onRestore,onArtifactChanged,downloadAvailable=false,deletionAvailable=false}:{kind:'jobs'|'snapshots';actor:string;connections:Connection[];scopes:readonly string[];busy:boolean;checks:Record<string,ArtifactCheck>;checkingBackup:string|null;onJob:(id:string)=>void;onCheck:(artifact:Artifact)=>void;onRestore:(artifact:Artifact)=>void;onArtifactChanged:(value:RetentionLock)=>void;downloadAvailable?:boolean;deletionAvailable?:boolean}){
  const [draft,setDraft]=useState(initial),[filters,setFilters]=useState(initial),[cursors,setCursors]=useState<(string|undefined)[]>([undefined]),[error,setError]=useState('')
  const cursor=cursors.at(-1),params=new URLSearchParams({limit:'30'})
  for(const [key,value]of Object.entries(filters))if(value)params.set(key,key==='from'||key==='until'?historyDateBoundary(value,key):value)
  if(cursor)params.set('cursor',cursor)
  const history=useQuery({queryKey:['history',actor,kind,params.toString()],queryFn:()=>api<Page<OperationRecord|SnapshotRecord>>(`/history/${kind}?${params}`)})
  function apply(event:FormEvent){
    event.preventDefault()
    if(draft.from&&draft.until&&Date.parse(draft.from)>Date.parse(draft.until)){setError('The start of the date range must not follow its end.');return}
    try{if(draft.from)historyDateBoundary(draft.from,'from');if(draft.until)historyDateBoundary(draft.until,'until')}catch(error){setError(error instanceof Error?error.message:'Choose valid history dates.');return}
    activate({...draft,search:draft.search.trim()})
  }
  function activate(next:Filters){
    setError('');setDraft(next);setFilters(next);setCursors([undefined])
  }
  function field(name:keyof Filters,value:string){setDraft(previous=>({...previous,[name]:value}))}
  function clear(){setDraft(initial);setFilters(initial);setCursors([undefined]);setError('')}
  const sources=connections.filter(connection=>!isStorageKind(connection.kind)&&!connection.config.restoreTarget),volumes=connections.filter(connection=>isStorageKind(connection.kind))
  const name=(id:string|null|undefined)=>connections.find(connection=>connection.id===id)?.name??'Unknown connection'
  const additionalCount=additionalKeys.filter(key=>filters[key]).length,dirty=JSON.stringify(draft)!==JSON.stringify(filters)
  const invalidCursor=history.error instanceof ApiError&&history.error.code==='INVALID_HISTORY_CURSOR'
  const nextCursor=history.data?.nextCursor,recordCount=history.data?.items.length
  return <section className="panel history-browser"><div className="panel-heading"><div><h2>{kind==='jobs'?'All operations':'All snapshots'}</h2><p>Databases and Drive files · 30 per page · See Servers for folders and disk images</p></div><button type="button" className="icon-button" aria-label="Refresh history page" disabled={history.isFetching} onClick={()=>void history.refetch()}><RefreshCw size={16} className={history.isFetching?'spin':undefined}/></button></div>
    <form onSubmit={apply} className="history-filters" aria-busy={history.isFetching}><div className="history-primary-filters"><label className="history-search">Search<span className="list-search-field"><Search size={14} aria-hidden="true"/><input type="search" maxLength={100} value={draft.search} onChange={event=>field('search',event.target.value)} placeholder="Source, storage or record ID"/></span></label>{kind==='jobs'?<label>Status<select value={draft.status} onChange={event=>field('status',event.target.value)}><option value="">All statuses</option>{['queued','running','cancelling','succeeded','failed','cancelled','interrupted'].map(status=><option key={status}>{status}</option>)}</select></label>:<label>Availability<select value={draft.availability} onChange={event=>field('availability',event.target.value)}><option value="">All availability</option>{['present','missing','changed','unknown'].map(status=><option key={status}>{status}</option>)}</select></label>}<label>Order<select aria-label="History order" value={draft.order} onChange={event=>field('order',event.target.value)}><option value="newest">Newest first</option><option value="oldest">Oldest first</option></select></label></div>
      <div className="list-filter-controls"><details className="history-additional-filters"><summary><Filter size={14} aria-hidden="true"/>More filters{additionalCount>0&&<span className="list-filter-count">{additionalCount} applied</span>}<ChevronDown className="list-filter-chevron" size={13} aria-hidden="true"/></summary><div className="history-additional-grid"><label>Source<select value={draft.sourceId} onChange={event=>field('sourceId',event.target.value)}><option value="">All sources</option>{sources.map(source=><option key={source.id} value={source.id}>{source.name}</option>)}</select></label><label>Storage<select value={draft.storageId} onChange={event=>field('storageId',event.target.value)}><option value="">All storage</option>{volumes.map(volume=><option key={volume.id} value={volume.id}>{volume.name}</option>)}</select></label>{kind==='jobs'?<label>Operation<select value={draft.type} onChange={event=>field('type',event.target.value)}><option value="">Backup and restore</option><option value="backup">Backup</option><option value="restore">Restore</option></select></label>:<><label>Engine<select value={draft.engine} onChange={event=>field('engine',event.target.value)}><option value="">All engines</option>{engineProfiles.map(engine=><option key={engine.kind} value={engine.kind}>{engine.name}</option>)}<option value="google_drive">Google Drive files</option></select></label><label>Cleanup<select value={draft.deletionState} onChange={event=>field('deletionState',event.target.value)}><option value="">All cleanup states</option>{['active','queued','deleting','held','deleted'].map(status=><option key={status}>{status}</option>)}</select></label></>}<label>From<input type="date" min="0001-01-01" max="9999-12-31" value={draft.from} onChange={event=>field('from',event.target.value)}/></label><label>Through<input type="date" min="0001-01-01" max="9999-12-31" value={draft.until} onChange={event=>field('until',event.target.value)}/></label></div><p className="history-date-scope">Dates include the whole selected day in {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p></details>
      <SavedFilters key={JSON.stringify([actor,kind])} actor={actor} kind={kind} filters={filters} dirty={dirty} sources={sources} volumes={volumes} onApply={activate}/>
      <div className="list-filter-actions"><button className="secondary small" type="submit" disabled={history.isFetching}>Apply filters</button><button className="text-button" type="button" onClick={clear}>Clear</button></div>{dirty&&<span className="list-filter-draft" role="status">Filters have not been applied</span>}</div>
    </form>
    {error&&<p className="form-error" role="alert">{error}</p>}
    {history.error&&<div className="history-read-error" role="alert"><p>{invalidCursor?'This page cursor is no longer valid. Return to the first page for the current filters.':history.error.message}</p><button type="button" className="secondary small" disabled={history.isFetching} onClick={()=>invalidCursor?setCursors([undefined]):void history.refetch()}>{invalidCursor?'Return to first page':'Retry loading history'}</button></div>}
    {history.isPending?<p className="panel-empty" role="status">Loading full history…</p>:history.data?.items.length?kind==='jobs'?<OperationTable jobs={history.data.items as OperationRecord[]} name={name} onSelect={onJob}/>:<SnapshotTable deletionAvailable={deletionAvailable} downloadAvailable={downloadAvailable} backups={history.data.items as SnapshotRecord[]} name={name} actor={actor} scopes={scopes} busy={busy} checks={checks} checkingBackup={checkingBackup} onJob={onJob} onCheck={onCheck} onRestore={onRestore} onArtifactChanged={value=>{onArtifactChanged(value);void history.refetch()}} onCommentChanged={()=>void history.refetch()}/>:!history.error&&(cursors.length>1?<Empty compact icon={<Archive size={24}/>} heading="No records on this page" action={<button type="button" className="secondary small" onClick={()=>setCursors([undefined])}>Return to first page</button>}>History changed while browsing.</Empty>:<Empty compact icon={<Archive size={24}/>} heading="No matching records">Change the filters to browse another part of the history.</Empty>)}
    <ListPagination label={kind==='jobs'?'Operation history pages':'Snapshot history pages'} status={<>Page {cursors.length}{recordCount!==undefined&&` · ${recordCount} ${recordCount===1?'record':'records'}`}{history.isFetching?' · updating':''}</>} canGoBack={cursors.length>1&&!history.isFetching} canGoForward={!!nextCursor&&!history.isFetching&&!history.error} onPrevious={()=>setCursors(previous=>previous.slice(0,-1))} onNext={()=>{if(nextCursor)setCursors(previous=>previous.at(-1)===nextCursor?previous:[...previous,nextCursor])}}/>
  </section>
}

function SavedFilters({actor,kind,filters,dirty,sources,volumes,onApply}:{
  actor:string;kind:HistoryKind;filters:Filters;dirty:boolean;sources:Connection[];volumes:Connection[];onApply:(next:Filters)=>void
}){
  const [rows,setRows]=useState<Filters[]>([]),[message,setMessage]=useState(''),[invalid,setInvalid]=useState(false)
  function update(action:'open'|'save'|'remove'|'clear',item:Filters=filters){
    try{
      const tab=window.localStorage
      if(action==='clear')tab.removeItem(presetKey(actor,kind))
      const saved=action==='save'||action==='remove'?changePreset(tab,actor,kind,action,item):readPresets(tab,actor,kind)
      setRows(saved)
      setInvalid(false)
      setMessage(action==='save'?'Filters saved.':action==='open'?'':'Saved filters removed.')
    }catch(error){
      if(action==='open'){setRows([]);setInvalid(true)}
      setMessage(error instanceof Error&&error.name==='Error'?error.message:'Browser storage unavailable. You can still apply filters normally.')
    }
  }
  const hasSelection=Object.entries(filters).some(([key,value])=>key!=='search'&&value!==initial[key as keyof Filters])
  return <details className="history-presets" onToggle={event=>{if(event.currentTarget.open)update('open')}}>
    <summary><Bookmark size={14} aria-hidden="true"/>Saved filters<ChevronDown className="list-filter-chevron" size={13} aria-hidden="true"/></summary>
    <div className="history-preset-line">
      <div>
        <strong>Save applied filters in this browser</strong>
        <small>Up to {presetLimit} sets. Applying a set clears search text and returns to page 1. Search text is never saved.</small>
        {dirty&&<small>Apply your edits before saving.</small>}
      </div>
      {invalid?<button type="button" className="secondary small" onClick={()=>update('clear')}>Remove saved filters</button>:
        <button type="button" className="secondary small" disabled={dirty||!hasSelection} onClick={()=>update('save')}>Save filters</button>}
    </div>
    {message&&<p className="history-date-scope" role="status">{message}</p>}
    {rows.map(item=>{
      const source=sources.find(c=>c.id===item.sourceId),volume=volumes.find(c=>c.id===item.storageId)
      const unavailable=!!item.sourceId&&!source||!!item.storageId&&!volume
      const title=[item.sourceId&&(source?.name??'Source unavailable'),item.storageId&&(volume?.name??'Storage unavailable'),
        item.type,item.status,item.engine&&engineName(item.engine),item.availability,item.deletionState,
        item.from&&'From '+item.from,item.until&&'Through '+item.until,item.order==='oldest'?'Oldest first':'Newest first'
      ].filter(Boolean).join(' · ')
      return <div key={JSON.stringify(item)} className="history-preset-line" role="group" aria-label={title}>
        <div>{title}{unavailable&&<small>Check the connection before applying these filters.</small>}</div>
        <div className="list-filter-actions">
          <button type="button" className="secondary small" disabled={unavailable} onClick={()=>{onApply(item);setMessage('Saved filters applied.')}}>Apply</button>
          <button type="button" className="text-button" onClick={()=>update('remove',item)}>Remove</button>
        </div>
      </div>
    })}
  </details>
}
