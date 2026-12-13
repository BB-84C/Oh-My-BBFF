import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hubPaths} from '../lib/hub-paths.js';
import {openState} from '../lib/state.mjs';
import {serveHub} from '../lib/hub.mjs';
import {createServer} from 'node:net';
import {request} from 'node:http';
import {once} from 'node:events';
const {openDevices}=await import('../lib/remote/devices.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});
const root=testScratch('remote');
async function setup(){await mkdir(root,{recursive:true});const p=hubPaths(await mkdtemp(join(root,'devices-')));await openState(p,41817);let now=Date.now();return{p,now:()=>now,advance:n=>now+=n};}
test('codes redeem exactly once across concurrent callers; browser sessions survive Hub restart',async()=>{
  const f=await setup(), a=await openDevices(f.p,{now:f.now});const code=await a.issue({name:'Phone',access:'web'});
  assert.match(code.code,/^\d{6}$/);const r=await Promise.all([a.pair(code.code),a.pair(code.code)]);assert.equal(r.filter(Boolean).length,1);
  const grant=r.find(Boolean), cookie=a.cookie(grant.sid,true);assert.match(cookie,/HttpOnly/);assert.match(cookie,/Secure/);assert.match(cookie,/Max-Age=34560000/);assert.doesNotMatch(cookie,/Domain=/);
  const b=await openDevices(f.p,{now:f.now});assert.equal((await b.authenticate(cookie)).name,'Phone');
  const raw=await readFile(f.p.deviceState,'utf8');assert.ok(!raw.includes(grant.sid));assert.ok(!raw.includes(code.code));
  const [saved]=(await b.list()).devices;
  assert.deepEqual(Object.keys(saved).sort(),['access','createdAt','id','lastSeenAt','name','revokedAt']);
  assert.equal(saved.createdAt,f.now());f.advance(450*86400_000);assert.equal((await b.authenticate(cookie)).id,saved.id);
  const [seen]=(await b.list()).devices;assert.equal(seen.createdAt,saved.createdAt);assert.equal(seen.lastSeenAt,f.now());
});
test('internal local gate grant is also long-lived',async()=>{
  const f=await setup(), store=await openDevices(f.p,{now:f.now}), cookie=store.cookie(await store.localGrant(),false,true);
  f.advance(450*86400_000);assert.equal((await store.authenticate(cookie))?.id,'local-owner');
  assert.equal(Number(cookie.match(/Max-Age=(\d+)/)?.[1]),34560000);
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
  const info=await (await api('remote')).json();const pub=info.connections.ports.instances[0].port;
  assert.ok(pub>=3081&&pub<=3112&&pub!==port);assert.deepEqual(info.connections.public,[]);
  assert.equal((await fetch(origin+'/api/v1/devices')).status,401);
  const issue=await api('devices/pairings',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({name:'Test'})});assert.equal(issue.status,404);
  const {devices:[grant],pending}=await (await api('devices')).json();assert.deepEqual(pending,[]);
  assert.equal(grant.kind,'local-sign-in');assert.equal(grant.current,true);assert.equal(grant.revokedAt,null);
  assert.ok(!JSON.stringify(grant).includes(owner));
  const redeemed=await fetch(await hub.launchUrl(),{redirect:'manual',headers:{Cookie:owner}});assert.equal(redeemed.status,303);
  assert.equal(redeemed.headers.get('set-cookie').split(';',1)[0],owner,'setup link reuses the registered local sign-in');
  assert.equal((await (await api('devices')).json()).devices.length,1);
  await hub.close();
  const intruder=createServer();intruder.listen(pub,'127.0.0.1');await once(intruder,'listening');
  try{await assert.rejects(serveHub(config),{code:'EADDRINUSE'});}finally{await new Promise(r=>intruder.close(r));}
  hub=await serveHub(config);
  assert.equal((await (await api('remote')).json()).connections.ports.instances[0].port,pub);
  assert.equal((await (await api('devices')).json()).devices[0].id,grant.id);
  const revoke=await api(`devices/${grant.id}/revoke`,{method:'POST',headers:{Origin:origin}});
  assert.equal(revoke.status,200);assert.equal(revoke.headers.get('set-cookie'),null);
  assert.equal((await api('remote')).status,401,'revoked signed cookie must not recreate a grant');
});
function httpCall(port,host,path,{method='GET',body,headers={}}={}){
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,method,headers:{Host:host,...headers}},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
    });req.on('error',reject);req.end(body);
  });
}
test('owner issues a code to the configured Hub; paired phone has lifecycle access but no device administration',async t=>{
  await mkdir(root,{recursive:true});const home=await mkdtemp(join(root,'pairing-http-'));
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  const host='pairing-fixture.invalid', remoteHost=host+':8443', authority=`127.0.0.1:${port}`, origin=`http://${authority}`;
  const hub=await serveHub({home,port,adapter:{supported:false},publicPort:'auto',connections:{listen:'local',public:[{role:'hub',origin:`https://${remoteHost}`},{role:'instance',profile:'web',origin:`https://${host}`}]}});t.after(()=>hub.close());
  const owner=(await fetch(await hub.launchUrl(),{redirect:'manual'})).headers.get('set-cookie').split(';')[0];
  const ownerCall=(path,opts={})=>httpCall(port,authority,path,{...opts,headers:{Origin:origin,Cookie:owner,...opts.headers}});
  const gatePort=JSON.parse((await ownerCall('/api/v1/remote')).text).connections.ports.instances[0].port;
  const gateHost=`127.0.0.1:${gatePort}`;
  const localLocked=await httpCall(gatePort,gateHost,'/',{headers:{Accept:'text/html'}});assert.equal(localLocked.status,401);assert.ok(localLocked.text.includes(`href="${origin}/"`)&&!localLocked.text.includes(remoteHost));
  const forwarded=await httpCall(gatePort,gateHost,'/',{headers:{Accept:'text/html','X-Forwarded-Host':host}});assert.equal(forwarded.status,403);
  const locked=await httpCall(gatePort,host,'/',{headers:{Accept:'text/html'}});
  assert.equal(locked.status,401);assert.match(locked.headers['content-type'],/^text\/html/);assert.ok(locked.text.includes(`href="https://${remoteHost}/_bbff/pair"`));
  const api=await httpCall(gatePort,host,'/api/session/list',{headers:{Accept:'application/json'}});
  assert.equal(api.status,401);assert.match(api.headers['content-type'],/^text\/plain/);
  assert.deepEqual(JSON.parse((await ownerCall('/api/v1/instances')).text).viewer,{local:true,can:{open:true,lifecycle:true,devices:true,remote:true}});
  const issue=await ownerCall('/api/v1/devices/pairings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Fixture phone'})});
  assert.equal(issue.status,404);
  const issued=await (await openDevices(hub.paths)).issue({name:'Fixture phone',access:'operator'});
  assert.equal(JSON.parse((await ownerCall('/api/v1/remote')).text).pairingUrl,`https://${remoteHost}/_bbff/pair`);
  const redeem=()=>httpCall(port,remoteHost,'/_bbff/pair',{method:'POST',headers:{Origin:`https://${remoteHost}`,'Content-Type':'application/x-www-form-urlencoded'},body:`code=${issued.code}`});
  const granted=await redeem();assert.equal(granted.status,303);assert.match(granted.headers['set-cookie'][0],/; Secure/);assert.equal((await redeem()).status,401);
  const Cookie=granted.headers['set-cookie'][0].split(';')[0];
  const remote=(path,method='GET',cookie=Cookie)=>httpCall(port,remoteHost,path,{method,headers:{Origin:`https://${remoteHost}`,Cookie:cookie}});
  const known=await remote('/api/v1/instances');assert.match(known.headers['set-cookie'][0],/Max-Age=34560000/);
  assert.deepEqual(JSON.parse(known.text).viewer,{local:false,can:{open:true,lifecycle:true,devices:false,remote:false}});
  assert.equal((await remote('/api/v1/local-session','POST')).status,403);
  assert.equal((await remote('/api/v1/remote/tailscale','POST')).status,404);
  assert.equal((await httpCall(gatePort,host,'/api/session/list',{headers:{Cookie}})).status,503);
  const phoneAction=await httpCall(port,remoteHost,'/api/v1/instances/web/actions',{method:'POST',headers:{Origin:`https://${remoteHost}`,Cookie,'Content-Type':'application/json'},body:'{"action":"stop"}'});
  assert.equal(phoneAction.status,200);assert.equal(JSON.parse(phoneAction.text).status,'STOPPED');
  const {devices,pending}=JSON.parse((await ownerCall('/api/v1/devices')).text);assert.equal(pending.length,0);
  const phone=devices.find(d=>d.name==='Fixture phone');assert.ok(phone);assert.equal(phone.createdAt,phone.lastSeenAt);
  assert.equal(devices.filter(d=>d.kind==='local-sign-in'&&d.current).length,1);
  for(const [path,method] of [['/api/v1/devices','GET'],['/api/v1/devices/pairings','POST'],[`/api/v1/devices/${phone.id}/revoke`,'POST'],['/api/v1/hub/shutdown','POST']])assert.equal((await remote(path,method)).status,403);
  assert.equal((await remote('/api/v1/devices/pairings','POST',owner)).status,401);
  const revoke=await ownerCall(`/api/v1/devices/${phone.id}/revoke`,{method:'POST'});assert.equal(revoke.status,200);assert.ok(JSON.parse(revoke.text).device.revokedAt);
  assert.equal((await remote('/api/v1/instances')).status,401);
  assert.equal((await httpCall(gatePort,host,'/api/session/list',{headers:{Cookie}})).status,401);
});


