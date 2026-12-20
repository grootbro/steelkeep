import {resolve,sep} from 'node:path'
import {pathToFileURL} from 'node:url'
import pino from 'pino'
import {connectDb} from './db'
import {Services} from './services'
import {createApp} from './app'
import {maxFileUpload,maxPartBytes} from './server-files'

// Start owns document rendering; Elysia owns every product API and MCP operation.
const root=resolve('dist/client')
const {default:start}=await import(pathToFileURL(resolve('dist/server/server.js')).href) as {default:{fetch:(request:Request)=>Promise<Response>}}
const {db}=connectDb(),api=createApp(new Services(db)),log=pino({name:'steelkeep'})
const server=Bun.serve({
  hostname:process.env.HOST??'127.0.0.1',port:Number(process.env.PORT??4310),maxRequestBodySize:maxFileUpload,
  async fetch(request,listener){
    const url=new URL(request.url)
    const upload=url.pathname==='/api/v1/file-worker/upload'&&request.method==='POST'
    const part=url.pathname==='/api/v1/file-worker/part'&&request.method==='POST'
    if(request.body){
      const length=Number(request.headers.get('content-length'))
      if(!request.headers.has('content-length')||!Number.isSafeInteger(length)||length<0||length>(upload?maxFileUpload:part?maxPartBytes:65536))
        return new Response('A bounded Content-Length is required.',{status:413})
    }
    if(upload||part||url.pathname==='/api/v1/file-worker/complete')listener.timeout(request,240)
    if(request.method==='POST'&&url.pathname==='/api/v1/google-drive/archives/import')listener.timeout(request,240)
    if(request.method==='GET'&&/^\/api\/v1\/backups\/[a-f0-9-]+\/download$/.test(url.pathname))listener.timeout(request,60)
    if(url.pathname.startsWith('/api/')||url.pathname==='/mcp'||url.pathname.startsWith('/openapi'))return api.handle(request)
    if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405,headers:{Allow:'GET, HEAD'}})
    let pathname:string
    try{pathname=decodeURIComponent(url.pathname)}catch{return new Response('Invalid path',{status:400})}
    const candidate=resolve(root,'.'+pathname)
    if(candidate!==root&&!candidate.startsWith(root+sep))return new Response('Not found',{status:404})
    const file=Bun.file(candidate)
    if(candidate!==root&&await file.exists())return new Response(request.method==='HEAD'?null:file,{headers:{'Content-Type':file.type,'Cache-Control':pathname.startsWith('/assets/')?'public, max-age=31536000, immutable':'no-cache','X-Content-Type-Options':'nosniff'}})
    return start.fetch(request)
  },
  error(){return new Response('The application could not complete this request.',{status:500})}
})
log.info({port:server.port},'Steelkeep web, API and MCP ready')
let stopping:Promise<void>|undefined
function stop(){return stopping??=(async()=>{await server.stop(false);await db.destroy()})()}
process.on('SIGTERM',()=>void stop())
process.on('SIGINT',()=>void stop())
