import assert from 'node:assert/strict'
import {test} from 'node:test'
import path from 'node:path'
import {createNativeCatalogDiscovery} from '../lib/catalog-discovery.js'
import {createCatalogProvider} from '../lib/catalog.js'
import {roleToolDenied} from '../../oh-my-bbff-team/lib/role-permissions.js'

const cwd=path.resolve('one-project'), unrelated=path.resolve('not-requested')
const names=['mcp__srv__list','mcp__srv__nested__read']
const definitions=Object.fromEntries(names.map(name=>[name,{name,description:name}]))
function fixture(){
 const state={manager:['srv','srv__nested'],direct:[],walks:0,skillFailure:false,missingPreset:false}
 const calls=[],standing={},retained={},agentKey={},other={}
 const tools={include(){throw Error('Discovery must not register tools')},getAll(key){calls.push(['getAll',key]);return key===undefined?[]:Object.values(definitions)},get(name,key){return state.nativeDefinition?.name===name&&key!==undefined?state.nativeDefinition:definitions[name]}}
 const localOnly={name:'local_tool',description:'only on requested agent'}
 const own={...tools,getAll(key){return key===agentKey?[...tools.getAll(key),localOnly]:tools.getAll(key)},get(name,key){return name==='local_tool'&&key===agentKey?localOnly:tools.get(name,key)}}
 const services={tools,systemPrompt:{async assemble({scope}){calls.push(['prompt',scope]);return {sections:[]}}},skills:{async snapshot({scope,cwd}){calls.push(['skills',scope,cwd]);if(state.skillFailure)throw Error('transient');return {complete:true,skills:[{name:'working-skill',provider:'real',source:'bundled',invocation:{modelInvocable:true}},{name:'masked',provider:'widget-mask'}]}}},mcpManager:{list:()=>state.manager.map(name=>({name,configured:true}))}}
 const get=name=>services[name]
 const agent={id:'requested',ctx:{get:name=>name==='tools'?own:get(name),key:agentKey},session:{header:{id:'requested',cwd,agentPreset:'work'}}}
 const alien={id:'unrelated',ctx:{get,key:other},session:{header:{id:'unrelated',cwd:unrelated,agentPreset:'alien'}}}
 const agentPresets={defaultId:'work',async list(){calls.push(['list-presets']);return [{id:'work'},{id:'alien'}]},async acquireScope(id){calls.push(['lease',id]);if(state.missingPreset)throw Object.assign(Error('Unknown preset'),{code:'agent-preset/not-found'});return {key:standing,[Symbol.asyncDispose](){calls.push(['release',id])}}},inspectCompositions(ctx){return [{id:ctx.key===other?'alien':'work'}]},serviceFor(_,name){return get(name)}}
 const ctx={registry:{values(){state.walks++;return state.direct}},get(name){if(name==='agents')return {list(){calls.push(['list-agents']);return [agent,alien]}};if(name==='agentPresets')return agentPresets;if(name==='workspaceRegistry')return {list(){calls.push(['list-workspaces']);return []}};return get(name)}}
 const scopeAPI={scopeOf:ctx=>ctx.key,scopeParentOf:key=>key===agentKey||key===other?retained:undefined,createScope(ctx,{},{parent}){return {ctx:{get,key:parent},dispose(){calls.push(['dispose-child'])}}}}
 return {ctx,agent,agentKey,scopeAPI,services,retained,standing,calls,state,discover:createNativeCatalogDiscovery(ctx,{scopeAPI,getModules:()=>[{skillMaskProviders:['widget-mask']}],readEvidence:()=>({configured:{value:[],diagnostics:[],complete:true},diagnostics:[]})})}
}

test('live exposure reads only its retained generation and workspace, never scans other presets or sessions',async()=>{
 const {discover,agent,calls,retained}=fixture()
 const result=await discover({agent,presetId:'work',cwd})
 assert.deepEqual(calls.filter(([kind])=>['list-agents','list-presets','list-workspaces','lease'].includes(kind)),[])
 assert.deepEqual(calls.filter(([kind])=>kind==='skills'),[['skills',retained,cwd]])
 assert.deepEqual(calls.filter(([kind])=>kind==='prompt'),[['prompt',retained]])
 assert.ok(result.facts.some(row=>row.name==='local_tool'&&row.sessionLocal))
 assert.ok(result.facts.some(row=>row.name==='working-skill'))
 assert.ok(!result.facts.some(row=>row.name==='masked'))
 assert.deepEqual(result.visibleNames,[...names,'local_tool'])
 assert.ok(result.complete)
})

