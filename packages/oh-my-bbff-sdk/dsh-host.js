/** Host-only DSH 0.3 API boundaries. No private runtime copies. */
import {nativeRuntimeGeneration} from './dsh-adapter.js'

const ROOT=Symbol.for('cordis.root')
const UNAVAILABLE='This tool is not available to the calling Agent.'
const object=value=>!!value&&(typeof value==='object'||typeof value==='function')
const method=(subject,name)=>typeof subject?.[name]==='function'
const hasMethods=(subject,names)=>names.every(name=>method(subject,name))

/** Use Cordis's published root key; this context is for reads, not contributions. */
export function rootContext(ctx) {
  const root=ctx?.[ROOT]
  return object(root)?root:undefined
}

/** Resolve the public export against the mounted plugin's native peer. */
export async function loadAgentToolRegistry() {
  const {AgentToolRegistry}=await import('@deepseek-ai/dsh-tools/pipeline')
  if(typeof AgentToolRegistry!=='function')throw Error('The native AgentToolRegistry export is unavailable')
  return AgentToolRegistry
}

/** Selected root's entry definitions; never a list of all PTC bindings. */
export function describeTools(tools,scope) {
  try {
    if(nativeRuntimeGeneration(tools)==='0.3')return {kind:'roots',entries:tools.getAll(scope),bindings:'unavailable'}
  } catch { /* The root was withdrawn or ambiguous; publish no stale list. */ }
  return {kind:'unavailable',bindings:'unavailable'}
}

/** Own an inherited restriction in the contributor's effect and avoid widening during replacement. */
export function restrictAgent(ctx,agent,initial) {
  let active=true, drop
  const replace=filter=>{
    if(!active)throw Error('The Agent tool restriction was disposed')
    const next=agent.ctx.tools.restrict(filter), previous=drop
    drop=next
    return previous?.()
  }
  const dispose=ctx.effect(()=>{
    replace(initial)
    return ()=>{active=false;const previous=drop;drop=undefined;return previous?.()}
  },'bbff:agent-tool-restriction')
  return {replace,dispose}
}

/**
 * `allowed` and `resolveNames` are synchronous (an Agent's first capture must
 * see the right set). Both visibility and a fresh authorization are required
 * for execution. Consumers of long writes can recheck `canRun` at commit.
 * `disposeScope: 'subtree'` is only for policies whose disposal dependencies
 * follow the tracked native parent tree. The default also refreshes all grants.
 */
