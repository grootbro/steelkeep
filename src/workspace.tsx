import {RecoveryCenter} from './recovery-center'
import {Sidebar} from './sidebar'
import {ServerFiles} from './server-files'
import {GoogleDriveRecoveryPanel} from './google-drive'
import {isStorageKind} from '../shared/connections'
import {useEffect,useState} from 'react'
import {Link,useNavigate} from '@tanstack/react-router'
import {takeFolder,type ServerPlanIntent,type ServerPlanReview} from './server-plan-intent'
import {QuickSearch} from './quick-search'
import {useQuery,type UseQueryResult} from '@tanstack/react-query'
import {useLiveQuery} from '@tanstack/react-db'
import {Activity,Archive,Clock,Database,ExternalLink,HardDrive,Home,LoaderCircle,Menu,Pencil,Plus,RefreshCw,Search,Shield,Terminal,Trash2,X} from 'lucide-react'
import {api,ApiError,jobsCollection,queryClient,type Artifact,type ArtifactCheck,type Overview,type Job,type Plan,type Connection} from './state'
import {Dashboard} from './dashboard'
import {OperationTable} from './operation-table'
import {SnapshotTable} from './snapshot-table'
import {PendingSnapshotDeletions} from './snapshot-deletion'
import {SnapshotCleanupHistory} from './snapshot-cleanup-history'
import {JobInspection} from './job-inspection'
import {PlanCard,ScheduleResult} from './plan-card'
import {isBackupPlanSource,isBackupPlanStorage,planTime} from './plan-connections'
import {PlanBrowser} from './plan-browser'
import type {BrowsedPlan} from './plan-browser-types'
import {ConfigurationSections} from './configuration-sections'
import {HistoryBrowser} from './history'
import {ConnectionBrowser} from './connection-browser'
import {NotificationSettings} from './notifications'
import {Brand} from './brand'
import {useAppearance,ThemeButton} from './appearance'
import {AccountSettings,AuthLoading,AuthScreen,AuthUnavailable,returnToSignIn,useAuthStatus,type OwnerUser} from './auth-ui'
import {AgentSettings} from './agents'
import {RecoveryHolds} from './recovery-holds'
import {PendingRestoreRequests} from './restore-requests'
import {ConnectionProfile,PlanRetentionDetails,SnapshotAvailability,snapshotCleanupState} from './connection-profile'
import type {RetentionLock} from './retention'
import {engineName} from '../shared/engines'
import {definitiveBackupRefusal,readPendingBackups,writePendingBackups,type PendingBackups} from './pending-backups'
import {ConnectionForm,PlanForm,RestoreForm} from './forms'
import {active,Badge,bytes,date,Empty,Modal} from './ui'
import './workspace-polish.css'
import './interface-quality.css'

