import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {createServer,Agent,request} from 'node:http';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {writeFileAtomic} from '../lib/atomic.mjs';
import {mkdir,mkdtemp,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {openDevices} from '../lib/remote/devices.mjs';
import {doorRoutesPath} from '../lib/door-routes.mjs';
import {openInstanceDoor as openDoorV2} from '../lib/door-runtime-v2.mjs';
const mod=await import('../lib/door-runtime.mjs').catch(e=>{
  if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/door-runtime.mjs',import.meta.url).href)return {openInstanceDoor:async()=>null};throw e;
});
const base=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;}
async function free(){const s=createServer(), p=await listen(s);await new Promise(done=>s.close(done));return p;}
const hit=(port,path,headers,agent)=>new Promise((yes,no)=>{const r=request({hostname:'127.0.0.1',port,path,headers,agent},res=>{res.resume();res.on('end',()=>yes({status:res.statusCode,headers:res.headers,socket:res.socket??r.socket}));});r.on('error',no);r.end();});

test('independent door binds stopped and live routes, re-exchanges native credentials, and drops only an explicitly revoked device',{timeout:10_000},async t=>{
  await mkdir(base,{recursive:true});const paths=hubPaths(await mkdtemp(join(base,'proxy-')));
  for(const d of [paths.auth,paths.logs,paths.run])await mkdir(d,{recursive:true});
  const writer=await openDevices(paths), enable=async name=>writer.pair((await writer.issue({name,access:'web'})).code);
  const a=await enable('fixture A'),b=await enable('fixture B');
  const key=randomBytes(32), token=randomBytes(32).toString('base64url');let appHits=0;
  const backend=createServer((req,res)=>{
    const authority=req.headers.host, name='dsh-auth-'+createHash('sha256').update(authority).digest('base64url');
    if(req.url==='/?token='+token){const issuedAt=Date.now(), body=Buffer.from(JSON.stringify({version:1,authority,issuedAt,expiresAt:issuedAt+30_000})).toString('base64url');
      res.writeHead(303,{Location:'./','Set-Cookie':`${name}=v1.${body}.${createHmac('sha256',key).update(body).digest('base64url')}; Path=/; HttpOnly`}).end();return;}
    if(!String(req.headers.cookie).includes(name+'=')){res.writeHead(401).end();return;}
    appHits++;res.writeHead(200).end('real fixture app');
  });
  const backendPort=await listen(backend);t.after(()=>new Promise(done=>backend.close(done)));
  const publicBind=await free(), hubPort=await free(), stopped=await free(), generation=randomUUID(), logPath=paths.generation(generation).log, filetime='134405989396434421';
  await writeFile(logPath,`dsh web: http://127.0.0.1:${backendPort}/?token=${token}\n`);
  await writeFile(join(paths.home,'.credentials.yaml'),JSON.stringify({version:1,records:{'client-connection/browser-session':{kind:'grant',payload:{version:1,secret:key.toString('base64url')}}}}));
  const entryUrl=`http://127.0.0.1:${hubPort}/`, slot={profile:'web',publicBind,entryUrl,authorities:['fixture.invalid:8443'],pid:77,filetime,logPath,generation,backendPort};
  await writeFile(doorRoutesPath(paths),JSON.stringify({schema:1,revision:1,hubPort,remoteEntry:'https://fixture.invalid/',routes:[slot,{...slot,profile:'idle',publicBind:stopped,authorities:[],pid:null,filetime:null,logPath:null,generation:null,backendPort:null}]}));
  const handles={open(pid,proof){assert.equal(pid,77);assert.equal(proof.filetime,filetime);assert.equal(proof.signal,undefined);return {active:()=>true,close(){}};}};
  const door=await mod.openInstanceDoor({paths,handles});assert.ok(door,'door independent proxy exists');t.after(()=>door.close());
  const authority='fixture.invalid:8443', headers={Host:authority,Accept:'text/html'};
  assert.equal((await hit(publicBind,'/',headers)).headers.location,'https://fixture.invalid/_bbff/pair?returnProfile=web');
  assert.equal((await hit(stopped,'/',{Cookie:writer.cookie(b.sid).split(';',1)[0]})).status,503);
  for(const client of [a,b]){
    const device=writer.cookie(client.sid).split(';',1)[0], ticket=await hit(publicBind,'/',{...headers,Cookie:device});assert.equal(ticket.status,303);
    const mint=await hit(publicBind,ticket.headers.location,{...headers,Cookie:device});assert.equal(mint.status,303);
    client.cookie=device+'; '+mint.headers['set-cookie'].find(v=>v.startsWith('dsh-auth-')).split(';',1)[0];
  }
  const h=(client,path='/',agent)=>hit(publicBind,path,{...headers,Cookie:client.cookie},agent), keep=new Agent({keepAlive:true});t.after(()=>keep.destroy());
  const old=await h(a,'/',keep), second=await h(b);assert.equal(old.status,200);assert.equal(second.status,200);assert.ok(appHits>=2);
  const backup=paths.deviceState+'.fixture';await rename(paths.deviceState,backup);await door.refreshDevices();assert.equal(old.socket.destroyed,false);
  await rename(backup,paths.deviceState);const gone=once(old.socket,'close',{signal:AbortSignal.timeout(2500)});await writer.revoke(a.device.id);await door.refreshDevices();await gone;
  assert.equal((await h(a,'/api/fixture')).status,401);assert.equal((await h(b)).status,200);
  const localSid='l.'+randomBytes(32).toString('base64url'), local=await writer.localSignIn(localSid,{issue:true});
  const siblingSid='l.'+randomBytes(32).toString('base64url'), sibling=await writer.localSignIn(siblingSid,{issue:true});
  const list=(await writer.list(local.id)).devices;
  assert.equal(list.find(d=>d.id===local.id).current,true);assert.equal(list.find(d=>d.id===sibling.id).kind,'local-sign-in');
  assert.ok(!JSON.stringify(list).includes(localSid));
  await door.refreshDevices();
  const localCookie=writer.cookie(localSid).split(';',1)[0];
  assert.equal((await hit(publicBind,'/api/fixture',{...headers,Cookie:localCookie})).status,401,'local grant never authorizes the remote authority');
  const direct={Accept:'text/html',Cookie:localCookie};
  const ticket=await hit(publicBind,'/',direct), mint=await hit(publicBind,ticket.headers.location,direct);assert.equal(mint.status,303);
  const native=mint.headers['set-cookie'].find(v=>v.startsWith('dsh-auth-')).split(';',1)[0];
  const live=await hit(publicBind,'/',{...direct,Cookie:localCookie+'; '+native},keep);assert.equal(live.status,200);
  const disconnected=once(live.socket,'close',{signal:AbortSignal.timeout(2500)});
  await writer.revoke(local.id);await door.refreshDevices();await disconnected;
  assert.equal(await writer.localSignIn(localSid),null,'revoked signed grant must not recreate a local device');
  assert.equal((await hit(publicBind,'/api/fixture',direct)).status,401);
  assert.equal((await writer.localSignIn(siblingSid)).id,sibling.id);assert.equal((await h(b)).status,200);
});


