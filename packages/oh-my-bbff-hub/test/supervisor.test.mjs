import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {hubPaths} from '../lib/hub-paths.js';
import {openState} from '../lib/state.mjs';
const absent=async p=>import(p).catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL(p,import.meta.url).href)return {};throw e;});
const {makeSupervisor}=await absent('../lib/supervisor.mjs');
const {buildArgv,parseLaunchToken,redactLog,matchesSpec}=await absent('../lib/launch.mjs');
const dir=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
const digest='a'.repeat(64);
function identity(pid) {return {pid,creationKey:`time-${pid}`,executable:'node.exe',commandLine:`node bin ${pid}`,sessionId:1,ownerId:'s-1'};}
async function fixture(options={}) {
  let now=Date.now(); const paths=hubPaths(await mkdtemp(join(await mkdir(dir,{recursive:true})||dir,'unit-super-')));
  const store=await openState(paths,41212,{now:()=>now});let live=null, serial=1, starts=0, stops=0, health=true, foreign=false, mm=0;
  const ops={async reconcile(row){return live ? {state:'owned',identity:live} : {state:foreign?'conflict':'gone'};},async preflight(){if(foreign)throw Object.assign(Error('foreign'),{code:'CONFLICT'});},async prepare(gen){return {port:42212+serial,digest};},async spawn(){starts++;live=identity(serial++);return live;},async terminate(expected){stops++;if(live?.pid!==expected.pid)throw Error('refused');live=null;},async probe(){return {healthy:health,rss: mm};},async log(){return [];}};
  const deps={store,ops,now:()=>now,...options}; const ctl=makeSupervisor(deps);
  return {ctl,store,ops,deps,live:()=>live,counts:()=>[starts,stops],exit:()=>{live=null;},health:v=>{health=v;},foreign:v=>{foreign=v;},advance:n=>now+=n,memory:n=>{mm=n;}};
}
test('launch argv puts patch before web flags and derives exact process match',()=>{
  const args=buildArgv({shim:'C:/shim.cjs',entry:'C:/Program Files/dsh/bin.js',overlay:'C:/hub/generation.yml',port:41741,heapMiB:4096,authorities:['example.invalid:123']});
  assert.deepEqual(args.slice(0,8),['--require','C:/shim.cjs','--max-old-space-size=4096','C:/Program Files/dsh/bin.js','--profile','web','--patch','C:/hub/generation.yml']);
  assert.ok(args.indexOf('--port')>args.indexOf('--patch'));assert.ok(!args.includes('--public-url'));
  const exe='C:/Program Files/node.exe'; const record={...identity(1),executable:exe, commandLine:`"${exe}" ${args.map(s=>s.includes(' ')?`"${s}"`:s).join(' ')}`};
  assert.ok(matchesSpec(record,{exe,args}));assert.ok(!matchesSpec({...record,commandLine:record.commandLine+' other'},{exe,args}));
});
test('parses native token only on allocated authority and redacts logs',()=>{
  const token='A'.repeat(40);const line=`notice\ndsh web: http://127.0.0.1:41741/?token=${token}\n`;
  assert.equal(parseLaunchToken(line,41741),token);assert.equal(parseLaunchToken(line,41742),null);
  assert.ok(!redactLog(line).includes(token));assert.ok(!redactLog('Authorization: Bearer S3CrEt').includes('S3CrEt'));
});
test('fresh does not spawn, concurrent starts produce one process, exact owned generation is adopted',async()=>{
  const f=await fixture();await f.ctl.tick();assert.equal(f.ctl.view().status,'STOPPED');assert.deepEqual(f.counts(),[0,0]);
  await Promise.allSettled([f.ctl.action('start'),f.ctl.action('start')]);await f.ctl.tick();assert.equal(f.ctl.view().status,'READY');assert.deepEqual(f.counts(),[1,0]);
  const next=makeSupervisor(f.deps);await next.tick();assert.equal(next.view().pid,f.live().pid);assert.deepEqual(f.counts(),[1,0]);
});
test('one operator stop waits behind an in-flight health sample rather than bouncing',async()=>{
  const f=await fixture();await f.ctl.action('start');let resume,entered;
  const ready=new Promise(resolve=>{entered=resolve;});
  f.ops.probe=()=>new Promise(resolve=>{resume=resolve;entered();});
  const tick=f.ctl.tick();await ready;
  const stop=f.ctl.action('stop');stop.catch(()=>{});resume({healthy:true});await tick;await stop;
  assert.deepEqual(f.counts(),[1,1]);assert.equal(f.ctl.view().status,'STOPPED');
});
test('unexpected exit backs off, stop cancels retry and foreign identity is never signalled',async()=>{
  const f=await fixture();await f.ctl.action('start');await f.ctl.tick();f.exit();await f.ctl.tick();
  assert.equal(f.ctl.view().status,'BACKOFF');assert.equal(f.store.snapshot().instances.web.retry.consecutiveFailures,1);
  await f.ctl.action('stop');f.advance(20000);await f.ctl.tick();assert.deepEqual(f.counts(),[1,0]);
  f.foreign(true);await f.ctl.action('start');assert.equal(f.ctl.view().status,'BLOCKED');assert.deepEqual(f.counts(),[1,0]);
});
test('temporary start refusal is persisted and rechecked shortly without waiting on advisory census',async()=>{
  const f=await fixture();let checks=0;
  f.ops.preflight=async()=>{checks++;if(checks===1)throw Object.assign(Error('transient writer check'),{code:'CONFLICT'});};
  assert.equal(await f.ctl.action('start'),false);assert.equal(checks,1);assert.deepEqual(f.counts(),[0,0]);
  const issue=f.store.snapshot().instances.web.startIssue;
  assert.equal(issue.code,'CONFLICT');assert.equal(issue.phase,'preflight');assert.ok(Date.parse(issue.atUtc));assert.match(issue.message,/writer/);
  await f.ctl.tick();assert.equal(checks,1);
  f.advance(5500);await f.ctl.tick();assert.equal(checks,2);assert.deepEqual(f.counts(),[1,0]);
});
test('replacement only follows durable exact-generation exit evidence',async()=>{
  const f=await fixture();await f.ctl.action('start');const previous=f.store.snapshot().instances.web;
  f.exit();await f.ctl.tick();
  const gone=f.store.snapshot().instances.web.lastExit;assert.equal(gone.generation,previous.launch.generation);assert.equal(gone.pid,previous.process.pid);assert.equal(gone.code,'PROCESS_EXITED');
  f.advance(2000);await f.ctl.tick();assert.deepEqual(f.counts(),[2,0]);
  assert.deepEqual(f.store.snapshot().instances.web.lastExit,gone);
});

