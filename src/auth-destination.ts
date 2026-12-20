export function authDestination(currentUrl:string){
  const current=new URL(currentUrl),next=current.searchParams.get('next')
  current.searchParams.delete('signedOut')
  const candidate=next??current.pathname+current.search+(current.hash.startsWith('#setup=')?'':current.hash)
  if(!candidate.startsWith('/')||candidate.startsWith('//')||candidate.includes('\\'))return '/'
  const url=new URL(candidate,current.origin)
  const section=['/','/overview','/connections','/servers','/plans','/backups','/recovery','/jobs','/settings'].includes(url.pathname)
  const connection=/^\/connections\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(url.pathname)
  return url.origin===current.origin&&(section||connection)?url.pathname+url.search+url.hash:'/'
}