test('cold exposure leases exactly the requested preset and releases it (no project cross product)',async()=>{
 const {discover,calls,standing}=fixture()
 const result=await discover({presetId:'work',cwd})
 assert.deepEqual(calls.filter(([kind])=>['list-agents','list-presets','list-workspaces','lease','release'].includes(kind)),[['lease','work'],['release','work']])
 assert.deepEqual(calls.filter(([kind])=>kind==='skills'),[['skills',standing,cwd]])
 assert.deepEqual(result.visibleNames,names)
 assert.ok(result.complete)
})

test('cache invalidation does no discovery until a real consumer reads it',async t=>{
 const {discover,agent,calls}=fixture()
 const catalog=createCatalogProvider({readDiscovery:discover})
 t.after(()=>catalog.dispose())
 for(let i=0;i<100;i++)catalog.invalidate()
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(calls,[])
 const [a,b]=await Promise.all([catalog.sessionView({agent,cwd}),catalog.sessionView({agent,cwd})])
 assert.equal(a,b,'two cards for the same target share one scoped read')
 assert.equal(calls.filter(([kind])=>kind==='skills').length,1)
 assert.equal(a.tools.find(row=>row.name===names[1]).mcpServer,'srv__nested')
 assert.equal(a.mcp.find(row=>row.name==='srv__nested').currentToolCount,1)
 catalog.invalidate()
 assert.deepEqual(catalog.catalog.attributeTool(names[1],{serverHints:['srv']}).candidates.map(row=>row.server),['srv__nested','srv'])
 assert.match(roleToolDenied({id:'fixture',mcp:{allow:['srv']}},names[1],{family:{catalog:catalog.catalog}}),/only allows MCP servers/)
 assert.equal(roleToolDenied({id:'fixture',mcp:{deny:['srv__nested']}},names[0],{family:{catalog:catalog.catalog}}),null)
 assert.match(roleToolDenied({id:'fixture',mcp:{deny:['srv__nested']}},names[1],{family:{catalog:catalog.catalog}}),/denies MCP server srv__nested/)
 assert.equal(calls.filter(([kind])=>kind==='skills').length,1,'evaluating MCP guards needs no skill/preset scan')
})

test('Team rejects nested direct MCP from the checked retained composition before any UI read',async t=>{
 const {state,discover,agent,retained,calls}=fixture()
 state.manager=['srv']
 const direct=(scope,serverName)=>({state:2,ctx:{key:scope},effectiveConfig:{serverName},getEffects:()=>[{label:'mcp-client.serverName'}]})
 state.direct=[{name:'mcp-client',fibers:[direct(retained,'srv__nested'),direct({},'srv__nested__read')]}]
 const {catalog,dispose}=createCatalogProvider({readDiscovery:discover});t.after(dispose)
 const allowedOnly={id:'fixture',mcp:{allow:['srv']}}
 assert.match(roleToolDenied(allowedOnly,names[1],{family:{catalog},agent}),/only allows MCP servers/)
 assert.equal(roleToolDenied(allowedOnly,names[0],{family:{catalog},agent}),null)
 assert.equal(roleToolDenied(allowedOnly,names[1],{family:{catalog}}),null,'the unrelated host-only view cannot be substituted for this agent')
 assert.deepEqual(calls,[],'guard must not mount, assemble or wait for a card')
})

test('an open panel polling unchanged exposure never rebuilds after elapsed time',async t=>{
 const {discover,agent,calls,state}=fixture()
 let now=0
 const catalog=createCatalogProvider({readDiscovery:discover,now:()=>now});t.after(catalog.dispose)
 const first=await catalog.sessionView({agent,cwd})
 const observed={walks:state.walks,calls:calls.slice()}
 for(let i=1;i<=30;i++){now=i*1000;assert.equal(await catalog.sessionView({agent,cwd}),first)}
 assert.deepEqual({walks:state.walks,calls},observed)
 catalog.invalidate();assert.notEqual(await catalog.sessionView({agent,cwd}),first)
 assert.equal(calls.filter(([kind])=>kind==='skills').length,2)
})

test('enforcement snapshot is side-effect-free and the first picker read awaits actual rows',async t=>{
 let reads=0, resolve
 const raw=new Promise(r=>{resolve=r})
 const result={mode:'preset',facts:[{kind:'tool',name:'native_tool'}],diagnostics:[],complete:true,visibleNames:['native_tool'],globalNames:[],mcpComplete:true}
 const catalog=createCatalogProvider({readDiscovery:()=>{reads++;return raw}});t.after(()=>{resolve(result);return catalog.dispose()})
 catalog.catalog.snapshot();await new Promise(r=>setImmediate(r));assert.equal(reads,0)
 const picked=catalog.catalog.readDefault();assert.equal(reads,1)
 resolve(result)
 assert.ok((await picked).entries.some(row=>row.name==='native_tool'&&row.present))
 assert.equal((await catalog.catalog.readDefault()).entries.length,1);assert.equal(reads,1)
})

