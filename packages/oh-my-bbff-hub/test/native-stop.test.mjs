import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {access,mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {hubPaths} from '../lib/hub-paths.js';
import {createLaunchOps} from '../lib/launch.mjs';
import {makeHandleAdapter,waitProcessExit} from '../lib/native-handle.mjs';
import {initShutdown,requestDshShutdown,retireShutdown,stopDshHandle} from '../lib/native-stop.mjs';
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
const preload=fileURLToPath(new URL('../lib/no-console-window.cjs',import.meta.url));
const opts={skip:process.platform!=='win32',timeout:20000};
async function instance(t,kind){
  await mkdir(area,{recursive:true});const root=await mkdtemp(join(area,'private-stop-')), paths=hubPaths(root), generation=randomUUID();
  await mkdir(paths.run,{recursive:true});const lease=join(root,'fixture.lease');await writeFile(lease,'owned fixture');
  const config=kind==='legacy'?{}:await initShutdown(paths,generation), env={...process.env,...config};
  const dispose=kind==='graceful'?`require('node:fs').unlinkSync(${JSON.stringify(lease)});process.exit(0);`:'';
  const child=spawn(process.execPath,['--require',preload,'-e',`process.on('SIGTERM',()=>{${dispose}});setInterval(()=>{},200);`],{env,cwd:root,detached:true,windowsHide:true,stdio:'ignore'});
  const exited=once(child,'exit'), handles=makeHandleAdapter();let h;
  t.after(async()=>{h?.close();if(child.exitCode===null&&child.signalCode===null){child.kill();await exited;}});
  await once(child,'spawn');h=handles.open(child.pid);assert.ok(h);const row={process:h.metadata(),launch:{generation},backendPort:0};
  let endpoint;
  if(config.BBFF_SHUTDOWN_ENDPOINT){
    const end=Date.now()+5000;
    while(Date.now()<end){try{endpoint=JSON.parse(await readFile(config.BBFF_SHUTDOWN_ENDPOINT,'utf8'));break;}catch(e){if(e.code!=='ENOENT')throw e;await delay(50);}}
    assert.equal(endpoint?.pid,child.pid);
  }
  return {row,handles,lease,h,endpoint,paths,exited};
}

test('private shutdown refuses unauthenticated callers and runs dispose before graceful exit',opts,async t=>{
  const f=await instance(t,'graceful');
  const refused=await fetch(`http://127.0.0.1:${f.endpoint.port}/shutdown`,{method:'POST',headers:{Authorization:'Bearer unrelated'},signal:AbortSignal.timeout(3000)});
  assert.equal(refused.status,403);assert.equal(f.h.active(),true);await access(f.lease);
  const result=await stopDshHandle({handles:{...f.handles,scan:()=>assert.fail('Acknowledged graceful exit must not scan descendants')},row:f.row,filetime:f.h.filetime,requestGrace:()=>requestDshShutdown(f.paths,f.row)});
  assert.deepEqual(result,{mode:'graceful'});assert.deepEqual(await f.exited,[0,null]);await assert.rejects(access(f.lease),{code:'ENOENT'});
  await retireShutdown(f.paths,f.row.launch.generation);
});

test('a hung authenticated child waits bounded grace, then stops; a legacy hard fallback is labeled',opts,async t=>{
  for(const [kind,mode] of [['hung','forced'],['legacy','legacy-forced']]){
    const f=await instance(t,kind), t0=Date.now();
    const status=await stopDshHandle({handles:f.handles,row:f.row,filetime:f.h.filetime,requestGrace:()=>requestDshShutdown(f.paths,f.row),graceMs:250});
    assert.deepEqual(status,{mode});assert.equal(f.h.active(),false);await access(f.lease);
    if(kind==='hung')assert.ok(Date.now()-t0>=250);
  }
});

test('missing or malformed graceful endpoint forces immediately, and unreadable descendants do not block stop',async()=>{
  for(const requestGrace of [async()=>({ack:false,legacy:false}),async()=>{throw Error('malformed receipt');}]){
    let live=true;const events=[], row={process:{pid:1,creationKey:'1',ownerId:'fixture',sessionId:2}};
    const root={pid:1,filetime:'100',active:()=>live,terminate:()=>{events.push('terminate');live=false;},close:()=>events.push('close')};
    const handles={open(pid){if(pid===1)return root;throw Error('unreadable child');},scan(reason){events.push(reason);return [{pid:2,parentPid:1}];}};
    const wait=async(h,ms)=>{assert.equal(ms,75,'no grace wait without acknowledgement');return !h.active();};
    assert.deepEqual(await stopDshHandle({handles,row,requestGrace,wait,forceMs:75}),{mode:'forced'});
    assert.deepEqual(events,['stop-descendants','terminate','close']);
  }
});

test('forced root stop succeeds even if descendant scan fails or a child survives',async()=>{
  for(const scanFails of [true,false]){
    let live=true, rootSignals=0, childSignals=0, closed=0;
    const row={process:{pid:11,creationKey:'1',ownerId:'fixture',sessionId:2}};
    const root={pid:11,filetime:'100',active:()=>live,terminate:()=>{rootSignals++;live=false;},close(){}};
    const child={pid:12,filetime:'120',active:()=>true,metadata:()=>({...row.process,parentPid:11}),terminate:()=>childSignals++,close:()=>closed++};
    const handles={open:pid=>pid===11?root:child,scan(){if(scanFails)throw Error('snapshot unavailable');return [{pid:12,parentPid:11}];}};
    const result=await stopDshHandle({handles,row,requestGrace:async()=>({ack:false}),wait:async p=>!p.active()});
    assert.equal(rootSignals,1);assert.equal(live,false);assert.equal(result.mode,'forced');assert.match(result.warning,/descendant/i);
    assert.equal(childSignals,scanFails?0:1);assert.equal(closed,scanFails?0:2);
  }
});

test('failed capture terminates only the ChildProcess the Hub spawned',opts,async t=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'capture-failure-'))), generation=randomUUID();
  for(const d of [paths.run,paths.cwd,paths.logs])await mkdir(d,{recursive:true});
  const real=makeHandleAdapter();let child;
  const ops=createLaunchOps({paths,adapter:{handles:{open(pid){child=real.open(pid);throw Error('injected capture failure');}}}});
  t.after(async()=>{try{
    if(child?.active()){const stop=real.open(child.pid,{filetime:child.filetime,signal:true});
      try{stop?.terminate();if(stop)assert.ok(await waitProcessExit(stop,5000));}finally{stop?.close();}}
  }finally{child?.close();}});
  await assert.rejects(ops.spawn({generation,exe:process.execPath,args:['-e','setTimeout(()=>{},6000)']}),/injected capture failure/);
  assert.ok(child);
  const until=Date.now()+2000;while(child.active()&&Date.now()<until)await delay(25);
  assert.equal(child.active(),false,'the owned child must exit before its natural timer');
});

test('a wrong recorded birth does not touch a live unrelated handle',opts,async t=>{
  const f=await instance(t,'legacy');
  const status=await stopDshHandle({handles:f.handles,row:f.row,filetime:(BigInt(f.h.filetime)-1n).toString(),requestGrace:()=>{throw Error('wrong actor must never receive a request');}});
  assert.equal(status.mode,'gone');assert.equal(f.h.active(),true);
});
