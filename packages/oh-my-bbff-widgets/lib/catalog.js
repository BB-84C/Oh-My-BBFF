import {randomUUID} from 'node:crypto'
import {buildCatalogEntries} from './catalog-entries.js'
import {parseMcpToolName} from './dsh-adapter.js'

const empty=Object.freeze({server:null,basis:'none',candidates:[],ambiguous:false,uncertain:false,diagnostics:[]})
const knownNames=values=>[...new Set(values.filter(name=>typeof name==='string'))].sort()
const refreshError=()=>({code:'current-view-error',inference:'current-view',severity:'warning',reason:'The current capability view could not be read.'})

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

/** Rebuild only on relevant events or a different target. Same-view polling stays in memory. */
export function createCatalogProvider({getModules=()=>[],readDiscovery,now=Date.now}={}){
  const lifetime=new AbortController(),identity=randomUUID(),coldViews=new Map(),flights=new Set(),liveViews=new WeakMap(),liveAttribution=new WeakMap()
  const defaultEntry={}
  let revision=0,serial=0,fallback,hostAttribute,disposed=false
  const makeSnapshot=(entries,complete,diagnostics)=>Object.freeze({contract:1,revision:identity+':'+(++serial),generatedAt:new Date(now()).toISOString(),origin:'live',complete,diagnostics:Object.freeze(diagnostics),entries})
  function track(promise){flights.add(promise);promise.then(()=>flights.delete(promise),()=>flights.delete(promise));return promise}
  function invalidate(){revision++;fallback=undefined;hostAttribute=undefined}
  async function materialize(target,entry){
    let raw
    try{raw=await readDiscovery({...target,signal:lifetime.signal})}catch{raw={facts:[],visibleNames:[],globalNames:[],mode:'error',complete:false,mcpComplete:false,diagnostics:[refreshError()]}}
    const same=raw.generation!==undefined&&entry.generation===raw.generation
    const freshSkills=raw.facts.filter(row=>row.kind==='skill')
    const priorSkills=same?entry.completeSkills||[]:[]
    const unseen=new Set(freshSkills.map(row=>row.name))
    const facts=raw.skillsComplete!==false||!same?raw.facts:[...priorSkills.filter(row=>!unseen.has(row.name)).map(row=>({...row,stale:true})),...raw.facts]
    if(raw.skillsComplete===true)entry.completeSkills=freshSkills
    else if(!same)entry.completeSkills=undefined
    entry.generation=raw.generation
    const attributeTool=createMcpAttributor([...(raw.servers||[]),...facts.filter(row=>row.kind==='mcp').map(row=>row.name)])
    const entries=buildCatalogEntries({...raw,facts,modules:getModules(),attributeTool})
    const observed=new Set(facts.map(row=>row.kind+'\0'+row.name))
    const scoped=entries.filter(row=>observed.has(row.kind+'\0'+row.name)||(row.kind==='mcp'&&row.toolCount>0))
    const snapshot=makeSnapshot(entries,raw.complete,raw.diagnostics)
    return {snapshot,entries:scoped,tools:scoped.filter(row=>row.kind==='tool'),skills:scoped.filter(row=>row.kind==='skill'),mcp:scoped.filter(row=>row.kind==='mcp'),visibleNames:raw.visibleNames,globalNames:raw.globalNames,diagnostics:snapshot.diagnostics,mode:raw.mode,mcpComplete:raw.mcpComplete,complete:raw.complete,attributeTool}
  }
  function readEntry(target,entry){
    if(entry.flight)return entry.flight
    if(entry.revision===revision&&(!target.agent||entry.generation===readDiscovery.liveGeneration?.(target.agent)))return Promise.resolve(entry.value)
    const generation=revision
    entry.flight=track(materialize(target,entry).then(value=>{entry.revision=generation;entry.value=value;return value}).finally(()=>{entry.flight=null}))
    return entry.flight
  }
  function sessionView({agent,presetId,cwd}={}){
    const cache=agent?liveViews:coldViews,key=agent||JSON.stringify([presetId,cwd]);let entry=cache.get(key)
    if(!entry||entry.cwd!==cwd){
      entry={cwd}
      if(!agent&&cache.size>=64)cache.delete(cache.keys().next().value)
      cache.set(key,entry)
    }
    return readEntry({agent,presetId,cwd},entry)
  }
  // Permission/capability checks may inspect the current snapshot without starting IO.
  function snapshot(){return defaultEntry.revision===revision?defaultEntry.value.snapshot:fallback??=makeSnapshot(buildCatalogEntries({modules:getModules()}),false,[])}
  async function readDefault(){return (await readEntry({},defaultEntry)).snapshot}
  function attributeTool(name,{agent,serverHints}={}){
    if(typeof name!=='string'||!name.startsWith('mcp__'))return empty
    if(!agent){
      hostAttribute??=createMcpAttributor(readDiscovery.currentServers?.()||[])
      return hostAttribute(name,{serverHints})
    }
    const generation=readDiscovery.liveGeneration?.(agent)
    let record=liveAttribution.get(agent)
    if(!record||record.revision!==revision||record.generation!==generation){
      record={revision,generation,read:createMcpAttributor(readDiscovery.currentServers?.(agent)||[])}
      liveAttribution.set(agent,record)
    }
    return record.read(name,{serverHints})
  }
  async function dispose(){if(disposed)return;disposed=true;lifetime.abort();await Promise.allSettled(flights);coldViews.clear()}
  const catalog=Object.freeze({snapshot,readDefault,attributeTool})
  return {catalog,sessionView,invalidate,declarationsChanged:invalidate,dispose,attributeTool:(agent,name,options)=>attributeTool(name,{...options,agent}),peek:()=>defaultEntry.value?.snapshot}
}