test('partial skills retain only same-generation and same-cwd facts; complete empty clears them',async t=>{
 let generation={},skillsComplete=true,names=['working-skill']
 const catalog=createCatalogProvider({readDiscovery:async()=>({generation,skillsComplete,mode:'preset',facts:names.map(name=>({kind:'skill',name})),diagnostics:skillsComplete?[]:[{code:'skills-partial'}],complete:skillsComplete,visibleNames:[],globalNames:[],mcpComplete:true})});t.after(catalog.dispose)
 const read=async(dir=cwd)=>(await catalog.sessionView({cwd:dir,presetId:'work'})).skills.map(row=>[row.name,row.stale])
 assert.deepEqual(await read(),[['working-skill',false]])
 skillsComplete=false;names=[];catalog.invalidate()
 assert.deepEqual(await read(),[['working-skill',true]])
 assert.deepEqual(await read(unrelated),[])
 generation={};catalog.invalidate();assert.deepEqual(await read(),[])
 skillsComplete=true;names=['working-skill'];catalog.invalidate();assert.deepEqual(await read(),[['working-skill',false]])
 names=[];catalog.invalidate();assert.deepEqual(await read(),[])
})

test('an incomplete skills read recovers on the next request without redoing other native slices',async t=>{
 const {discover,state,agent,calls}=fixture()
 const catalog=createCatalogProvider({readDiscovery:discover});t.after(catalog.dispose)
 state.skillFailure=true
 const failed=await catalog.sessionView({agent,cwd});assert.equal(failed.complete,false)
 const checked=calls.slice()
 state.skillFailure=false
 const settled=await catalog.sessionView({agent,cwd})
 assert.equal(settled.complete,true)
 assert.equal(settled.skills.some(row=>row.name==='working-skill'),true)
 assert.deepEqual(calls.slice(checked.length).map(row=>row[0]),['skills'])
 assert.equal(await catalog.sessionView({agent,cwd}),settled,'successful view stays event-cached')
})

test('strict read-only enforces proven native effect gaps with no picker and no blanket third-party denial',async t=>{
 const {ctx,scopeAPI,services,state,agent,agentKey,retained,calls}=fixture()
 const tool='native_fixture_effect_not_known',role={id:'strict-reader',readOnly:true},settings={unknownToolEffect:'deny'}
 state.nativeDefinition={name:tool}
 const row=(key,name)=>({ctx:{key},entry:{options:{name}},getEffects:()=>[{label:'tools.register()'}]})
 services.pluginPackages={packageOf:name=>({name,version:'0.2.2'})}
 state.direct=[{fibers:[row(retained,'@deepseek-ai/dsh-tool-fixture-effect'),row(agentKey,'unverified-third-party')]}]
 const discover=createNativeCatalogDiscovery(ctx,{scopeAPI}),provider=createCatalogProvider({readDiscovery:discover});t.after(provider.dispose)
 const opts={family:{list:()=>[],catalog:provider.catalog},agent,settings}
 assert.match(roleToolDenied(role,tool,opts),/rejects unknown native tool effect/)
 assert.equal(roleToolDenied(role,'local_tool',opts),null)
 provider.invalidate()
 assert.match(roleToolDenied(role,tool,opts),/rejects unknown native tool effect/)
 assert.equal(roleToolDenied({...role,readOnly:false},tool,opts),null)
 assert.deepEqual(calls,[],'no inspector lease, picker, prompt or skills read is required')
})

test('a missing saved preset is reported once, with no host discovery during repeated cold panel polls',async t=>{
 const {discover,state,calls}=fixture();state.missingPreset=true
 const root=createCatalogProvider({readDiscovery:discover});t.after(root.dispose)
 const target={presetId:'work',cwd},missing=await root.sessionView(target)
 assert.equal(missing.mode,'error')
 assert.equal(missing.complete,false)
 assert.deepEqual(calls,[['lease','work']]);assert.equal(state.walks,0)
 for(let i=0;i<30;i++)assert.equal(await root.sessionView(target),missing)
 root.invalidate();assert.equal(await root.sessionView(target),missing,'unrelated tool/skill registration does not restore the preset')
 assert.deepEqual(calls,[['lease','work']]);assert.equal(state.walks,0)
 state.missingPreset=false;root.invalidatePreset()
 assert.equal((await root.sessionView(target)).complete,true)
 assert.equal(calls.filter(row=>row[0]==='lease').length,2)
})
