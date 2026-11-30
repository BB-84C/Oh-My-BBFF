// Windows spike harness. This file never targets production for writes or signals.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {realpath} from 'node:fs/promises';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as nap} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {serveHub} from '../lib/hub.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {windowsAdapter,sameIdentity} from '../lib/windows.mjs';
import {parseLaunchToken} from '../lib/launch.mjs';
const cap=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
const under=(parent,child)=>{const r=relative(parent,child);return !r.startsWith('..')&&!isAbsolute(r);};
const parent=await realpath(resolve(process.argv[2]??cap));
assert.ok(under(await realpath(cap),parent),'E2E path must be under dedicated artifact root');
const root=mkdtempSync(join(parent,'live-')), home=join(root,'home'),tmp=join(root,'tmp');
const baselinePath=process.argv[4];
const baseline=baselinePath?JSON.parse(readFileSync(await realpath(resolve(baselinePath)),'utf8').replace(/^\uFEFF/,'')):null;
const record=(name,data)=>appendFileSync(join(root,'events.jsonl'),JSON.stringify({at:new Date().toISOString(),name,...data})+'\n');
const file=(name,value)=>writeFileSync(join(root,name),JSON.stringify(value,null,2)+'\n');
const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>['SYSTEMROOT','WINDIR','COMSPEC','PATH','PATHEXT','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','USERNAME','USERDOMAIN','SYSTEMDRIVE','OS','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS'].includes(k.toUpperCase()))),DSH_HOME:home,HOME:join(root,'user'),USERPROFILE:join(root,'user'),APPDATA:join(root,'user','roaming'),LOCALAPPDATA:join(root,'user','local'),TEMP:tmp,TMP:tmp,TMPDIR:tmp,npm_config_store_dir:join(root,'store'),npm_config_cache:join(root,'cache'),NO_COLOR:'1',DO_NOT_TRACK:'1'};
for(const p of [tmp,env.APPDATA,env.LOCALAPPDATA,env.npm_config_store_dir])mkdirSync(p,{recursive:true});
Object.assign(process.env,{TEMP:tmp,TMP:tmp,TMPDIR:tmp,npm_config_store_dir:env.npm_config_store_dir});
assert.ok(process.argv[3],'Usage: node test/e2e.mjs <artifact-directory> <DSH entry> [exact baseline receipt]');
const entry=await realpath(resolve(process.argv[3]));
const preload=fileURLToPath(new URL('../lib/no-console-window.cjs',import.meta.url));
const native=windowsAdapter(), created=[];
const adapter={...native,async inventory(){
  const result=await native.inventory();
  // This exemption exists only in the owned, virgin-home harness. The live producer is unchanged
  // from before the random test home existed, and was never a child of this run. No generic allowlist.
  return {...result,processes:result.processes.filter(row=>!sameIdentity(row,baseline))};
},async terminate(identity){assert.notEqual(identity.pid,baseline?.pid);assert.ok(identity.commandLine.includes(home));record('owned-terminate',{pid:identity.pid,creationKey:identity.creationKey});await native.terminate(identity);}};
const port=await (async()=>{const reserve=createServer();reserve.listen(0,'127.0.0.1');await once(reserve,'listening');const p=reserve.address().port;await new Promise(r=>reserve.close(r));assert.ok(![3079,3080,3081].includes(p));return p;})();
const hubErrors=[];
let hub;
file('../'+root.split(/[\\/]/).pop()+'-pointer.json',{root,home,pid:process.pid});
writeFileSync(join(parent,'active-p1.json'), JSON.stringify({root,home,pid:process.pid,port}));
async function wait(get,ms=50_000){const until=Date.now()+ms;while(Date.now()<until){const value=await get();if(value)return value;await nap(450);}throw Error('E2E readiness deadline exceeded');}
const go=async (what)=>{while(hub.supervisor.isBusy())await nap(200);return hub.supervisor.action(what);};
const state=()=>JSON.parse(readFileSync(hubPaths(home).state,'utf8')).instances.web;
try {
  assert.equal(existsSync(home),false);
  assert.ok(!baseline||sameIdentity(await native.inspect(baseline.pid),baseline),'Production identity changed before test');
  hub=await serveHub({home,port,entry,dshNode:process.execPath,env,adapter,onError:e=>{hubErrors.push(e.message);record('hub-error',{message:e.message});}});
  const paths=hub.paths;for(const d of paths.directories)assert.ok(existsSync(d),d);
  assert.equal(hub.supervisor.view().status,'STOPPED');assert.equal(state().process,null);
  await assert.rejects(serveHub({home,port,adapter,entry,env}),{code:'EADDRINUSE'});
  record('bootstrap',{port,status:hub.supervisor.view().status,dirs:paths.directories});
  const create=spawnSync(process.execPath,['--require',preload,entry,'--profile','web','--dump-config'],{cwd:root,env,windowsHide:true,timeout:30000,encoding:'utf8'});
  writeFileSync(join(root,'create-profile.log'),(create.stdout??'')+'\n'+(create.stderr??''));assert.equal(create.status,0);
  const url=await hub.launchUrl();file('browser-ready.json',{url,port,home});
  const automatic=process.env.BBFF_P1_AUTO==='1';
  const signIn=async link=>{const r=await fetch(link,{redirect:'manual'});assert.equal(r.status,303);const cookie=r.headers.get('set-cookie');assert.ok(cookie.includes('HttpOnly')&&cookie.includes('SameSite=Strict'));assert.equal((await fetch(link,{redirect:'manual'})).status,401);return cookie.split(';')[0];};
  let cookie;
  const apiAction=async name=>{const origin=`http://127.0.0.1:${port}`;const r=await fetch(origin+'/api/v1/instances/web/actions',{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({action:name})});record('http-action',{nameRequested:name,status:r.status});assert.equal(r.status,202);};
  if(automatic){cookie=await signIn(url);await apiAction('start');}
  const tracker=setInterval(()=>{const p=state().process;if(p&&!created.some(x=>sameIdentity(p,x))){created.push(p);record('observed-child',{pid:p.pid,creationKey:p.creationKey,sessionId:p.sessionId});}},250);tracker.unref();
  try {
    await wait(()=>hub.supervisor.view().status==='READY',180_000);
    const initial=state();assert.ok(initial.process);const log=readFileSync(paths.generation(initial.launch.generation).log,'utf8');const token=parseLaunchToken(log,initial.backendPort);assert.ok(token);
    record('ready',{pid:initial.process.pid,creationKey:initial.process.creationKey,port:initial.backendPort});
    file('native-ready.json',{url:`http://127.0.0.1:${initial.backendPort}/?token=${token}`,pid:initial.process.pid});
    // Browser opens native app; separate sentinel owns the forced-crash portion so browser checks are stable.
    if(!automatic)await wait(()=>existsSync(join(root,'native-done')),180_000);
    while(hub.supervisor.isBusy())await nap(200);
    await adapter.terminate(initial.process);
    const replacement=await wait(()=>{const r=state();return hub.supervisor.view().status==='READY'&&r.process?.pid!==initial.process.pid&&r;},85_000);
    const old=await native.inspect(initial.process.pid);assert.ok(!sameIdentity(old,initial.process));
    const inv=await adapter.inventory();assert.equal(inv.processes.filter(p=>p.commandLine?.includes(home)&&p.commandLine.includes('--profile web')).length,1);
    record('auto-relaunch',{oldPid:initial.process.pid,newPid:replacement.process.pid,failures:replacement.retry.consecutiveFailures});
    await hub.close();
    const still=await native.inspect(replacement.process.pid);assert.ok(sameIdentity(still,replacement.process));
    hub=await serveHub({home,port,entry,dshNode:process.execPath,env,adapter});await wait(()=>hub.supervisor.view().status==='READY');
    assert.ok(sameIdentity(state().process,replacement.process));record('adopt',{pid:replacement.process.pid,creationKey:replacement.process.creationKey});
    file('recovery-ready.json',{pid:replacement.process.pid,port});
    if(automatic){
      await apiAction('restart');
      const restarted=await wait(()=>{const r=state();return hub.supervisor.view().status==='READY'&&r.process?.pid!==replacement.process.pid&&r;},85000);
      assert.ok(!sameIdentity(await native.inspect(replacement.process.pid),replacement.process));
      record('operator-restart',{oldPid:replacement.process.pid,newPid:restarted.process.pid});
      await apiAction('stop');await wait(()=>hub.supervisor.view().status==='STOPPED');
      await nap(6500);assert.equal(state().process,null);assert.ok(!sameIdentity(await native.inspect(restarted.process.pid),restarted.process)); record('operator-stop',{oldPid:restarted.process.pid,status:hub.supervisor.view().status});
    }else await wait(()=>existsSync(join(root,'browser-done')),180_000);
    assert.equal(hub.supervisor.view().status,'STOPPED');assert.equal(state().desired,'stopped');
  }finally{clearInterval(tracker);}
}catch(e){record('failure',{message:e.message,stack:e.stack});process.exitCode=1;}
finally {
  try {
    if(hub){const row=state();if(row.process&&!created.some(x=>sameIdentity(row.process,x)))created.push(row.process);if(row.launch)await go('stop');await hub.close();}
    for(const p of created){const current=await native.inspect(p.pid);if(sameIdentity(current,p))await adapter.terminate(p);assert.ok(!sameIdentity(await native.inspect(p.pid),p));}
    const inventory=await native.inventory();const remaining=inventory.processes.filter(p=>p.commandLine?.includes(home));
    assert.deepEqual(remaining,[]);assert.ok(!baseline||sameIdentity(await native.inspect(baseline.pid),baseline));
    file('finished.json',{exit:process.exitCode??0,productionUnchanged:true,remaining,created:created.map(({pid,creationKey})=>({pid,creationKey})),hubErrors});
  }catch(error){record('cleanup-error',{message:error.message});throw error;}
}
