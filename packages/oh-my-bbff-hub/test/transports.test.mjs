import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {tailscalePlan,registerRelay} from '../lib/remote/transports.mjs';
test('Tailscale preview binds nothing and renders the two exact targets',()=>{
  const plan=tailscalePlan({hostname:'fixture.example.net',webPort:41909,hubPort:41809,hubHttpsPort:8443});
  assert.equal(plan.web.authority,'fixture.example.net');assert.equal(plan.hub.authority,'fixture.example.net:8443');
  assert.deepEqual(plan.web.args,['serve','--bg','--https=443','http://127.0.0.1:41909']);
  assert.deepEqual(plan.hub.args,['serve','--bg','--https=8443','http://127.0.0.1:41809']);
});
test('relay registration cannot assign a different hostname or an aliased origin',async()=>{
  const p={url:'https://relay.invalid',machine:'fixture',instanceToken:'f'.repeat(64)};
  const v={hub:{id:'bbff-'+ 'b'.repeat(32),origin:'https://relay.invalid:22001'},web:{id:'bbff-'+ 'c'.repeat(32),origin:'https://relay.invalid:22002'}};
  const call=async routes=>registerRelay(p,['hub','web'],{fetchImpl:async(url,opts)=>{assert.equal(url.pathname,'/relay/api/hub/routes');assert.equal(opts.redirect,'manual');assert.equal(opts.headers.Authorization,'Bearer '+'f'.repeat(64));return new Response(JSON.stringify({routes}));}});
  assert.equal((await call(v)).web.authority,'relay.invalid:22002');
  await assert.rejects(call({...v,web:{...v.web,origin:'https://foreign.invalid:22002'}}),/Invalid assigned/);
  await assert.rejects(call({...v,web:{...v.web,origin:v.hub.origin}}),/Invalid assigned/);
});
test('bridge opens only the named native session and consumes only its parameter',async()=>{
  const source=await readFile(new URL('../bridge/client.js',import.meta.url),'utf8');
  let bridge, observed=[];const window={location:{href:'https://example.invalid:22001/?bbff_session=session-demo-12&keep=1'},history:{state:{foo:1},replaceState(_state,_title,url){observed.push(url.search);}},__ModuleLoader__:{load(spec){assert.equal(spec.id,'oh-my-bbff-hub-bridge');bridge=spec.factory().default;}}};
  vm.runInNewContext(source,{window,URL});assert.deepEqual(Array.from(bridge.inject),['uiWorkspace']);
  const ctx={uiWorkspace:{openSession(id){observed.push(id);}}};bridge.apply(ctx);assert.deepEqual(observed,['session-demo-12','?keep=1']);
  observed=[];window.location.href+='&bbff_session=ses-alternate';bridge.apply(ctx);assert.deepEqual(observed,[]);
});
