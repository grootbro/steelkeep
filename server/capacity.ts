import {statfs} from 'node:fs/promises'
import {AppError} from './security'

// Both roles can mount an empty directory from the data volume read-only.
// Scratch can be on another device, so its existing workspace check still applies.
export async function dataCapacity(path=process.env.STEELKEEP_DATA_VOLUME,probe:(path:string)=>Promise<{bavail:number;bsize:number}>=statfs){
  if(!path)return null
  const minimumBytes=8*1024**3
  try{
    const {bavail,bsize}=await probe(path)
    const availableBytes=bavail*bsize
    if(!Number.isSafeInteger(availableBytes)||availableBytes<0)throw new Error()
    return {availableBytes,minimumBytes,status:availableBytes<minimumBytes?'low' as const:'ok' as const}
  }catch{
    return {availableBytes:null,minimumBytes,status:'unknown' as const}
  }
}

export function requireCapacity(capacity:Awaited<ReturnType<typeof dataCapacity>>){
  if(capacity?.status==='low')throw new AppError('DISK_SPACE','Less than 8 GiB free on the monitored data volume. Free space before retrying.',503)
  if(capacity?.status==='unknown')throw new AppError('DISK_CHECK_FAILED','The monitored data volume is unavailable. Check the mount before retrying.',503)
}
