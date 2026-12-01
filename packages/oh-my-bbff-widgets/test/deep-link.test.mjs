import assert from 'node:assert/strict'
import path from 'node:path'
import {test} from 'node:test'
import {parseHubNavigation,createNavigationRoute,NAVIGATION_PATH,readIntent} from '../lib/deep-link.js'
import hubWire from './fixtures/hub-open-wire.json' with {type:'json'}
import {loadWidgetsClient} from './support/client-harness.mjs'

const cwd=path.resolve('synthetic-owned'),outside=path.resolve('synthetic-other'),privateCwd=path.resolve('synthetic-private')
const policy={workProfiles:['base','aip'],defaultProfile:'base',workspaceRules:[{path:outside,profile:'aip'}],privateWorkspace:{path:privateCwd,profile:'bbff-dreaming'}}
const own='session-abc',work='workspace-abc',hub='https://hub.example.test/'
const body=(kind,id)=>JSON.stringify({v:1,kind,[kind+'Id']:id})
const fragment=raw=>'#bbff-open='+encodeURIComponent(raw)

function host(){
 const calls=[],headers=new Map([[own,{id:own,cwd}],['foreign',{id:'foreign',cwd:outside}],['private',{id:'private',cwd:privateCwd}],['archived',{id:'archived',cwd}],['bad',{id:'bad',cwd:'relative'}],['migrating',{id:'migrating',cwd}]])
 const services={sessionPersistence:{async stat(id,{signal}){calls.push(['stat',id,signal.aborted]);const header=headers.get(id);return header?{header,...(id==='migrating'?{formatStatus:'migration-required'}:{})}:undefined}},workspaceRegistry:{get(id){calls.push(['get',id]);return id===work?{id,path:cwd,status:async()=> 'ok'}:id==='other-work'?{id,path:outside}:undefined},archivedSessionIds:['archived']}}
 const route=createNavigationRoute({profile:'base',policy,config:parseHubNavigation({returnUrl:hub}),get:key=>services[key]})
 const ask=async raw=>{const res=await route.fetch(new Request('http://127.0.0.1'+NAVIGATION_PATH,{method:'POST',headers:{'content-type':'application/json'},body:raw}));assert.equal(res.headers.get('cache-control'),'no-store');return [res.status,await res.json()]}
 return {ask,calls,services,route}
}

test('strict v1 intent uses bounded native ids and never trusts link data for ownership or return URL',async()=>{
 const f=host()
 for(const raw of [body('path',cwd),'{"v":1,"kind":"session","sessionId":"a","sessionId":"b"}', '{"v":1,"kind":"session","sessionId":"a","returnUrl":"https://example.test"}',body('session','../x'),body('session','x'.repeat(129)),body('session','é'),'%ZZ','[]']){
   assert.equal((await f.ask(raw))[0],400)
 }
 assert.deepEqual(f.calls,[])
 assert.deepEqual(await f.ask(body('session',own)),[200,{ok:true,target:{v:1,kind:'session',sessionId:own}}])
 assert.deepEqual(await f.ask(body('workspace',work)),[200,{ok:true,target:{v:1,kind:'workspace',workspaceId:work}}])
 assert.deepEqual(f.calls,[['stat',own,false],['get',work]])
})

test('Hub golden canonical output decodes in Widgets',()=>{
 for(const {raw,intent} of hubWire)assert.deepEqual(readIntent(raw),intent)
})

test('semantically valid JSON can be reordered, while escaped duplicate names are refused',async()=>{
 const {ask}=host()
 assert.deepEqual(await ask('{ "sessionId":"session-abc", "kind":"session", "v":1 }'),[200,{ok:true,target:{v:1,kind:'session',sessionId:own}}])
 assert.equal((await ask('{"v":1,"kind":"session","sessionId":"wrong","session\\u0049d":"session-abc"}'))[0],400)
})

