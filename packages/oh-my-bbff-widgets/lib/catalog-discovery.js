/** Native registrations for one requested composition and workspace. No Agent or roster scan. */
import {parseResourceSection,MCP_RESOURCE_SECTION_NAME,serversFromSections,sessionHeaderFacts} from './dsh-adapter.js'
import {readCatalogEvidence} from './catalog-evidence.js'
const get=(ctx,name)=>{try{return ctx?.get(name)}catch{return undefined}}
const diagnostic=(code,reason)=>({code,inference:code,severity:'warning',reason})
const schemas=(tools,key)=>{const rows=tools?.schemas?.(key);if(!Array.isArray(rows))throw Error('Tools unavailable');return rows}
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
  const discover=async function({agent,presetId,cwd,signal}={}){
    const presets=get(ctx,'agentPresets'),facts=[],diagnostics=[]
    let scope,lease,child,reference=agent,mode=agent?'live':'preset',mcpComplete=true,skillsComplete=false,visibleNames=[],globalNames=[]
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
        }catch{mode='error';issue('preset-view-error','The requested preset could not be read.');reference=undefined;scope=undefined}
      }else if(presetId){mode='error';issue('preset-view-error','The requested preset service is unavailable.')}
      signal?.throwIfAborted()
      const service=name=>(reference&&presets?.serviceFor?.(reference,name))||get(ctx,name)
      const source=presetId&&scope?'preset:'+presetId:'host'
      const addTool=(row,origin,local=false)=>facts.push({kind:'tool',name:row.name,description:row.description,sources:[origin],sessionLocal:local})
      try{
        const host=get(ctx,'tools'),base=schemas(host,undefined)
        globalNames=base.map(row=>row.name)
        for(const row of base)addTool(row,'host')
        const tools=service('tools'),parent=scope||tools!==host?schemas(tools,scope):base
        if(scope||tools!==host)for(const row of parent)addTool(row,source)
        const live=agent?get(agent.ctx,'tools'):null,agentKey=agent&&(scopeAPI.scopeOf(agent.ctx)||agent)
        const exposed=agent?schemas(live,agentKey):parent
        visibleNames=exposed.map(row=>row.name)
        if(agent)for(const row of exposed){const definition=live.get?.(row.name,agentKey),inherited=tools?.get?.(row.name,scope);addTool(row,definition&&definition!==inherited?'session-local':source,!!definition&&definition!==inherited)}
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
      try{
        signal?.throwIfAborted()
        const observed=await service('skills')?.snapshot?.({...scope?{scope}:{},...(cwd?{cwd}:{}),signal})
        if(!Array.isArray(observed?.skills))throw Error('Skills unavailable')
        const maskProviders=new Set(getModules().filter(row=>row.compatible!==false).flatMap(row=>row.skillMaskProviders||[]))
        for(const row of observed.skills)if(!maskProviders.has(row.provider))facts.push({kind:'skill',name:row.name,description:row.description,skillSource:row.source,skillProvider:row.provider,sources:[source],modelInvocable:row.invocation?.modelInvocable!==false,userInvocable:row.invocation?.userInvocable!==false})
        skillsComplete=observed.complete===true
        if(!skillsComplete)issue('project-skills-incomplete','The current skill provider returned partial discovery.')
      }catch{issue('project-skills-error','The current skill view could not be read.')}
      signal?.throwIfAborted()
      const complete=mode!=='error'&&!diagnostics.length
      const evidence=readEvidence(ctx,getModules(),scopeAPI.scopeOf,scope,agent&&(scopeAPI.scopeOf(agent.ctx)||agent))
      diagnostics.push(...(evidence.diagnostics||[]))
      const generation=mode==='error'?undefined:scope||ctx
      return {generation,skillsComplete,facts,visibleNames,globalNames,mode,mcpComplete,complete,diagnostics,packageVersions:evidence.packageVersions,nativeResidueProven:evidence.nativeResidueProven,servers:currentServers(agent,scope)}
    }finally{try{await child?.dispose()}finally{await lease?.[Symbol.asyncDispose]?.()}}
  }
  discover.currentServers=currentServers
  discover.liveGeneration=agent=>scopeAPI.scopeParentOf(scopeAPI.scopeOf(agent.ctx)||agent)||ctx
  return discover
}
