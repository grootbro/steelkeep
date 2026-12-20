import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {LoaderCircle,RefreshCw} from 'lucide-react'
import {api,ApiError,type Connection} from './state'
import {Badge,date} from './ui'

type WorkerProbe={
  connectionId:string
  revision:number
  executor:'local_worker'
  status:'queued'|'running'|'available'|'failed'|'expired'|'stale'
  requestedAt:string
  startedAt:string|null
  finishedAt:string|null
  errorCode:string|null
}
type ProbeResponse={probe:WorkerProbe|null}

function inProgress(probe?:WorkerProbe|null){
  return probe?.status==='queued'||probe?.status==='running'
}

/** The worker result has a separate lifecycle from the API's check_status. */
export function WorkerProbeRow({actor,connection,canRequest,busy}:{actor:string;connection:Connection;canRequest:boolean;busy:boolean}){
  const {id,revision}=connection
  const path=`/connections/${id}/worker-probe`,queryKey=['worker-probe',actor,id,revision]
  const client=useQueryClient()
  const latest=useQuery({
    queryKey,queryFn:()=>api<ProbeResponse>(path),retry:false,
    refetchInterval:query=>query.state.error?false:inProgress(query.state.data?.probe)?2000:15000,
  })
  const request=useMutation({
    mutationFn:()=>api<ProbeResponse>(path,{revision}),retry:false,
    // A lost response may still mean a check was queued. Reconcile with the server.
    onSettled:()=>client.invalidateQueries({queryKey}),
  })
  const result=latest.data?.probe
  const stale=result&&(result.executor!=='local_worker'||result.connectionId!==id||result.revision!==revision||result.status==='stale')
  const probe=stale?null:result
  const pending=request.isPending||inProgress(probe)
  return <div className="profile-probe">
    <div role="status">
      <strong>Local worker</strong>
      {latest.isError?<span>Check unavailable</span>:latest.isPending?<span>Loading…</span>:request.isPending?<span>Requesting…</span>:<Badge status={stale?'stale':probe?.status??'untested'}/>}
    </div>
    {latest.isError?<button type="button" className="text-button" disabled={latest.isFetching} onClick={()=>void latest.refetch()}>Retry loading worker check</button>
      :!latest.isPending&&<>
        {stale?<small>Settings changed. Run a new check.</small>:probe&&<>
          <small>{probe.status==='expired'?'Worker check timed out. Review worker health in Configuration.':probe.finishedAt?`Checked ${date(probe.finishedAt)}`:probe.startedAt?`Started ${date(probe.startedAt)}`:`Requested ${date(probe.requestedAt)}`}</small>
          {probe.errorCode&&<code>{probe.errorCode}</code>}
        </>}
        {request.error&&!pending&&<small role="alert">{request.error instanceof ApiError?request.error.message:'Worker request unconfirmed. Review the latest result.'}</small>}
        {canRequest&&<button type="button" className="secondary small" disabled={busy||pending} onClick={()=>request.mutate()}>
          {pending?<LoaderCircle size={13} className="spin"/>:<RefreshCw size={13}/>} {pending?'Checking…':'Test from worker'}
        </button>}
      </>}
  </div>
}
