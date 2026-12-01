import {containsPath,pathKey,workspaceOwner} from './workspace-routing.js'

export const NAVIGATION_PATH='/api/bbff/hub-navigation'
const nativeId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)

/** The Hub injects this independently of the instance address and the incoming request. */
export function parseHubNavigation(raw){
  if(!object(raw)||Object.keys(raw).some(key=>key!=='returnUrl'))return null
  if(raw.returnUrl===undefined)return Object.freeze({})
  if(typeof raw.returnUrl!=='string'||raw.returnUrl.length>512||raw.returnUrl.trim()!==raw.returnUrl)return null
  try{
    const parsed=new URL(raw.returnUrl)
    const local=parsed.protocol==='http:'&&parsed.hostname==='127.0.0.1'
    if((!local&&parsed.protocol!=='https:')||parsed.pathname!=='/'||parsed.username||parsed.password||parsed.search||parsed.hash)return null
    return Object.freeze({returnUrl:parsed.href})
  }catch{return null}
}

/** Exact fixed-order JSON is the Hub's canonical fragment. The round trip rejects duplicate keys. */
function readIntent(raw){
  if(typeof raw!=='string'||raw.length>256)return null
  try{
    const value=JSON.parse(raw)
    if(!object(value)||value.v!==1||!['session','workspace'].includes(value.kind))return null
    const key=value.kind+'Id',id=value[key]
    if(typeof id!=='string'||!nativeId.test(id))return null
    const intent={v:1,kind:value.kind,[key]:id}
    return JSON.stringify(intent)===raw?intent:null
  }catch{return null}
}
const json=(body,status)=>Response.json(body,{status,headers:{'cache-control':'no-store'}})
const deny=(code,status,returnUrl)=>json({ok:false,code,...(returnUrl?{returnUrl}:{})},status)

/** Mounted via connection.fetch (authenticated owner-only), not the raw WebServer. */
export function createNavigationRoute({profile,policy,config,get,signal}){
  return {path:NAVIGATION_PATH,methods:['POST'],requestBody:'buffered',async fetch(request){
    if(request.method!=='POST')return deny('invalid-intent',405)
    if(!config||!policy?.workProfiles?.includes(profile))return deny('unavailable',404)
    if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||'')||new URL(request.url).search)return deny('invalid-intent',400)
    const lifetime=AbortSignal.any([request.signal,...(signal?[signal]:[]),AbortSignal.timeout(5000)])
    try{
      lifetime.throwIfAborted()
      const intent=readIntent(await request.text())
      if(!intent)return deny('invalid-intent',400)
      const registry=get('workspaceRegistry')
      let targetPath,workspace
      if(intent.kind==='session'){
        const snapshot=await get('sessionPersistence').stat(intent.sessionId,{signal:lifetime})
        if(snapshot?.header?.id!==intent.sessionId||snapshot.formatStatus==='migration-required')return deny('unavailable',404)
        targetPath=snapshot.header.cwd
      }else{
        workspace=registry.get(intent.workspaceId)
        if(workspace?.id!==intent.workspaceId)return deny('unavailable',404)
        targetPath=workspace.path
      }
      lifetime.throwIfAborted()
      const key=pathKey(targetPath)
      if(policy.privateWorkspace&&containsPath(policy.privateWorkspace.path,key))return deny('unavailable',404)
      const owner=workspaceOwner(policy,key)
      if(!owner)return deny('unavailable',404)
      if(owner!==profile)return deny('wrong-owner',409,config.returnUrl)
      if(intent.kind==='session'){
        if(!Array.isArray(registry.archivedSessionIds)||registry.archivedSessionIds.includes(intent.sessionId))return deny('unavailable',404)
      }else if(await workspace.status()!=='ok')return deny('unavailable',404)
      lifetime.throwIfAborted()
      return json({ok:true,target:intent},200)
    }catch{return deny('unavailable',503)}
  }}
}
