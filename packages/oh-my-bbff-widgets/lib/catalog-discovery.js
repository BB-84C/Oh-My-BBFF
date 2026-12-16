/** Native registrations for one requested composition and workspace. No Agent or roster scan. */
import {parseResourceSection,MCP_RESOURCE_SECTION_NAME,serversFromSections,sessionHeaderFacts} from './dsh-adapter.js'
import {readCatalogEvidence} from './catalog-evidence.js'
import {describeTools,rootContext} from './dsh-host.js'
const get=(ctx,name)=>{try{return ctx?.get(name)}catch{return undefined}}
const diagnostic=(code,reason)=>({code,inference:code,severity:'warning',reason})
const entries=(tools,key)=>describeTools(tools,key)
const listManager=manager=>{const rows=manager?.list();if(rows!==undefined&&!Array.isArray(rows))throw Error('Malformed MCP manager list');return rows||[]}

export function createNativeCatalogDiscovery(ctx,{scopeAPI,getModules=()=>[],readEvidence=readCatalogEvidence}={}){
  function currentServers(agent,scope){
    const key=agent&&(scopeAPI.scopeOf(agent.ctx)||agent),parent=agent?scopeAPI.scopeParentOf(key):scope
    const visibleScopes=new Set([undefined,parent,...(key?[key]:[])])
    const names=[]
    for(const manager of new Set([get(ctx,'mcpManager'),get(agent?.ctx,'mcpManager')])){
      try{for(const row of listManager(manager))names.push(row.name)}catch{}
    }
    // The native client reserves its serverName on the actual registering fiber,
    // including direct mounts that never appear in mcpManager.list(). Filter its
    // own runtime and actual scope chain before reading the live reservation.
    for(const runtime of ctx.registry?.values?.()||[]){
      if(runtime.name!=='mcp-client')continue
      for(const fiber of runtime.fibers){
        if(!visibleScopes.has(scopeAPI.scopeOf(fiber.ctx)))continue
        if(!fiber.getEffects().some(effect=>effect.label==='mcp-client.serverName'))continue
        const server=fiber.effectiveConfig?.serverName
        if(typeof server==='string')names.push(server)
      }
    }
    return [...new Set(names)]
  }
  async function withView({agent,presetId,signal}, use){
    const presets=get(ctx,'agentPresets'),diagnostics=[]
    let scope,lease,child,reference=agent,mode=agent?'live':'preset'
    const issue=(code,reason)=>diagnostics.push(diagnostic(code,reason))
    try{
      signal?.throwIfAborted()
      if(agent){
        const key=scopeAPI.scopeOf(agent.ctx)||agent
        scope=scopeAPI.scopeParentOf(key)
        const inspected=presets?.inspectCompositions?.(agent.ctx)||[]
        if(scope?inspected.length!==1:!!sessionHeaderFacts(agent.session?.header).value.presetId)issue('retained-composition-incomplete','The live session has no confirmed mask-free preset parent.')
        presetId=inspected[0]?.id??presetId
      }else if(presets?.acquireScope){
        try{
          lease=await presets.acquireScope(presetId);scope=lease.key
          child=scopeAPI.createScope(ctx,{}, {parent:scope});reference={ctx:child.ctx}
          const [inspection,...others]=presets.inspectCompositions(child.ctx)
          if(!inspection||others.length||(presetId&&inspection.id!==presetId))throw Error('Unconfirmed composition')
          presetId=inspection.id
        }catch{mode='preset-unavailable';issue('preset-view-error','The requested preset could not be read.')}
      }else if(presetId){mode='preset-unavailable';issue('preset-view-error','The requested preset service is unavailable.')}
      signal?.throwIfAborted()
      const service=name=>(reference&&presets?.serviceFor?.(reference,name))||get(ctx,name)
      const source=presetId&&scope?'preset:'+presetId:'host'
      const generation=diagnostics.length?undefined:scope||ctx
      return await use({scope,service,source,generation,mode,diagnostics})
    }finally{try{await child?.dispose()}finally{await lease?.[Symbol.asyncDispose]?.()}}
  }
  async function readSkills({scope,service,source,generation,mode},{cwd,signal}){
    const facts=[],diagnostics=[]
    let complete=false
    try{
      signal?.throwIfAborted()
      if(mode==='preset-unavailable')throw Error('Preset unavailable')
      const observed=await service('skills')?.snapshot?.({...scope?{scope}:{},...(cwd?{cwd}:{}),signal})
      if(!Array.isArray(observed?.skills))throw Error('Skills unavailable')
      const masks=new Set(getModules().filter(row=>row.compatible!==false).flatMap(row=>row.skillMaskProviders||[]))
      for(const row of observed.skills)if(!masks.has(row.provider))facts.push({kind:'skill',name:row.name,description:row.description,skillSource:row.source,skillProvider:row.provider,sources:[source],modelInvocable:row.invocation?.modelInvocable!==false,userInvocable:row.invocation?.userInvocable!==false})
      complete=observed.complete===true
      if(!complete)diagnostics.push(diagnostic('project-skills-incomplete','The current skill provider returned partial discovery.'))
    }catch{diagnostics.push(diagnostic('project-skills-error','The current skill view could not be read.'))}
    signal?.throwIfAborted()
    return {generation,complete,facts,diagnostics}
  }
  const discover=async function(target={}){
    const {agent,signal}=target
    return withView(target,async view=>{
      const {scope,service,source,mode,generation,diagnostics}=view,facts=[]
      if(mode==='preset-unavailable')return {presetUnavailable:true,mode:'error',facts,visibleNames:[],globalNames:[],mcpComplete:false,complete:false,diagnostics}
      let mcpComplete=true,visibleNames=[],globalNames=[]
      const issue=(code,reason)=>diagnostics.push(diagnostic(code,reason))
      const addTool=(row,origin,local=false)=>facts.push({kind:'tool',name:row.name,description:row.description,sources:[origin],sessionLocal:local})
      try{
        const host=get(rootContext(ctx)||ctx,'tools'), base=entries(host)
        globalNames=(base.entries||[]).map(row=>row.name)
        for(const row of base.entries||[])addTool(row,'host')
        const tools=service('tools'), parent=scope||tools!==host?entries(tools,scope):base
        if(scope||tools!==host)for(const row of parent.entries||[])addTool(row,source)
        const live=agent?get(agent.ctx,'tools'):null,agentKey=agent&&(scopeAPI.scopeOf(agent.ctx)||agent)
        const exposed=agent?entries(live,agentKey):parent
        if(exposed.kind==='unavailable')issue('tool-view-error','The selected tool registry is unavailable.')
        visibleNames=(exposed.entries||[]).map(row=>row.name)
        if(visibleNames.includes('run_code'))issue('tool-program-bindings-unavailable','The program entry is visible; the full set of its bindings is not exposed by the host.')
        if(agent)for(const row of exposed.entries||[]){const local=parent.kind!=='unavailable'&&!parent.entries.includes(row);addTool(row,local?'session-local':source,local)}
      }catch{issue('tool-view-error','The current tool definitions could not be read.')}
      try{
        const managers=new Set([get(ctx,'mcpManager'),service('mcpManager')])
        for(const manager of managers)for(const row of listManager(manager))if(typeof row.name==='string')facts.push({kind:'mcp',name:row.name,sources:[source],present:row.configured===true||['connected','connecting','reconnecting','waiting-credentials'].includes(row.status?.state),configured:row.configured===true,configuredEnabled:row.configured?row.status?.state!=='disabled':undefined,configurationAuthority:'manager'})
        const assembly=await service('systemPrompt')?.assemble?.({...scope?{scope}:{},signal})
        if(!Array.isArray(assembly?.sections))throw Error('Prompt not available')
        const roster=serversFromSections([{complete:true,sections:assembly.sections}])
        const resources=assembly.sections.filter(row=>row.name===MCP_RESOURCE_SECTION_NAME).map(parseResourceSection)
        diagnostics.push(...roster.diagnostics,...resources.flatMap(row=>row.diagnostics));mcpComplete=roster.complete&&resources.every(row=>row.complete)
        for(const name of new Set([...roster.value,...resources.flatMap(row=>row.value)]))facts.push({kind:'mcp',name,sources:[source]})
      }catch{mcpComplete=false;issue('section-view-error','The current MCP section view could not be read.')}
      const coreComplete=mode!=='error'&&!diagnostics.length
      const skill=await readSkills(view,target)
      const evidence=readEvidence(ctx,getModules(),scopeAPI.scopeOf,scope,agent&&(scopeAPI.scopeOf(agent.ctx)||agent))
      return {generation,nativeTools:agent?get(agent.ctx,'tools'):service('tools'),coreComplete,skillsComplete:skill.complete,facts:[...facts,...skill.facts],visibleNames,globalNames,mode,mcpComplete,complete:coreComplete&&skill.complete,diagnostics:[...diagnostics,...(evidence.diagnostics||[]),...skill.diagnostics],packageVersions:evidence.packageVersions,nativeResidueProven:evidence.nativeResidueProven,servers:currentServers(agent,scope)}
    })
  }
  discover.readSkills=target=>withView(target,view=>readSkills(view,target))
  discover.readToolOwnership=agent=>{
    const key=scopeAPI.scopeOf(agent.ctx)||agent,parent=scopeAPI.scopeParentOf(key)
    const host=get(ctx,'tools'),retained=get(ctx,'agentPresets')?.serviceFor?.(agent,'tools')||host,active=get(agent.ctx,'tools')
    const proven=new Map()
    return name=>{
      const definition=active?.get?.(name,key)
      if(!definition)return undefined
      const inherited=retained?.get?.(name,parent),global=host?.get?.(name)
      const layer=definition!==inherited?key:parent&&definition!==global?parent:undefined
      if(!proven.has(layer))proven.set(layer,readEvidence(ctx,getModules(),scopeAPI.scopeOf,layer,undefined,{exact:true}).nativeResidueProven===true)
      return proven.get(layer)?{kind:'dsh'}:undefined
    }
  }
  discover.currentServers=currentServers
  discover.liveGeneration=agent=>scopeAPI.scopeParentOf(scopeAPI.scopeOf(agent.ctx)||agent)||ctx
  return discover
}
