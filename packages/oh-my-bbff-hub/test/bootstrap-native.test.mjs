import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {waitProcessExit} from '../lib/native-handle.mjs';
import {createServer} from 'node:net';
import {access,cp,lstat,mkdir,mkdtemp,readFile,realpath,rename,symlink,unlink,writeFile} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {serveHub} from '../lib/hub.mjs';
import manifest from '../package.json' with {type:'json'};
import {hubPaths} from '../lib/hub-paths.js';
import {newInstance,openState} from '../lib/state.mjs';
import {openAuth} from '../lib/auth.mjs';
import {nativeProfileRunner} from '../lib/profiles.mjs';
import {windowsAdapter} from '../lib/windows.mjs';
import {nativeFixtureActors} from './native-fixture-actors.mjs';
import {ensureAdminGrant} from '../lib/admin-provision.mjs';

const exec=promisify(execFile),native=process.env.DSH_HUB_NATIVE_TEST_ENTRY;
const area=testScratch('bootstrap-native');
const settings={skip:!native||process.platform!=='win32',timeout:120_000};
const read=async p=>JSON.parse(await readFile(p,'utf8'));
async function port(){
  for(let i=0;i<32;i++){
    // Windows may allocate from an unusually low dynamic range. Keep browser
    // fixtures away from Fetch's unsafe-port list and from the live Hub.
    const s=createServer(), p=randomInt(42000,49000);
    s.listen({port:p,host:'127.0.0.1',exclusive:true});
    try{await once(s,'listening');}catch(e){if(['EADDRINUSE','EACCES'].includes(e.code))continue;throw e;}
    await new Promise(r=>s.close(r));return p;
  }
  throw Error('No browser-safe test port');
}
async function fixture(t,{registry}={}){
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'native-'))), tmp=join(home,'tmp');await mkdir(tmp);
  assert.equal(dirname(home),await realpath(area));
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERNAME|USERDOMAIN|NUMBER_OF_PROCESSORS)$/i.test(key))), DSH_HOME:home,HOME:home,APPDATA:home,LOCALAPPDATA:home,USERPROFILE:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,npm_config_store_dir:join(home,'store'),npm_config_cache:join(home,'npm-cache'),DSH_TELEMETRY_DISABLED:'1',NO_COLOR:'1'};
  if(registry){assert.ok(registry==='https://registry.npmjs.org/'||/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(registry));env.npm_config_registry=registry;const rc=join(home,'empty.npmrc');await writeFile(rc,'',{flag:'wx'});env.npm_config_userconfig=rc;env.npm_config_globalconfig=rc;}
  const hubPort=await port(), escapePort=await port(), paths=hubPaths(home), origin=`http://127.0.0.1:${hubPort}`;
  const raw=windowsAdapter(), actors=nativeFixtureActors(raw), owned=x=>actors.owns(x)||x.commandLine?.toLowerCase().includes(home.toLowerCase());
  const adapter={...raw,async inventory(reason){const s=await raw.inventory(reason);return {...s,processes:s.processes.filter(owned),uninspectablePids:[]};}};
  let hub, reloaded=false, closing;
  const cli=(args,patch={})=>exec(process.execPath,[native,...args],{cwd:home,env:{...env,...patch},windowsHide:true,timeout:85000,maxBuffer:4*1024*1024});
  const run=nativeProfileRunner({home,entry:native,env});
  const restart=async()=>{await closing;reloaded=false;hub=await serveHub({home,port:hubPort,publicPort:escapePort,entry:native,adapter,env,launchOps:actors.launchOps,onError:e=>t.diagnostic(`Hub fixture: ${e.code??e.name}: ${e.stack}`),bootstrapReload:()=>{const previous=hub;closing=previous.close().then(()=>{reloaded=true;});}});};
  t.after(async()=>{
    try{await hub?.close();}finally{await actors.dispose();}
    assert.equal((await adapter.inventory()).processes.length,0,'bootstrap fixture left a DSH process alive');
  });
  let cookie;
  async function start(){await restart();if(!cookie){const r=await fetch(await hub.launchUrl(),{redirect:'manual'});assert.equal(r.status,303);cookie=r.headers.get('set-cookie').split(';',1)[0];}}
  async function req(endpoint,payload){const r=await fetch(origin+endpoint,{method:payload===undefined?'GET':'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(6000)});return {status:r.status,value:await r.json()};}
  const get=async()=>{const r=await req('/api/v1/profile-setup');assert.equal(r.status,200,JSON.stringify(r.value));return r.value;};
  const wait=async(label,fn,timeout=18000)=>{const end=Date.now()+timeout;do{const x=await fn();if(x)return x;await delay(150);}while(Date.now()<end);throw Error('Did not observe '+label);};
  async function result(receipt,{reload=false}={}){
    assert.equal(receipt.status,202,JSON.stringify(receipt.value));
    if(reload){await wait('durable setup followed by reload',()=>reloaded);await restart();}
    return wait('final operation receipt',async()=>{const s=await get();const op=s.lastOperation;return op?.id===receipt.value.operationId&&op.state!=='pending'?op:null;});
  }
  return {home,paths,env,run,cli,hubPort,escapePort,get,req,start,result,wait,actors,adapter,reopen:async()=>{await hub.close();await start();}};
}

async function stageWeb(f,pins=[]){
  await f.cli(['--profile','web','--dump-config']);
  const pkg=join(f.home,'fixture-package'), arc=join(f.home,'archives');for(const d of [pkg,arc])await mkdir(d);
  const manifest={name:'fixture-bootstrap-plugin',version:'1.2.3',type:'module',engines:{dsh:'>=0.2.2-rc.2'},dsh:{bundle:{patch:'./cordis.patch.yml'}},files:['index.js','cordis.patch.yml']};
  await writeFile(join(pkg,'package.json'),JSON.stringify(manifest));await writeFile(join(pkg,'index.js'),'export const name="fixture-bootstrap-plugin";export function apply(){}\n');
  await writeFile(join(pkg,'cordis.patch.yml'),'- insert:\n    - id: fixture-bootstrap-plugin\n      name: ./index.js\n');
  const npm=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  const env={...process.env,TMP:f.home,TEMP:f.home,TMPDIR:f.home,npm_config_cache:join(f.home,'npm-cache')};
  await exec(process.execPath,[npm,'pack','--ignore-scripts','--offline','--pack-destination',arc],{cwd:pkg,env,windowsHide:true,timeout:15000});
  await f.cli(['plugin','--profile','web','add','file:'+join(arc,'fixture-bootstrap-plugin-1.2.3.tgz').replaceAll('\\','/')]);
  for(const pin of pins)await f.cli(['plugin','--profile','web','add',pin]);
  const dir=join(f.home,'profiles','web'), patch=Buffer.from('# retained source patch bytes\r\n- id: client-hmr\r\n  disabled: true\r\n');
  await writeFile(join(dir,'cordis.patch.yml'),patch);await mkdir(join(dir,'storages'));await writeFile(join(dir,'storages','owner-fixture.txt'),'do not copy');
  return {dir,patch,manifest:await readFile(join(dir,'package.json'))};
}

async function proveManualCopy(f,profile){
  const p=await port(), cwd=join(f.home,'manual-copy-work'), legacy=join(f.home,'storages','workspace.json');await mkdir(cwd);
  const old=await readFile(legacy).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
  // Same argv as `dsh <copy>`: no Hub wrapper or --patch layer.
  const child=spawn(process.execPath,[native,profile,'--host','127.0.0.1','--port',String(p),'--no-open'],{env:f.env,cwd:f.home,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let base,held,out='',err='';child.stdout.on('data',b=>{out=(out+b).slice(-8000);});child.stderr.on('data',b=>{err=(err+b).slice(-3000);});
  try{
    await once(child,'spawn');const handles=windowsAdapter().handles;base=handles.open(child.pid);assert.equal(base?.metadata().parentPid,process.pid);
    held=handles.open(child.pid,{filetime:base.filetime,signal:true});assert.ok(held?.active());
    const url=await f.wait('manual copy listener',()=>{assert.ok(held.active(),err);return out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)/)?.[1];},30000);
    const login=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000)});assert.equal(login.status,303);
    const origin=new URL(url).origin,cookie=login.headers.get('set-cookie').split(';',1)[0];await login.body?.cancel();
    const {workspace}=await f.wait('manual native workspace write',async()=>{
      const method='workspace/create', r=await fetch(origin+'/api/'+method,{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload:{args:{request:{path:cwd}}}}),signal:AbortSignal.timeout(8000)});
      const v=(await r.json()).result;if(v?.error?.code==='gateway/service-unavailable')return null;
      assert.equal(v?.ok,true,JSON.stringify(v?.error));return v.value;
    });
    const local=await read(join(f.home,'profiles',profile,'storages','workspace.json'));
    assert.equal(local.tables.workspaces[workspace.workspaceId].path,cwd);
    assert.deepEqual(await readFile(legacy).catch(e=>e.code==='ENOENT'?null:Promise.reject(e)),old);
  }finally{try{if(held?.active())held.terminate();else if(!held&&child.exitCode===null&&child.signalCode===null)child.kill();if(held)assert.ok(await waitProcessExit(held,5000));}finally{held?.close();base?.close();}}
}