export function mountAgentToolSet(ctx,{AgentToolRegistry,definitions,allowed,resolveNames,disposeScope}) {
  if(disposeScope!==undefined&&disposeScope!=='subtree')throw Error('Invalid Agent tool disposal scope')
  const tools=ctx?.tools,agents=ctx?.agents
  if(nativeRuntimeGeneration(tools)!=='0.3'||!method(tools,'guard')||!hasMethods(agents,['get','list'])||!hasMethods(ctx,['on','effect'])||typeof AgentToolRegistry!=='function'||typeof allowed!=='function')throw Error('BBFF requires the DSH 0.3 scoped tool registry')
  const registry=new AgentToolRegistry(),known=new Map(),grants=new Map(),generations=new WeakMap(),closedAgents=new WeakSet()
  const childrenByParent=new Map(),parentByAgent=new WeakMap()
  let active=true
  const warn=error=>{try {ctx.logger?.warn?.('BBFF Agent tools: %s',String(error?.message??error))}catch{}}
  const isCurrent=agent=>object(agent)&&!closedAgents.has(agent)&&typeof agent.id==='string'&&agents.get(agent.id)===agent
  const clear=agent=>{grants.delete(agent);registry.set(agent,[])}
  const unlink=agent=>{
    const parent=parentByAgent.get(agent)
    if(parent===undefined)return
    parentByAgent.delete(agent)
    const set=childrenByParent.get(parent)
    if(set?.delete(agent)&&set.size===0)childrenByParent.delete(parent)
  }
  const track=agent=>{
    const parent=agent.session?.header?.parentSession
    if(parent===parentByAgent.get(agent))return
    unlink(agent)
    if(typeof parent!=='string'||!parent||parent===agent.id)return
    const set=childrenByParent.get(parent)??new Set()
    set.add(agent); childrenByParent.set(parent,set); parentByAgent.set(agent,parent)
  }
  const refreshDependents=disposed=>{
    // A policy can depend on any other live Agent, but only existing grants
    // can leak after disposal. Ungranted Agents are revisited only in the
    // disposed Session's subtree (including an intermediate ungranted parent).
    const targets=new Set(disposeScope==='subtree'?undefined:grants.keys()), seen=new Set(), queue=[disposed.id]
    for(let i=0;i<queue.length;i++){
      const id=queue[i]
      if(seen.has(id))continue
      seen.add(id)
      for(const child of childrenByParent.get(id)??[]){targets.add(child);queue.push(child.id)}
    }
    for(const target of targets)if(target!==disposed)refresh(target,{revoke:true})
  }
  const canRun=(agent,name)=>{
    try {return active&&isCurrent(agent)&&grants.get(agent)?.has(name)===true&&allowed(agent,name)===true}
    catch {return false}
  }
  function refresh(agent,{revoke=false}={}) {
    if(!active||!object(agent))return
    const revision=(generations.get(agent)??0)+1
    generations.set(agent,revision)
    try {
      if(revoke)clear(agent)
      const current=isCurrent(agent)
      if(current)track(agent)
      else unlink(agent)
      const selected=!current?[]:resolveNames===undefined?[...known.keys()]:resolveNames(agent)
      if(!Array.isArray(selected))throw Error('Agent tool name selection must be synchronous')
      const names=[...new Set(selected)].filter(name=>known.has(name)&&allowed(agent,name)===true)
      if(!active||generations.get(agent)!==revision)return
      registry.set(agent,names)
      if(names.length)grants.set(agent,new Set(names))
      else grants.delete(agent)
    } catch(error) {
      if(active&&generations.get(agent)===revision)try{clear(agent)}catch(clearError){warn(clearError)}
      warn(error)
    }
  }
  const guardListener=listener=>(...args)=>{try {listener(...args)}catch(error){warn(error)}}
  const refreshAll=(revoke=false)=>{for(const agent of agents.list())refresh(agent,{revoke})}
  const owns=exec=>{
    // Host and PTC adapters can wrap definitions. Bounded lookup never scans all tools.
    let definition=exec?.definition
    for(let i=0;i<16&&object(definition);i++,definition=definition.origin){
      if(known.get(definition.name)===definition)return definition.name
    }
  }
  const cleanup=[]
  const close=async()=>{
    if(!active)return
    active=false // Revoke captured definitions before awaiting any disposer.
    let failure
    for(const dispose of cleanup.toReversed())try {await dispose()}catch(error){failure??=error}
    cleanup.length=0
    grants.clear();childrenByParent.clear()
    if(failure)throw failure
  }
  const dispose=ctx.effect(()=>{
    try {
      for(const definition of definitions){
        if(known.has(definition.name)||typeof definition.execute!=='function')throw Error('Invalid protected tool definition')
        const protectedTool={...definition,host:'independent',execute(args,exec){
          if(owns(exec)!==definition.name||!canRun(exec?.agent,definition.name))throw Error(UNAVAILABLE)
          return definition.execute(args,exec)
        }}
        known.set(definition.name,protectedTool)
        cleanup.push(registry.register(protectedTool))
      }
      cleanup.push(ctx.on('agent/created',guardListener(({agent})=>{refresh(agent)})))
      cleanup.push(ctx.on('agent/disposed',guardListener(({agent})=>{
        if(object(agent)){
          closedAgents.add(agent)
          generations.set(agent,(generations.get(agent)??0)+1)
          unlink(agent)
          try {clear(agent)}catch(error){warn(error)}
          refreshDependents(agent)
        }
      })))
      cleanup.push(ctx.on('agent-preset/selected',guardListener(id=>{refresh(agents.get(id),{revoke:true})})))
      cleanup.push(ctx.on('subagent/start',guardListener(({id})=>{refresh(agents.get(id),{revoke:true})})))
      cleanup.push(ctx.on('session/event',guardListener((_session,event)=>{if(event.type==='team/mode')refreshAll(true)}),{global:true}))
      cleanup.push(tools.guard(exec=>{
        const name=owns(exec)
        return name!==undefined&&!canRun(exec?.agent,name)?UNAVAILABLE:undefined
      }))
      cleanup.push(tools.include(registry))
      refreshAll()
      return close
    } catch(error) {
      void close().catch(warn)
      throw error
    }
  },'bbff:agent-tool-set')
  return {refresh,canRun,visible:(agent,name)=>active&&object(agent)&&registry.get(name,agent)!==undefined,dispose}
}
