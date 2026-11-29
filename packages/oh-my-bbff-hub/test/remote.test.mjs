import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {openState} from '../lib/state.mjs';
import {serveHub} from '../lib/hub.mjs';
import {createServer} from 'node:net';
import {once} from 'node:events';
const {openDevices}=await import('../lib/remote/devices.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});
const root=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p2-e2e/',import.meta.url));
async function setup(){await mkdir(root,{recursive:true});const p=hubPaths(await mkdtemp(join(root,'devices-')));await openState(p,41817);let now=Date.now();return{p,now:()=>now,advance:n=>now+=n};}
test('codes redeem exactly once across concurrent callers; browser sessions survive Hub restart',async()=>{
  const f=await setup(), a=await openDevices(f.p,{now:f.now});const code=await a.issue({name:'Phone',access:'web'});
  assert.match(code.code,/^\d{6}$/);const r=await Promise.all([a.pair(code.code),a.pair(code.code)]);assert.equal(r.filter(Boolean).length,1);
  const grant=r.find(Boolean), cookie=a.cookie(grant.sid,true);assert.match(cookie,/HttpOnly/);assert.match(cookie,/Secure/);assert.doesNotMatch(cookie,/Domain=/);
  const b=await openDevices(f.p,{now:f.now});assert.equal((await b.authenticate(cookie)).name,'Phone');
  const raw=await readFile(f.p.deviceState,'utf8');assert.ok(!raw.includes(grant.sid));assert.ok(!raw.includes(code.code));
  assert.deepEqual(Object.keys((await b.list()).devices[0]).sort(),['access','id','lastSeenAt','name','revokedAt']);
});
test('expiry, pending cancellation and revoke durably close the device grant',async()=>{
  const f=await setup(), a=await openDevices(f.p,{now:f.now});let blocked=[];a.onRevoke(id=>blocked.push(id));
  const old=await a.issue({name:'Old',access:'web'});f.advance(300001);assert.equal(await a.pair(old.code),null);
  const cancel=await a.issue({name:'Cancel',access:'web'});assert.equal(await a.cancel(cancel.id),true);assert.equal(await a.pair(cancel.code),null);
  const ok=await a.issue({name:'Operator',access:'operator'});const grant=await a.pair(ok.code);assert.equal(grant.device.access,'operator');assert.ok(await a.revoke(grant.device.id));
  assert.deepEqual(blocked,[grant.device.id]);assert.equal(await a.authenticate(a.cookie(grant.sid)),null);
  assert.equal(await (await openDevices(f.p,{now:f.now})).authenticate(a.cookie(grant.sid)),null);
});
test('Hub port is persisted, admin-only APIs redact pairing, and a stolen port stops reopening',async t=>{
  await mkdir(root,{recursive:true}); const home=await mkdtemp(join(root,'control-'));
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  const config={home,port,adapter:{supported:false}}, origin=`http://127.0.0.1:${port}`;
  let hub=await serveHub({...config,publicPort:'auto'});t.after(()=>hub.close());
  const owner=(await fetch(await hub.launchUrl(),{redirect:'manual'})).headers.get('set-cookie').split(';')[0];
  const api=(p,opts={})=>fetch(origin+'/api/v1/'+p,{...opts,headers:{Cookie:owner,...opts.headers}});
  const info=await (await api('remote')).json();const pub=info.web.publicPort;
  assert.ok(![port,3079,3080,3081].includes(pub));assert.equal(info.modeStates.relay,'disabled');
  assert.equal((await fetch(origin+'/api/v1/devices')).status,401);
  const issue=await api('devices/pairings',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({name:'Test',access:'web'})});assert.equal(issue.status,201);
  const {id,code,destinations}=await issue.json();assert.deepEqual(destinations,[`${info.web.publicUrl}/_bbff/pair`]);
  const listed=await (await api('devices')).json();assert.equal(listed.pending[0].id,id);assert.equal(listed.pending[0].code,undefined);assert.ok(!JSON.stringify(listed).includes('codeHash'));
  assert.equal((await api(`devices/pairings/${id}`,{method:'DELETE'})).status,403);
  assert.equal((await api(`devices/pairings/${id}`,{method:'DELETE',headers:{Origin:origin}})).status,204);
  const pair=await fetch(destinations[0],{method:'POST',redirect:'manual',headers:{Origin:info.web.publicUrl,'Content-Type':'application/x-www-form-urlencoded'},body:'code='+code});assert.equal(pair.status,401);
  await hub.close();
  const intruder=createServer();intruder.listen(pub,'127.0.0.1');await once(intruder,'listening');
  try{await assert.rejects(serveHub(config),{code:'EADDRINUSE'});}finally{await new Promise(r=>intruder.close(r));}
  hub=await serveHub(config);
  assert.equal((await (await api('remote')).json()).web.publicPort,pub);
});
