import test from 'node:test';
import assert from 'node:assert/strict';
import {advisoryScan} from '../lib/advisory-scan.mjs';
import {servingDsh} from '../lib/native-inventory.mjs';
import {multiTailscaleControl} from '../lib/remote/tailscale.mjs';
import {fileURLToPath} from 'node:url';
import {createLaunchOps} from '../lib/launch.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {fleetWriterStatus} from '../lib/hub.mjs';
import {nativeRoute} from '../lib/native-route.mjs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';

const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
test('third transient handshake failure marks health down without revoking the admitted route',async t=>{
  let status=303;const key=randomBytes(32), token=randomBytes(32).toString('base64url');
  const server=createServer((req,res)=>{
    assert.equal(req.url,'/?token='+token);
    if(status!==303){res.writeHead(status).end();return;}
    const authority=req.headers.host, issuedAt=Date.now(), body=Buffer.from(JSON.stringify({version:1,authority,issuedAt,expiresAt:issuedAt+10_000})).toString('base64url');
    const name='dsh-auth-'+createHash('sha256').update(authority).digest('base64url'), sig=createHmac('sha256',key).update(body).digest('base64url');
    res.writeHead(303,{Location:'./','Set-Cookie':`${name}=v1.${body}.${sig}; Path=/; HttpOnly`}).end();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(done=>server.close(done)));
  await mkdir(scratch,{recursive:true});const home=await mkdtemp(join(scratch,'health-retry-')), paths=hubPaths(home), generation=randomUUID(), port=server.address().port;
  await mkdir(paths.logs,{recursive:true});
  await writeFile(paths.generation(generation).log,`dsh web: http://127.0.0.1:${port}/?token=${token}\n`);
  await writeFile(join(home,'.credentials.yaml'),JSON.stringify({version:1,records:{'client-connection/browser-session':{kind:'grant',payload:{version:1,secret:key.toString('base64url')}}}}));
  const ops=createLaunchOps({paths,adapter:{handles:{}}}), row={launch:{generation},process:{pid:3,creationKey:'1'},backendPort:port};
  const route=nativeRoute({candidate:()=>row,active:()=>true,handshake:ops.handshake});
  await route.verify();const admitted=route.target();assert.ok(admitted);
  const healthy=async()=> (await ops.probe(row,{})).healthy;
  assert.equal(await healthy(),true);
  status=503;
  for(let i=0;i<2;i++){await route.verify({poll:true});assert.equal(await healthy(),true);}
  await route.verify({poll:true});assert.deepEqual(await ops.probe(row,{}),{rss:null,healthy:false,outageConfirmed:true});
  assert.deepEqual(route.target(),admitted);
  assert.equal((await ops.probe({...row,launch:{generation:randomUUID()}},{})).healthy,false);
  status=303;assert.equal((await ops.handshake(row)).state,'verified');assert.equal(await healthy(),true);
  status=401;assert.equal((await ops.handshake(row)).state,'contradiction');assert.equal(await healthy(),false);
  status=503;await ops.handshake(row);assert.equal(await healthy(),false);
});

test('every waiting profile shares a five-minute advisory scan including failures',async()=>{
  let now=0, samples=0, fail=false;
  const scans=advisoryScan(()=>{samples++;if(fail)throw Error('unavailable');return {sample:samples};},{now:()=>now});
  await Promise.all(Array.from({length:15},()=>scans.read()));assert.equal(samples,1);
  now=299999;await scans.read();assert.equal(samples,1);
  now=300000;fail=true;await assert.rejects(scans.read(),/unavailable/);await scans.read();assert.equal(samples,2);
  assert.equal(scans.status().stale,true);assert.equal(scans.value(),null,'a failed refresh invalidates the previous advisory sample');
  now=600000;fail=false;await scans.read();assert.equal(samples,3);assert.equal(scans.status().stale,false);
});

test('native writer scan does not treat command-composition or dump invocations as serving',()=>{
  const row=commandLine=>({executable:'C:\\Tools\\node.exe',commandLine});
  const entry='"C:\\Tools\\@deepseek-ai\\dsh\\lib\\bin.js"';
  const dsh=args=>row(`"C:\\Tools\\node.exe" ${entry} ${args}`);
  assert.equal(servingDsh(dsh('base')),true);
  assert.equal(servingDsh(dsh('re')),true);
  assert.equal(servingDsh(dsh('--profile base')),true);
  assert.equal(servingDsh(dsh('--profile web plugin add package')),false);
  assert.equal(servingDsh(dsh('--profile re web')),true);
  assert.equal(servingDsh(dsh('--profile re --port 55322')),true);
  assert.equal(servingDsh(dsh('--profile re --dump-config')),false);
  assert.equal(servingDsh(dsh('--host plugin --port 41123')),true);
  assert.equal(servingDsh(dsh('--tls-cert plugin')),true);
  assert.equal(servingDsh(dsh('--trusted-host example.invalid plugin')),true);
  assert.equal(servingDsh(dsh('--port --help')),true);
  assert.equal(servingDsh(row(`node --no-warnings --max-old-space-size 4096 ${entry} bbff-hub setup`)),false);
  assert.equal(servingDsh(row(`node --require other.cjs ${entry} bbff-hub setup`)),true);
  assert.equal(servingDsh(dsh('bbff-hub setup')),false);
  assert.equal(servingDsh(dsh('bbff-hub setup --profile web')),false);
  assert.equal(servingDsh(dsh('--profile bbff-hub --patch alternate.yml')),true);
  assert.equal(servingDsh(row('node misc.mjs --port 55322')),false);
  // The independent door and Hub hand the DSH path to their own launchers.
  assert.equal(servingDsh(row(`node bbff-door.mjs serve --port 12000 --dsh-entry ${entry} --managed-config fixture.json`)),false);
  assert.equal(servingDsh(row(`node oh-my-bbff-hub.mjs serve --dsh-entry ${entry}`)),false);
  assert.equal(servingDsh(row(`node --require "fixture shim.cjs" --max-old-space-size 4096 ${entry} --profile re --port 55322`)),true);
});

test('Serve route and pairing authorities do not depend on CLI or stale diagnostics',async()=>{
  let now=0,calls=0;
  const policy=[{role:'hub',enabled:true,port:443,target:'http://127.0.0.1:3079'},{role:'web',profile:'base',port:8443,enabled:true,target:'http://127.0.0.1:3082'}];
  const control=multiTailscaleControl({hostname:'fixture.example',snapshotDir:fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url)),getPolicy:()=>policy,portRules:()=>({}),now:()=>now,run:async()=>{calls++;throw Error('Serve unavailable');}});
  for(let tick=0;tick<15;tick++){
    now+=2500;await control.status({local:true,passive:true});
    assert.equal(control.route('hub').authority,'fixture.example');assert.equal(control.route('web','base').authority,'fixture.example:8443');
  }
  assert.equal(calls,0);await control.status({local:true});await control.status({local:true});assert.equal(calls,1);
  assert.equal(control.route('web','base').authority,'fixture.example:8443');
  policy[1].enabled=false;assert.equal(control.route('web','base'),null);
});

