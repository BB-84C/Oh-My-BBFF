import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,readFile,realpath,lstat,readdir,symlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {serveHub} from '../lib/hub.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {openState} from '../lib/state.mjs';
import * as cli from '../bin/oh-my-bbff-hub.mjs';
import {createLaunchOps,redactLog} from '../lib/launch.mjs';
import {browserTestPort} from './browser-test-port.mjs';
import {makeSupervisor} from '../lib/supervisor.mjs';
import * as m from '../lib/managed.mjs';
import * as s from '../lib/service.mjs';
const base=testScratch('recovery');
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const birth=creationKey=>(BigInt(creationKey)-504911232000000000n).toString();
function fixtureHandles(lookup,stop=()=>assert.fail('Unexpected signal')){
  return {scan:()=>[],open(pid,{creationKey,filetime,signal}={}){
    const p=lookup(pid);if(!p||creationKey&&p.creationKey!==creationKey||filetime&&filetime!==birth(p.creationKey))return null;
    return {pid,filetime:birth(p.creationKey),active:()=>lookup(pid)===p,metadata:()=>p,rss:()=>0,close(){},terminate(){assert.equal(signal,true);stop(p);}};
  }};
}
async function specimen(){
  await mkdir(base,{recursive:true});const home=await mkdtemp(join(base,'recovery-unit-')), paths=hubPaths(home), exe=resolve(home,'node.exe');await mkdir(paths.run,{recursive:true});
  const spec={home,exe,port:40123,generation:randomUUID(),args:['dshtest','--profile','web']};await writeFile(paths.generation(spec.generation).receipt,JSON.stringify(spec));
  const process={pid:22,creationKey:'639000000000000000',ownerId:'S-1-test',sessionId:1,executable:exe,commandLine:`"${exe}" dshtest --profile web`};
  const row={launch:{generation:spec.generation,specDigest:digest(spec),preparedAtUtc:new Date(2025,0,1).toISOString()},process,backendPort:spec.port,desired:'running',retry:{consecutiveFailures:0,nextAttemptAtUtc:null}};
  let current=process;const signals=[];
  const adapter={supported:true,handles:fixtureHandles(pid=>pid===current?.pid?current:null,p=>{signals.push(p.pid);current=null;})};
  return {home,row,adapter,signals,ops:createLaunchOps({paths,adapter}),observe(x){current=x;}};
}
test('saved birth is rejected on PID reuse and native custody does not require a ready listener',async()=>{
  const f=await specimen(),p=f.row.process;
  f.observe({...p,creationKey:'639000000000000010',commandLine:'unrelated'});assert.equal((await f.ops.reconcile(f.row)).state,'gone');
  f.observe(p);assert.equal((await f.ops.reconcile(f.row)).state,'owned');assert.equal((await f.ops.probe(f.row,p)).healthy,false);
});
test('offline uninstall never signals a reused PID and can stop the exact actor',async()=>{
  const f=await specimen(),p=f.row.process;
  f.observe({...p,creationKey:'639000000000000010',commandLine:'unrelated'});await m.stopOfflineGeneration(f.ops,f.adapter,f.row);assert.deepEqual(f.signals,[]);
  f.observe(p);await m.stopOfflineGeneration(f.ops,f.adapter,f.row);assert.deepEqual(f.signals,[22]);
});
test('bare npm shim argv[0] still requires the exact executable and entry',()=>{
 const exe=resolve('test','node.exe'),entry=resolve('test','bin.js'),p={executable:exe,commandLine:`node "${entry}" bbff-hub setup`};
 assert.equal(m.isSetupCarrier(p,{entry,exe}),true);assert.equal(m.isSetupCarrier({...p,executable:resolve('other.exe')},{entry,exe}),false);
});
test('readiness timeout preserves an attested booting process, not a failed or missing one',async()=>{
 let alive=true;const f={web:{status:async()=>({status:'STARTING',pid:42,desired:'running'})},adapter:{inspect:async()=>alive?{pid:42,creationKey:'42',ownerId:'owner',sessionId:1,executable:'node.exe',commandLine:'dsh'}:null},config:{setupTimeoutSeconds:1},now:(()=>{let n=-2000;return()=>n+=2000;})(),sleep:async()=>{}};
 assert.equal(await m.waitForSetup({...f,attest:async()=>alive}),false);
 alive=false;await assert.rejects(m.waitForSetup({...f,attest:async()=>alive}),/ready|exited/i);
 await assert.rejects(m.waitForSetup({...f,web:{status:async()=>({status:'FAILED',lastError:'fixture explicit fail'})}}),/fixture explicit fail/);
});
test('unreadable process custody blocks launch and a manual recheck restores the same generation',async()=>{
  const row={launch:{generation:'abc'},process:{pid:1},desired:'running',retry:{consecutiveFailures:0}};let fail=false;
  const store={snapshot:()=>({instances:{web:row}}),update:async fn=>fn(row)};
  const sup=makeSupervisor({store,ops:{reconcile:async()=>{if(fail)throw Error('Handle query unavailable');return {state:'owned',identity:row.process};},probe:async()=>({healthy:true})}});
  await sup.tick();assert.equal(sup.view().status,'READY');fail=true;await sup.tick();assert.equal(sup.view().verificationPending,true);
  assert.equal(sup.view().status,'BLOCKED');fail=false;await sup.action('start');assert.equal(sup.view().status,'READY');assert.equal(row.process.pid,1);
});
test('setup readiness does not roll back when process ownership is unknown',async()=>{
  let time=0;
  const pending=await m.waitForSetup({web:{status:async()=>({status:'BLOCKED',desired:'running',verificationPending:true})},config:{setupTimeoutSeconds:1},now:()=>{time+=2000;return time;},attest:async()=>assert.fail('Do not reclassify missing inventory as launch failure')});
  assert.equal(pending,false);
});
test('uninstall attests a late launch after drain before removing state',async()=>{
 for(const uncertain of [false,true]){
   const home=await realpath((await specimen()).home), paths=hubPaths(home),exe=resolve(home,'node.exe'),entry=resolve(home,'bin.js');
   await mkdir(join(home,'profiles','bbff-hub'),{recursive:true});
   const taskName='Oh-My-BBFF-Hub-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
   const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');const hubPort=socket.address().port;
    await new Promise(resolve=>socket.close(resolve));const config=m.validateHubConfig({hubPort},home);
   const carrier={pid:1,creationKey:'1',executable:exe,commandLine:`"${exe}" "${entry}" bbff-hub setup`};
   await writeFile(m.managementPath(home),JSON.stringify({home,exe,entry,taskName,config,carrier}));
   const state=await openState(paths,config.hubPort), signals=[];
   const late={pid:44,creationKey:'639000000100000000',ownerId:'owner',sessionId:1,executable:exe,commandLine:`"${exe}" "${entry}" --profile web`};
   let observed;
   const adapter={supported:true,handles:fixtureHandles(pid=>{if(uncertain)throw Error('private handle unavailable');return pid===late.pid?observed:null;},id=>{signals.push(id.pid);observed=null;}),inventory:async()=>({ownerId:'owner',sessionId:1,processes:observed?[observed]:[]})};
   const service=()=>async action=>{
     if(action==='disable')return {enabled:false};
     if(action==='status')return {runtime:{running:false}};
     assert.equal(action,'uninstall');const generation=randomUUID(), spec={home,exe,port:40123,generation,args:[entry,'--profile','web']};
     await writeFile(paths.generation(generation).receipt,JSON.stringify(spec));
     await state.update(r=>{r.backendPort=spec.port;r.launch={generation,specDigest:digest(spec),preparedAtUtc:new Date(2025,0,1).toISOString()};r.process=late;r.desired='running';});
     observed=uncertain?{...late,commandLine:'same birth but changed'}:late;
     return {installed:false};
   };
   const uninstall=()=>m.managedCommand('uninstall',{}, {home,adapter,service});
   if(uncertain){await assert.rejects(uninstall(),/private handle unavailable|saved PID 44/i);assert.deepEqual(signals,[]);assert.equal(JSON.parse(await readFile(paths.state,'utf8')).instances.web.process.pid,44);}
   else{assert.deepEqual(await uninstall(),{installed:false});assert.deepEqual(signals,[44]);await assert.rejects(readFile(paths.state),{code:'ENOENT'});}
 }
});
for(const kind of ['stale','bad-json','bad-stamp','oversized','directory','symlink'])test(`adoption handoff ${kind} is quarantined and Hub boots normally`,async()=>{
  const home=await realpath((await specimen()).home), paths=hubPaths(home);
  const hubPort=await browserTestPort(), gatePort=await browserTestPort([hubPort]), store=await openState(paths,hubPort);
  await store.update(r=>{r.publicPort=gatePort;});const before=await readFile(paths.state);
  const receipt=join(paths.run,'adopt-only.json'), sentinel=join(home,'untouched.txt');
  if(kind==='directory'){await mkdir(receipt);await writeFile(join(receipt,'untouched.txt'),'do not traverse');}
  else if(kind==='symlink'){await writeFile(sentinel,'do not follow');await symlink(sentinel,receipt,'file');}
  else await writeFile(receipt,kind==='stale'?JSON.stringify({stamp:'a'.repeat(64)}):kind==='oversized'?' '.repeat(1025):kind==='bad-stamp'?JSON.stringify({stamp:'not-a-digest'}):'{');
  const id={pid:process.pid,creationKey:'639000000100000000',ownerId:'owner',sessionId:1,executable:process.execPath,commandLine:'fixture'}, errors=[];
  for(let boot=0;boot<2;boot++){
    // There is deliberately no DSH writer in this fixture. serveHub returns
    // only after binding the management and stopped escape listeners.
    let hub, status;
    try{
      hub=await serveHub({home,port:hubPort,serviceId:'e'.repeat(32),adapter:{supported:true,inspect:async()=>id},onError:e=>errors.push(redactLog(e.message))});
      const gate=await fetch(`http://127.0.0.1:${gatePort}/`,{redirect:'manual',signal:AbortSignal.timeout(6000)});
      status=gate.status;await gate.body?.cancel();assert.ok([200,303,401].includes(status));
    }catch(e){
      const stderr=redactLog(e.cause?.stack??e.stack??String(e));
      throw Error(`Adoption fixture ${kind} boot ${boot} failed (Hub ${hubPort}, Gate ${gatePort}, HTTP ${status??'none'}, no DSH launch operation). Hub diagnostics ${JSON.stringify(errors)}. ${stderr}`,{cause:e});
    }finally{await hub?.close();}
  }
  await assert.rejects(lstat(receipt),{code:'ENOENT'});assert.deepEqual(await readFile(paths.state),before);
  const names=(await readdir(paths.run)).filter(x=>x.startsWith('adopt-only.rejected-'));assert.equal(names.length,1);
  const rejected=join(paths.run,names[0]);
  if(kind==='directory')assert.equal(await readFile(join(rejected,'untouched.txt'),'utf8'),'do not traverse');
  if(kind==='symlink'){assert.ok((await lstat(rejected)).isSymbolicLink());assert.equal(await readFile(sentinel,'utf8'),'do not follow');}
  assert.equal(errors.length,1);assert.match(errors[0],/adoption handoff/i);
});
test('interrupt before Start names the unstarted DSH truthfully',()=>{
 const text=cli.setupOutput({profile:'web',startNotSent:true,url:'test'});
 assert.match(text,/DSH Start was not sent/);assert.doesNotMatch(text,/still starting|is ready/);
});
test('service fatal diagnostics persist without copying arbitrary input or tokens',async()=>{
 const f=await specimen();await s.recordServiceError(f.home,Object.assign(new Error('listen secret?token=do-not-copy'),{code:'EACCES',port:40123}));
 const content=await readFile(join(f.home,'hub','logs','hub.log'),'utf8');assert.match(content,/EACCES/);assert.doesNotMatch(content,/do-not-copy|secret/);
 assert.match(await s.lastServiceError(f.home),/40123/);
});
