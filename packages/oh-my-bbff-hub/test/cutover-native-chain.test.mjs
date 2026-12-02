import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {applyHubCutover} from '../lib/managed.mjs';
import {mkdir,mkdtemp,readFile,writeFile,realpath,rename,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

import {partitionFence} from '../lib/partition-launch.mjs';
import {applyMigration,partitionPaths,planMigration,applyStorageRollback,planStorageRollback,fingerprint,digest} from '../lib/migrate-storages.mjs';
import {applyProfileState,planProfileState,planProfileStateRollback,rollbackProfileState} from '../lib/profile-state.mjs';
import {cutoverJournal,interruptedCutover} from '../lib/cutover.mjs';
import {cutoverNative,cutoverParentPredatesWorker} from '../lib/cutover-native.mjs';

test('cutover refuses a parent PID with a birth newer than the worker',()=>{
  const worker={creationKey:'639000000000000010'};
  assert.equal(cutoverParentPredatesWorker({creationKey:'639000000000000011'},worker),false);
  assert.equal(cutoverParentPredatesWorker({creationKey:'639000000000000009'},worker),true);
  assert.equal(cutoverParentPredatesWorker({creationKey:'639000000000000010'},worker),true);
  assert.equal(cutoverParentPredatesWorker(null,worker),false);
});
import {serveHub} from '../lib/hub.mjs';
import {windowsAdapter} from '../lib/windows.mjs';

const scratch=resolve(process.env.DSH_HUB_NATIVE_TEST_SCRATCH??resolve(import.meta.dirname,'../../../../.dsh/artifacts/next-gen-hub/multi-profile/rehearsal/native-chain'));
assert.match(scratch,/[\\/]\.dsh[\\/]artifacts[\\/]next-gen-hub[\\/]multi-profile[\\/]rehearsal[\\/]/i);
const entry=process.env.DSH_HUB_NATIVE_TEST_ENTRY;
const gated={skip:!entry?'Set DSH_HUB_NATIVE_TEST_ENTRY to installed DSH native entry':false};
const json=(path,v)=>writeFile(path,JSON.stringify(v,null,2)+'\n');
const load=async p=>JSON.parse(await readFile(p,'utf8'));
async function ephemeral(){const s=createServer().listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise((yes,no)=>s.close(e=>e?no(e):yes()));return p;}
async function sample(){
  const nativeFile=await realpath(entry), req=createRequire(nativeFile), mod=name=>import(pathToFileURL(req.resolve(name)).href);
  const [boot,bundles]=await Promise.all([mod('@deepseek-ai/dsh-app-boot'),mod('@deepseek-ai/dsh-official-bundles')]);
  await mkdir(scratch,{recursive:true});const home=await realpath(await mkdtemp(join(scratch,'chain-'))), paths=partitionPaths(home);
  for(const p of ['web','base','bbff-dreaming'])boot.initProfile(join(home,'profiles',p),bundles.PROFILE_TEMPLATES.web.bundles);
  const dream=join(home,'dreaming'), work=join(home,'work');await mkdir(dream);await mkdir(work);await mkdir(paths.legacy);
  const row=(id,target)=>({record:{id,title:id,scheduledAt:'2039-12-01T12:00:00.000Z'},status:'active',target:{kind:'session',sessionId:target}});
  const doc={unit:{name:'schedule',version:2},global:null,tables:{tasks:{resident:row('resident','session-resident'),ordinary:row('ordinary','session-work')}}};
  await json(join(paths.legacy,'schedule.json'),doc);
  await json(join(paths.legacy,'workspace.json'),{unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:['dream','work']},tables:{workspaces:{dream:{path:dream,sessionIds:['session-resident']},work:{path:work,sessionIds:['session-work']}}}});
  const own={dreamingCwd:dream,residentSessionId:'session-resident',residentTaskId:'resident',residentPresetId:'oh-my-bbff-memory-dreaming',defaultProfile:'base',workProfiles:['base'],workspaceRules:[],sessionCwds:{'session-resident':dream,'session-work':work}};
  const platform=windowsAdapter();
  // Same sole census seam as the wider rehearsal. Never read or signal
  // unrelated owners from this test; real loopback listener/Hub are untouched.
  const adapter={...platform,inventory:async()=>{const r=await platform.inventory();return {...r,processes:r.processes.filter(p=>p.commandLine?.toLowerCase().includes(home.toLowerCase())),uninspectablePids:[]};}};
  const inspectOffline=async()=>platform.supported?(await adapter.inventory()).processes:[];
  const custody={home,entry:nativeFile,sourceProfile:'web',targetProfile:'base',inspectOffline};
  const port=await ephemeral(), restore={schemaVersion:1,homeId:'22222222-2222-4222-8222-222222222222',hubPort:port,profile:'web',revision:0,instances:{web:{desired:'stopped',backendPort:null,publicPort:null,launch:null,process:null,operation:null,retry:{consecutiveFailures:0,nextAttemptAtUtc:null,latched:false},lastFailure:null,lastTransitionUtc:new Date().toISOString()}}};
  await mkdir(join(home,'hub'),{recursive:true});await json(join(home,'hub','state.json'),restore);
  const profileStateId=(await planProfileState(custody)).id, cfg={home,ownership:own,profileStateId,inspectOffline};
  const m=await planMigration(cfg);
  return {home,paths,doc,restore,cfg,custody,profileStateId,m,nativeFile,adapter,port,own};
}
async function assertLegacyHub(f,options={}){
  // No fake Hub startup/readiness, launch implementation or handler.
  const server=await serveHub({home:f.home,port:f.port,entry:f.nativeFile,...options});
  try{
    const url=await server.launchUrl(), auth=await fetch(url,{redirect:'manual'});assert.equal(auth.status,303);
    const cookie=auth.headers.get('set-cookie').split(';')[0], r=await fetch(`http://127.0.0.1:${f.port}/api/v1/instances`,{headers:{Cookie:cookie}});
    assert.equal(r.status,200);const body=await r.json();assert.equal(body.schemaVersion,undefined);assert.deepEqual(body.instances.map(x=>x.profile),['web']);assert.equal(body.instances[0].status,'STOPPED');
  }finally{await server.close();}
}

