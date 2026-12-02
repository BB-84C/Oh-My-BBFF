import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {get,request} from 'node:http';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {hubPaths} from '../lib/hub-paths.js';
import {openState} from '../lib/state.mjs';
const load=async p=>import(p).catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL(p,import.meta.url).href)return {};throw e;});
const {openAuth}=await load('../lib/auth.mjs'),{makeHttpServer}=await load('../lib/http.mjs');
const root=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
async function fixture(t,{profileSetup,mcp,multi,ready}={}){
  await mkdir(root,{recursive:true});const paths=hubPaths(await mkdtemp(join(root,'unit-http-')));await openState(paths,44988);
  let now=Date.now(),port;const calls=[];
  const ctl={view:()=>({status:'STOPPED',operation:null}),logs:async n=>({lines:[String(n)]}),isBusy:()=>false,action:async n=>calls.push(n)};
  const directToken='A'.repeat(43);
  const paired={cookieValue:()=>null,authenticate:async h=>h==='paired=fixture'?{id:'fixture-device'}:null,renew:()=> 'paired=fixture',revoke:async id=>{calls.push('revoke');return {id};}};
  const srv=makeHttpServer({port:()=>port,ctl,auth:()=>auth,ready,devices:()=>paired,profileSetup,mcp,multi,published:host=>host==='fixture.invalid'?{authority:host,scheme:'https'}:null,openDirect:async()=>({url:`http://127.0.0.1:40929/?token=${directToken}`}),openInstance:async generation=>generation?{location:'http://127.0.0.1:40929/',cookie:'dsh-auth-test=fixture-native-cookie; HttpOnly; Path=/'}:{generation:'fixture'}});
  srv.listen(0,'127.0.0.1');await once(srv,'listening');port=srv.address().port;
  t.after(()=>{srv.closeAllConnections();return new Promise(resolve=>srv.close(resolve));});
  const auth=await openAuth(paths,`127.0.0.1:${port}`,{now:()=>now});
  const origin=`http://127.0.0.1:${port}`;
  const req=(path,options={})=>fetch(origin+path,{redirect:'manual',...options});
  const signin=async()=>{const token=await auth.mint();const r=await req('/?token='+token);return {r,token,cookie:r.headers.get('set-cookie')?.split(';')[0]};};
  return {req,origin,port,auth,signin,calls,directToken,advance:n=>now+=n};
}
test('an initializing Hub reports 503, not a lost browser grant',async t=>{
  let ready=true;
  const f=await fixture(t,{ready:()=>ready}), {cookie}=await f.signin();
  const check=()=>f.req('/api/v1/instances',{headers:{Cookie:cookie,Origin:f.origin}});
  ready=false;
  const starting=await check();assert.equal(starting.status,503);assert.equal((await starting.json()).code,'HUB_STARTING');
  ready=true;
  assert.equal((await check()).status,200);
  assert.equal((await f.req('/api/v1/instances')).status,401,'real auth refusal must remain distinct');
});

