import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,realpath} from 'node:fs/promises';
import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {serveHub} from '../lib/hub.mjs';
import {windowsAdapter,sameIdentity} from '../lib/windows.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {readSettings} from '../lib/hub.mjs';
const enabled=process.platform==='win32'&&process.env.DSH_HUB_NATIVE_TEST_ENTRY&&process.env.DSH_HUB_NATIVE_TEST_SCRATCH;
const wait=async fn=>{const end=Date.now()+120_000;while(Date.now()<end){const result=await fn();if(result)return result;await delay(300);}throw Error('Native direct-open readiness deadline');};

test('protected native startup log enables Direct Open after Hub restart, but the old token fails after DSH restart',{skip:!enabled,timeout:360_000},async()=>{
  const target=process.env.DSH_HUB_NATIVE_TEST_SCRATCH;await mkdir(target,{recursive:true});
  const scratch=await realpath(target);assert.match(scratch,/\.dsh[\\/]artifacts[\\/]next-gen-hub[\\/]multi-profile[\\/]rehearsal[\\/]/i);
  const root=await mkdtemp(join(scratch,'direct-')),home=join(root,'home'),tmp=join(root,'tmp');
  const entry=await realpath(process.env.DSH_HUB_NATIVE_TEST_ENTRY), exec=promisify(execFile);
  const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>['SYSTEMROOT','WINDIR','COMSPEC','PATH','PATHEXT','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','USERNAME','USERDOMAIN','SYSTEMDRIVE','NUMBER_OF_PROCESSORS'].includes(k.toUpperCase()))),DSH_HOME:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,HOME:join(root,'user'),USERPROFILE:join(root,'user'),APPDATA:join(root,'user','roaming'),LOCALAPPDATA:join(root,'user','local'),DO_NOT_TRACK:'1',DSH_TELEMETRY_DISABLED:'1'};
  for(const dir of [tmp,env.APPDATA,env.LOCALAPPDATA])await mkdir(dir,{recursive:true});
  const drives=['C:\\','D:\\'].map(d=>[d,readdirSync(d).sort()]);
  const reserve=createServer().listen(0,'127.0.0.1');await once(reserve,'listening');const port=reserve.address().port;assert.ok(![3079,3080,3081,3082,3083,3084].includes(port));await new Promise(r=>reserve.close(r));
  const origin=`http://127.0.0.1:${port}`, paths=hubPaths(home), native=windowsAdapter();
  // Only the run-owned fixture is in scope for offline mutation or signaling.
  const ours=id=>id.commandLine?.toLowerCase().includes(home.toLowerCase());
  const scoped=s=>({...s,processes:s.processes.filter(ours),uninspectablePids:[]});
  const adapter={...native,inventory:async()=>scoped(await native.inventory()),census:async p=>scoped(await native.census(p)),async terminate(id){assert.ok(ours(id));await native.terminate(id);}};
  let hub,cookie;
  const boot=()=>serveHub({home,port,entry,env,adapter});
  const request=(p,method='GET')=>fetch(origin+'/api/v1/instances'+p,{method,redirect:'manual',headers:{Origin:origin,Cookie:cookie},signal:AbortSignal.timeout(5000)});
  const ready=()=>wait(async()=>{const r=await request('');return r.ok&&(await r.json()).instances[0].can?.openDirect===true;});
  async function link(){const r=await request('/web/open-direct','POST');assert.equal(r.status,200);const u=new URL((await r.json()).url);assert.equal(u.hostname,'127.0.0.1');assert.ok(/^[A-Za-z0-9_-]{43}$/.test(u.searchParams.get('token')??''));return u;}
  async function use(url){const r=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(5000)});await r.body?.cancel();return r.status;}
  async function action(what){await wait(()=>!hub.supervisor.isBusy());assert.notEqual(await hub.supervisor.action(what),false);}
  async function safeRead(secret){for(const p of ['', '/web/logs']){const r=await request(p);assert.equal(r.status,200);assert.ok(!(await r.text()).includes(secret),'protected credential appeared on a regular route');}}
  try{
    await exec(process.execPath,[entry,'--profile','web','--dump-config'],{env,cwd:root,windowsHide:true,timeout:30000,maxBuffer:2**20});
    hub=await boot();const signed=await fetch(await hub.launchUrl(),{redirect:'manual'});assert.equal(signed.status,303);cookie=signed.headers.get('set-cookie').split(';')[0];await signed.body?.cancel();
    const stopped=await request('/web/open-direct','POST');assert.equal(stopped.status,409);assert.equal((await stopped.json()).code,'NOT_READY');
    await action('start');await ready();const first=(await readSettings(home)).instances.web;
    const url=await link(), secret=url.searchParams.get('token');assert.equal(Number(url.port),first.backendPort);
    const raw=await readFile(paths.generation(first.launch.generation).log,'utf8');assert.ok(raw.includes(secret));await safeRead(secret);
    await hub.close();hub=null;assert.equal(await use(url),303,'direct link is native, independent of Hub');
    hub=await boot();await ready();const adopted=(await readSettings(home)).instances.web;
    assert.ok(sameIdentity(adopted.process,first.process));assert.ok((await link()).href===url.href,'same DSH generation after Hub restart');
    await action('restart');await ready();const second=(await readSettings(home)).instances.web, newer=await link();
    assert.notEqual(second.launch.generation,first.launch.generation);assert.ok(newer.searchParams.get('token')!==secret,'DSH restart must issue a new credential');
    assert.equal(await use(newer),303);newer.searchParams.set('token',secret);
    assert.notEqual(await use(newer),303,'retired credential must fail against the new process even at its authoritative address');
    await safeRead(secret);await action('stop');assert.equal((await request('/web/open-direct','POST')).status,409);
  }finally{
    if(hub)try{if((await readSettings(home)).instances.web.launch)await action('stop');}catch{/* reconcile the owned identity below */}finally{await hub.close();}
    const final=(await readSettings(home).catch(e=>{if(e.code==='ENOENT')return null;throw e;}))?.instances.web?.process;
    if(final&&sameIdentity(await native.inspect(final.pid),final))await adapter.terminate(final);
    assert.equal((await adapter.inventory()).processes.length,0,'fixture left an owned DSH alive');
    for(const [d,names] of drives)assert.deepEqual(readdirSync(d).sort(),names,'Drive root changed');
  }
});
