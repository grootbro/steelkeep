import {open} from 'node:fs/promises'
import {constants} from 'node:fs'
import {t} from 'elysia'
import {z} from 'zod'

const health=['ok','warning','low'] as const
const statuses=[...health,'stale','unknown','unconfigured'] as const
const bytes=z.number().int().nonnegative()
const roles=['root','docker','staging'] as const
const names={root:'System',docker:'Docker',staging:'Staging'}
const advisory={
  journal:{label:'System journal',advice:'Review archived journal retention and set a maximum size.'},
  packages:{label:'APT downloads',advice:'Check for active installs before clearing the package download cache.'},
  logs:{label:'Docker JSON logs',advice:'Review noisy containers and configure log rotation. Keep live log files intact.'},
}

export const hostCapacitySchema=z.object({
  status:z.enum(statuses),sampledAt:z.iso.datetime().nullable(),
  volumes:z.array(z.object({
    id:z.string(),label:z.string(),roles:z.array(z.string()),status:z.enum(health),
    availableBytes:bytes,totalBytes:bytes,minimumBytes:bytes,headroomBytes:bytes,
    growthBytesPerDay:z.number().int().nullable(),daysUntilMinimum:z.number().nonnegative().nullable(),
    history:z.array(z.object({at:z.iso.datetime(),availableBytes:bytes})),
  })),
  diagnostics:z.array(z.object({label:z.string(),bytes,advice:z.string()})),
})
export type CapacityReport=z.infer<typeof hostCapacitySchema>
export const hostCapacityResponse=t.Object({
  status:t.UnionEnum([...statuses]),sampledAt:t.Nullable(t.String()),
  volumes:t.Array(t.Object({
    id:t.String(),label:t.String(),roles:t.Array(t.String()),status:t.UnionEnum([...health]),
    availableBytes:t.Integer(),totalBytes:t.Integer(),minimumBytes:t.Integer(),headroomBytes:t.Integer(),
    growthBytesPerDay:t.Nullable(t.Integer()),daysUntilMinimum:t.Nullable(t.Number()),
    history:t.Array(t.Object({at:t.String(),availableBytes:t.Integer()})),
  })),
  diagnostics:t.Array(t.Object({label:t.String(),bytes:t.Integer(),advice:t.String()})),
})

// The API accepts only a small host-generated file from a read-only directory.
// No paths, device numbers or untrusted labels are exposed to dashboards or agents.
const time=z.number().int().positive().max(253402300799)
const raw=z.object({
  sampledAt:time,
  volumes:z.array(z.object({
    device:bytes,roles:z.array(z.enum(roles)).min(1).max(3),
    totalBytes:bytes.positive(),availableBytes:bytes,minimumBytes:bytes.positive(),
    samples:z.array(z.tuple([time,bytes])).min(1).max(169),
  })).min(1).max(3),
  diagnostics:z.object({journal:bytes.optional(),packages:bytes.optional(),logs:bytes.optional()}),
})
type Disk=z.infer<typeof raw>['volumes'][number]
const stamp=(at:number)=>new Date(at*1000).toISOString()
const day=86400
const gib=1024**3
const empty=(status:'unknown'|'unconfigured'):CapacityReport=>({status,sampledAt:null,volumes:[],diagnostics:[]})

function trend(samples:Disk['samples']){
  // Compare the same UTC hour on consecutive days to reduce recurring backup spikes.
  const hours=new Map(samples.map(([at,free])=>[Math.floor(at/3600),{at,free}]))
  const deltas:number[]=[]
  for(const [hour,{at,free}] of hours){
    const prior=hours.get(hour-24)
    if(prior&&Math.abs(at-prior.at-day)<=3600) deltas.push((prior.free-free)*day/(at-prior.at))
  }
  if(!deltas.length||samples.at(-1)![0]-samples[0][0]<day)return null
  deltas.sort((a,b)=>a-b)
  return Math.round((deltas[Math.floor((deltas.length-1)/2)]+deltas[Math.floor(deltas.length/2)])/2)
}

function volume(disk:Disk,stale:boolean):CapacityReport['volumes'][number]{
  const {roles,availableBytes,totalBytes,minimumBytes,samples}=disk
  const headroomBytes=stale?0:Math.max(0,availableBytes-minimumBytes)
  const growthBytesPerDay=stale?null:trend(samples)
  const daysUntilMinimum=stale?null:headroomBytes===0?0:
    growthBytesPerDay!==null&&growthBytesPerDay>0?headroomBytes/growthBytesPerDay:null
  const warning=availableBytes-minimumBytes<2*gib||daysUntilMinimum!==null&&daysUntilMinimum<=7
  // Bucket before returning to keep MCP and REST output small. Include latest point.
  const buckets=new Map(samples.map(([at,free])=>[Math.floor(at/21600),{at:stamp(at),availableBytes:free}]))
  return {id:roles[0],label:names[roles[0]],roles,totalBytes,availableBytes,minimumBytes,headroomBytes,
    status:availableBytes<minimumBytes?'low':warning?'warning':'ok',
    growthBytesPerDay,daysUntilMinimum,history:[...buckets.values()]}
}

export function capacityReport(input:unknown,now=Date.now()):CapacityReport{
  const parsed=raw.safeParse(input)
  if(!parsed.success)return empty('unknown')
  const {sampledAt,volumes:disks,diagnostics}=parsed.data
  const age=now/1000-sampledAt
  const seen=disks.flatMap(v=>v.roles)
  if(age < -60 || !seen.includes('root') || !seen.includes('docker') ||
    new Set(seen).size!==seen.length || new Set(disks.map(v=>v.device)).size!==disks.length)return empty('unknown')
  for(const disk of disks){
    const last=disk.samples.at(-1)!
    if(last[0]!==sampledAt||last[1]!==disk.availableBytes||
      disk.samples.some(([at,free],i)=>free>disk.totalBytes||at<sampledAt-7*day||
        (i>0&&Math.floor(at/3600)<=Math.floor(disk.samples[i-1][0]/3600))))return empty('unknown')
  }
  const stale=age>900
  const volumes=disks.map(v=>volume(v,stale))
  return {
    status:stale?'stale':volumes.some(v=>v.status==='low')?'low':volumes.some(v=>v.status==='warning')?'warning':'ok',
    sampledAt:stamp(sampledAt),volumes,
    diagnostics:Object.entries(diagnostics).flatMap(([key,n])=>n===undefined?[]:[{
      ...advisory[key as keyof typeof advisory],bytes:n,
    }]).sort((a,b)=>b.bytes-a.bytes),
  }
}

export async function hostCapacity():Promise<CapacityReport>{
  try{
    const file=await open('/run/steelkeep-capacity/report.json',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    try{
      const info=await file.stat()
      if(!info.isFile()||info.size>65536)return empty('unknown')
      return capacityReport(JSON.parse(await file.readFile('utf8')))
    }finally{await file.close()}
  }catch(error){
    return empty((error as NodeJS.ErrnoException)?.code==='ENOENT'?'unconfigured':'unknown')
  }
}