test('local MCP has its own auth path and cannot be reached via browser session',async t=>{
  const {createHubMcp,issueAdminGrant,authenticateAdminGrant}=await import('../lib/mcp/index.mjs');
  const {token,grant}=issueAdminGrant();let port, calls=0;
  const mcp=createHubMcp({port:()=>port,authenticate:t=>authenticateAdminGrant(grant,t),operations:{status(_,ctx){assert.equal(ctx.principal.id,grant.id);calls++;return {ready:true};}}});
  const f=await fixture(t,{mcp});port=f.port;const {cookie}=await f.signin();
  const post=(path,headers)=>f.req(path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'status'}})});
  const bearer={Authorization:`Bearer ${token}`};
  assert.equal((await post('/mcp',{Cookie:cookie})).status,403);
  assert.equal((await post('/mcp',{...bearer,Forwarded:'for=192.0.2.1'})).status,403);
  assert.equal((await post('/mcp',{...bearer,Origin:f.origin})).status,403);
  assert.equal((await post('/mcp?extra=1',bearer)).status,403);
  assert.equal((await post('/mcp',{})).status,401);
  const ok=await post('/mcp',bearer);assert.equal(ok.status,200);assert.deepEqual((await ok.json()).result.structuredContent,{ready:true});assert.equal(calls,1);
});
test('one-time bootstrap issues strict signed cookie; replay and expiry denied',async t=>{
  const f=await fixture(t);const {r,token,cookie}=await f.signin();assert.equal(r.status,303);assert.equal(r.headers.get('location'),'./');
  for(const flag of ['HttpOnly','SameSite=Strict','Path=/'])assert.ok(r.headers.get('set-cookie').includes(flag));
  assert.equal((await f.req('/?token='+token)).status,401);
  assert.equal((await f.req('/api/v1/instances')).status,401);
  assert.equal((await f.req('/api/v1/instances',{headers:{Cookie:cookie+'x'}})).status,401);
  assert.equal((await f.req('/api/v1/instances',{headers:{Cookie:cookie}})).status,200);
  const future=await f.auth.mint();f.advance(60001);assert.equal((await f.req('/?token='+future)).status,401);
});
test('local Continue renews its browser cookie without server expiry',async t=>{
  const f=await fixture(t), path='/api/v1/local-session', sign=headers=>f.req(path,{method:'POST',headers});
  assert.equal((await sign({Origin:f.origin})).status,403);
  assert.equal((await sign({Origin:f.origin,'Sec-Fetch-Site':'same-site'})).status,403);
  assert.equal((await sign({Origin:f.origin,'Sec-Fetch-Site':'same-origin',Forwarded:'for=203.0.113.1'})).status,403);
  const r=await sign({Origin:f.origin,'Sec-Fetch-Site':'same-origin'});assert.equal(r.status,204);
  const raw=r.headers.get('set-cookie');assert.equal(Number(raw.match(/Max-Age=(\d+)/)?.[1]),34560000);assert.match(raw,/HttpOnly; SameSite=Strict/);
  const headers={Cookie:raw.split(';')[0]};f.advance(450*86400_000);
  const renewed=await f.req('/api/v1/instances',{headers});assert.equal(renewed.status,200);assert.equal(renewed.headers.get('set-cookie')?.split(';')[0],headers.Cookie);
});
test('forwarded requests cannot impersonate a local owner or consume the setup token',async t=>{
  const f=await fixture(t), token=await f.auth.mint();const headers={Origin:f.origin,'Sec-Fetch-Site':'same-origin','X-Forwarded-Host':'remote.invalid'};
  assert.equal((await f.req('/api/v1/local-session',{method:'POST',headers})).status,403);
  assert.equal((await f.req('/?token='+token,{headers})).status,403);
  assert.equal((await f.req('/?token='+token)).status,303);
});
test('two simultaneous redemptions win exactly once; CSP and no referrer',async t=>{
  const f=await fixture(t),token=await f.auth.mint();
  const result=await Promise.all([f.req('/?token='+token),f.req('/?token='+token)]);assert.deepEqual(result.map(r=>r.status).sort(),[303,401]);
  const r=await f.req('/');assert.match(r.headers.get('content-security-policy'),/frame-ancestors 'none'/);assert.equal(r.headers.get('referrer-policy'),'no-referrer');assert.equal(r.headers.get('cache-control'),'no-store');
});
test('Host/Origin, unknown profile, action schema and log limits are enforced',async t=>{
  const f=await fixture(t),{cookie}=await f.signin();
  const a='/api/v1/instances/web/actions';const post=(path,origin,body)=>f.req(path,{method:'POST',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body});
  assert.equal(await new Promise((resolve,reject)=>get(f.origin,{headers:{Host:'wrong.invalid'}},res=>{res.resume();resolve(res.statusCode);}).on('error',reject)),403);
  assert.equal((await post(a,'http://wrong.invalid','{"action":"start"}')).status,403);
  assert.equal((await post('/api/v1/instances/mobile/actions',f.origin,'{"action":"start"}')).status,404);
  assert.equal((await post(a,f.origin,'{"action":"start","port":3079}')).status,400);
  assert.equal((await post(a,f.origin,'{"action":"start"}')).status,202);
  assert.deepEqual(f.calls,['start']);
  assert.equal((await f.req('/api/v1/instances/web/logs?lines=10000',{headers:{Cookie:cookie}})).status,400);
});
test('direct-open reveals only to the signed local browser, never status, service or paired callers',async t=>{
  const f=await fixture(t),{cookie}=await f.signin(), path='/api/v1/instances/web/open-direct';
  const post=(Cookie,more={})=>f.req(path,{method:'POST',headers:{Cookie,Origin:f.origin,...more}});
  const reply=await post(cookie);assert.equal(reply.status,200);
  assert.equal(reply.headers.get('cache-control'),'no-store');assert.equal(reply.headers.get('referrer-policy'),'no-referrer');
  const url=new URL((await reply.json()).url);assert.equal(url.origin,'http://127.0.0.1:40929');assert.equal(url.searchParams.get('token'),f.directToken);
  for(const r of [await post(f.auth.serviceCookie()),await post(cookie,{Origin:'https://fixture.invalid'}),await post('paired=fixture')]){
    assert.ok([401,403].includes(r.status));assert.ok(!(await r.text()).includes(f.directToken));
  }
  const remote=await new Promise((resolve,reject)=>{
    const r=request({host:'127.0.0.1',port:f.port,path,method:'POST',headers:{Host:'fixture.invalid',Origin:'https://fixture.invalid',Cookie:'paired=fixture'}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}));
    });r.on('error',reject);r.end();
  });assert.deepEqual(remote,{status:403,text:'{"code":"LOCAL_ONLY"}'});
  for(const path of ['/api/v1/instances','/api/v1/instances/web/logs'])assert.ok(!(await (await f.req(path,{headers:{Cookie:cookie}})).text()).includes(f.directToken));
  assert.equal((await f.req(path,{headers:{Cookie:cookie}})).status,404);
});