test('reject declared oversize before body consumption and collapse unavailable metadata to 404',async()=>{
 const f=host();let reads=0
 const mock={method:'POST',url:'http://127.0.0.1'+NAVIGATION_PATH,headers:new Headers({'content-type':'application/json','content-length':'4097'}),signal:new AbortController().signal,text:async()=>{reads++;return body('session',own)}}
 assert.equal((await f.route.fetch(mock)).status,413);assert.equal(reads,0);assert.deepEqual(f.calls,[])
 for(const metadata of [()=>{throw Error('stat failed')},()=>({header:{id:own}}),()=>({header:{id:own,cwd:path.parse(cwd).root}})]){
   f.services.sessionPersistence.stat=metadata
   assert.deepEqual(await f.ask(body('session',own)),[404,{ok:false,code:'unavailable'}])
 }
})

test('foreign, archived, private, missing and migration-required links do not open or disclose metadata',async()=>{
 const {ask}=host()
 for(const [kind,id] of [['session','foreign'],['workspace','other-work']])assert.deepEqual(await ask(body(kind,id)),[409,{ok:false,code:'wrong-owner',returnUrl:hub}])
 for(const id of ['archived','private','bad','migrating','missing']){
   const [status,value]=await ask(body('session',id));assert.notEqual(status,200);assert.equal(value.ok,false);assert.equal(value.target,undefined);assert.doesNotMatch(JSON.stringify(value),/synthetic|bbff-dreaming/)
 }
 assert.equal(parseHubNavigation({returnUrl:'javascript:alert(1)'}),null)
 assert.equal(parseHubNavigation({returnUrl:'http://127.0.0.1:9876/?id=secret'}),null)
 assert.equal(parseHubNavigation({returnUrl:'http://public.example.test/'}),null)
 assert.deepEqual(parseHubNavigation({}),{})
})

const tick=()=>new Promise(resolve=>setImmediate(resolve))
function browser(raw){
 const controller=new AbortController(), location={hash:fragment(raw),href:'http://127.0.0.1:31234/'+fragment(raw),origin:'http://127.0.0.1:31234',pathname:'/',search:'?keep=1'}
 const nodes=[],calls=[],events=new Map(),remount=[],requests=[]
 const element=tag=>({tag,children:[],setAttribute(name,value){this[name]=value},append(...children){this.children.push(...children)},remove(){this.removed=true}})
 let result={ok:true,target:JSON.parse(raw)},deferred,transport,enabled=true,phase='ready'
 const listeners=new Set()
 const win={location,history:{state:null,replaceState(_state,_title,to){calls.push(['replace',to]);location.hash=''}},addEventListener(name,fn){events.set(name,fn)},removeEventListener(name){events.delete(name)}}
 const document={createElement:element,body:{append(node){nodes.push(node)}}}
 const source={getSnapshot:()=>({phase}),subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn)}}
 return {win,nodes,calls,requests,controller,remount,load:()=>loadWidgetsClient({clientPath:process.env.BBFF_TEST_CLIENT,windowInit:win,globals:{document,AbortController,AbortSignal,URL},contextFactory(ctx,services){
   services.workspaces={list:source};services.sessions={list:source}
   services.layout.beginNavigation=()=>controller.signal
   services.uiWorkspace={openSession:id=>calls.push(['session',id]),openWorkspace:async id=>{calls.push(['workspace',id])}}
   remount.push(ctx);return ctx
 },fetchOverride(url,options){if(transport&&url===NAVIGATION_PATH){requests.push(options.body);return transport}},async getResponse(request,url,options){
   if(request.action==='family')return {ok:true,modules:[],hubNavigationEnabled:enabled}
   if(request.action==='locales')return {ok:true,packages:{}}
   if(url===NAVIGATION_PATH){requests.push(options.body);return deferred?await deferred:result}
 }}),setEnabled(value){enabled=value},setTransport(value){transport=value},setPhase(value){phase=value;for(const listener of listeners)listener()},setResult(value){result=value},defer(promise){deferred=promise}}
}

test('browser uses the authenticated route once and native id navigation, keeping other URL components',async()=>{
 for(const [kind,id] of [['session',own],['workspace',work]]){
   const f=browser(body(kind,id)),c=await f.load();await tick()
   assert.deepEqual(f.requests,[body(kind,id)])
   assert.deepEqual(f.calls,[['replace','/?keep=1'],[kind,id]])
   for(const dispose of c.cleanups.reverse())dispose()
   const second=await f.load();await tick();assert.equal(f.requests.length,1,'HMR must not reopen')
   for(const dispose of second.cleanups.reverse())dispose()
 }
})

