import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createLaunchOps} from '../lib/launch.mjs';
import {makeSupervisor} from '../lib/supervisor.mjs';
import * as m from '../lib/managed.mjs';
import * as s from '../lib/service.mjs';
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
test('service fatal diagnostics persist without copying arbitrary input or tokens',async()=>{
 const f=await specimen();await s.recordServiceError(f.home,Object.assign(new Error('listen secret?token=do-not-copy'),{code:'EACCES',port:40123}));
 const content=await readFile(join(f.home,'hub','logs','hub.log'),'utf8');assert.match(content,/EACCES/);assert.doesNotMatch(content,/do-not-copy|secret/);
 assert.match(await s.lastServiceError(f.home),/40123/);
});
