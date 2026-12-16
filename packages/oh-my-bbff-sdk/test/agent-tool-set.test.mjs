import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

const root=process.env.BBFF_NATIVE_RC1
const witness={name:'fixture_lead_only',description:'An inert fixture for lead-only tool visibility.',parameters:{},output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},execute:()=> 'authorized-effect'}
const setup=async({agents=[],allow,resolveNames,disposeScope}={})=>{
 const {mountAgentToolSet,rootContext}=await import('../dsh-host.js')
 const {AgentToolRegistry}=await import(pathToFileURL(join(root,'dsh-tools/lib/pipeline.js')))
 const callbacks=new Map(),presences=new Map(agents.map(a=>[a.id,a])), guards=new Set(),includes=new Set(), teardowns=[],warnings=[]
 const tools={
  include(registry){includes.add(registry);return ()=>includes.delete(registry)},
  guard(fn){guards.add(fn);return ()=>guards.delete(fn)},
  get(name,agent){return [...includes].map(registry=>registry.get(name,agent)).find(Boolean)},
  getAll(agent){return [...includes].flatMap(registry=>registry.getAll(agent))},
 }
 const ctx={
  tools,
  logger:{warn:message=>warnings.push(message)},
  agents:{get:id=>presences.get(id),list:()=>[...presences.values()]},
  effect(make){const drop=make();teardowns.push(drop);return drop},
  on(name,fn){const list=callbacks.get(name)??new Set();list.add(fn);callbacks.set(name,list);return ()=>list.delete(fn)},
 }
 ctx[Symbol.for('cordis.root')]=ctx
 assert.equal(rootContext(ctx),ctx)
 const allowed=new Set(agents.filter(a=>a.role==='lead'))
 const options={AgentToolRegistry,definitions:[witness],allowed:allow??(agent=>allowed.has(agent)),resolveNames,disposeScope}
 let mounted=mountAgentToolSet(ctx,options)
 const emit=(name,...args)=>{for(const cb of callbacks.get(name)??[])assert.equal(cb(...args),undefined,'serial listeners must not leak an async result')}
 return {ctx,tools,guards,includes,allowed,teardowns,warnings,emit,replace(){mounted=mountAgentToolSet(ctx,options);return mounted},get mounted(){return mounted},create(agent){presences.set(agent.id,agent);emit('agent/created',{agent})},drop(agent){presences.delete(agent.id);emit('agent/disposed',{agent})}}
}

test('actual AgentToolRegistry advertises no Lead-only definition to members, nested child, Resident or a stale Agent', {skip:!root},async()=>{
 const lead={id:'root',role:'lead'}, member={id:'member'}, child={id:'child',parent:lead}, resident={id:'resident'}
 const t=await setup({agents:[lead]})
 assert.deepEqual(t.tools.getAll(lead).map(x=>x.name),[witness.name],'HMR install reconciles existing Agents')
 for(const agent of [member,child,resident]){t.create(agent);assert.deepEqual(t.tools.getAll(agent),[])}
 // By contract the no-scope view lists potential definitions; it must not be an execution entitlement.
 const selected=t.tools.get(witness.name)
 assert.equal(typeof selected?.execute,'function')
 for(const bad of [undefined,member,child,resident,{id:lead.id,role:'lead'}]){
   assert([...t.guards].some(guard=>guard({name:witness.name,definition:selected,agent:bad})), 'monotonic guard rejected the invocation')
   await assert.rejects(async()=>selected.execute({}, {definition:selected,agent:bad}),/not available|not authorized/i)
 }
 assert.equal(await selected.execute({}, {definition:selected,agent:lead}), 'authorized-effect')
 t.allowed.delete(lead);t.mounted.refresh(lead)
 assert.deepEqual(t.tools.getAll(lead),[])
 await assert.rejects(async()=>selected.execute({}, {definition:selected,agent:lead}),/not available|not authorized/i)
 t.drop(lead)
 const reopened={id:lead.id,role:'lead'};t.allowed.add(reopened);t.create(reopened)
 assert.deepEqual(t.tools.getAll(reopened).map(x=>x.name),[witness.name])
 assert.deepEqual(t.tools.getAll(lead),[])
 const prior=t.tools.get(witness.name,reopened)
 assert.equal(prior.host,'independent')
 await assert.rejects(async()=>prior.execute({}, {definition:{name:witness.name},agent:reopened}),/not available/i)
 const wrapped={name:'local_'+prior.name,origin:prior}
 for(const guard of t.guards){assert(guard({name:wrapped.name,definition:wrapped}));assert.equal(guard({name:prior.name,definition:{name:prior.name}}),undefined,'foreign definition unaffected')}
 await t.mounted.dispose();assert.equal(t.includes.size,0);assert.equal(t.guards.size,0)
 t.replace();assert.equal(t.includes.size,1);assert.equal(t.guards.size,1)
 assert.notEqual(t.tools.get(witness.name,reopened),prior)
 await assert.rejects(async()=>prior.execute({}, {definition:prior,agent:reopened}),/not available|not authorized/i)
})