test('only a verified healthy generation promotes its model provider set, and Stop preserves it',async()=>{
  const f=await fixture();const prepare=f.ops.prepare;
  f.ops.prepare=async(...args)=>({...await prepare(...args),providerIds:['fixture-provider']});
  await f.ctl.action('start');assert.equal(f.store.snapshot().instances.web.lastModelProviders,undefined);
  f.health(false);await f.ctl.tick();assert.equal(f.store.snapshot().instances.web.lastModelProviders,undefined);
  f.health(true);await f.ctl.tick();const before=f.store.snapshot().instances.web;
  assert.deepEqual(before.lastModelProviders,{generation:before.launch.generation,ids:['fixture-provider']});
  await f.ctl.action('stop');assert.deepEqual(f.store.snapshot().instances.web.lastModelProviders,before.lastModelProviders);
  f.ops.prepare=prepare; // warning-only launch supplies no comparable provider projection
  await f.ctl.action('start');await f.ctl.tick();
  assert.notEqual(f.store.snapshot().instances.web.launch.generation,before.launch.generation);
  assert.equal(f.ctl.view().status,'READY');
  assert.deepEqual(f.store.snapshot().instances.web.lastModelProviders,before.lastModelProviders);
});

test('model composition refusal keeps the active generation while plain Stop remains available',async()=>{
  const f=await fixture();await f.ctl.action('start');await f.ctl.tick();
  const before=f.store.snapshot().instances.web;
  f.ops.verifyNextLaunch=async()=>{throw Object.assign(Error('Fix the configured model provider.'),{code:'MODEL_PROVIDER_UNAVAILABLE',status:409});};
  await assert.rejects(f.ctl.action('restart'),{code:'MODEL_PROVIDER_UNAVAILABLE'});
  assert.equal(f.ctl.view().status,'READY');assert.deepEqual(f.store.snapshot().instances.web,before);assert.deepEqual(f.counts(),[1,0]);
  await f.ctl.action('stop');assert.deepEqual(f.counts(),[1,1]);
});

test('restart waits for verified stop and hung/high-memory child is never auto-killed',async()=>{
  const f=await fixture({memoryLimit:100});await f.ctl.action('start');await f.ctl.tick();let old=f.live().pid;
  f.health(false);f.memory(200);for(let i=0;i<3;i++){f.advance(5000);await f.ctl.tick();}
  assert.equal(f.ctl.view().status,'UNHEALTHY');assert.equal(f.ctl.view().memory.alert,true);assert.deepEqual(f.counts(),[1,0]);
  f.ops.terminate=async()=>{throw Error('unverified');};await f.ctl.action('restart');assert.equal(f.ctl.view().status,'CONFLICT');assert.equal(f.live().pid,old);assert.deepEqual(f.counts(),[1,0]);
});