test('native configured Web: preview writes nothing; keep Web and safely clone profile setup',{...settings},async t=>{
  const f=await fixture(t), web=await stageWeb(f);await f.start();
  const s=await f.get();assert.equal(s.state,'first-run');assert.equal(s.recommendedChoice,'keep-web');
  assert.equal(s.choices.find(x=>x.id==='copy-reset-web').canPreview,false);assert.equal(s.choices.find(x=>x.id==='clean-bbff').canPreview,!!manifest.bootstrapBbffVersion);
  const preview=await f.req('/api/v1/profile-setup/preview',{action:'configure',choice:'keep-web',expectedRevision:s.revision});assert.equal(preview.status,200);assert.equal(preview.value.canApply,true);
  await assert.rejects(access(join(f.home,'profiles',preview.value.escape)),{code:'ENOENT'});
  const result=await f.result(await f.req('/api/v1/profile-setup/apply',{planId:preview.value.planId,confirm:true}),{reload:true});
  assert.equal(result.state,'succeeded',JSON.stringify(result));
  let configured=await f.get();assert.equal(configured.templateProfile,'web');assert.equal(configured.escapeProfile,preview.value.escape);
  assert.equal(configured.undo.backupVerified,true);
  const reverse=await f.req('/api/v1/profile-setup/preview',{action:'undo',receiptId:configured.undo.receiptId,expectedRevision:configured.revision});
  assert.equal(reverse.status,200,JSON.stringify(reverse.value));assert.equal(reverse.value.canApply,true,JSON.stringify(reverse.value));
  const undone=await f.result(await f.req('/api/v1/profile-setup/apply',{planId:reverse.value.planId,confirm:true}),{reload:true});
  assert.equal(undone.state,'succeeded',JSON.stringify(undone));await assert.rejects(access(join(f.home,'profiles',configured.escapeProfile)),{code:'ENOENT'});
  assert.deepEqual(await readFile(join(web.dir,'package.json')),web.manifest);
  const empty=await f.get();assert.equal(empty.state,'first-run');
  const again=await f.req('/api/v1/profile-setup/preview',{action:'configure',choice:'keep-web',expectedRevision:empty.revision});
  assert.equal((await f.result(await f.req('/api/v1/profile-setup/apply',{planId:again.value.planId,confirm:true}),{reload:true})).state,'succeeded');configured=await f.get();
  assert.deepEqual(await readFile(join(web.dir,'cordis.patch.yml')),web.patch);assert.deepEqual(await readFile(join(web.dir,'package.json')),web.manifest);
  assert.equal(await readFile(join(web.dir,'storages','owner-fixture.txt'),'utf8'),'do not copy');
  const proof=JSON.parse(await f.run(['profiles','bootstrap-recovery',configured.escapeProfile]));assert.notEqual(proof.storageRoot,join(web.dir,'storages'));
  const clone=await f.result(await f.req('/api/v1/profiles',{profile:'work-copy',source:{kind:'profile',profile:'web'},expectedRevision:configured.revision}));
  assert.equal(clone.state,'succeeded',JSON.stringify(clone));const copy=join(f.home,'profiles','work-copy');
  const copyPatch=join(copy,'cordis.patch.yml'), persisted=await readFile(copyPatch);
  assert.ok(persisted.subarray(0,web.patch.length).equals(web.patch));
  assert.match(persisted.toString('utf8'),/root: !!js ctx\.get\('profileContext'\)\.dir \+ '\/storages'/);
  await assert.rejects(access(join(copy,'storages','owner-fixture.txt')),{code:'ENOENT'});
  // Reproduce a pre-0.8.9 A copy: same Hub metadata, source patch only.
  // Inject a junction first. Repair must not persist a path into Web's store.
  await writeFile(copyPatch,web.patch);
  const root=join(copy,'storages'), parked=join(copy,'parked-fixture-store'), webRoot=join(f.home,'storages');
  await mkdir(webRoot,{recursive:true});await rename(root,parked);await symlink(webRoot,root,'junction');
  try{await f.reopen();assert.deepEqual(await readFile(copyPatch),web.patch);}
  finally{assert.ok((await lstat(root)).isSymbolicLink());assert.equal(await realpath(root),await realpath(webRoot));await unlink(root);await rename(parked,root);}
  await f.reopen();assert.deepEqual(await readFile(copyPatch),persisted);
  const repaired=await lstat(copyPatch,{bigint:true});
  await f.reopen();
  assert.deepEqual(await readFile(copyPatch),persisted);
  assert.equal((await lstat(copyPatch,{bigint:true})).ino,repaired.ino,'repair must not atomically replace an already-correct patch');
  await proveManualCopy(f,'work-copy');
  const webFile=join(web.dir,'cordis.patch.yml');
  await writeFile(webFile,Buffer.concat([web.patch,Buffer.from("- id: storage-json\n  config:\n    root: !!js dshHomePath('custom-store')\n")]));
  try{
    const start=await f.req('/api/v1/instances/web/actions',{action:'start'});assert.equal(start.status,202);
    const verdict=await f.wait('typed kept Web storage refusal',async()=>{
      const r=await f.req('/api/v1/operations/'+start.value.operationId);return r.value.state!=='pending'&&r.value;
    });
    assert.equal(verdict.state,'failed');assert.equal(verdict.error.code,'KEEP_WEB_CUSTOM_STORAGE');
    assert.match(verdict.error.message,/custom storage root/);assert.equal((await read(f.paths.state)).instances.web.process,null);
    // Clear the desired-running retry before restoring the known-good patch.
    const stop=await f.req('/api/v1/instances/web/actions',{action:'stop'});
    assert.ok([200,202].includes(stop.status),JSON.stringify(stop));
    await f.wait('failed Web boot left explicitly stopped',async()=>{
      const r=(await read(f.paths.state)).instances.web;return r.desired==='stopped'&&!r.launch;
    });
  }finally{await writeFile(webFile,web.patch);}
  assert.deepEqual((await read(join(copy,'package.json'))).dependencies,(await read(join(web.dir,'package.json'))).dependencies);
  assert.deepEqual((await read(join(copy,'package.json'))).dsh.profile.bundles,(await read(join(web.dir,'package.json'))).dsh.profile.bundles);
  const state=await read(f.paths.state);assert.equal(state.instances['work-copy'].desired,'stopped');assert.equal(state.instances['work-copy'].launch,null);assert.deepEqual(state.workspaceRules,[]);
  const marked=await f.get(), op=await f.result(await f.req('/api/v1/profile-setup/template',{profile:'work-copy',expectedRevision:marked.revision}));
  assert.equal(op.state,'succeeded');assert.equal((await f.get()).templateProfile,'work-copy');assert.deepEqual(await readFile(copyPatch),persisted);
  const target=`/api/v1/instances/${configured.escapeProfile}/actions`;
  assert.equal((await f.req(target,{action:'start'})).status,202);
  await f.wait('independent clean recovery READY',async()=>{
    const reply=await f.req('/api/v1/instances');assert.equal(reply.status,200,JSON.stringify(reply.value));
    const x=reply.value.instances.find(r=>r.profile===configured.escapeProfile);
    if(['FAILED','CONFLICT','BLOCKED'].includes(x.status))throw Error(x.lastError??x.status);
    return x.status==='READY'&&x.can.open;
  },45_000);
  assert.equal(f.actors.count(),1,'retain recovery handle even though stock argv has no home path');
  assert.equal((await read(f.paths.state)).instances.web.publicPort,f.escapePort);
  assert.equal((await read(f.paths.state)).instances.web.process,null);
  assert.equal((await f.req('/api/v1/instances/web/actions',{action:'start'})).status,202);
  await f.wait('kept Web READY alongside disjoint recovery',async()=>{
    const x=(await f.req('/api/v1/instances')).value.instances.find(r=>r.profile==='web');
    if(['FAILED','CONFLICT','BLOCKED'].includes(x.status))throw Error(x.lastError??x.status);
    return x.status==='READY'&&x.can.open;
  },45_000);
  assert.ok((await read(f.paths.state)).instances[configured.escapeProfile].process);
  assert.equal((await f.req('/api/v1/instances/web/actions',{action:'stop'})).status,202);
  await f.wait('verified Web stop',async()=>!(await read(f.paths.state)).instances.web.launch);
  assert.equal((await f.req(target,{action:'stop'})).status,202);
  await f.wait('verified recovery stop',async()=>!(await read(f.paths.state)).instances[configured.escapeProfile].launch);
  assert.deepEqual(await readFile(join(web.dir,'cordis.patch.yml')),web.patch);
});