test('actual Door v2 LAN sockets enforce pairing, authority and revocation, then accept a v1 rollback',{timeout:12_000},async t=>{
  await mkdir(base,{recursive:true});const paths=hubPaths(await mkdtemp(join(base,'lan-v2-')));
  for(const d of [paths.auth,paths.logs,paths.run])await mkdir(d,{recursive:true});
  const writer=await openDevices(paths), grant=await writer.pair((await writer.issue({name:'LAN fixture',access:'web'})).code), device=writer.cookie(grant.sid).split(';',1)[0];
  const k=randomBytes(32), tok=randomBytes(32).toString('base64url');
  const backend=createServer((req,res)=>{
    const authority=req.headers.host,name='dsh-auth-'+createHash('sha256').update(authority).digest('base64url');
    if(req.url==='/?token='+tok){const issuedAt=Date.now(), body=Buffer.from(JSON.stringify({version:1,authority,issuedAt,expiresAt:issuedAt+30_000})).toString('base64url');
      res.writeHead(303,{Location:'./','Set-Cookie':`${name}=v1.${body}.${createHmac('sha256',k).update(body).digest('base64url')}; Path=/; HttpOnly`}).end();return;}
    res.writeHead(String(req.headers.cookie).includes(name+'=')?200:401).end();
  });
  const backendPort=await listen(backend);t.after(()=>new Promise(done=>backend.close(done)));
  const publicBind=await free(), hubPort=await free(), generation=randomUUID(), logPath=paths.generation(generation).log,filetime='134405989396434421', ip='192.0.2.51';
  await writeFile(logPath,`dsh web: http://127.0.0.1:${backendPort}/?token=${tok}\n`);
  await writeFile(join(paths.home,'.credentials.yaml'),JSON.stringify({version:1,records:{'client-connection/browser-session':{kind:'grant',payload:{version:1,secret:k.toString('base64url')}}}}));
  const slot={profile:'web',publicBind,entryUrl:`http://127.0.0.1:${hubPort}/`,authorities:[],pid:77,filetime,logPath,generation,backendPort};
  const write=value=>writeFileAtomic(doorRoutesPath(paths),JSON.stringify(value)+'\n');
  const authority=ip+':'+publicBind, entryUrl=`http://${ip}:${hubPort}/`;
  await write({schema:2,revision:1,hubPort,bindHost:'0.0.0.0',remoteEntry:null,routes:[{...slot,endpoints:[{scheme:'http',authority,entryUrl}]}]});
  const handles={open(pid,proof){assert.equal(pid,77);assert.equal(proof.filetime,filetime);return {active:()=>true,close(){}};}};
  const door=await openDoorV2({paths,handles});t.after(()=>door.close());
  const headers={Host:authority,Accept:'text/html'};
  assert.equal((await hit(publicBind,'/',headers)).headers.location,entryUrl+'_bbff/pair?returnProfile=web');
  assert.equal((await hit(publicBind,'/',{...headers,Host:'wrong.invalid'})).status,403);
  assert.equal((await hit(publicBind,'/',{...headers,Origin:'https://wrong.invalid'})).status,403);
  const ticket=await hit(publicBind,'/',{...headers,Cookie:device}), mint=await hit(publicBind,ticket.headers.location,{...headers,Cookie:device});assert.equal(mint.status,303);
  const cookies=mint.headers['set-cookie'];assert.ok(cookies.every(x=>!/; Secure/i.test(x)));
  const native=cookies.find(v=>v.startsWith('dsh-auth-')).split(';',1)[0], keep=new Agent({keepAlive:true});t.after(()=>keep.destroy());
  const paired=await hit(publicBind,'/',{...headers,Cookie:device+'; '+native},keep);assert.equal(paired.status,200);
  const closed=once(paired.socket,'close',{signal:AbortSignal.timeout(2500)});await writer.revoke(grant.device.id);await door.refreshDevices();await closed;
  assert.equal((await hit(publicBind,'/api/fixture',{...headers,Cookie:device})).status,401);
  await write({schema:1,revision:2,hubPort,remoteEntry:'https://fixture.invalid/',routes:[{...slot,authorities:['fixture.invalid:'+publicBind]}]});
  // A watch-triggered read may already be in flight. Wait for the exact
  // published revision and rebound socket, not the first refresh promise.
  const deadline=performance.now()+2500;
  for(;;){
    await door.refreshRoutes();const observed=door.status();
    if(observed.routeRevision===2&&observed.ports.includes(publicBind))break;
    assert.ok(performance.now()<deadline,'Door did not apply the exact v1 rollback and rebind');await wait(25);
  }
  assert.equal((await hit(publicBind,'/',headers)).status,403);
  await door.close();
  const old=await mod.openInstanceDoor({paths,handles});t.after(()=>old.close());
  assert.equal((await hit(publicBind,'/',{Host:'fixture.invalid:'+publicBind,Accept:'text/html'})).headers.location,'https://fixture.invalid/_bbff/pair?returnProfile=web');
});