test('Windows Hub ACL check runs from a PowerShell 7 parent without its module path', {skip:process.platform!=='win32'},async t=>{
  const before=process.env.PSModulePath;
  let ps7=before?.split(';').find(p=>/[\\/]PowerShell[\\/]7(?:-preview)?[\\/]Modules[\\/]?$/i.test(p));
  if(!ps7)try{ps7=execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-Command','Join-Path $PSHOME Modules'],{encoding:'utf8',windowsHide:true,timeout:5000}).trim();}
  catch(e){if(e.code==='ENOENT'){t.skip('PowerShell 7 is not installed');return;}throw e;}
  assert.ok(ps7,'Could not derive the PowerShell 7 module path');
  await mkdir(scratch,{recursive:true});const home=await mkdtemp(join(scratch,'winps-'));
  process.env.PSModulePath=ps7;
  try{await windowsAdapter().privateDirectory(home);assert.equal(process.env.PSModulePath,ps7);}
  finally{if(before===undefined)delete process.env.PSModulePath;else process.env.PSModulePath=before;}
});

test('native split interrupted before custody: exact compensation clears fence and the real legacy Hub boots',gated,async()=>{
  const f=await sample(), {paths}=f;
  await assert.rejects(applyMigration({...f.cfg,renameDirectory:async(a,b)=>{await rename(a,b);if(b===paths.frozen)throw Error('lost power after split rename');}},f.m.id),/lost power/);
  assert.equal((await partitionFence({home:f.home})).phase,'pending');
  const cfg={...f.cfg,activationId:f.m.id}, plan=await planStorageRollback(cfg,{mode:'compensate'});
  await applyStorageRollback(cfg,{mode:'compensate',approval:plan.id});
  assert.equal((await partitionFence({home:f.home})).phase,'rolled-back');assert.deepEqual(await load(join(paths.legacy,'schedule.json')),f.doc);
  await assertLegacyHub(f);
});

for(const cut of ['before-final-rename','after-final-rename'])test(`native merge ${cut}: owner Resume completes using the existing exact rollback approval`,gated,async()=>{
  const f=await sample(),{home,paths}=f;
  await applyMigration(f.cfg,f.m.id);await applyProfileState(f.custody,f.profileStateId);
  const workerSchedule=join(home,'profiles','bbff-dreaming','storages','schedule.json'), latest=await load(workerSchedule);
  latest.tables.tasks.resident.lastDelivery={messageId:'receipt-only-after-split',targetSessionId:'session-resident',scheduledAt:'2039-12-01T11:45:00Z'};await json(workerSchedule,latest);
  const cfg={...f.cfg,activationId:f.m.id,direction:'merge'}, rollback=await planStorageRollback(cfg,{mode:'merge'});
  const custodyRollback=await planProfileStateRollback(f.custody,f.profileStateId);
  await rollbackProfileState(f.custody,f.profileStateId,custodyRollback.id);
  await assert.rejects(applyStorageRollback({...cfg,renameDirectory:async(a,b)=>{
    if(b===paths.legacy&&cut==='before-final-rename')throw Error('lost power in merge');
    await rename(a,b);if(b===paths.legacy&&cut==='after-final-rename')throw Error('lost power in merge');
  }},{mode:'merge',approval:rollback.id}),/lost power/);
  assert.equal((await load(paths.journal)).phase,'rollback-prepared');assert.equal((await partitionFence({home})).phase,'pending');
  const exact={direction:'rollback',input:{defaultProfile:'base'},own:f.own,custodyId:f.profileStateId,custodyRollbackId:custodyRollback.id,migrationId:rollback.id,activationId:f.m.id,remote:null,restore:f.restore};
  const id=fingerprint(exact), plan={id,direction:'rollback',exact:true}, operation={id:'f1111111-1111-4111-8111-111111111111',direction:'rollback',state:'pending'};
  const j=cutoverJournal(home);await j.save(interruptedCutover({phase:'rolling-back',accepted:new Date().toISOString(),mutated:true,direction:'rollback',plan,operation,exact,progress:[{id:'storage',state:'running',direction:'rollback'}]},Object.assign(Error('interrupted'),{code:'CUTOVER_INTERRUPTED'})));
  const registration={entry:f.nativeFile,exe:process.execPath,config:{profile:'web'}};
  const serviceOptions={serviceId:'e'.repeat(32),registration,adapter:f.adapter};
  const native=cutoverNative({home,port:f.port,registration,adapter:f.adapter});
  const fails=result=>result.checks.filter(r=>r.state==='fail').map(r=>r.id).sort();
  const expectedFailures=['native-receipts',...(cut==='before-final-rename'?['canonical-roots','workspace-ownership','task-ownership','resident']:[])];
  const observed=await native.checkTarget();
  assert.equal(observed.ok,false);assert.deepEqual(fails(observed),expectedFailures.sort());
  assert.equal((await j.read()).phase,'held','diagnosis must not update the journal');
  if(cut==='after-final-rename'){
    const held=await serveHub({home,port:f.port,...serviceOptions,cutoverBoot:await j.read()});
    try{
      const auth=await fetch(await held.launchUrl(),{redirect:'manual'}), cookie=auth.headers.get('set-cookie').split(';')[0];
      const response=await fetch(`http://127.0.0.1:${f.port}/api/v1/cutover/checks`,{headers:{Cookie:cookie}});
      assert.equal(response.status,200);assert.deepEqual(fails(await response.json()),expectedFailures.sort());
      assert.equal(held.supervisor.view().pid,null);assert.equal((await j.read()).phase,'held');
    }finally{await held.close();}
  }
  // This deliberately calls the legitimate deterministic primitive with its
  // existing approval, not a browser Resume action (removed by ruling #28).
  await native.boot(await j.read(),async()=>{},async()=>{});
  const repaired=await native.checkTarget();assert.deepEqual(fails(repaired),[]);assert.equal(repaired.ok,true);
  assert.equal((await load(paths.journal)).phase,'rolled-back');
  assert.equal((await partitionFence({home})).phase,'rolled-back');
  const data=await load(join(paths.legacy,'schedule.json'));assert.equal(data.tables.tasks.resident.lastDelivery.messageId,'receipt-only-after-split');
  await assertLegacyHub(f,{...serviceOptions,cutoverBoot:await j.read()});
  assert.equal((await j.read()).phase,'rolled-back','only a fresh boot promotes the verified target');
});

test('after applied cutover: configured routes stay verified during a blocked advisory scan',gated,async()=>{
  const f=await sample(), {home,port}=f, basePort=await ephemeral(), escapePort=await ephemeral(), hostname='fixture.invalid';
  const memory={tarball:join(home,'memory.tgz'),sha256:digest('fixture-memory'),patchSha256:{}};
  await writeFile(memory.tarball,'fixture-memory');
  for(const [profile,role] of [['base','interactive'],['bbff-dreaming','dreaming']]){
    const dir=join(home,'profiles',profile), dep=join(dir,'node_modules','oh-my-bbff-memory');
    await mkdir(dep,{recursive:true});const patch=`- insert:\n    - id: bbff-memory\n      name: oh-my-bbff-memory/${role}\n`;await writeFile(join(dep,`${role}.patch.yml`),patch);
    memory.patchSha256[role]=digest(patch);
    const m=await load(join(dir,'package.json'));m.dependencies={'oh-my-bbff-memory':'file:'+memory.tarball};m.dsh.profile.bundles.push('oh-my-bbff-memory');await json(join(dir,'package.json'),m);
  }
  const activation=await planMigration({...f.cfg,memory}), adapter={supported:true};
  let block=false;const entered=Promise.withResolvers(), release=Promise.withResolvers();
  adapter.inventory=async()=>{if(block){entered.resolve();await release.promise;}return {sessionId:1,ownerId:'fixture',processes:[],parents:[]};};
  const native={entry:f.nativeFile}, custody=(await planProfileState(f.custody)).id;
  assert.equal(custody,f.profileStateId);
  await applyHubCutover({home,hubPort:port,escapePort,activation:{id:activation.id,ownership:f.own,memory},profileState:{id:custody},native,
    instancePolicy:{base:{publicPort:basePort,publish:true,httpsPort:8443,autoStart:false}},remote:{hubHttpsPort:443,enabled:true},inspectComposition:({profile:p})=>{
      const id=p.role==='dreaming'?'worker':'interactive';
      return `- id: storage-json\n  config:\n    root: !!js ctx.get('profileContext').dir + '/storages'\n- id: schedule\n  name: '@deepseek-ai/dsh-schedule'\n  disabled: ${!p.armSchedules}\n- id: bbff-memory-${id}\n  name: oh-my-bbff-memory/${p.role}\n${p.role==='dreaming'?`  config:\n    commissioningId: ${p.commissioningId}\n    commissioningResume: ${p.commissioningResume}\n- id: session-controller\n  disabled: true\n`:''}- id: bbff-memory-${id}-persistence\n  name: oh-my-bbff-memory/profile-persistence\n  config:\n    role: ${p.role}\n- id: oh-my-bbff-memory\n  disabled: true\n- id: session-persistence-jsonl\n  disabled: true\n`;
    }},adapter);
  assert.equal((await partitionFence({home})).phase,'armed');
  assert.equal((await load(join(home,'hub','state.json'))).topology.activationId,activation.id);
  let raw={TCP:{443:{HTTPS:true},8443:{HTTPS:true}},Web:{[hostname+':443']:{Handlers:{'/':{Proxy:`http://127.0.0.1:${port}`}}},[hostname+':8443']:{Handlers:{'/':{Proxy:`http://127.0.0.1:${basePort}`}}}}};
  let reads=0;
  const now=Date.now;let shift=0;Date.now=()=>now()+shift;
  let hub;
  const get=(path,accept='text/html',Host=hostname+':8443')=>new Promise((yes,no)=>request({hostname:'127.0.0.1',port:basePort,path,headers:{Host,Accept:accept}},res=>{res.resume();res.on('end',()=>yes({status:res.statusCode,location:res.headers.location}));}).on('error',no).end());
  try{
    block=true;
    hub=await serveHub({home,port,adapter,entry:f.nativeFile,dreamingControl:{},tailscale:{hostname,hubHttpsPort:8443},tailscaleRunner:async()=>{
      reads++;return JSON.stringify(raw);
    }});
    await entered.promise;
    assert.equal((await get('/')).status,303,'verified route before fleet census stalls');
    shift=11_000;
    assert.equal(reads,0,'background must not query Serve');
    assert.deepEqual(await get('/'),{status:303,location:`https://${hostname}/_bbff/pair?returnProfile=base`},'configured Serve policy must survive the pending inventory');
    assert.equal((await get('/api/schedule/list','application/json')).status,401);
    assert.equal((await get('/','text/html','foreign.invalid:8443')).status,403);
  }finally{release.resolve();await hub?.close();Date.now=now;}
});


test('native Option B creates and seals an inline work template in the normal switch journal',gated,async()=>{
  const f=await sample(), web=join(f.home,'profiles','web');
  const entryPort=await ephemeral();f.restore.instances.web.publicPort=entryPort;
  await json(join(f.home,'hub','state.json'),f.restore);
  await mkdir(join(f.home,'hub','run'));
  await writeFile(join(web,'cordis.patch.yml'),'- id: client-hmr\n  disabled: true\n');
  const registration={home:f.home,entry:f.nativeFile,exe:process.execPath,config:{profile:'web',instancePort:entryPort,overlayFiles:[]}};
  const tmp=join(f.home,'fixture-tmp');await mkdir(tmp);
  for(const [id,cwd] of Object.entries(f.own.sessionCwds)){
    const dir=join(f.home,'sessions','fixture',id);await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'session.v4.jsonl'),JSON.stringify({type:'session',version:4,id,cwd})+'\n');
  }
  const native=cutoverNative({home:f.home,port:f.port,registration,adapter:f.adapter,env:{...process.env,DSH_HOME:f.home,HOME:f.home,USERPROFILE:f.home,APPDATA:f.home,LOCALAPPDATA:f.home,TEMP:tmp,TMP:tmp,TMPDIR:tmp}});
  const prior=f.restore, preview=await native.planDraft('apply',{prior},null,'copy-reset-web');
  const record={direction:'apply',prior,plan:preview};
  const original=(await lstat(f.paths.legacy,{bigint:true})).ino;
  const approved=await native.planExact('apply',record,f.cfg.inspectOffline);
  const steps=[];let firstMarker=false;
  await native.boot({...record,exact:approved.binding},async step=>steps.push(step),async()=>{firstMarker=true;});
  assert.equal(firstMarker,true);assert.deepEqual(steps.slice(0,3),['verify','profile-state','storage']);
  const state=await load(join(f.home,'hub','state.json'));assert.equal(state.topology.phase,'partitioned');assert.equal(state.defaultWorkProfile,preview.input.defaultProfile);assert.equal(state.worker,undefined);
  assert.equal((await lstat(join(f.home,'profiles',preview.input.defaultProfile,'storages'),{bigint:true})).ino,original);
  assert.equal((await partitionFence({home:f.home})).phase,'armed');
  const previous={direction:'apply',phase:'applied',exact:approved.binding,plan:{id:fingerprint(approved.binding),direction:'apply'},accepted:'fixture',mutated:true};
  for(const name of ['workspace.json','schedule.json'])assert.deepEqual(await readFile(join(f.home,'profiles',state.defaultWorkProfile,'storages',name)),await readFile(join(f.paths.frozen,name)));
  await mkdir(f.paths.legacy);
  const empty={unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}};
  await json(join(f.paths.legacy,'workspace.json'),empty);
  const extra={record:{id:'escape-only',title:'Escape only',scheduledAt:'2039-12-24T12:00:00.000Z'},status:'paused',target:{kind:'new'}};
  await json(join(f.paths.legacy,'schedule.json'),{unit:{name:'schedule',version:2},global:null,tables:{tasks:{'escape-only':extra}}});
  const reverse={direction:'rollback',prior:state,previous,plan:await native.planDraft('rollback',{prior:state},previous)};
  const undo=await native.planExact('rollback',reverse,f.cfg.inspectOffline);
  await native.boot({...reverse,exact:undo.binding},async()=>{},async()=>{});
  assert.equal((await partitionFence({home:f.home})).phase,'rolled-back');
  const restored=await load(join(f.paths.legacy,'schedule.json'));
  assert.deepEqual(restored.tables.tasks['escape-only'],extra);
  assert.deepEqual(restored.tables.tasks.ordinary,f.doc.tables.tasks.ordinary);
  assert.equal((await load(join(f.home,'hub','state.json'))).schemaVersion,1);
});