const titles:Record<string,string>={overview:'Dashboard',connections:'Connections',servers:'Servers',plans:'Backup plans',backups:'Snapshots',recovery:'Recovery Center',jobs:'Jobs',settings:'Configuration'}
export function refresh(){void queryClient.invalidateQueries({queryKey:['recovery-catalog']});void queryClient.invalidateQueries({queryKey:['server-files']});void queryClient.invalidateQueries({queryKey:['overview']});void queryClient.invalidateQueries({queryKey:['jobs']});void queryClient.invalidateQueries({queryKey:['job']});void queryClient.invalidateQueries({queryKey:['history']});void queryClient.invalidateQueries({queryKey:['artifact']});void queryClient.invalidateQueries({queryKey:['connection-browser']});void queryClient.invalidateQueries({queryKey:['connection-summary']});void queryClient.invalidateQueries({queryKey:['plan-browser']});void queryClient.invalidateQueries({queryKey:['retention-jobs']})}
export function Workspace({section,connectionId}:{section:string;connectionId?:string}){
  const auth=useAuthStatus()
  if(auth.isPending)return <AuthLoading/>
  if(auth.isError)return <AuthUnavailable message={auth.error.message} onRetry={()=>void auth.refetch()}/>
  if(auth.data.setupRequired||!auth.data.authenticated)return <AuthScreen key={auth.data.setupRequired?'setup':'signin'} status={auth.data}/>
  return <SessionWorkspace section={section} connectionId={connectionId} user={auth.data.user}/>
}
function SessionWorkspace({section,connectionId,user}:{section:string;connectionId?:string;user:OwnerUser|null}){
  const overviewInterval=section==='overview'||section==='backups'||connectionId?5000:section==='plans'||section==='connections'?30000:false
  const overview=useQuery({queryKey:['overview'],queryFn:()=>api<Overview>('/overview'),refetchInterval:query=>query.state.error instanceof ApiError&&query.state.error.status===401?false:overviewInterval})
  if(overview.error instanceof ApiError&&overview.error.status===401)return <AuthScreen status={{setupRequired:false,authenticated:false,user:null,bootstrapAuthorized:false}}/>
  if(overview.isPending)return <AuthLoading/>
  return <ConnectedWorkspace section={section} connectionId={connectionId} overview={overview} user={user}/>
}
function ConnectedWorkspace({section,connectionId,overview,user}:{section:string;connectionId?:string;overview:UseQueryResult<Overview,Error>;user:OwnerUser|null}){
  const appearance=useAppearance()
  const [modal,setModal]=useState<'connection'|'plan'|'drive-recovery'|null>(null),[editingConnection,setEditingConnection]=useState<Connection|undefined>(),[editingPlan,setEditingPlan]=useState<Plan|undefined>(),[selected,setSelected]=useState<string|null>(null),[restore,setRestore]=useState<Artifact|null>(null),[menu,setMenu]=useState(false)
  const [artifactChecks,setArtifactChecks]=useState<Record<string,ArtifactCheck>>({}),[checkingBackup,setCheckingBackup]=useState<string|null>(null)
  const [initialConnectionKind,setInitialConnectionKind]=useState<Connection['kind']>('postgres')
  const navigate=useNavigate()
  const [serverIntent,setServerIntent]=useState<ServerPlanIntent>()
  const [serverReview,setServerReview]=useState<ServerPlanReview>()
  useEffect(()=>{setModal(null);setRestore(null);setSelected(null);setServerIntent(undefined)},[section,connectionId])
  const [planConnection,setPlanConnection]=useState<Connection|undefined>()
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[filter,setFilter]=useState('all'),[search,setSearch]=useState(''),[testingConnection,setTestingConnection]=useState<string|null>(null)
  const [historyOpen,setHistoryOpen]=useState(false)
  const [configurationSection,setConfigurationSection]=useState('account')
  useEffect(()=>{setFilter('all');setSearch('');setHistoryOpen(false)},[section])
  const me=useQuery({queryKey:['me'],queryFn:()=>api<{actor:string;scopes:string[]}>('/me')})
  const capabilities=useQuery({queryKey:['capabilities'],queryFn:()=>api<{operations:string[]}>('/capabilities'),staleTime:30000,refetchInterval:60000})
  const actor=me.data?.actor
  const ownerKey=actor?JSON.stringify([actor,user?.id??null]):undefined
  useEffect(()=>{
    if(!ownerKey||section!=='connections'||connectionId)return
    const fragment=new URLSearchParams(window.location.hash.slice(1))
    if(!fragment.has('google-drive')&&!fragment.has('google-drive-error'))return
    setServerIntent(takeFolder(ownerKey))
    setInitialConnectionKind('google_drive')
    setEditingConnection(undefined)
    setModal('connection')
  },[section,connectionId,ownerKey])
  function connectionSaved(storageId?:string){
    setModal(null)
    setServerIntent(undefined)
    refresh()
    if(!storageId||!serverIntent||serverIntent.actor!==ownerKey)return
    setServerReview({...serverIntent,storageId})
    if(section!=='servers')void navigate({to:'/$section',params:{section:'servers'}})
  }
  const serversAvailable=capabilities.data?.operations.includes('server_files')===true&&me.data?.scopes.includes('read')===true
  const historyAvailable=capabilities.data?.operations.includes('browse_history')===true
  const canBrowseHistory=!!actor&&historyAvailable
  const pollRecentJobs=section==='jobs'&&!(canBrowseHistory&&historyOpen)
  const {data:liveJobs}=useLiveQuery(q=>pollRecentJobs?q.from({job:jobsCollection}).select(({job})=>job):undefined)
  const restoreLookup=useQuery({queryKey:['artifact',actor,restore?.id],queryFn:()=>api<Artifact>('/backups/'+restore!.id),enabled:!!restore&&historyAvailable,refetchInterval:5000})
  const pendingRequests=useQuery({queryKey:['pending-backups',actor],queryFn:()=>readPendingBackups(window.sessionStorage,actor!),enabled:!!actor,staleTime:Infinity,gcTime:Infinity})
  const pendingBackups=pendingRequests.data??{}
  const can=(scope:string)=>me.data?.scopes.includes(scope)===true
  const data=overview.data,jobs=liveJobs??data?.jobs??[],title=titles[section]??'Page not found'
  const detail=useQuery({queryKey:['job',selected],queryFn:()=>api<Job&{events:{id:string;phase:string;message:string;created_at:string}[]}>('/jobs/'+selected),enabled:!!selected,refetchInterval:query=>{
    const {error,data:job}=query.state
    if(error instanceof ApiError&&[401,403,404].includes(error.status))return false
    return job&&!active(job)?false:2000
  }})
  const detailAccessLost=detail.error instanceof ApiError&&[401,403,404].includes(detail.error.status)
  const jobServerTime=data?Date.parse(data.serverTime)+Math.max(0,detail.dataUpdatedAt-overview.dataUpdatedAt):undefined
  async function act(task:()=>Promise<unknown>){setBusy(true);setNotice('');try{await task()}catch(error){setNotice(error instanceof Error?error.message:'Request failed.')}finally{setBusy(false);refresh()}}
  async function checkBackup(backup:Artifact){if(busy||snapshotCleanupState(backup))return;setCheckingBackup(backup.id);try{await act(async()=>{const result=await api<ArtifactCheck>(`/backups/${backup.id}/check`,{});if(result.stale)setNotice(result.message);else setArtifactChecks(previous=>({...previous,[backup.id]:result}))})}finally{setCheckingBackup(null)}}
  function savePending(update:(previous:PendingBackups)=>PendingBackups){
    if(!actor||pendingRequests.isPending||pendingRequests.error)throw new Error('Wait for your saved backup requests to load.')
    const key=['pending-backups',actor],next=update(queryClient.getQueryData<PendingBackups>(key)??{})
    writePendingBackups(window.sessionStorage,actor,next);queryClient.setQueryData(key,next)
  }
  async function runPlan(plan:Plan){
    if(busy||!actor||pendingRequests.isPending||pendingRequests.error)return
    const pending=pendingBackups[plan.id],key=pending?.key??crypto.randomUUID()
    let submitted=false
    setBusy(true);setNotice('')
    try{
      savePending(previous=>({...previous,[plan.id]:{key}}))
      submitted=true
      const job=await api<Job>(`/plans/${plan.id}/run`,{idempotencyKey:key})
      setSelected(job.id)
      try{savePending(previous=>{const next={...previous};delete next[plan.id];return next})}catch{setNotice('The job was accepted, but its local recovery bookmark could not be cleared. Use the displayed job before another run.')}
    }catch(error){
      if(!submitted)setNotice(error instanceof Error?error.message:'The browser could not save this request key. No new backup request was sent.')
      // The service looks up the original job under the key lock before these refusals.
      else if(!(error instanceof ApiError)||!definitiveBackupRefusal(error.status,error.code))setNotice('The backup start result is unknown. Use Recover run result to retrieve the same operation.')
      else{try{savePending(previous=>{const next={...previous};delete next[plan.id];return next})}catch{}setNotice(error.message)}
    }finally{setBusy(false);refresh()}
  }
  if(overview.error instanceof ApiError&&overview.error.status===401)return <AuthScreen status={{setupRequired:false,authenticated:false,user:null,bootstrapAuthorized:false}}/>
  const profile=data?.connections.find(connection=>connection.id===connectionId)
  const name=(id:string|null|undefined)=>data?.connections.find(c=>c.id===id)?.name??'Unknown connection'
  const showPlan=(plan?:Plan)=>{setEditingPlan(plan);setPlanConnection(undefined);setModal('plan')}
  const showConnectionPlan=(connection:Connection)=>{setEditingPlan(undefined);setPlanConnection(connection);setModal('plan')}
  const showConnection=(connection?:Connection)=>{setServerIntent(undefined);setInitialConnectionKind('postgres');setEditingConnection(connection);setModal('connection')}
  const removeConnection=(connection:Connection)=>{if(window.confirm(`Remove the unused connection “${connection.name}”? Connections referenced by plans or recovery history are kept. Database data and stored backups are never deleted by this action.`))void act(()=>api(`/connections/${connection.id}`,undefined,'DELETE'))}
  async function reloadConnection(){if(!editingConnection)return;const id=editingConnection.id,connections=await api<Connection[]>('/connections'),latest=connections.find(connection=>connection.id===id);if(!latest)throw new Error('This connection was removed. Close the editor and refresh Connections.');setEditingConnection(current=>current?.id===id?latest:current);refresh()}
  const matches=(...values:unknown[])=>values.some(value=>String(value??'').toLowerCase().includes(search.trim().toLowerCase()))
  const role=(connection:Connection)=>isStorageKind(connection.kind)?'storage':connection.config.restoreTarget?'target':'source'
  const visibleConnections=data?.connections.filter(connection=>(filter==='all'||role(connection)===filter)&&matches(connection.name,engineName(connection.kind),connection.config.host,connection.config.database,connection.config.bucket,connection.config.endpoint,connection.config.path))??[]
  const visiblePlans=data?.plans.filter(plan=>(filter==='all'||filter==='enabled'&&plan.enabled||filter==='paused'&&!plan.enabled||filter==='manual'&&!plan.cron||filter==='scheduled'&&!!plan.cron)&&matches(plan.name,name(plan.source_id),name(plan.storage_id)))??[]
  const visibleBackups=data?.backups.filter(backup=>(filter==='all'||filter==='cleanup'&&!!snapshotCleanupState(backup)||!snapshotCleanupState(backup)&&backup.availability===filter)&&matches(name(backup.source_id),name(backup.storage_id),backup.engine,backup.id,backup.sha256))??[]
  const visibleJobs=jobs.filter(job=>(filter==='all'||job.status===filter)&&matches(name(job.source_id),name(job.target_id),name(job.storage_id),job.type,job.id))
  const onArtifactChanged=(value:RetentionLock)=>{queryClient.setQueryData<Overview>(['overview'],previous=>previous?{...previous,backups:previous.backups.map(backup=>backup.id===value.id?{...backup,...value}:backup)}:previous);refresh()}
  const openRestore=(backup:Artifact)=>{if(snapshotCleanupState(backup))return;setRestore(backup)}
  const restoreSnapshot=restore?(historyAvailable?restoreLookup.data??restore:data?.backups.find(backup=>backup.id===restore.id)??restore):null
  const clearFilters=()=>{setSearch('');setFilter('all')}
  const planSourceBlocked=(plan:Plan)=>data?.connections.find(connection=>connection.id===plan.source_id)?.blocked===true
  function renderPlan(plan:Plan|BrowsedPlan){
    const source=data?.connections.find(connection=>connection.id===plan.source_id),storage=data?.connections.find(connection=>connection.id===plan.storage_id)
    const pagePlan='source_name' in plan?plan:undefined
    return <PlanCard key={plan.id} plan={plan} onJob={setSelected} source={source&&pagePlan?{...source,name:pagePlan.source_name}:source} storage={storage&&pagePlan?{...storage,name:pagePlan.storage_name}:storage} blocked={planSourceBlocked(plan)} pending={!!pendingBackups[plan.id]} canEdit={can('configure')} canRun={!busy&&can('backup:run')&&!pendingRequests.isPending&&!pendingRequests.error&&(!!pendingBackups[plan.id]||!planSourceBlocked(plan))} onEdit={()=>showPlan(plan)} onRun={()=>void runPlan(plan)}><PlanOccurrences plan={plan} onSelect={setSelected}/><PlanRetentionDetails plan={plan} actor={actor} scopes={me.data?.scopes??[]} onChanged={refresh}/></PlanCard>
  }
  async function testConnection(connection:Connection){
    setTestingConnection(connection.id)
    try{await act(async()=>{const result=await api<{status:string;error?:string}>(`/connections/${connection.id}/test`,{});if(result.status==='failed')throw new Error(`API check failed. ${result.error??''}`.trim());if(result.status==='stale')throw new Error('The connection changed during its check. Test the current settings again.')})}finally{setTestingConnection(null)}
  }
  const needsConnection=section==='overview'&&(!data?.connections.some(connection=>isBackupPlanSource(connection)&&!connection.blocked&&connection.check_status==='available')||!data?.connections.some(connection=>isBackupPlanStorage(connection)&&connection.check_status==='available'))
  const action=!can('configure')?null:section==='connections'||needsConnection?<button className="primary" onClick={()=>showConnection()}><Plus size={16}/>Add connection</button>:['plans','overview'].includes(section)?<button className="primary" onClick={()=>showPlan()}><Plus size={16}/>Create plan</button>:null
  return <div className="app" data-theme={appearance.theme}><a className="skip-link" href="#main-content">Skip to content</a><Sidebar section={section} servers={serversAvailable} user={user} open={menu} onClose={()=>setMenu(false)} onNavigate={()=>{setMenu(false);setFilter('all');setSearch('')}} onAccount={()=>{setConfigurationSection('account');setMenu(false)}} onSignOut={()=>void act(async()=>{await api('/auth/logout',{});returnToSignIn()})} signingOut={busy} activeJobs={jobs.filter(active).length} themeButton={<ThemeButton appearance={appearance} className="icon-button sidebar-theme-toggle"/>}/>{menu&&<button className="nav-overlay" aria-label="Close navigation" onClick={()=>setMenu(false)}/>}
    <main id="main-content"><div className="mobile-bar"><button className="icon-button" aria-label="Open navigation" onClick={()=>setMenu(true)}><Menu size={20}/></button><Brand size={22}/><ThemeButton appearance={appearance} className="icon-button mobile-theme-toggle"/></div><div className="page">{!connectionId&&<header className="page-header"><h1>{title}</h1><div className="actions">{section!=='servers'&&<span className="refresh-state">{overview.isFetching?<><LoaderCircle size={12} className="spin"/>Updating</>:<>Updated {date(data?.serverTime)}</>}</span>}<QuickSearch sections={titles} data={data} jobs={jobs} servers={serversAvailable} onJob={setSelected}/><button className="icon-button" aria-label="Refresh workspace" onClick={refresh}><RefreshCw size={17}/></button>{(section==='connections'||section==='recovery')&&can('configure')&&data?.connections.some(connection=>connection.kind==='google_drive_storage')&&<button className="secondary" onClick={()=>setModal('drive-recovery')}>Drive recovery</button>}{action}</div></header>}
    {actor&&can('backup:delete')&&capabilities.data?.operations.includes('manual_snapshot_deletion')&&<PendingSnapshotDeletions actor={actor} onChanged={refresh}/>}
    {notice&&<div role="alert" className="notice error">{notice}<button className="icon-button" onClick={()=>setNotice('')} aria-label="Dismiss"><X size={14}/></button></div>}
    {overview.isError&&<div role="alert" className="notice error"><span>{data?'Displayed data may be stale. ':''}{overview.error.message}</span><button className="secondary" onClick={refresh}>Retry</button></div>}
    {section==='plans'&&pendingRequests.error&&<div className="notice error" role="alert">{pendingRequests.error.message}</div>}
    {actor&&['backups','jobs','recovery'].includes(section)&&<PendingRestoreRequests actor={actor} scopes={me.data?.scopes??[]} onStarted={job=>{setSelected(job.id);refresh()}}/>}
    {data&&<>
      {section==='recovery'&&(actor&&can('read')?<RecoveryCenter key={actor} actor={actor} canRestore={can('restore:run')} onRestore={openRestore} onJob={setSelected} onChanged={refresh}/>:<p className="panel-empty">{me.isPending?'Loading recovery points…':'Read access required.'}</p>)}
      {section==='servers'&&(me.isPending||capabilities.isPending?<p className="panel-empty" role="status">Loading servers…</p>:actor&&serversAvailable?<ServerFiles key={actor} review={serverReview?.actor===ownerKey?serverReview:undefined} onReviewed={()=>setServerReview(undefined)} loadingConnections={overview.isFetching} onConnection={(kind,choice)=>{setServerIntent(ownerKey&&choice?{...choice,actor:ownerKey}:undefined);setInitialConnectionKind(kind);setEditingConnection(undefined);setModal('connection')}} actor={actor} connections={data.connections} canConfigure={can('configure')} canRun={can('backup:run')}/>:<section className="panel"><p className="panel-empty" role="alert">{me.error?.message??capabilities.error?.message??'Server file backups are unavailable for this installation or account.'}</p></section>)}
      {section==='overview'&&<Dashboard data={data} jobs={jobs} name={name} onSelect={setSelected} onConnection={can('configure')?()=>showConnection():undefined} onPlan={can('configure')?()=>showPlan():undefined}/>}
      {section==='connections'&&!connectionId&&actor&&capabilities.data?.operations.includes('browse_connections')&&<ConnectionBrowser actor={actor} scopes={me.data?.scopes??[]} busy={busy} testingConnection={testingConnection} onTest={connection=>void testConnection(connection)} onEdit={showConnection} onRemove={removeConnection} onAdd={can('configure')?()=>showConnection():undefined}/>}
      {section==='connections'&&!connectionId&&!(actor&&capabilities.data?.operations.includes('browse_connections'))&&(data.connections.length?<section className="panel collection-panel"><div className="panel-heading"><div><h2>Database servers & storage</h2><p>{data.connections.filter(connection=>role(connection)==='source').length} backup sources · {data.connections.filter(connection=>role(connection)==='storage').length} storage · {data.connections.filter(connection=>role(connection)==='target').length} restore targets</p></div></div><CollectionToolbar noun="connections" search={search} onSearch={setSearch} filter={filter} onFilter={setFilter} options={[['all','All roles'],['source','Backup sources'],['storage','Storage'],['target','Restore targets']]} count={visibleConnections.length} total={data.connections.length}/>{visibleConnections.length?<div className="table-wrap"><table><thead><tr><th>Connection</th><th>Endpoint</th><th>Role</th><th>API access</th><th>Last API check</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>{visibleConnections.map(connection=><tr key={connection.id}><td><div className="connection-name"><span className={`connection-icon ${isStorageKind(connection.kind)?'blue':'violet'}`}>{isStorageKind(connection.kind)?<HardDrive size={20}/>:<Database size={20}/>}</span><span><strong><Link className="profile-connection-link" to="/connections/$connectionId" params={{connectionId:connection.id}}>{connection.name}</Link></strong><small>{engineName(connection.kind)}</small></span></div></td><td className="endpoint">{connection.kind.startsWith('google_drive')?String(connection.config.folderName??connection.config.folderId):isStorageKind(connection.kind)?String(connection.config.bucket):connection.kind==='sqlite'?String(connection.config.path):`${String(connection.config.host)}:${String(connection.config.port)}`}<small>{connection.kind.startsWith('google_drive')?'Google Drive':isStorageKind(connection.kind)?String(connection.config.endpoint):connection.kind==='sqlite'?'Local database file':String(connection.config.database)}</small></td><td>{isStorageKind(connection.kind)?'Storage':connection.config.restoreTarget?'Restore target':'Backup source'}{connection.blocked&&<Badge status={connection.config.restoreTarget?'protected':'on_hold'}/>}</td><td><Badge status={connection.check_status}/></td><td className="date-cell">{date(connection.checked_at)}</td><td><div className="actions"><button className="secondary small" disabled={busy||!can('configure')} onClick={()=>void testConnection(connection)}>{testingConnection===connection.id&&<LoaderCircle size={13} className="spin"/>}{testingConnection===connection.id?'Testing…':'Test connection'}</button><button className="icon-button" disabled={busy||!can('configure')} aria-label={`Edit ${connection.name}`} onClick={()=>showConnection(connection)}><Pencil size={15}/></button><button className="icon-button" disabled={busy||!can('configure')} aria-label={`Remove unused ${connection.name}`} onClick={()=>{if(window.confirm(`Remove the unused connection “${connection.name}”? Connections referenced by plans or recovery history are kept. Database data and stored backups are never deleted by this action.`))void act(()=>api(`/connections/${connection.id}`,undefined,'DELETE'))}}><Trash2 size={15}/></button></div></td></tr>)}</tbody></table></div>:<Empty icon={<Search size={24}/>} heading="No connections match" action={<button className="secondary" onClick={clearFilters}>Clear filters</button>}>Try a different name, endpoint or role.</Empty>}<p className="collection-footnote">This list shows access from the API server. Backup jobs test capture and upload; restore jobs verify recovery.</p></section>:<section className="panel"><Empty icon={<Database size={28}/>} heading="No connections yet" action={action}>Add a database or Drive source and backup storage to configure your first backup.</Empty></section>)}
      {section==='connections'&&connectionId&&(profile?<ConnectionProfile workerProbeAvailable={capabilities.data?.operations.includes('get_worker_probe')} workerProbeRequestable={capabilities.data?.operations.includes('request_worker_probe')} deletionAvailable={capabilities.data?.operations.includes('manual_snapshot_deletion')===true} downloadAvailable={capabilities.data?.operations.includes('snapshot_download')===true} summaryAvailable={capabilities.data?.operations.includes('connection_summary')===true} connection={profile} data={data} jobs={jobs} busy={busy} testing={testingConnection===profile.id} canConfigure={can('configure')} canRestore={can('restore:run')} pendingPlans={pendingBackups} canRunPlan={plan=>!busy&&can('backup:run')&&!pendingRequests.isPending&&!pendingRequests.error&&(!!pendingBackups[plan.id]||!planSourceBlocked(plan))} artifactChecks={artifactChecks} checkingBackup={checkingBackup} actor={actor} scopes={me.data?.scopes??[]} onArtifactChanged={onArtifactChanged} onRefresh={refresh} name={name} onTest={()=>void testConnection(profile)} onEdit={()=>showConnection(profile)} onCreatePlan={()=>showConnectionPlan(profile)} onEditPlan={showPlan} onRunPlan={plan=>void runPlan(plan)} onJob={setSelected} onCheckBackup={backup=>void checkBackup(backup)} onRestore={openRestore}/>:<section className="panel"><h1 className="sr-only">Connection not found</h1><Empty icon={<Database size={24}/>} heading="This connection is unavailable" action={<Link to="/$section" params={{section:'connections'}} className="secondary">All connections</Link>}>This connection may have been removed. Existing jobs and backup history remain available from the workspace.</Empty></section>)}
      {section==='connections'&&<RecoveryHolds onSelectJob={setSelected}/>}
      {section==='plans'&&(me.isPending||capabilities.isPending?<section className="panel"><p className="plan-browser-loading" role="status"><LoaderCircle size={17} className="spin"/>Loading backup plans…</p></section>:actor&&capabilities.data?.operations.includes('browse_plans')?<PlanBrowser plans={data.plans} onCreateForSource={can('configure')?showConnectionPlan:undefined} onEdit={can('configure')?showPlan:undefined} actor={actor} scopes={me.data?.scopes??[]} connections={data.connections} renderPlan={renderPlan} onCreate={can('configure')?()=>showPlan():undefined}/>:data.plans.length?<><CollectionToolbar noun="plans" search={search} onSearch={setSearch} filter={filter} onFilter={setFilter} options={[["all","All plans"],["enabled","Enabled"],["paused","Paused"],["manual","Manual only"],["scheduled","Scheduled"]]} count={visiblePlans.length} total={data.plans.length}/>{visiblePlans.length?<div className="plans-list">{visiblePlans.map(renderPlan)}</div>:<section className="panel"><Empty icon={<Search size={24}/>} heading="No plans match" action={<button className="secondary" onClick={clearFilters}>Clear filters</button>}>Search by plan, database or storage name.</Empty></section>}</>:<section className="panel"><Empty icon={<Clock size={28}/>} heading="No backup plans yet" action={action}>Choose what to back up, where to store it, and when to run.</Empty></section>)}
      {canBrowseHistory&&['jobs','backups'].includes(section)&&<div className="history-mode" role="group" aria-label="History range"><button className="secondary small" aria-pressed={!historyOpen} onClick={()=>setHistoryOpen(false)}>Recent activity</button><button className="secondary small" aria-pressed={historyOpen} onClick={()=>setHistoryOpen(true)}>Full history</button></div>}
      {canBrowseHistory&&historyOpen&&actor&&['jobs','backups'].includes(section)&&<HistoryBrowser deletionAvailable={capabilities.data?.operations.includes('manual_snapshot_deletion')===true} downloadAvailable={capabilities.data?.operations.includes('snapshot_download')===true} key={section} kind={section==='jobs'?'jobs':'snapshots'} actor={actor} connections={data.connections} scopes={me.data?.scopes??[]} busy={busy} checks={artifactChecks} checkingBackup={checkingBackup} onJob={setSelected} onCheck={backup=>void checkBackup(backup)} onRestore={openRestore} onArtifactChanged={onArtifactChanged}/>}
      {section==='jobs'&&!(canBrowseHistory&&historyOpen)&&<section className="panel collection-panel"><div className="panel-heading"><div><h2>Operation history</h2><p>Most recent 100 jobs · backup and restore</p></div></div><CollectionToolbar noun="jobs" search={search} onSearch={setSearch} filter={filter} onFilter={setFilter} options={[['all','All statuses'],...['queued','running','cancelling','succeeded','failed','cancelled','interrupted'].map(status=>[status,status] as const)]} count={visibleJobs.length} total={jobs.length}/>{visibleJobs.length?<OperationTable jobs={visibleJobs} name={name} onSelect={setSelected} activeFirst/>:jobs.length?<Empty icon={<Search size={24}/>} heading="No jobs match" action={<button className="secondary" onClick={clearFilters}>Clear filters</button>}>Search by connection, operation or job ID.</Empty>:<Empty icon={<Activity size={24}/>} heading="No operations yet" action={<Link to="/$section" params={{section:'plans'}} className="secondary">Open backup plans</Link>}>Run a backup plan to start recording job history.</Empty>}</section>}
      {section==='backups'&&!(canBrowseHistory&&historyOpen)&&<section className="panel collection-panel"><div className="panel-heading"><div><h2>Backup snapshots</h2><p>Most recent 100 artifacts · availability and restore validation are shown separately</p></div></div>{data.backups.length>0&&<CollectionToolbar noun="snapshots" search={search} onSearch={setSearch} filter={filter} onFilter={setFilter} options={[['all','All availability'],['present','Present'],['missing','Missing'],['changed','Changed'],['unknown','Unknown'],...(data.backups.some(backup=>backup.deletion_state)?[['cleanup','Cleanup / deleted']] as const:[])]} count={visibleBackups.length} total={data.backups.length}/>}{visibleBackups.length?<SnapshotTable deletionAvailable={capabilities.data?.operations.includes('manual_snapshot_deletion')===true} downloadAvailable={capabilities.data?.operations.includes('snapshot_download')===true} backups={visibleBackups} name={name} actor={actor} scopes={me.data?.scopes??[]} busy={busy} checks={artifactChecks} checkingBackup={checkingBackup} onJob={setSelected} onCheck={backup=>void checkBackup(backup)} onRestore={openRestore} onArtifactChanged={onArtifactChanged} onCommentChanged={refresh}/>:data.backups.length?<Empty icon={<Search size={24}/>} heading="No snapshots match" action={<button className="secondary" onClick={clearFilters}>Clear filters</button>}>Search by database, storage, engine or checksum.</Empty>:<Empty icon={<Archive size={28}/>} heading="No snapshots yet" action={<Link to="/$section" params={{section:'plans'}} className="secondary">Open backup plans</Link>}>Run a backup plan. Its snapshot appears after capture and upload succeed.</Empty>}</section>}
    </>}
      {actor&&can('read')&&capabilities.data?.operations.includes('manual_snapshot_deletion')&&(section==='backups'||section==='connections'&&!!connectionId)&&<SnapshotCleanupHistory actor={actor} scopes={me.data?.scopes??[]} onChanged={refresh}/>}
      {section==='settings'&&<ConfigurationSections selected={configurationSection} onSelect={setConfigurationSection} sections={[
        ...(user?[{id:'account',label:'Account',content:<AccountSettings user={user}/>}]:[]),
        {id:'installation',label:'Installation',content:<section className="panel configuration"><div className="panel-heading"><div><h2>Installation & integrations</h2><p>REST, UI, and MCP use the same application services.</p></div><Terminal size={20}/></div><dl><dt>OpenAPI</dt><dd><a href="/openapi" target="_blank" rel="noreferrer">API documentation <ExternalLink size={12}/></a></dd><dt>MCP endpoint</dt><dd><code>/mcp</code></dd><dt>Authentication</dt><dd>Owner account & scoped agent tokens</dd><dt>Display timezone</dt><dd>{Intl.DateTimeFormat().resolvedOptions().timeZone}</dd><dt>Chart timezone</dt><dd>UTC</dd><dt>Backup worker</dt><WorkerStatus enabled={configurationSection==='installation'&&can('read')}/></dl></section>},
        ...(actor&&capabilities.data?.operations.includes('notification_channels')?[{id:'notifications',label:'Notifications',content:<NotificationSettings actor={actor} scopes={me.data?.scopes??[]}/>}]:[]),
        {id:'agents',label:'AI agents',content:<AgentSettings/>}
      ]}/>}
      {!titles[section]&&<Empty icon={<Home size={26}/>} heading="Page not found" action={<Link to="/" className="primary">Open dashboard</Link>}>Choose a section from the navigation.</Empty>}
    <footer><Brand size={16}/><span>Times in {Intl.DateTimeFormat().resolvedOptions().timeZone} · activity chart in UTC</span></footer></div></main>
    {modal&&<Modal title={modal==='drive-recovery'?'Google Drive recovery':modal==='connection'?(editingConnection?'Edit connection':'Add connection'):editingPlan?'Edit backup plan':'Create backup plan'} onClose={()=>{setEditingConnection(undefined);setServerIntent(undefined);setModal(null)}}>{modal==='drive-recovery'?<GoogleDriveRecoveryPanel connections={data?.connections??[]} scopes={me.data?.scopes??[]} onChanged={refresh}/>:modal==='connection'?<ConnectionForm key={editingConnection?`${editingConnection.id}:${editingConnection.revision}`:'new'} connection={editingConnection} initialKind={initialConnectionKind} connections={data?.connections??[]} scopes={me.data?.scopes??[]} onChanged={refresh} onReload={reloadConnection} serverIntent={serverIntent?.actor===ownerKey?serverIntent:undefined} onDone={connectionSaved}/>:<PlanForm connections={data?.connections??[]} plan={editingPlan} initialConnection={planConnection} onDone={()=>{setModal(null);refresh()}}/>}</Modal>}
    {restoreSnapshot&&<Modal title="Restore snapshot" onClose={()=>setRestore(null)}>{historyAvailable&&restoreLookup.isPending?<p className="form-hint" role="status">Loading the current snapshot…</p>:historyAvailable&&restoreLookup.error?<p className="form-error" role="alert">{restoreLookup.error.message}</p>:snapshotCleanupState(restoreSnapshot)?<div className="notice warning" role="alert"><Shield size={17}/><div><strong>This snapshot is unavailable for restore.</strong><SnapshotAvailability backup={restoreSnapshot}/></div></div>:<RestoreForm key={restoreSnapshot.id} actor={actor} artifact={restoreSnapshot} connections={data?.connections??[]} onStarted={job=>{setRestore(null);setSelected(job.id);refresh()}}/>}</Modal>}
    {selected&&<Modal title="Job details" onClose={()=>setSelected(null)} wide>
      {detail.isPending?<div className="loading" role="status"><LoaderCircle className="spin" aria-hidden="true"/>Loading job…</div>:<>
        {detail.error&&<div className="notice error" role="alert">
          <span>{detail.data&&!detailAccessLost?'Showing the last loaded job details. ':''}{detail.error.message}</span>
          <button type="button" className="secondary small" onClick={()=>void detail.refetch()} disabled={detail.isFetching}>Retry</button>
        </div>}
        {detail.data&&!detailAccessLost&&<JobInspection key={detail.data.id} job={detail.data} serverTime={jobServerTime} name={name} busy={busy} canCancel={!detail.error&&can('jobs:cancel')} onCancel={()=>{
          if(detail.data?.type==='restore'&&!window.confirm('Cancel this restore? Cancellation waits for worker confirmation. If writes have started, the target may contain partial data and remain blocked for review.'))return
          void act(()=>api(`/jobs/${selected}/cancel`,{}))
        }}/>}
      </>}
    </Modal>}
  </div>
}


