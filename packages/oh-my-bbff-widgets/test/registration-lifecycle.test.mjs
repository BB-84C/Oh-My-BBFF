import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {join,dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {test} from 'node:test'
import {loadWidgetsClient} from './support/client-harness.mjs'

const shims={
 '@deepseek-ai/dsh-tools':'export const defineTool=value=>value',
 '@deepseek-ai/dsh-scope':'export const createScope=()=>{};export const scopeOf=()=>{};export const scopeParentOf=()=>{};',
}
const hook=registerHooks({resolve(spec,ctx,next){return Object.hasOwn(shims,spec)?{url:'data:text/javascript,'+encodeURIComponent(shims[spec]),shortCircuit:true}:next(spec,ctx)}})
const {apply}=await import('../index.js');hook.deregister()
const route='/oh-my-bbff-widgets/v6/api'
const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/bbff-test-fixtures/widgets-lifecycle/',import.meta.url))
async function hostFixture(t){
 await mkdir(scratch,{recursive:true});const home=await mkdtemp(join(scratch,'unit-'));assert.equal(dirname(home),resolve(scratch));const owned=[];t.after(async()=>{for(const dispose of owned.reverse())await dispose();await rm(home,{recursive:true,force:true})})
 const dir=join(home,'profiles','base');await mkdir(dir,{recursive:true})
 const exact=new Map(),tools=new Map(),services=new Map(),records=[]
 function mount(){
  const cleanup=[];let effectDepth=0
  async function dispose(){for(const clear of cleanup.splice(0).reverse())await clear()}
  owned.push(dispose)
  const ctx={effect(fn){effectDepth++;try{const clear=fn();if(typeof clear==='function')cleanup.push(clear)}finally{effectDepth--}},on(){return ()=>{}},provide(key,value){if(services.has(key))throw Error('duplicate service '+key);services.set(key,value);cleanup.push(()=>services.delete(key))},get:key=>key in own?own[key]:services.get(key),logger:{warn(){}}}
  const own={profileContext:{home,name:'base',dir},webServer:{exact,register(value){records.push(effectDepth);if(exact.has(value.path))throw Error('duplicate exact route '+value.path);exact.set(value.path,value);return ()=>{if(exact.get(value.path)===value)exact.delete(value.path)}}},tools:{register(value){if(tools.has(value.name))throw Error('duplicate tool '+value.name);tools.set(value.name,value);const clear=()=>{if(tools.get(value.name)===value)tools.delete(value.name)};cleanup.push(clear);return clear},get:(name)=>tools.get(name),getAll:()=>[...tools.values()],include(){throw Error('Unexpected registry inclusion in lifecycle fixture')}}}
  return {ctx,dispose}
 }
 return {mount,exact,tools,services,records}
}

test('Widgets route and native-owned notes tool remount on one shared Host registry',async t=>{
 const f=await hostFixture(t)
 for(let i=0;i<2;i++){
  const owner=f.mount();apply(owner.ctx)
  assert.equal(f.exact.size,1);assert.equal(f.tools.size,1);assert.equal(f.services.size,1)
  assert.equal((await f.tools.get('read_user_notes').execute({})).counts.total,0)
  await owner.dispose();assert.equal(f.exact.size,0);assert.equal(f.tools.size,0);assert.equal(f.services.size,0)
 }
 assert.deepEqual(f.records,[1,1],'route must be acquired inside the owning effect')
})

test('an old Tools service is refused before any Widget routes or tools are registered',async t=>{
  const f=await hostFixture(t),owner=f.mount(),get=owner.ctx.get
  owner.ctx.get=key=>key==='tools'?{register(){throw Error('should not register')},schemas:()=>[],definitions:()=>[],resolve:()=>undefined}:get(key)
  assert.throws(()=>apply(owner.ctx),/Oh-my-BBFF Widgets requires the DSH 0\.3 tool registry/i)
  assert.equal(f.exact.size,0);assert.equal(f.tools.size,0)
})

test('duplicate route leaves the original owner untouched and fails activation',async t=>{
 const f=await hostFixture(t),foreign={path:route};f.exact.set(route,foreign)
 const owner=f.mount();assert.throws(()=>apply(owner.ctx),/oh-my-bbff-widgets.*route.*duplicate exact route/i)
 await owner.dispose();assert.equal(f.exact.get(route),foreign);assert.equal(f.tools.size,0)
})

test('duplicate notes registration fails activation and route disposal preserves the foreign tool',async t=>{
 const f=await hostFixture(t),foreign={name:'read_user_notes'};f.tools.set(foreign.name,foreign)
 const owner=f.mount();assert.throws(()=>apply(owner.ctx),/oh-my-bbff-widgets.*read_user_notes.*duplicate tool/i)
 await owner.dispose();assert.equal(f.exact.size,0);assert.equal(f.tools.get(foreign.name),foreign)
})

test('Hub navigation is opt-in, owns its authenticated route, and a collision leaves the flag off',async t=>{
 const f=await hostFixture(t);let mounts=0,stops=0;const warnings=[]
 const foreignSessionRouting={schemaVersion:1,revision:'fixture',workProfiles:['base','aip'],defaultProfile:'base',workspaceRules:[]}
 const navigate={hubNavigation:{returnUrl:'https://hub.example.test/'}}
 const family=async()=>{
   let raw
   await f.exact.get(route).handler({body:{action:'family'}},{writeHead(){},end(value){raw=value}})
   return JSON.parse(raw)
 }
 for(const [config,collision,expected] of [[navigate,false,false],[{...navigate,foreignSessionRouting},false,true],[{...navigate,foreignSessionRouting},true,false]]){
   const owner=f.mount(),tools={fetch:{register(row){mounts++;assert.equal(row.path,'/api/bbff/hub-navigation');if(collision)throw Error('duplicate fixture route');return async()=>{stops++}}}}
   owner.ctx.inject=(keys,applyChild)=>{if(keys.includes('connection'))applyChild({...owner.ctx,get:key=>key==='connection'?tools:owner.ctx.get(key),logger:{warn:message=>warnings.push(message)}})}
   apply(owner.ctx,config);assert.equal((await family()).hubNavigationEnabled,expected)
   await owner.dispose()
 }
 assert.equal(mounts,2);assert.equal(stops,1);assert.equal(warnings.length,1);assert.match(warnings[0],/Hub navigation registration failed.*duplicate fixture route/)
})

function clientRegistry(t){
 const active=new Map();let childDispose,childMount
 const register=(key,cleanup)=>{if(active.has(key))throw Error('duplicate client registration '+key);const marker={};active.set(key,marker);const clear=()=>{if(active.get(key)===marker)active.delete(key)};cleanup.push(clear);return clear}
 const createScope=cleanup=>{
  const effect=fn=>{const clear=fn();if(typeof clear==='function')cleanup.push(clear);return clear}
  // Native SlotRegistry.inject owns both the declaration wait and the returned
  // registration effect. Each native register operation belongs to that scope.
  const slots={inject:(name,fn)=>effect(fn),register:opts=>register(opts.name+'|'+(opts.id||opts.key),cleanup)}
  return {effect,slots}
 }
 const make=(initial,services)=>{
  const root=[],base=createScope(root)
  function stopChild(){childDispose?.();childDispose=undefined}
  function dispose(){for(const clear of root.splice(0).reverse())clear()}
  t.after(dispose)
  return {...initial,...base,provide(name){return register('service|'+name,root)},inject(names,fn){
   if(!names.includes('sidebarRightTabs'))return
   childMount=()=>{const child=[],scope=createScope(child);childDispose=()=>{for(const clear of child.splice(0).reverse())clear()};const tabs={register:opts=>()=>{active.delete('tab|'+opts.id)}};tabs.register=opts=>{const c=[];return register('tab|'+opts.id,c)};fn({...scope,get:key=>key==='slots'?scope.slots:key==='sidebarRightTabs'?tabs:services[key],sidebarRightTabs:tabs})}
   root.push(stopChild);childMount()
  },dispose}
 }
 return {active,make,unmountTabs(){childDispose?.();childDispose=undefined},remountTabs(){childMount?.()}}
}

test('all Widgets client slots and sidebar tab type remount; optional dependency releases only its slots',async t=>{
 const state=clientRegistry(t)
 const shared={getResponse:body=>body.action==='family'?{ok:true,modules:[],foreignSessionsEnabled:true}:body.action==='locales'?{ok:true,packages:{}}:undefined,contextFactory:state.make}
 const expected=['conversation.view|bbff-goal','main|oh-my-bbff-notes','main|oh-my-bbff-settings','service|bbffUi','sidebar.panellist|oh-my-bbff-notes','sidebar.panellist|oh-my-bbff-settings','sidebar.right.pane.tab.title|oh-my-bbff-widgets/goal','sidebar.right.pane.tab|oh-my-bbff-widgets/goal','sidebar.session.row.trailing|bbff-foreign-session','tab|oh-my-bbff-widgets/goal'].sort()
 for(let i=0;i<2;i++){
  const client=await loadWidgetsClient(shared)
  assert.deepEqual([...state.active.keys()].sort(),expected)
  state.unmountTabs()
  assert.deepEqual([...state.active.keys()].sort(),expected.filter(key=>!key.startsWith('tab|')&&!key.startsWith('sidebar.right.pane.')))
  state.remountTabs();assert.deepEqual([...state.active.keys()].sort(),expected)
  client.ctx.dispose();assert.equal(state.active.size,0)
 }
})

test('only one visible surface owns the session panel; closing restores the other and clears the session',async()=>{
 const c=await loadWidgetsClient(),{claimStatusSurface,statusSurfaceOwner}=c.internals
 const conversation={},sidebar={},other={}
 const closeConversation=claimStatusSurface('one',conversation)
 assert.equal(statusSurfaceOwner('one'),conversation)
 const closeSidebar=claimStatusSurface('one',sidebar),closeOther=claimStatusSurface('two',other)
 assert.equal(statusSurfaceOwner('one'),sidebar);assert.equal(statusSurfaceOwner('two'),other)
 closeSidebar();assert.equal(statusSurfaceOwner('one'),conversation)
 closeConversation();closeOther();assert.equal(statusSurfaceOwner('one'),undefined);assert.equal(statusSurfaceOwner('two'),undefined)
 for(const dispose of c.cleanups.reverse())dispose()
})
