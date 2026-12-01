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
  const defaultEntry={},ownership=new WeakMap()
  let revision=0,presetRevision=0,serial=0,fallback,hostAttribute,disposed=false
  const makeSnapshot=(entries,complete,diagnostics)=>Object.freeze({contract:1,revision:identity+':'+(++serial),generatedAt:new Date(now()).toISOString(),origin:'live',complete,diagnostics:Object.freeze(diagnostics),entries})
  function track(promise){flights.add(promise);promise.then(()=>flights.delete(promise),()=>flights.delete(promise));return promise}
  function invalidate(){revision++;fallback=undefined;hostAttribute=undefined}
  function invalidatePreset(){presetRevision++;invalidate()}
  async function collect(target,previous){
    const input={...target,signal:lifetime.signal}
    try{
      if(previous?.generation!==undefined&&readDiscovery.readSkills){
        const skills=await readDiscovery.readSkills(input)
        if(skills.generation===previous.generation)return {...previous,skillsComplete:skills.complete,complete:previous.coreComplete&&skills.complete,
          facts:[...previous.facts.filter(row=>row.kind!=='skill'),...skills.facts],
          diagnostics:[...previous.diagnostics.filter(row=>!row.code.startsWith('project-skills-')),...skills.diagnostics]}
        // A preset rebind may make the old Tool/MCP data obsolete too.
      }
      return await readDiscovery(input)
    }catch{return {facts:[],visibleNames:[],globalNames:[],mode:'error',skillsComplete:false,complete:false,mcpComplete:false,diagnostics:[refreshError()]}}
  }
  async function materialize(target,entry,previous){
    const raw=await collect(target,previous)
    entry.raw=raw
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
    const liveGeneration=target.agent?readDiscovery.liveGeneration?.(target.agent):undefined
    const current=entry.revision===revision&&entry.liveGeneration===liveGeneration
    if(entry.raw?.presetUnavailable?entry.presetRevision===presetRevision:current&&entry.raw.skillsComplete!==false)return Promise.resolve(entry.value)
    const generation=revision,presetEpoch=presetRevision
    entry.flight=track(materialize(target,entry,current?entry.raw:undefined).then(value=>{entry.revision=generation;entry.presetRevision=presetEpoch;entry.liveGeneration=liveGeneration;entry.value=value;return value}).finally(()=>{entry.flight=null}))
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
  function nativeToolOwner(name,{agent}={}){
    if(!agent||name.startsWith('mcp__')||!readDiscovery.readToolOwnership)return undefined
    const generation=readDiscovery.liveGeneration?.(agent)
    try{
      let record=ownership.get(agent)
      if(!record||record.revision!==revision||record.generation!==generation){
        record={revision,generation,read:readDiscovery.readToolOwnership(agent)}
        ownership.set(agent,record)
      }
      return record.read(name)
    }catch{return undefined}
  }
  const catalog=Object.freeze({snapshot,readDefault,attributeTool,nativeToolOwner})
  return {catalog,sessionView,invalidate,invalidatePreset,declarationsChanged:invalidate,dispose,attributeTool:(agent,name,options)=>attributeTool(name,{...options,agent}),peek:()=>defaultEntry.value?.snapshot}
}
