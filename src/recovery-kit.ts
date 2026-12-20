import template from '../scripts/recovery-kit.py?raw'
import assemble from '../scripts/steelkeep-assemble.py?raw'
import worker from '../scripts/steelkeep-file-worker.py?raw'
import image from '../scripts/steelkeep-image.py?raw'

// Keep untrusted names, paths, credentials and provider metadata out of executable code.
export function recoveryKit(row:{id:string;kind:string;sha256:string;partCount:number;manifestSha256:string|null}){
 const hash=/^[0-9a-f]{64}$/
 if(!['image','folder'].includes(row.kind)||!/^[0-9a-f-]{36}$/.test(row.id)||!hash.test(row.sha256)||
   (row.partCount>0?!hash.test(row.manifestSha256??''):row.kind==='image'||row.manifestSha256!=null))
   throw new Error('Incomplete recovery record. Check the archive details.')
 const record={id:row.id,kind:row.kind,sha256:row.sha256,manifest:row.manifestSha256??''}
 const tools={'steelkeep-file-worker.py':worker,...(row.partCount?{'steelkeep-assemble.py':assemble}:{}),...(row.kind==='image'?{'steelkeep-image.py':image}:{})}
 const program=template.replace('RECORD = {}',()=> 'RECORD = '+JSON.stringify(record)).replace('TOOLS = {}',()=> 'TOOLS = '+JSON.stringify(tools))
 const url=URL.createObjectURL(new Blob([program],{type:'application/octet-stream'}))
 const link=document.createElement('a')
 link.href=url
 link.download='steelkeep-'+row.id+'.py'
 link.click()
 setTimeout(()=>URL.revokeObjectURL(url),30000)
}