test('instance Open ticket is cookie-bound, single-use and does not return the native token in JSON',async t=>{
  const f=await fixture(t),{cookie}=await f.signin();
  const denied=await f.req('/api/v1/instances/web/open',{method:'POST',headers:{Origin:'http://foreign.invalid',Cookie:cookie}});assert.equal(denied.status,403);
  const r=await f.req('/api/v1/instances/web/open',{method:'POST',headers:{Origin:f.origin,Cookie:cookie}});assert.equal(r.status,201);
  const json=await r.text();assert.ok(!json.includes('fixture-native-token'));
  const {url}=JSON.parse(json);assert.match(url,/^\/api\/v1\/launch\/[\w-]+$/);
  const other=await f.signin();assert.equal((await f.req(url,{headers:{Cookie:other.cookie}})).status,401);
  const first=await f.req(url,{headers:{Cookie:cookie+'; harmless-other-app=updated'}});assert.equal(first.status,303);assert.match(first.headers.get('location'),/^http:\/\/127\.0\.0\.1:40929/);
  assert.equal((await f.req(url,{headers:{Cookie:cookie}})).status,401);
});


test('topology commit fences starts but keeps Stop and device revoke available',async t=>{
  let committing=true;
  const f=await fixture(t,{profileSetup:()=>({isTopologyCommit:()=>committing,call:async()=>null})}), {cookie}=await f.signin();
  const requestAction=action=>f.req('/api/v1/instances/web/actions',{method:'POST',headers:{Origin:f.origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({action})});
  assert.equal((await requestAction('start')).status,409);
  assert.equal((await requestAction('stop')).status,200);
  const r=await f.req('/api/v1/devices/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/revoke',{method:'POST',headers:{Origin:f.origin,Cookie:cookie}});
  assert.equal(r.status,200);assert.deepEqual(f.calls,['revoke']);
  committing=false;assert.equal((await requestAction('start')).status,202);
});


test('typed Open tickets recheck the exact owner and generation before issuing a fragment redirect',async t=>{
  let target='verified-work', generation='fixture-generation', opened=0;
  const f=await fixture(t,{multi:()=>({call:async()=>null,
    async resolveIntent(viewer,intent){assert.equal(viewer.local,true);return {profile:target,generation,intent};},
    async open(viewer,profile,gen){assert.equal(profile,target);assert.equal(gen,generation);opened++;return {location:'http://127.0.0.1:43991/'};}
  })});
  const {cookie}=await f.signin(), sibling=(await f.signin()).cookie;
  const intent={v:1,kind:'workspace',workspaceId:'fixture-id'};
  const mint=async()=>{
    const result=await f.req('/api/v1/open-intent',{method:'POST',headers:{Origin:f.origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify(intent)});
    assert.equal(result.status,201);const {url}=await result.json();assert.match(url,/^\/api\/v1\/launch\/[a-f0-9-]{36}$/);return url;
  };
  const redeem=(url,Cookie=cookie)=>f.req(url,{headers:{Cookie}});
  let ticket=await mint();assert.equal((await redeem(ticket,sibling)).status,401);assert.equal(opened,0);
  generation='replacement';assert.equal((await redeem(ticket)).status,409);assert.equal(opened,0);
  ticket=await mint();const result=await redeem(ticket);
  assert.equal(result.status,303);const location=new URL(result.headers.get('location'));
  assert.equal(location.origin,'http://127.0.0.1:43991');assert.equal(location.search,'');assert.equal(decodeURIComponent(location.hash),`#bbff-open=${JSON.stringify(intent)}`);
  assert.equal((await redeem(ticket)).status,401);assert.equal(opened,1);
});