test('native clean template installs the configured umbrella pin', {...settings,timeout:240_000},async t=>{
  const registry=process.env.DSH_HUB_BOOTSTRAP_TEST_REGISTRY;
  const publicRegistry=process.env.DSH_HUB_BOOTSTRAP_PUBLIC_REGISTRY==='1';
  assert.ok(publicRegistry?registry==='https://registry.npmjs.org/':/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(registry??''),'Use the isolated registry or the explicitly authorized public npm gate.');
  const f=await fixture(t,{registry});
  const release=(await f.cli(['--version'])).stdout.trim();
  const [umbrella,adminVersion]=/^0\.3\./.test(release)?['1.2.2','1.2.0']:['1.1.0','0.1.2'];
  if(publicRegistry)assert.equal(release,'0.3.0-rc.3');
  assert.match(release,/^0\.(?:2\.2|3\.0)(?:-|$)/);let credential;
  await ensureAdminGrant(f.paths,{resolve:()=>credential?{value:credential}:null,set:(_,value)=>{credential=value;}});
  await f.start();const s=await f.get();
  assert.equal(s.existingWeb,null);assert.deepEqual(s.choices.map(x=>[x.id,x.canPreview]),[['clean-bbff',true]]);
  assert.equal(s.cleanSources.bbffVersion,umbrella);assert.equal(s.can.preview,true);assert.equal(s.can.create,false);
  const review=await f.req('/api/v1/profile-setup/preview',{action:'configure',choice:'clean-bbff',expectedRevision:s.revision});
  assert.equal(review.status,200,JSON.stringify(review.value));assert.equal(review.value.canApply,true);await assert.rejects(access(join(f.home,'profiles')),{code:'ENOENT'});
  const created=await f.result(await f.req('/api/v1/profile-setup/apply',{planId:review.value.planId,confirm:true}),{reload:true});
  assert.equal(created.state,'succeeded',JSON.stringify(created));
  const done=await f.get(), inventory=JSON.parse(await f.run(['profiles','list'])), b=inventory.profiles.find(p=>p.name===done.templateProfile)?.bundles.find(x=>x.id==='oh-my-bbff');
  assert.equal(b?.version,umbrella);assert.equal(b.enabled,true);assert.ok(done.undo.backupVerified);
  assert.equal((await read(f.paths.state)).instances[done.escapeProfile].process,null);
  const escape=JSON.parse(await f.run(['profiles','bootstrap-recovery',done.escapeProfile]));
  assert.equal(escape.adminInstalled,true);assert.equal(escape.adminVersion,adminVersion);
  const installed=await read(join(escape.profileDir,'node_modules','oh-my-bbff-hub-admin','package.json'));
  assert.equal(installed.version,adminVersion);
  if(publicRegistry){
    const expected={'oh-my-bbff-widgets':'1.2.1','oh-my-bbff-team':'1.2.2','oh-my-bbff-memory':'1.2.2','oh-my-bbff-superpowers':'1.2.0'};
    async function verify(profile){
      const dir=join(f.home,'profiles',profile), rootPkg=await read(join(dir,'node_modules','oh-my-bbff','package.json'));
      assert.equal(rootPkg.version,umbrella);assert.deepEqual(rootPkg.dependencies,expected);
      const require=createRequire(join(dir,'node_modules','oh-my-bbff','package.json')), versions={};
      for(const [id,version] of Object.entries(expected)){
        const located=await realpath(join(dir,'node_modules','oh-my-bbff','node_modules',id)).catch(async()=>{
          const entry=require.resolve(id+'/package.json');return dirname(entry);
        });
        const observed=await read(join(located,'package.json'));assert.equal(observed.version,version,id);versions[id]=observed.version;
      }
      const composed=(await f.cli(['--profile',profile,'--dump-config'])).stdout;
      for(const id of Object.keys(expected))assert.ok(composed.includes(id),`${id} not in native composition of ${profile}`);
      return versions;
    }
    const oldEscape=await readFile(join(escape.profileDir,'package.json'));
    const wizard=await verify(done.templateProfile);
    const second='public-clean-copy';
    const result=await f.result(await f.req('/api/v1/profiles',{profile:second,source:{kind:'clean-dsh-bbff'},expectedRevision:(await f.get()).revision}));
    assert.equal(result.state,'succeeded',JSON.stringify(result));
    const create=await verify(second);
    const saved=await read(f.paths.state);assert.equal(saved.instances[second].desired,'stopped');assert.equal(saved.instances[second].process,null);
    assert.deepEqual(await readFile(join(escape.profileDir,'package.json')),oldEscape);
    assert.deepEqual(await verify(done.templateProfile),wizard);
    t.diagnostic(JSON.stringify({registry,release,umbrella,embeddedAdmin:adminVersion,wizard,create,escapeUnchanged:true}));
  }
  t.diagnostic(JSON.stringify({release,umbrella:b.version,admin:escape.adminVersion,installedAdminManifestVerified:true}));
});

