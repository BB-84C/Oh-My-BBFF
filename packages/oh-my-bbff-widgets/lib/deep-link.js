import {containsPath,pathKey,workspaceOwner} from './workspace-routing.js'

export const NAVIGATION_PATH='/api/bbff/hub-navigation'
const nativeId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)
const MAX_BODY_BYTES=4096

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

/** Parse JSON normally, then count lexical key tokens, including escaped spellings. */
export function readIntent(raw){
  if(typeof raw!=='string'||Buffer.byteLength(raw)>MAX_BODY_BYTES)return null
  try{
    const value=JSON.parse(raw)
    if(!object(value)||value.v!==1||!['session','workspace'].includes(value.kind))return null
    const key=value.kind+'Id',id=value[key],fields=['v','kind',key]
    if(typeof id!=='string'||!nativeId.test(id)||Object.keys(value).length!==fields.length||!fields.every(name=>Object.hasOwn(value,name)))return null
    // These three fields have scalar values. Count complete string tokens followed
    // by a colon, so JSON.parse cannot erase a duplicate (even with an escaped key).
    const keys=[]
    for(const token of raw.matchAll(/"(?:[^"\\]|\\.)*"/gs))if(/^\s*:/.test(raw.slice(token.index+token[0].length)))keys.push(JSON.parse(token[0]))
    if(keys.length!==fields.length||new Set(keys).size!==keys.length||!keys.every(name=>fields.includes(name)))return null
    return {v:1,kind:value.kind,[key]:id}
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
    if(Number(request.headers.get('content-length'))>MAX_BODY_BYTES)return deny('invalid-intent',413)
    const lifetime=AbortSignal.any([request.signal,...(signal?[signal]:[]),AbortSignal.timeout(5000)])
    try{
      lifetime.throwIfAborted()
      const intent=readIntent(await request.text())
      if(!intent)return deny('invalid-intent',400)
      const registry=get('workspaceRegistry')
      let targetPath,workspace
      if(intent.kind==='session'){
        let snapshot
        try{snapshot=await get('sessionPersistence').stat(intent.sessionId,{signal:lifetime})}catch{return deny('unavailable',404)}
        if(snapshot?.header?.id!==intent.sessionId||snapshot.formatStatus==='migration-required')return deny('unavailable',404)
        targetPath=snapshot.header.cwd
      }else{
        workspace=registry.get(intent.workspaceId)
        if(workspace?.id!==intent.workspaceId)return deny('unavailable',404)
        targetPath=workspace.path
      }
      lifetime.throwIfAborted()
      let key
      try{key=pathKey(targetPath)}catch{return deny('unavailable',404)}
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