test('writer diagnosis uses held births even without a ready route; stale inventory is unknown',()=>{
  const actor={pid:123,ownerId:'owner',sessionId:2,creationKey:'639000000000000000',commandLine:'fixture',executable:'node.exe'};
  const rows=[['base',{process:actor,status:'UNHEALTHY'}]], sample={ownerId:'owner',sessionId:2,processes:[actor]};
  assert.equal(fleetWriterStatus(sample,rows,()=>true),false);
  assert.equal(fleetWriterStatus(sample,rows,()=>false),true);
  assert.equal(fleetWriterStatus(null,rows,()=>true),null);
  assert.equal(fleetWriterStatus({...sample,processes:[{...actor,creationKey:'639000000000000010'}]},rows,()=>true),true);
});
test('advisory census does not relabel a retired held birth as a competing writer',async()=>{
  const {fleetAdvisoryScan}=await import('../lib/hub.mjs');
  const actor={pid:54120,ownerId:'owner',sessionId:2,creationKey:'639000000000000000',commandLine:'dsh --profile bbff-dreaming',executable:'node.exe'};
  const managed=['bbff-dreaming',{process:actor}];let current=[managed], now=1000, processes=[actor], count=0;
  const scan=fleetAdvisoryScan({ownedRows:()=>current,hasHandle:()=>current.length>0,inventory:async()=>{
    count++;const sampled=processes;await Promise.resolve();current=[];return {ownerId:'owner',sessionId:2,processes:sampled};
  }},{now:()=>now});
  assert.deepEqual((await scan.read()).writers,{rows:[],pids:[]});
  // The trusted handle was retired during the first census, and still no
  // stale warning while multiple reads share the capture's classification.
  assert.deepEqual((await scan.read()).writers,{rows:[],pids:[]});assert.equal(count,1);
  now+=300001;const reused={...actor,creationKey:'639000000000000010'};processes=[reused];
  assert.deepEqual((await scan.read()).writers,{rows:[reused],pids:[]});assert.equal(count,2);
});
test('clean fleet observation retains the native census needed for Undo inspection',async t=>{
  const {createServer}=await import('node:net'), {once}=await import('node:events');
  const {inspectCutover}=await import('../lib/cutover-native.mjs'), {fleetAdvisoryScan,observeFleet}=await import('../lib/hub.mjs');
  const server=createServer().listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const hubIdentity={pid:123,ownerId:'owner',sessionId:2,creationKey:'639000000000000000',commandLine:'fixture',executable:'node.exe'};
  const sample={ownerId:'owner',sessionId:2,processes:[hubIdentity],parents:[hubIdentity],uninspectablePids:[]};
  const scans=fleetAdvisoryScan({ownedRows:()=>[],hasHandle:()=>false,inventory:async()=>sample});await scans.read();
  const fleet={observe:fn=>observeFleet(scans,{inspect:async()=>hubIdentity},fn)};
  const before={homeId:'fixture-home',instances:{web:{desired:'stopped',launch:null,operation:null}}};
  const proof=await fleet.observe(adapter=>inspectCutover({home:scratch,port:server.address().port,snapshot:()=>before,adapter,hubIdentity}));
  assert.deepEqual(proof.blockers,[]);assert.deepEqual(proof.stop,[]);
  assert.deepEqual(scans.value().parents,sample.parents);assert.deepEqual(scans.value().uninspectablePids,[]);
});
test('preflight distinguishes a manually requested launch from an automatic retry',async()=>{
  const labels=[];
  const ops=createLaunchOps({paths:{home:scratch},adapter:{supported:true,handles:{},inventory:async reason=>{labels.push(reason);throw Error('scan witness');}}});
  for(const consecutiveFailures of [0,1])await assert.rejects(ops.preflight({retry:{consecutiveFailures}}),/scan witness/);
  assert.deepEqual(labels,['launch','launch-retry']);
});