test('native mode, preset, subagent and parent disposal events refresh before the next capture', {skip:!root},async()=>{
 const lead={id:'root',preset:'team'}, child={id:'child',preset:'team'}, solo={id:'solo'}
 let enabled=true,rootLive=true,joined=false
 const t=await setup({agents:[lead,child,solo],allow:agent=>enabled&&rootLive&&agent.preset==='team'&&(agent===lead||joined&&agent===child)})
 assert.equal(t.tools.getAll(lead).length,1);assert.deepEqual(t.tools.getAll(child),[])
 joined=true;t.emit('subagent/start',{id:child.id})
 assert.equal(t.tools.getAll(child).length,1)
 lead.preset='standard';t.emit('agent-preset/selected',lead.id,'standard')
 assert.deepEqual(t.tools.getAll(lead),[])
 lead.preset='team';t.emit('agent-preset/selected',lead.id,'team')
 assert.equal(t.tools.getAll(lead).length,1)
 enabled=false;t.emit('session/event',{id:lead.id},{type:'team/mode'})
 assert.deepEqual(t.tools.getAll(lead),[]);assert.deepEqual(t.tools.getAll(child),[])
 enabled=true;t.emit('session/event',{id:lead.id},{type:'team/mode'})
 assert.equal(t.tools.getAll(child).length,1)
 rootLive=false;t.drop(lead);assert.deepEqual(t.tools.getAll(child),[])
 assert.deepEqual(t.tools.getAll(solo),[])
})

test('Agent disposal refreshes grant holders and transitive descendants, not unrelated empty agents',{skip:!root},async()=>{
 const rootAgent={id:'root'}, emptyChild={id:'child',session:{header:{parentSession:'root'}}}, grandchild={id:'grandchild',session:{header:{parentSession:'child'}}}
 const granted={id:'granted'},unrelated={id:'solo'},seen=[]
 let policy=true
 const t=await setup({agents:[rootAgent,emptyChild,grandchild,granted,unrelated],allow:agent=>policy&&agent===granted,resolveNames:agent=>{seen.push(agent.id);return [witness.name]}})
 assert.equal(t.tools.getAll(granted).length,1)
 seen.length=0;policy=false;t.drop(rootAgent)
 assert.deepEqual(seen.sort(),['child','grandchild','granted'])
 assert.deepEqual(t.tools.getAll(granted),[])
})

test('subtree disposal refresh skips unrelated grants and revokes a transitive descendant',{skip:!root},async()=>{
 const lead={id:'lead'}, middle={id:'middle',session:{header:{parentSession:'lead'}}}, child={id:'child',session:{header:{parentSession:'middle'}}}
 const other={id:'other'},seen=[]
 let leadLive=true
 const t=await setup({agents:[lead,middle,child,other],disposeScope:'subtree',allow:agent=>agent===other||(agent===child&&leadLive),resolveNames:agent=>{seen.push(agent.id);return [witness.name]}})
 assert.equal(t.tools.getAll(child).length,1)
 seen.length=0;leadLive=false;t.drop(lead)
 assert.deepEqual(seen.sort(),['child','middle'])
 assert.deepEqual(t.tools.getAll(child),[])
 assert.equal(t.tools.getAll(other).length,1)
 assert.equal(t.mounted.canRun(other,witness.name),true)
})

test('listener failure hides the tool without aborting native serial creation and rejects unknown selected names',{skip:!root},async()=>{
 const t=await setup({allow:()=>true,resolveNames:agent=>{
   if(agent.id==='faulty')throw Error('fixture failure')
   return [witness.name,'foreign_tool']
 }})
 const broken={id:'faulty'},good={id:'good'}
 t.create(broken);assert.deepEqual(t.tools.getAll(broken),[]);assert.equal(t.warnings.length,1)
 t.create(good);assert.deepEqual(t.tools.getAll(good).map(x=>x.name),[witness.name])
})

test('per-Agent inherited restriction belongs to plugin effect and replaces without a broader gap',async()=>{
 const {restrictAgent}=await import('../dsh-host.js')
 const registered=new Set(), order=[]
 const ctx={effect:install=>install()}
 const agent={ctx:{tools:{restrict(filter){order.push(['add',filter]);registered.add(filter);return ()=>{order.push(['remove',filter]);registered.delete(filter)}}}}}
 const first={deny:['alpha']}, next={deny:['beta']}
 const mask=restrictAgent(ctx,agent,first)
 assert.deepEqual([...registered],[first])
 await mask.replace(next)
 assert.deepEqual([...registered],[next])
 assert.deepEqual(order,[['add',first],['add',next],['remove',first]])
 await mask.dispose();assert.equal(registered.size,0)
})
