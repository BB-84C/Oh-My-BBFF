import {randomUUID} from 'node:crypto'
import {buildCatalogEntries} from './catalog-entries.js'
import {parseMcpToolName} from './dsh-adapter.js'

const empty=Object.freeze({server:null,basis:'none',candidates:[],ambiguous:false,uncertain:false,diagnostics:[]})
const knownNames=values=>[...new Set(values.filter(name=>typeof name==='string'))].sort()
const refreshError=()=>({code:'current-view-error',inference:'current-view',severity:'warning',reason:'The current capability view could not be read.'})
const cacheMs=5_000

export function createMcpAttributor(servers=[]){
  const known=knownNames(servers),cache=new Map()
  return (name,{serverHints=[]}={})=>{
    if(typeof name!=='string'||!name.startsWith('mcp__'))return empty
    const key=serverHints.length?name+'\0'+knownNames(serverHints).join('\0'):name
    if(cache.has(key))return cache.get(key)
    const parsed=parseMcpToolName(name,known,serverHints),value=parsed.value||Object.freeze({...empty,diagnostics:parsed.diagnostics})
    if(cache.size>=2048)cache.delete(cache.keys().next().value)
    cache.set(key,value)
    return value
  }
}

/** UI reads a single exact view. Native catalog changes invalidate, but never enqueue scans. */
export function createCatalogProvider({getModules=()=>[],readDiscovery,now=Date.now}={}){
  const lifetime=new AbortController(),identity=randomUUID(),coldViews=new Map(),flights=new Set()
  let liveViews=new WeakMap(),revision=0,serial=0,defaultView,defaultFlight,hostKey,hostAttribute=createMcpAttributor(),disposed=false
  const liveAttribution=new WeakMap()
  const makeSnapshot=(entries,complete,diagnostics)=>Object.freeze({contract:1,revision:identity+':'+(++serial),generatedAt:new Date(now()).toISOString(),origin:'live',complete,diagnostics:Object.freeze(diagnostics),entries})
  const pending=()=>makeSnapshot(buildCatalogEntries({modules:getModules()}),false,[])
  let fallback
  function track(promise){flights.add(promise);promise.then(()=>flights.delete(promise),()=>flights.delete(promise));return promise}
  function invalidate(){revision++;coldViews.clear();liveViews=new WeakMap();fallback=undefined;hostKey=undefined}
  async function materialize(target){
    const generation=revision
    let raw
    try{raw=await readDiscovery({...target,signal:lifetime.signal})}catch{raw={facts:[],visibleNames:[],globalNames:[],mode:'error',complete:false,mcpComplete:false,diagnostics:[refreshError()]}}
    const servers=raw.facts.filter(row=>row.kind==='mcp').map(row=>row.name)
    const attributeTool=createMcpAttributor(servers)
    if(target.agent&&!disposed&&raw.mode==='live')liveAttribution.set(target.agent,{generation,attributeTool})
    const entries=buildCatalogEntries({...raw,modules:getModules(),attributeTool})
    const observed=new Set(raw.facts.map(row=>row.kind+'\0'+row.name))
    const scoped=entries.filter(row=>observed.has(row.kind+'\0'+row.name)||(row.kind==='mcp'&&row.toolCount>0))
    const snapshot=makeSnapshot(entries,raw.complete,raw.diagnostics)
    return {snapshot,entries:scoped,tools:scoped.filter(row=>row.kind==='tool'),skills:scoped.filter(row=>row.kind==='skill'),mcp:scoped.filter(row=>row.kind==='mcp'),visibleNames:raw.visibleNames,globalNames:raw.globalNames,diagnostics:snapshot.diagnostics,mode:raw.mode,mcpComplete:raw.mcpComplete,complete:raw.complete,attributeTool}
  }
  function sessionView({agent,presetId,cwd}={}){
    const cache=agent?liveViews:coldViews,key=agent||JSON.stringify([presetId,cwd]),prior=cache.get(key)
    if(prior&&prior.cwd===cwd&&(prior.flight||prior.at+cacheMs>now()))return prior.flight||Promise.resolve(prior.value)
    const entry={cwd,flight:track(materialize({agent,presetId,cwd}).then(value=>{
      entry.at=now();entry.value=value;entry.flight=null
      return value
    }))}
    if(!agent&&cache.size>=64)cache.delete(cache.keys().next().value)
    cache.set(key,entry)
    return entry.flight
  }
  function snapshot(){
    if(!disposed&&!defaultFlight&&(defaultView?.revision!==revision||defaultView.at+cacheMs<=now())){
      const generation=revision
      defaultFlight=track(new Promise(resolve=>setImmediate(resolve)).then(()=>materialize({})).then(view=>{if(!disposed&&generation===revision){defaultView={revision:generation,at:now(),view};hostKey=undefined}}).finally(()=>{defaultFlight=null}))
    }
    return defaultView?.revision===revision?defaultView.view.snapshot:fallback??=pending()
  }
  function attributeTool(name,options){
    if(typeof name!=='string'||!name.startsWith('mcp__'))return empty
    if(hostKey!==revision){
      const servers=[...(readDiscovery.hostServers?.()||[]),...(defaultView?.revision===revision?defaultView.view.mcp.map(row=>row.name):[])]
      hostAttribute=createMcpAttributor(servers);hostKey=revision
    }
    return hostAttribute(name,options)
  }
  async function dispose(){disposed=true;lifetime.abort();await Promise.allSettled(flights);coldViews.clear();liveViews=new WeakMap();defaultView=undefined}
  function attributeAgentTool(agent,name,options){
    if(!agent||typeof name!=='string'||!name.startsWith('mcp__'))return attributeTool(name,options)
    let live=liveAttribution.get(agent)
    if(live?.generation!==revision){
      live={generation:revision,attributeTool:createMcpAttributor([...(readDiscovery.hostServers?.()||[]),...(readDiscovery.hostServers?.(agent)||[])])}
      liveAttribution.set(agent,live)
    }
    return live.attributeTool(name,options)
  }
  const catalog=Object.freeze({snapshot,attributeTool})
  return {catalog,sessionView,invalidate,declarationsChanged:invalidate,dispose,attributeTool:attributeAgentTool,peek:()=>defaultView?.view.snapshot}
}