test('remote document resume makes one same-site retry and never strands a paired device',async t=>{
  await mkdir(root,{recursive:true});const home=await mkdtemp(join(root,'resume-http-'));
  const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  const host='resume-fixture.invalid', origin=`https://${host}`;
  const hub=await serveHub({home,port,publicPort:'auto',adapter:{supported:false},connections:{listen:'local',public:[{role:'hub',origin}]}});t.after(()=>hub.close());
  const devices=await openDevices(hub.paths);
  const pair=async name=>devices.pair((await devices.issue({name,access:'operator'})).code);
  const grant=await pair('Phone'), fresh=await pair('Phone');assert.notEqual(fresh.device.id,grant.device.id);
  const cookie=devices.cookie(grant.sid,true).split(';')[0];assert.equal((await devices.authenticate(cookie)).id,grant.device.id,'same label does not replace grants');
  const nav={'Sec-Fetch-Mode':'navigate','Sec-Fetch-Site':'cross-site',Accept:'text/html'}, headers=(more={})=>({...nav,...more});
  const call=(path,more={},method='GET')=>httpCall(port,host,path,{method,headers:headers(more)});
  const pairPath='/_bbff/pair', resume='/_bbff/resume.mjs';
  const cross=await call('/?bbff_session=session-demo&keep=x%26y');
  assert.equal(cross.status,200,'cookie-less cross-site top-level navigation gets a same-origin document');
  assert.match(cross.headers['cache-control'],/no-store/);
  assert.match(cross.text,/href="\/\?bbff_session=session-demo&amp;keep=x%26y&amp;_bbff_resume=1"/);
  assert.match(cross.text,new RegExp(resume.replaceAll('.','\\.')));
  assert.doesNotMatch(cross.text,/name="code"|<script>(?!<\/script>)/);
  assert.equal((await call(resume)).status,200);
  const recovered=await call('/?bbff_session=session-demo&keep=x%26y&_bbff_resume=1',{Cookie:cookie,'Sec-Fetch-Site':'same-origin'});
  assert.equal(recovered.status,303);assert.equal(recovered.headers.location,'/?bbff_session=session-demo&keep=x%26y');
  const direct=await call(`${pairPath}?bbff_session=session-safe&return=https://evil.invalid/`,{Cookie:cookie});
  assert.equal(direct.status,303);assert.equal(direct.headers.location,'/?bbff_session=session-safe');
  assert.doesNotMatch(direct.text,/name="code"/);
  const retry=await call('/?_bbff_resume=1');assert.equal(retry.status,303);assert.match(retry.headers.location,/^\/_bbff\/pair\?_bbff_resume=1$/);
  const unpaired=await call(retry.headers.location);assert.equal(unpaired.status,200);assert.match(unpaired.text,/name="code"/);assert.doesNotMatch(unpaired.text,/id="resume"/);assert.match(unpaired.text,/src="\/_bbff\/resume\.mjs"/);
  assert.equal((await call('/?token=secret')).status,403);
  for(const mode of ['cors','same-origin','websocket','no-cors'])assert.doesNotMatch((await call('/',{'Sec-Fetch-Mode':mode})).text,/resume\.mjs/);
  assert.equal((await call('/api/v1/instances')).status,401);
  const wrong=await call(pairPath,{Cookie:cookie,Origin:'https://another.test'},'POST');assert.equal(wrong.status,403);
  // Remote document navigation may renew a cookie but never mutates topology
  // or the grant, consumes a code, issues an Open ticket, or exposes the
  // local-only setup-token exchange, regardless of route query parameters.
  const pairCode=(await devices.issue({name:'Query must not redeem',access:'web'})).code;
  const savedState=await readFile(hub.paths.state), savedGrants=await readFile(hub.paths.deviceState);
  const query=`?action=start&confirm=true&profile=web&device=${grant.device.id}&revoke=true&open=true&code=${pairCode}&pair=true&return=https://evil.invalid/`;
  assert.equal((await call('/'+query,{Cookie:cookie})).status,200);
  const safe=await call(pairPath+query,{Cookie:cookie});assert.equal(safe.status,303);assert.equal(safe.headers.location,'/');
  assert.equal((await call('/?token=no-consume&action=start',{Cookie:cookie})).status,403);
  assert.deepEqual(await readFile(hub.paths.state),savedState);
  assert.deepEqual(await readFile(hub.paths.deviceState),savedGrants);
  assert.equal((await httpCall(port,host,'/',{headers:{'Sec-Fetch-Mode':'navigate',Accept:'text/html'}})).status,303);

  const bad=await call('/\\evil.invalid/');assert.equal(bad.status,400);
  await devices.revoke(grant.device.id);
  const revoked=await call(pairPath,{Cookie:cookie});assert.equal(revoked.status,200);assert.match(revoked.text,/name="code"/);
  const audit=join(hub.paths.logs,'pairing-diagnostics.jsonl');
  let log=[];const until=Date.now()+2000;
  while(Date.now()<until){log=(await readFile(audit,'utf8')).trim().split('\n').map(JSON.parse);if(log.some(x=>x.cookie==='invalid'&&x.outcome==='unpaired'))break;await new Promise(r=>setTimeout(r,20));}
  assert(log.some(x=>x.outcome==='bounce-recovered'&&x.cookie==='valid'&&x.retry));
  assert(log.some(x=>x.outcome==='unpaired'&&x.cookie==='missing'&&x.retry));
  assert(log.some(x=>x.outcome==='unpaired'&&x.cookie==='invalid'&&!x.retry));
  const {pairingDiagnostics}=await import('../lib/pair-resume.mjs');
  const capDir=await mkdtemp(join(root,'resume-rate-'));let now=60_000;
  const record=pairingDiagnostics({logs:capDir},{now:()=>now});
  await Promise.all(Array.from({length:50},()=>record({outcome:'unpaired'})));
  now+=60_000;await record({outcome:'bounce-recovered'});
  const capped=(await readFile(join(capDir,'pairing-diagnostics.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(capped.length,31);assert.equal(capped.at(-1).outcome,'bounce-recovered');
  assert(!JSON.stringify(log).includes(grant.sid));assert(!JSON.stringify(log).includes('session-demo'));
});