test('native already-partitioned state is not re-bootstrapped; clean Create remains stopped',settings,async t=>{
  const f=await fixture(t);await f.cli(['--profile','web','--dump-config']);
  await f.cli(['--profile','base','--from-default-profile','web','--dump-config']);
  const basePort=await port();assert.notEqual(basePort,f.hubPort);assert.notEqual(basePort,f.escapePort);
  const original=await openState(f.paths,f.hubPort,{factoryFresh:true});await original.mutate(s=>{
    s.topology={phase:'partitioned',activationId:'b'.repeat(64)};s.escapePort=f.escapePort;s.instances.web=newInstance({publicPort:f.escapePort});
    s.instances.base=newInstance({publicPort:basePort});s.defaultWorkProfile='base';
  });
  await f.start();const s=await f.get();assert.deepEqual([s.state,s.templateProfile,s.escapeProfile],['ready','base','web']);assert.equal(s.can.preview,false);
  const denied=await f.req('/api/v1/profile-setup/preview',{action:'configure',choice:'keep-web',expectedRevision:s.revision});assert.equal(denied.status,409);
  const made=await f.result(await f.req('/api/v1/profiles',{profile:'clean-work',source:{kind:'clean-dsh'},expectedRevision:s.revision}));assert.equal(made.state,'succeeded',JSON.stringify(made));
  const state=await read(f.paths.state);assert.equal(state.topology.phase,'partitioned');assert.equal(state.escapeProfile,'web');assert.equal(state.defaultWorkProfile,'base');assert.equal(state.instances['clean-work'].launch,null);
  assert.deepEqual((await read(join(f.home,'profiles','clean-work','package.json'))).dependencies??{},{});
  const refused=await f.req('/api/v1/instances/clean-work/actions',{action:'start'});
  assert.equal(refused.status,409);assert.equal(refused.value.code,'PROFILE_ISOLATION_REQUIRED');
  assert.match(refused.value.message,/isolated storage/);
  const row=(await f.req('/api/v1/instances')).value.instances.find(p=>p.profile==='clean-work');
  assert.equal(row.isolationRequired,true);assert.equal(row.can.start,false);assert.equal(row.publicPort,null);
});


