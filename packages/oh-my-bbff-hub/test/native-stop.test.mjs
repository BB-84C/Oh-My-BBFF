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
import {makeHandleAdapter} from '../lib/native-handle.mjs';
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
  const result=await stopDshHandle({handles:f.handles,row:f.row,filetime:f.h.filetime,requestGrace:()=>requestDshShutdown(f.paths,f.row)});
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

test('a wrong recorded birth does not touch a live unrelated handle',opts,async t=>{
  const f=await instance(t,'legacy');
  const status=await stopDshHandle({handles:f.handles,row:f.row,filetime:(BigInt(f.h.filetime)-1n).toString(),requestGrace:()=>{throw Error('wrong actor must never receive a request');}});
  assert.equal(status.mode,'gone');assert.equal(f.h.active(),true);
});
