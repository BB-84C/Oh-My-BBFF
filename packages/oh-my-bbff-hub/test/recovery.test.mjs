import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,readFile,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {hubPaths} from '../lib/hub-paths.js';
import {openState} from '../lib/state.mjs';
import * as cli from '../bin/oh-my-bbff-hub.mjs';
import {createLaunchOps} from '../lib/launch.mjs';
import {makeSupervisor} from '../lib/supervisor.mjs';
import * as m from '../lib/managed.mjs';
import * as s from '../lib/service.mjs';
import manifest from '../package.json' with {type:'json'};
const base=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/productize/',import.meta.url));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function specimen(){
 await mkdir(base,{recursive:true});const home=await mkdtemp(join(base,'recovery-unit-')), path=join(home,'generation.json'), exe=resolve(home,'node.exe');
 const spec={home,exe,port:40123,generation:'abc',args:['dshtest','--profile','web']};await writeFile(path,JSON.stringify(spec));
 const process={pid:22,creationKey:'639000000000000001',ownerId:'S-1-test',sessionId:1,executable:exe,commandLine:`"${exe}" dshtest --profile web`};
 const row={launch:{generation:spec.generation,specDigest:digest(spec),preparedAtUtc:new Date(2025,0,1).toISOString()},process,backendPort:spec.port,desired:'running',retry:{consecutiveFailures:0,nextAttemptAtUtc:null}};
 let current=process, inventory=[process], parents=[];
 const adapter={supported:true,inspect:async()=>current,inventory:async()=>({processes:inventory,parents,ownerId:process.ownerId,sessionId:1})};
 return {home,row,adapter,ops:createLaunchOps({paths:{home,generation:()=>({receipt:path})},adapter}),observe(x,rows,p=[]){current=x;inventory=rows;parents=p;}};
}
test('actual launch reconciliation distinguishes reused PID, same-birth mismatch and second writer',async()=>{
 const f=await specimen(),p=f.row.process;
 f.observe({...p,creationKey:'639000000000000002',commandLine:'another process'},[]);assert.equal((await f.ops.reconcile(f.row)).state,'gone');
 f.observe({...p,commandLine:'another process'},[]);assert.equal((await f.ops.reconcile(f.row)).state,'conflict');
 const child={...p,pid:23,creationKey:'639000000000000003',commandLine:'child'},foreign={...p,pid:24,creationKey:'639000000000000004',commandLine:'another DSH'};
 f.observe(p,[p,child,foreign],[{pid:23,parentPid:22,creationKey:child.creationKey}]);const found=await f.ops.reconcile(f.row);assert.equal(found.state,'owned');assert.deepEqual(found.competingPids,[24]);
});
test('offline uninstall attests the saved generation and never signals a reused or unknown PID',async()=>{
 const f=await specimen(),p=f.row.process;const stopped=[];f.adapter.terminate=async id=>{stopped.push(id.pid);f.observe(null,[]);};
 f.observe({...p,creationKey:'639000000000000002',commandLine:'unrelated'},[]);await m.stopOfflineGeneration(f.ops,f.adapter,f.row);assert.deepEqual(stopped,[]);
 f.observe(p,[p]);await m.stopOfflineGeneration(f.ops,f.adapter,f.row);assert.deepEqual(stopped,[22]);
 f.observe({...p,commandLine:'unrelated same creation'},[]);await assert.rejects(m.stopOfflineGeneration(f.ops,f.adapter,f.row),/do not start DSH/i);assert.deepEqual(stopped,[22]);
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
test('one native verification hiccup does not eject a healthy generation',async()=>{
 const row={launch:{generation:'abc'},process:{pid:1},desired:'running',retry:{consecutiveFailures:0}};let fail=false;
 const store={snapshot:()=>({instances:{web:row}}),update:async fn=>fn(row)};
 const sup=makeSupervisor({store,ops:{reconcile:async()=>{if(fail)throw Error('WMI timed out');return {state:'owned',identity:row.process};},probe:async()=>({healthy:true})}});
 await sup.tick();assert.equal(sup.view().status,'READY');fail=true;await sup.tick();assert.equal(sup.view().status,'READY');fail=false;await sup.tick();assert.equal(sup.view().status,'READY');
});
test('a transient verification failure during STARTING does not reject setup or roll back',async()=>{
 const row={launch:{generation:'abc'},process:{pid:17},desired:'running',retry:{consecutiveFailures:0}};
 const store={snapshot:()=>({instances:{web:row}}),update:async fn=>fn(row)};
 let samples=0;
 const sup=makeSupervisor({store,ops:{reconcile:async()=>{if(!samples++)throw Error('One WMI timeout');return {state:'owned',identity:row.process};},probe:async()=>({healthy:true})}});
 const result=await m.waitForSetup({web:{status:async()=>{await sup.tick();return sup.view();}},config:{setupTimeoutSeconds:10},attest:async()=>true,sleep:async()=>{}});
 assert.equal(result,true);assert.equal(sup.view().status,'READY');assert.equal(row.process.pid,17);
 let time=0;
 const pending=await m.waitForSetup({web:{status:async()=>({status:'CONFLICT',desired:'running',verificationPending:true})},config:{setupTimeoutSeconds:1},now:()=>{time+=2000;return time;},attest:async()=>assert.fail('Do not reclassify missing inventory as launch failure')});
 assert.equal(pending,false);
});
test('uninstall attests a late launch after drain before removing state',async()=>{
 for(const uncertain of [false,true]){
   const home=await realpath((await specimen()).home), paths=hubPaths(home),exe=resolve(home,'node.exe'),entry=resolve(home,'bin.js');
   await mkdir(join(home,'profiles','bbff-hub'),{recursive:true});
   const taskName='Oh-My-BBFF-Hub-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
   const config=m.validateHubConfig({},home);
   const carrier={pid:1,creationKey:'1',executable:exe,commandLine:`"${exe}" "${entry}" bbff-hub setup`};
   await writeFile(m.managementPath(home),JSON.stringify({home,exe,entry,taskName,config,carrier}));
   const state=await openState(paths,config.hubPort), signals=[];
   const late={pid:44,creationKey:'639000000100000001',ownerId:'owner',sessionId:1,executable:exe,commandLine:`"${exe}" "${entry}" --profile web`};
   let observed;
   const adapter={supported:true,listener:async()=>null,inventory:async()=>({ownerId:'owner',sessionId:1,processes:observed?[observed]:[]}),inspect:async pid=>pid===late.pid?observed:null,terminate:async id=>{signals.push(id.pid);observed=null;}};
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
   if(uncertain){await assert.rejects(uninstall(),/saved PID 44/i);assert.deepEqual(signals,[]);assert.equal(JSON.parse(await readFile(paths.state,'utf8')).instances.web.process.pid,44);}
   else{assert.deepEqual(await uninstall(),{installed:false});assert.deepEqual(signals,[44]);await assert.rejects(readFile(paths.state),{code:'ENOENT'});}
 }
});
test('setup upgrades only the verified Hub and requires the same DSH generation after adoption',async()=>{
  for(const change of ['none','before','during']){
    const home=await realpath((await specimen()).home), paths=hubPaths(home), exe=resolve(home,'node.exe'), entry=resolve(home,'bin.js');
    await mkdir(join(home,'profiles','bbff-hub'),{recursive:true});
    const taskName='Oh-My-BBFF-Hub-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
    const config=m.validateHubConfig({},home);
    const carrier={pid:1,creationKey:'1',executable:exe,commandLine:`"${exe}" "${entry}" bbff-hub setup`};
    await writeFile(m.managementPath(home),JSON.stringify({home,exe,entry,taskName,config,carrier}));
    const state=await openState(paths,config.hubPort), generation=randomUUID(), spec={home,exe,port:40123,generation,args:[entry,'--profile','web']};
    await writeFile(paths.generation(generation).receipt,JSON.stringify(spec));
    const child={pid:44,creationKey:'639000000100000001',ownerId:'owner',sessionId:1,executable:exe,commandLine:`"${exe}" "${entry}" --profile web`};
    await state.update(r=>{r.backendPort=spec.port;r.launch={generation,specDigest:digest(spec),preparedAtUtc:new Date(2025,0,1).toISOString()};r.process=child;r.desired='running';});
    const steps=[];let observed=change==='before'?{...child,creationKey:'639000000100000002'}:child;
    const adapter={supported:true,listener:async p=>p===spec.port?child.pid:p===config.hubPort&&steps.at(-1)==='start'?66:null,inventory:async()=>({ownerId:'owner',sessionId:1,processes:[observed]}),inspect:async pid=>pid===child.pid?observed:null,terminate:()=>assert.fail('No child signal')};
    const service=()=>async action=>{steps.push(action);if(action==='status')return {installed:true,runtime:{running:true,pid:55,creationKey:'200'}};if(action==='stop')return {running:false,stoppedPid:55};if(action==='start'){if(change==='during')observed={...child,creationKey:'639000000100000002'};return {running:true,pid:66,creationKey:'201'};}assert.fail(action);};
    const request=async (_url,opts)=>{assert.equal(opts.method,'GET');return Response.json({version:steps.includes('start')?manifest.version:undefined,instances:[{profile:'web',status:'READY',pid:child.pid,backendPort:spec.port,desired:'running'}]});};
    const {openAuth}=await import('../lib/auth.mjs');await openAuth(paths,`127.0.0.1:${config.hubPort}`);
    const restart=()=>m.managedCommand('setup',{}, {home,adapter,service,request});
    if(change!=='none'){await assert.rejects(restart(),/generation|identity/i);assert.deepEqual(steps,change==='before'?['status']:['status','stop','start']);}
    else{const r=await restart();assert.equal(r.upgrade.hubPid,66);assert.equal(r.upgrade.dshPid,44);assert.equal(r.upgrade.hubVersion,manifest.version);assert.deepEqual(steps,['status','stop','start']);}
    const after=JSON.parse(await readFile(paths.state,'utf8')).instances.web;
    assert.deepEqual(after.process,child);assert.equal(after.launch.generation,generation);
  }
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