test('real dsh setup: Keep Web, create its isolated copy, add a folder, Start and Open', {...settings,timeout:240_000},async t=>{
  const registry=process.env.DSH_HUB_BOOTSTRAP_TEST_REGISTRY;
  assert.match(registry??'',/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/);
  const pins=await Promise.all([['WIDGETS','widgets-1.0.17'],['MEMORY','memory-1.0.15']].map(async ([key,name])=>{
    const file=await realpath(process.env[`DSH_HUB_BOOTSTRAP_${key}_ARCHIVE`]??'');
    assert.ok(file.endsWith(`/oh-my-bbff-${name}.tgz`)||file.endsWith(`\\oh-my-bbff-${name}.tgz`));
    const digest=process.env[`DSH_HUB_BOOTSTRAP_${key}_SHA256`];assert.match(digest??'',/^[a-f0-9]{64}$/);
    assert.equal(createHash('sha256').update(await readFile(file)).digest('hex'),digest);
    return file;
  }));
  const f=await fixture(t,{registry}), web=await stageWeb(f,pins.map(p=>'file:'+p.replaceAll('\\','/'))), home=f.home, commandDir=join(home,'profiles','bbff-hub');
  const installation=join(commandDir,'node_modules','oh-my-bbff-hub');
  const source=fileURLToPath(new URL('../',import.meta.url)), require=createRequire(native), boot=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')));
  await mkdir(commandDir,{recursive:true});boot.initProfile(commandDir,['@deepseek-ai/dsh-base','oh-my-bbff-hub']);
  await mkdir(installation,{recursive:true});
  for(const piece of ['package.json','cordis.patch.yml','lib','bin','scripts','web','admin-dist'])await cp(join(source,piece),join(installation,piece),{recursive:true});
  for(const dependency of ['yaml','koffi',`@koromix/koffi-win32-${process.arch}`]){
    const dst=join(installation,'node_modules',dependency);await mkdir(dirname(dst),{recursive:true});
    await cp(await realpath(join(source,'node_modules',dependency)),dst,{recursive:true});
  }
  // Only the fixture's occupied defaults are remapped. The native command
  // profile, setup stock check, and both scheduled processes still run.
  const hook=join(home,'setup-fixture.cjs'), scope=installation.replaceAll('\\','/').toLowerCase(), known=home.toLowerCase();
  const code=`const {registerHooks}=require('node:module');const hookHome=${JSON.stringify(home)};if(process.env.DSH_HOME!==hookHome)throw Error('Foreign fixture home');
registerHooks({load(url,ctx,next){const result=next(url,ctx), here=decodeURI(url).replaceAll('\\\\','/').toLowerCase();if(!here.includes(${JSON.stringify(scope+'/')}))return result;
let text=String(result.source);if(/\\/lib\\/(?:hub-paths|state|managed|hub|remote\\/gate)\\.(?:mjs|js)$/.test(here)){
text=text.replace(/\\b3079\\b/g,'${f.hubPort}').replace(/\\b3080\\b/g,'${f.escapePort}');}
if(here.endsWith('/lib/windows.mjs')){const line='async inventory(reason){return handles?excludeVerifiedDoor(nativeInventory(handles,reason),handles):unsupported();},';if(!text.includes(line))throw Error('Fixture discovery hook drift');text=text.replace(line,'async inventory(reason){if(!handles)return unsupported();const found=await excludeVerifiedDoor(nativeInventory(handles,reason),handles);return {...found,uninspectablePids:[],processes:found.processes.filter(x=>x.commandLine?.toLowerCase().includes('+JSON.stringify(${JSON.stringify(known)})+'))};},');}
return {...result,source:text};}});`;
  await writeFile(hook,code);
  const vbs=join(installation,'scripts','run-hidden.vbs'), wrapper=await readFile(vbs,'utf8'), marker='env("DSH_HOME") = WScript.Arguments(0)';assert.ok(wrapper.includes(marker));
  const env={NODE_OPTIONS:`--require="${hook.replaceAll('\\','/')}"`};
  const isolated={...f.env,...env}, vars=['NODE_OPTIONS','DSH_HOME','HOME','APPDATA','LOCALAPPDATA','USERPROFILE','TEMP','TMP','TMPDIR','npm_config_cache','npm_config_store_dir','npm_config_registry','DSH_TELEMETRY_DISABLED'];
  const assignments=vars.map(k=>`env("${k}") = "${isolated[k].replaceAll('"','""')}"`);
  await writeFile(vbs,wrapper.replace(marker,[marker,...assignments].join('\r\n')));
  await assert.rejects(access(join(home,'hub.config.json')),{code:'ENOENT'});
  try{
    const {stdout}=await f.cli(['bbff-hub','setup'],env);
    assert.match(stdout.split(/\r?\n/,1)[0],/Existing Web was kept stopped and unchanged/);
    const s=await read(f.paths.state);assert.equal(s.instances.web.process,null);assert.equal(s.instances.web.launch,null);assert.equal(s.instances.web.desired,'stopped');
    const origin=`http://127.0.0.1:${f.hubPort}`;
    const auth=await openAuth(f.paths,new URL(origin).host,{initialize:false});
    const login=await fetch(origin+'/?token='+await auth.mint(),{redirect:'manual'});assert.equal(login.status,303);const cookie=login.headers.get('set-cookie').split(';',1)[0];
    const response=await fetch(origin+'/api/v1/profile-setup',{headers:{Origin:origin,Cookie:cookie},signal:AbortSignal.timeout(6000)});
    assert.equal(response.status,200);const plan=await response.json();assert.equal(plan.state,'first-run');assert.ok(plan.choices.some(c=>c.id==='keep-web'&&c.canPreview));
    assert.deepEqual(await readFile(join(web.dir,'package.json')),web.manifest);assert.deepEqual(await readFile(join(web.dir,'cordis.patch.yml')),web.patch);
    assert.equal(await readFile(join(web.dir,'storages','owner-fixture.txt'),'utf8'),'do not copy');
    await assert.rejects(access(join(home,'hub.config.json')),{code:'ENOENT'});

    async function request(path,payload){
      const r=await fetch(origin+path,{method:payload===undefined?'GET':'POST',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body:payload===undefined?null:JSON.stringify(payload),signal:AbortSignal.timeout(6000)});
      return {status:r.status,v:await r.json()};
    }
    const call=async(path,payload,status=200)=>{const r=await request('/api/v1/'+path,payload);assert.equal(r.status,status,JSON.stringify(r));return r.v;};
    const preview=await call('profile-setup/preview',{action:'configure',choice:'keep-web',expectedRevision:plan.revision});
    const serviceReceipt=join(f.paths.run,'windows-service.json'), before=(await read(serviceReceipt)).id;
    const old=f.adapter.handles.open(before.pid,{creationKey:before.creationKey});
    assert.ok(old?.active());t.after(()=>old.close());
    const accepted=await call('profile-setup/apply',{planId:preview.planId,confirm:true},202);
    const done=await f.wait('reloaded Path A',async()=>{
      const r=await request('/api/v1/profile-setup').catch(()=>null);
      assert.notEqual(r?.status,401,'startup must not revoke the original grant');
      if(r?.v?.lastOperation?.id!==accepted.operationId)return null;
      if(r.v.lastOperation.state==='failed')return r.v;
      // The retiring Hub may still complete a read assembled at two revisions.
      // Do not claim reload until a new Scheduler birth serves the ready state.
      const identity=(await read(serviceReceipt).catch(()=>null))?.id;
      if(!identity?.creationKey||identity.creationKey===before.creationKey||r.v.state!=='ready'||r.v.lastOperation.state!=='succeeded')return null;
      assert.equal(old.active(),false);assert.equal(identity.parentPid,before.parentPid,'bootstrap must not wait for a new Scheduled Task action');
      return r.v;
    },85000);
    assert.equal(done.lastOperation.state,'succeeded',JSON.stringify(done.lastOperation));
    assert.equal(done.templateProfile,'web');
    await f.wait('Door acknowledging stock recovery without a false conflict',async()=>{
      const r=await request('/api/v1/instances').catch(()=>null), slot=r?.v?.instances?.find(x=>x.profile===done.escapeProfile);
      if(slot)assert.notEqual(slot.status,'CONFLICT',JSON.stringify(slot));return slot?.can.start;
    },15000);
    const created=await call('profiles',{profile:'work-copy',source:{kind:'profile',profile:'web'},expectedRevision:done.revision},202);
    const creation=await f.wait('copy created',async()=>{const p=await call('profile-setup');return p.lastOperation?.id===created.operationId&&p.lastOperation.state!=='pending'&&p.lastOperation;},50000);
    assert.equal(creation.state,'succeeded',JSON.stringify(creation));
    const refusal=await call('cutover/preview',{direction:'apply',bootstrap:'copy-reset-web'},409);
    assert.equal(refusal.code,'CUTOVER_EXISTING_COPIES');
    const cutover=await call('cutover');assert.equal(cutover.switchUnavailable.code,refusal.code);assert.notEqual(cutover.can.preview,true);
    await assert.rejects(access(join(home,'hub','cutover.json')),{code:'ENOENT'});
    const folder=join(home,'new-work');await mkdir(folder);
    const spaces=await call('workspaces');
    const add=await call('workspaces/add/preview',{profile:'work-copy',path:folder,expectedRevision:spaces.revision});
    assert.equal(add.canApply,true,JSON.stringify(add));
    const assignment=await call('workspaces/add',{planId:add.planId,confirm:true},202);
    const waitOp=id=>f.wait('operation committed '+id,async()=>{const r=await call('operations/'+id);return r.state!=='pending'&&r;},65000);
    assert.equal((await waitOp(assignment.operationId)).state,'succeeded');
    const assigned=(await call('workspaces')).items.find(w=>w.profile==='work-copy');assert.equal(assigned?.path,folder);
    const start=async k=>{const x=await call(`instances/${k}/actions`,{action:'start'},202), result=await waitOp(x.operationId);assert.equal(result.state,'succeeded',JSON.stringify(result));};
    await start('work-copy');
    const legacyRoot=join(home,'storages'), legacyRootAbsent=await access(legacyRoot).then(()=>false,e=>{if(e.code==='ENOENT')return true;throw e;});
    await start('web');await start(done.escapeProfile);
    const instances=(await call('instances')).instances, work=instances.find(x=>x.profile==='work-copy');
    assert.equal(work.status,'READY');assert.equal(work.can.open,true);assert.equal(work.dreamingOwner,'web');assert.ok(work.publicPort!==f.escapePort);
    const state=await read(f.paths.state), isolatedRoot=join(home,'profiles','work-copy','storages');
    assert.equal(state.instances['work-copy'].launch.storageRoot,isolatedRoot);assert.equal(state.instances.web.publicPort,f.escapePort);
    const open=async(instance)=>{
      const {url}=await call(`instances/${instance.profile}/open`,{},201);
      let current=origin+url, headers={Cookie:cookie,Accept:'text/html'}, gate;
      const jar=new Map();
    for(let step=0;step<6;step++){
      gate=await fetch(current,{headers,redirect:'manual',signal:AbortSignal.timeout(8000)});
      for(const pair of gate.headers.getSetCookie().map(v=>v.split(';',1)[0]))jar.set(pair.slice(0,pair.indexOf('=')),pair);
      if(gate.status===200)break;
      assert.equal(gate.status,303);assert.ok(gate.headers.get('location'));
      current=new URL(gate.headers.get('location'),current).href;
      const next=new URL(current);assert.equal(next.hostname,'127.0.0.1');assert.equal(Number(next.port),instance.publicPort);
      headers={...headers,Cookie:[cookie,...jar.values()].join('; ')};await gate.body?.cancel();
    }
      assert.equal(gate?.status,200);const html=await gate.text();assert.match(html,/DeepSeek Harness/);
      return {origin:new URL(current).origin,cookie:headers.Cookie,html};
    };
    async function nativeRpc(browser,method,args){
      const r=await fetch(browser.origin+'/api/'+method,{method:'POST',headers:{Origin:browser.origin,Cookie:browser.cookie,'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload:{args}}),signal:AbortSignal.timeout(8000)});
      const result=(await r.json()).result;assert.equal(result?.ok,true,JSON.stringify(result?.error));return result.value;
    }
    const workBrowser=await open(work), webBrowser=await open(instances.find(r=>r.profile==='web'));
    const {stdout:clientBytes}=await exec('tar.exe',['-xOf',pins[0],'package/client.js'],{cwd:home,env:f.env,windowsHide:true,encoding:'buffer',maxBuffer:16*1024*1024,timeout:10000});
    for(const browser of [workBrowser,webBrowser]){
      const advertised=browser.html.replaceAll('&amp;','&').match(/["']\/?(plugins\/\?\?oh-my-bbff-widgets\/client\.js&rev=([a-f0-9]{12}))(?=["'])/);
      assert.ok(advertised,'running Web must advertise Widgets client');
      const res=await fetch(browser.origin+'/'+advertised[1],{headers:{Cookie:browser.cookie},signal:AbortSignal.timeout(8000)});assert.equal(res.status,200);
      const wire=Buffer.from(await res.arrayBuffer()), trailer=Buffer.from(`;\n//# sourceMappingURL=??oh-my-bbff-widgets/client.js.map&rev=${advertised[2]}\n`);
      assert.ok(wire.equals(Buffer.concat([clientBytes,trailer])),'served Widgets bytes must match the pinned archive with native framing');
      t.diagnostic(`Widgets served proof ${JSON.stringify({version:'1.0.17',rev:advertised[2],clientSha256:createHash('sha256').update(clientBytes).digest('hex'),wireSha256:createHash('sha256').update(wire).digest('hex')})}`);
    }
    const dumped=await f.cli(['--profile','web','--patch',f.paths.generation(state.instances.web.launch.generation).overlay,'--dump-config']);
    const {assertArchiveOverlay}=await import('../lib/dreaming-archive-policy.mjs');
    assertArchiveOverlay(dumped.stdout,'oh-my-bbff-memory',{schemaVersion:1,defaultProfile:'web',workspaceRules:[{path:folder,profile:'work-copy'}],workProfiles:[{name:'web',storageRoot:legacyRoot,...(legacyRootAbsent?{mayBeAbsent:true}:{})},{name:'work-copy',storageRoot:isolatedRoot}]});
    const {sessionId:sid}=await nativeRpc(workBrowser,'session/create',{request:{workspaceId:assigned.workspaceId}});
    const {sessionId:webId}=await nativeRpc(webBrowser,'session/create',{request:{cwd:home}});
    assert.ok((await read(join(isolatedRoot,'workspace.json'))).tables.workspaces[assigned.workspaceId].sessionIds.includes(sid));
    const legacy=join(home,'storages'), legacyDoc=await read(join(legacy,'workspace.json'));
    assert.ok(!Object.values(legacyDoc.tables.workspaces).some(w=>w.sessionIds.includes(sid)));
    async function routing(browser){
      const r=await fetch(browser.origin+'/oh-my-bbff-widgets/v6/api',{method:'POST',headers:{Origin:browser.origin,Cookie:browser.cookie,'Content-Type':'application/json'},body:JSON.stringify({action:'foreign-sessions'}),signal:AbortSignal.timeout(8000)});
      assert.equal(r.status,200);return r.json();
    }
    const [workView,webView]=await Promise.all([
      f.wait('copy archives kept-Web session',async()=>{const a=await routing(workBrowser);return a.ready&&a.owners[webId]==='web'&&a;},35000),
      f.wait('kept Web archives the copy session',async()=>{const a=await routing(webBrowser);return a.ready&&a.owners[sid]==='work-copy'&&a;},35000)
    ]);
    async function visible(browser,view){
      const {items}=await nativeRpc(browser,'session/list',{_request:{}});
      return items.filter(x=>!Object.hasOwn(view.owners,x.sessionId)).map(x=>x.sessionId);
    }
    const [workVisible,webVisible]=await Promise.all([visible(workBrowser,workView),visible(webBrowser,webView)]);
    assert.ok(workVisible.includes(sid)&&!workVisible.includes(webId));
    assert.ok(webVisible.includes(webId)&&!webVisible.includes(sid));
    const resident=await f.wait('one Resident on kept Web',async()=>{const native=await read(join(legacy,'schedule.json')).catch(()=>null);return native&&Object.keys(native.tables.tasks).length&&native;},15000);
    assert.equal(Object.keys(resident.tables.tasks).length,1);
    const second=await read(join(isolatedRoot,'schedule.json')).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
    assert.equal(Object.keys(second?.tables.tasks??{}).length,0,'the interactive copy did not install another Resident');
  }finally{
    await f.cli(['bbff-hub','uninstall'],env);
    await assert.rejects(access(join(commandDir,'hub-registration.json')),{code:'ENOENT'});
  }
});


test('native bootstrap copies 19 enabled bundles then verifies the existing stopped copy', {...settings,timeout:210_000}, async t=>{
  const f=await fixture(t);await f.cli(['--profile','web','--dump-config']);
  const source=join(f.home,'profiles','web'), built=join(f.home,'fixture-bundles');await mkdir(built);
  const manifestFile=join(source,'package.json'), src=await read(manifestFile), initial=src.dsh.profile.bundles.length;
  const npm=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  for(let i=0;i<19-initial;i++){
    const name=`fixture-re-bundle-${i}`, dir=join(built,name);await mkdir(dir);
    await writeFile(join(dir,'package.json'),JSON.stringify({name,version:'1.0.0',type:'module',dsh:{bundle:{patch:'./cordis.patch.yml'}},files:['cordis.patch.yml','plugin.mjs']}));
    await writeFile(join(dir,'cordis.patch.yml'),`- insert:\n    - id: ${name}\n      name: ./plugin.mjs\n`);await writeFile(join(dir,'plugin.mjs'),`export const name=${JSON.stringify(name)};export function apply(){}\n`);
    await exec(process.execPath,[npm,'pack','--offline','--ignore-scripts','--pack-destination',built],{cwd:dir,env:{...f.env,npm_config_cache:process.env.npm_config_cache??f.env.npm_config_cache},windowsHide:true,timeout:12000});
    await f.cli(['plugin','--profile','web','add','file:'+join(built,`${name}-1.0.0.tgz`).replaceAll('\\','/')]);
  }
  const readback=JSON.parse(await f.run(['profiles','bootstrap-source','web']));
  const copy=JSON.parse(await f.run(['profiles','bootstrap-create','go-dream','profile','web',readback.seal,'']));
  const adopt=JSON.parse(await f.run(['profiles','bootstrap-adopt','go-dream','partitioned','web']));
  assert.equal(adopt.seal,copy.seal);
  const inv=JSON.parse(await f.run(['profiles','list'])), found=inv.profiles.find(x=>x.name==='go-dream');
  assert.equal(found.bundles.length,19);assert(found.bundles.every(b=>b.enabled));assert.equal(f.actors.count(),0);
});
