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
 const calls=[],standing={},retained={},agentKey={},other={}
 const tools={schemas(key){calls.push(['schemas',key]);return key===undefined?[]:Object.values(definitions)},get(name){return definitions[name]}}
 const localOnly={name:'local_tool',description:'only on requested agent'}
 const own={...tools,schemas(key){return key===agentKey?[...tools.schemas(key),localOnly]:tools.schemas(key)},get(name,key){return name==='local_tool'&&key===agentKey?localOnly:tools.get(name)}}
 const services={tools,systemPrompt:{async assemble({scope}){calls.push(['prompt',scope]);return {sections:[]}}},skills:{async snapshot({scope,cwd}){calls.push(['skills',scope,cwd]);return {complete:true,skills:[{name:'working-skill',provider:'real',source:'bundled',invocation:{modelInvocable:true}},{name:'masked',provider:'widget-mask'}]}}},mcpManager:{list:()=>['srv','srv__nested'].map(name=>({name,configured:true}))}}
 const get=name=>services[name]
 const agent={id:'requested',ctx:{get:name=>name==='tools'?own:get(name),key:agentKey},session:{header:{id:'requested',cwd,agentPreset:'work'}}}
 const alien={id:'unrelated',ctx:{get,key:other},session:{header:{id:'unrelated',cwd:unrelated,agentPreset:'alien'}}}
 const agentPresets={defaultId:'work',async list(){calls.push(['list-presets']);return [{id:'work'},{id:'alien'}]},async acquireScope(id){calls.push(['lease',id]);return {key:standing,[Symbol.asyncDispose](){calls.push(['release',id])}}},inspectCompositions(ctx){return [{id:ctx.key===other?'alien':'work'}]},serviceFor(_,name){return get(name)}}
 const ctx={get(name){if(name==='agents')return {list(){calls.push(['list-agents']);return [agent,alien]}};if(name==='agentPresets')return agentPresets;if(name==='workspaceRegistry')return {list(){calls.push(['list-workspaces']);return []}};return get(name)}}
 const scopeAPI={scopeOf:ctx=>ctx.key,scopeParentOf:key=>key===agentKey||key===other?retained:undefined,createScope(ctx,{},{parent}){return {ctx:{get,key:parent},dispose(){calls.push(['dispose-child'])}}}}
 return {ctx,agent,retained,standing,calls,discover:createNativeCatalogDiscovery(ctx,{scopeAPI,getModules:()=>[{skillMaskProviders:['widget-mask']}],readEvidence:()=>({configured:{value:[],diagnostics:[],complete:true},diagnostics:[]})})}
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