function WorkerStatus({enabled}:{enabled:boolean}){
  const worker=useQuery({queryKey:['worker-status'],queryFn:()=>api<{status:'online'|'stale'|'offline';heartbeatAt:string|null;dataVolume?:{status:'ok'|'low'|'unknown';availableBytes:number|null;minimumBytes:number}|null}>('/worker/status'),enabled,refetchInterval:query=>query.state.error instanceof ApiError&&[401,403,404].includes(query.state.error.status)?false:5000})
  if(!enabled||worker.isError)return <dd>Worker status unavailable</dd>
  if(worker.isPending)return <dd role="status">Checking worker…</dd>
  const labels={online:'Online',stale:'Heartbeat overdue',offline:'Offline'}
  const volume=worker.data.dataVolume
  return <dd>{labels[worker.data.status]}{worker.data.heartbeatAt&&<small className="cell-note">Last heartbeat {date(worker.data.heartbeatAt)}</small>}
    {volume&&<small className="cell-note" role={volume.status==='ok'?undefined:'alert'}>Data volume · {volume.availableBytes===null?'check unavailable':bytes(volume.availableBytes)+' free'}{volume.status!=='ok'&&' · New backups and restores blocked'}</small>}
  </dd>
}

function PlanOccurrences({plan,onSelect}:{plan:Plan;onSelect:(id:string)=>void}){
  const planId=plan.id
  const [open,setOpen]=useState(false)
  const occurrences=useQuery({queryKey:['occurrences',planId],queryFn:()=>api<{due_at:string;outcome:string;run_id:string|null}[]>(`/plans/${planId}/occurrences`),enabled:open,refetchInterval:open?10000:false})
  return <details className="schedule-history" onToggle={event=>setOpen(event.currentTarget.open)}><summary>Schedule history</summary>{plan.enabled&&!!plan.cron&&(plan.upcoming?.length??0)>0&&<div className="upcoming"><Clock size={13}/><span>Upcoming · {plan.timezone}</span>{plan.upcoming?.map(time=><span key={time}>{planTime(time,plan.timezone)}</span>)}</div>}{occurrences.isPending?<p className="panel-empty">Loading schedule history…</p>:occurrences.error?<p className="form-error">{occurrences.error.message}</p>:occurrences.data?.length?<div className="table-wrap"><table><thead><tr><th>Scheduled time · {plan.timezone}</th><th>Scheduler decision</th><th>Job</th></tr></thead><tbody>{occurrences.data.map(occurrence=><tr key={occurrence.due_at}><td>{planTime(occurrence.due_at,plan.timezone)}</td><td><ScheduleResult outcome={occurrence.outcome}/></td><td>{occurrence.run_id?<button className="secondary small" onClick={()=>onSelect(occurrence.run_id!)}>View job</button>:'—'}</td></tr>)}</tbody></table></div>:<p className="panel-empty">No scheduled occurrences recorded.</p>}</details>
}

function CollectionToolbar({noun,search,onSearch,filter,onFilter,options,count,total}:{noun:string;search:string;onSearch:(value:string)=>void;filter:string;onFilter:(value:string)=>void;options:ReadonlyArray<readonly[string,string]>;count:number;total:number}){
  return <div className="collection-toolbar"><label className="collection-search"><Search size={16}/><span className="sr-only">Search {noun}</span><input type="search" aria-label={`Search ${noun}`} placeholder={`Search ${noun}…`} value={search} onChange={event=>onSearch(event.target.value)}/></label><select aria-label={noun==='jobs'?'Filter by status':`Filter ${noun}`} value={filter} onChange={event=>onFilter(event.target.value)}>{options.map(([value,label])=><option value={value} key={value}>{label}</option>)}</select><span className="collection-count" aria-live="polite">{count===total?`${total} ${noun}`:`${count} of ${total} ${noun}`}</span>{(search||filter!=='all')&&<button className="collection-clear" onClick={()=>{onSearch('');onFilter('all')}}><X size={13}/>Clear</button>}</div>
}