test('wrong owner shows one safe Hub link and later navigation cannot commit a superseded intent',async()=>{
 const f=browser(body('session','foreign'));f.setResult({ok:false,code:'wrong-owner',returnUrl:hub});const c=await f.load();await tick()
 assert.deepEqual(f.calls,[['replace','/?keep=1']]);assert.equal(f.nodes[0].role,'alert');assert.equal(f.nodes[0].children.find(node=>node.tag==='a').href,hub)
 for(const dispose of c.cleanups.reverse())dispose()
 const late=browser(body('session',own));let resolve;late.defer(new Promise(r=>{resolve=r}));const d=await late.load();await tick();late.controller.abort();resolve({ok:true,target:{v:1,kind:'session',sessionId:own}});await tick()
 assert.deepEqual(late.calls,[['replace','/?keep=1']]);assert.equal(late.nodes.length,0)
 for(const dispose of d.cleanups.reverse())dispose()
})

test('waits for both native indexes, never overrides a newer fragment, and leaves disabled instances alone',async()=>{
 const f=browser(body('workspace',work));f.setPhase('loading');const c=await f.load();await tick();assert.deepEqual(f.requests,[])
 f.setPhase('ready');await tick();assert.deepEqual(f.calls,[['replace','/?keep=1'],['workspace',work]])
 for(const dispose of c.cleanups.reverse())dispose()
 const unrelated=browser(body('session',own));unrelated.win.location.hash='#settings';const d=await unrelated.load();await tick();assert.equal(unrelated.win.location.hash,'#settings');assert.deepEqual(unrelated.requests,[])
 for(const dispose of d.cleanups.reverse())dispose()
 const disabled=browser(body('session',own));disabled.setEnabled(false);const e=await disabled.load();await tick();assert.deepEqual(disabled.requests,[]);assert.equal(disabled.win.location.hash,'');assert.deepEqual(disabled.calls,[['replace','/?keep=1']]);assert.equal(disabled.nodes.length,1);assert.equal(disabled.nodes[0].role,'alert')
 for(const dispose of e.cleanups.reverse())dispose()
})

test('a non-JSON 403 consumes once, shows one notice and never invokes native navigation',async()=>{
 const f=browser(body('session',own));f.setTransport({ok:false,status:403,json:async()=>{throw Error('not JSON')}})
 const c=await f.load();await tick();assert.equal(f.requests.length,1);assert.deepEqual(f.calls,[['replace','/?keep=1']]);assert.equal(f.nodes.length,1);assert.equal(f.nodes[0].role,'alert')
 for(const stop of c.cleanups.reverse())stop()
})

test('malformed escapes stay local, mismatched Host targets never navigate, and disposed requests cannot commit',async()=>{
 const malformed=browser(body('session',own));malformed.win.location.hash='#bbff-open=%ZZ';const m=await malformed.load();await tick();assert.deepEqual(malformed.requests,[]);assert.equal(malformed.nodes[0].role,'alert')
 for(const stop of m.cleanups.reverse())stop()
 const mismatch=browser(body('session',own));mismatch.setResult({ok:true,target:{v:1,kind:'session',sessionId:'unexpected'}});const c=await mismatch.load();await tick();assert.deepEqual(mismatch.calls,[['replace','/?keep=1']]);assert.equal(mismatch.nodes[0].role,'alert')
 for(const stop of c.cleanups.reverse())stop()
 const unsafe=browser(body('session',own));unsafe.setResult({ok:false,code:'wrong-owner',returnUrl:'https://hub.example.test/?rejected=some-id'});const u=await unsafe.load();await tick();assert.equal(unsafe.nodes[0].children.some(node=>node.tag==='a'),false)
 for(const stop of u.cleanups.reverse())stop()
 const disposed=browser(body('session',own));let resolve;disposed.defer(new Promise(r=>{resolve=r}));const d=await disposed.load();await tick();for(const stop of d.cleanups.reverse())stop()
 resolve({ok:true,target:{v:1,kind:'session',sessionId:own}});await tick();assert.deepEqual(disposed.calls,[]);assert.equal(disposed.nodes.length,0)
})
