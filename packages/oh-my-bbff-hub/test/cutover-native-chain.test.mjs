import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {waitProcessExit} from '../lib/native-handle.mjs';
import {ensureAdminGrant,provisionAdminEscape} from '../lib/admin-provision.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {nativeProfileRunner} from '../lib/profiles.mjs';
import {nativeFixtureActors} from './native-fixture-actors.mjs';
import {browserTestPort} from './browser-test-port.mjs';
import {DSH_STARTUP_MS} from '../lib/supervisor.mjs';
import {redactLog} from '../lib/launch.mjs';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {applyHubCutover,managedCommand} from '../lib/managed.mjs';
import {mkdir,mkdtemp,readFile,writeFile,realpath,rename,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

import {partitionFence} from '../lib/partition-launch.mjs';
import {applyMigration,partitionPaths,planMigration,applyStorageRollback,planStorageRollback,fingerprint,digest} from '../lib/migrate-storages.mjs';
import {applyProfileState,planProfileState,planProfileStateRollback,rollbackProfileState} from '../lib/profile-state.mjs';
import {cutoverJournal,interruptedCutover} from '../lib/cutover.mjs';
import {cutoverNative,cutoverParentPredatesWorker,runCutoverWorker} from '../lib/cutover-native.mjs';

test('cutover refuses a parent PID with a birth newer than the worker',()=>{
  const worker={creationKey:'639000000000000010'};
  assert.equal(cutoverParentPredatesWorker({creationKey:'639000000000000011'},worker),false);
  assert.equal(cutoverParentPredatesWorker({creationKey:'639000000000000009'},worker),true);
  assert.equal(cutoverParentPredatesWorker({creationKey:'639000000000000010'},worker),true);
  assert.equal(cutoverParentPredatesWorker(null,worker),false);
});
import {serveHub} from '../lib/hub.mjs';
import {windowsAdapter} from '../lib/windows.mjs';

const scratch=testScratch('cutover-native-chain');
const entry=process.env.DSH_HUB_NATIVE_TEST_ENTRY;
const gated={skip:!entry?'Set DSH_HUB_NATIVE_TEST_ENTRY to installed DSH native entry':false};
const json=(path,v)=>writeFile(path,JSON.stringify(v,null,2)+'\n');
const load=async p=>JSON.parse(await readFile(p,'utf8'));
async function ephemeral(){const s=createServer().listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise((yes,no)=>s.close(e=>e?no(e):yes()));return p;}
async function reviewedEntryPair(excluded){
  // Keep the deterministic adjacent B destination out of the fixture host's
  // dynamic-port allocation (on this host it can be in the low thousands).
  for(let attempt=0;attempt<24;attempt++){
    const port=randomInt(42000,48999), held=[];
    if(port===excluded||port+1===excluded)continue;
    try{
      for(const p of [port,port+1]){const s=createServer();s.listen({host:'127.0.0.1',port:p,exclusive:true});await once(s,'listening');held.push(s);}
      return port;
    }catch(e){if(!['EACCES','EADDRINUSE'].includes(e.code))throw e;}
    finally{await Promise.all(held.map(s=>new Promise((yes,no)=>s.close(e=>e?no(e):yes()))));}
  }
  throw Error('No fixture pair for the reviewed B browser origins');
}
async function sample({browserSafe=false}={}){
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
  const port=await (browserSafe?browserTestPort():ephemeral()), restore={schemaVersion:1,homeId:'22222222-2222-4222-8222-222222222222',hubPort:port,profile:'web',revision:0,instances:{web:{desired:'stopped',backendPort:null,publicPort:null,launch:null,process:null,operation:null,retry:{consecutiveFailures:0,nextAttemptAtUtc:null,latched:false},lastFailure:null,lastTransitionUtc:new Date().toISOString()}}};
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


async function stockModel(f,port,tmp){
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|SYSTEMDRIVE|USERNAME|USERDOMAIN|DEEPSEEK_API_KEY)$/i.test(key))),DSH_HOME:f.home,HOME:f.home,USERPROFILE:f.home,APPDATA:f.home,LOCALAPPDATA:f.home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,DSH_TELEMETRY_DISABLED:'1',NO_COLOR:'1'};
  assert.ok(env.DEEPSEEK_API_KEY,'Authorized machine credential missing');
  const child=spawn(process.execPath,[f.nativeFile,'--profile','web','--host','127.0.0.1','--port',String(port),'--no-open'],{env,cwd:f.home,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let launch, output='', errors='';child.stdout.on('data',b=>{output=(output+b).slice(-16384);launch??=output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)/)?.[1];});child.stderr.on('data',b=>{errors=(errors+b).slice(-16384);});
  let h, probe;
  try{
    await once(child,'spawn');const handles=windowsAdapter().handles;
    probe=handles.open(child.pid);
    assert.equal(probe?.metadata().parentPid,process.pid);
    h=handles.open(child.pid,{filetime:probe.filetime,signal:true});
    assert.ok(h?.active());
    const wait=async(read)=>{const end=Date.now()+45000;do{assert.ok(h.active(),'Stock Web exited');const x=await read();if(x)return x;await delay(250);}while(Date.now()<end);throw Error('Stock Web observation timed out');};
    const url=await wait(()=>launch), origin=new URL(url).origin, signed=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000)});
    assert.equal(signed.status,303);const cookie=signed.headers.get('set-cookie').split(';')[0];await signed.body?.cancel();
    const rpc=async(method,request)=>{const r=await fetch(origin+'/api/'+method,{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload:{args:{request}}}),signal:AbortSignal.timeout(8000)});const x=await r.json();assert.equal(r.status,200);assert.equal(x.result?.ok,true,`${method}: ${x.result?.error?.code??'unknown'}`);return x.result.value;};
    const modelCwd=join(f.home,'model');await mkdir(modelCwd);
    const {sessionId}=await wait(async()=>{try{return await rpc('session/create',{cwd:modelCwd});}catch(e){if(!e.message.includes('gateway/service-unavailable'))throw e;return null;}});
    const requestId=randomUUID(), text='Reply with exactly the single word STOCKTURN. No tools or other text.';
    assert.equal((await rpc('session/prompt',{sessionId,requestId,mode:'queue',content:[{type:'text',text}]})).accepted,true);
    const proof=await wait(async()=>{
      const page=await rpc('session/events',{address:{kind:'session',sessionId}}), events=page.records.map(x=>x.event);
      const assistant=events.find(x=>JSON.stringify(x.data).includes('STOCKTURN')&&JSON.stringify(x.data).includes('"assistant"'));
      const ended=events.find(x=>x.seq>=0&&/turn.*end$/.test(x.type));
      if(!ended)return null;
      assert.ok(assistant,`No Assistant response; events: ${events.map(x=>x.type).join(', ')}`);
      const configured=events.some(x=>JSON.stringify(x.data).includes('deepseek-official')&&JSON.stringify(x.data).includes('deepseek-flash'));
      assert.ok(configured,'Persisted turn metadata must identify official DeepSeek Flash');
      return {sessionId,requestId,origin,pid:child.pid,creationKey:h.filetime,provider:'deepseek-official',model:'deepseek-flash',assistantSeq:assistant.seq,turnEndSeq:ended.seq};
    });
    await writeFile(join(f.home,'stock-turn-evidence.json'),JSON.stringify(proof,null,2));console.log('Native stock Web completed one official DeepSeek Flash turn.');
  }catch(e){
    const scrub=s=>s.replaceAll(env.DEEPSEEK_API_KEY,'[credential]').replace(/([?&]token=)[\w-]+/g,'$1[redacted]');
    await writeFile(join(f.home,'stock-boot.log'),scrub(output+'\n'+errors));throw e;
  }finally{try{if(h?.active())h.terminate();else if(!h&&child.exitCode===null&&child.signalCode===null)child.kill();if(h)assert.ok(await waitProcessExit(h,5000));}finally{h?.close();probe?.close();}}
}

async function stageOptionB({admin=false,plugins=false,browserSafe=false}={}){
  const f=await sample({browserSafe}), web=join(f.home,'profiles','web'), tmp=join(f.home,'fixture-tmp');await mkdir(tmp);
  const env={...process.env,DSH_HOME:f.home,HOME:f.home,USERPROFILE:f.home,APPDATA:f.home,LOCALAPPDATA:f.home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,npm_config_store_dir:join(f.home,'store'),npm_config_cache:join(f.home,'npm-cache')};
  if(admin){
    let secret;
    const paths=hubPaths(f.home), run=nativeProfileRunner({home:f.home,entry:f.nativeFile,dshNode:process.execPath,env});
    await ensureAdminGrant(paths,{resolve:async()=>secret?{value:secret}:null,set:async(_key,v)=>{secret=v;}});
    assert.equal(await provisionAdminEscape({paths,profile:'web',run}),true);
  }
  if(plugins){
    const registry=process.env.DSH_HUB_BOOTSTRAP_TEST_REGISTRY;
    assert.match(registry??'',/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/,'Use the isolated pinned-release registry');
    env.npm_config_registry=registry;
    const run=nativeProfileRunner({home:f.home,entry:f.nativeFile,dshNode:process.execPath,env});
    for(const pin of ['oh-my-bbff-widgets@1.0.16','oh-my-bbff-team@1.0.12'])await run(['plugin','--profile','web','add',pin]);
    // This lane opens the native stores, not only Hub's migration parser.
    // Seed valid empty schemas and let the real native controllers write rows.
    await json(join(f.paths.legacy,'workspace.json'),{unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}});
    await json(join(f.paths.legacy,'schedule.json'),{unit:{name:'schedule',version:2},global:null,tables:{tasks:{}}});
  }
  const entryPort=await reviewedEntryPair(f.port);f.restore.instances.web.publicPort=entryPort;
  await json(join(f.home,'hub','state.json'),f.restore);
  await mkdir(join(f.home,'hub','run'));await mkdir(join(f.home,'profiles','bbff-hub'));
  await writeFile(join(web,'cordis.patch.yml'),'- id: client-hmr\n  disabled: true\n');
  const registration={home:f.home,entry:f.nativeFile,exe:process.execPath,config:{profile:'web',instancePort:entryPort,overlayFiles:[]}};
  for(const [id,cwd] of Object.entries(f.own.sessionCwds)){
    const dir=join(f.home,'sessions','fixture',id);await mkdir(dir,{recursive:true});
    await writeFile(join(dir,'session.v4.jsonl.zstd'),zstdCompressSync(Buffer.from(JSON.stringify({type:'session',version:4,id,cwd})+'\n')));
  }
  const native=cutoverNative({home:f.home,port:f.port,registration,adapter:f.adapter,env});
  const prior=f.restore, preview=await native.planDraft('apply',{prior},null,'copy-reset-web');
  const record={direction:'apply',prior,plan:preview};
  const original=(await lstat(f.paths.legacy,{bigint:true})).ino;
  const approved=await native.planExact('apply',record,f.cfg.inspectOffline);
  return {f,native,record,approved,preview,original,entryPort,tmp,registration,env};
}

test('native Option B creates and seals an inline work template in the normal switch journal',gated,async()=>{
  const {f,native,record,approved,preview,original,entryPort,tmp}=await stageOptionB();
  const steps=[];let firstMarker=false;
  await native.boot({...record,exact:approved.binding},async step=>steps.push(step),async()=>{firstMarker=true;});
  assert.equal(firstMarker,true);assert.deepEqual(steps.slice(0,3),['verify','profile-state','storage']);
  const state=await load(join(f.home,'hub','state.json'));assert.equal(state.topology.phase,'partitioned');assert.equal(state.defaultWorkProfile,preview.input.defaultProfile);assert.equal(state.worker,undefined);
  assert.equal((await lstat(join(f.home,'profiles',preview.input.defaultProfile,'storages'),{bigint:true})).ino,original);
  assert.equal((await partitionFence({home:f.home})).phase,'armed');
  const previous={direction:'apply',phase:'applied',exact:approved.binding,plan:{id:fingerprint(approved.binding),direction:'apply'},accepted:'fixture',mutated:true};
  for(const name of ['workspace.json','schedule.json'])assert.deepEqual(await readFile(join(f.home,'profiles',state.defaultWorkProfile,'storages',name)),await readFile(join(f.paths.frozen,name)));
  if(process.env.DSH_HUB_B_MODEL_FIXTURE==='1')await stockModel(f,entryPort,tmp);
  await mkdir(f.paths.legacy,{recursive:true});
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

test('native Option B repeats after Undo and archives the original receipt with the parked template untouched',gated,async()=>{
  const {f,native,record,approved,preview}=await stageOptionB();
  const prior=record.prior, noop=async()=>{};
  const apply1={...record,exact:approved.binding};
  await native.boot(apply1,noop,noop);
  const forward={...apply1,phase:'applied',plan:{id:fingerprint(apply1.exact),exact:true,direction:'apply'},accepted:'fixture',mutated:true};
  const live=await load(join(f.home,'hub','state.json'));
  const reverse={direction:'rollback',prior:live,previous:forward,plan:await native.planDraft('rollback',{prior:live},forward)};
  const undo=await native.planExact('rollback',reverse,f.cfg.inspectOffline);
  await native.boot({...reverse,exact:undo.binding},noop,noop);
  const terminal={phase:'rolled-back',accepted:'fixture',mutated:true,direction:'rollback',plan:{id:fingerprint(undo.binding),exact:true,direction:'rollback'},exact:undo.binding};
  const restored=await load(join(f.home,'hub','state.json'));
  assert.equal(restored.schemaVersion,prior.schemaVersion);
  await assert.rejects(native.planDraft('apply',{prior:restored},terminal,'copy-reset-web'),{code:'PROFILE_EXISTS'});
  const template=join(f.home,'profiles',preview.input.defaultProfile), parked=template+'-previous';
  const before=await readFile(join(template,'package.json'));
  await rename(template,parked);
  const visible=await native.planDraft('apply',{prior:restored},terminal,'copy-reset-web');
  const next={direction:'apply',prior:restored,previous:terminal,plan:visible};
  const second=await native.planExact('apply',next,f.cfg.inspectOffline);
  await native.boot({...next,exact:second.binding},noop,noop);
  assert.equal((await load(join(f.home,'hub','state.json'))).defaultWorkProfile,preview.input.defaultProfile);
  assert.deepEqual(await readFile(join(parked,'package.json')),before);
  const archive=await load(f.paths.archiveProgress);
  assert.equal(archive.activationId,terminal.exact.activationId);
  assert.deepEqual(await load(join(archive.archiveRoot,'hub-cutover.json')),terminal);
});

async function usedNativeWeb(f,env,profile,patch,use){
  const port=await ephemeral(), argv=[f.nativeFile,'--profile',profile,...(patch?['--patch',patch]:[]),'--host','127.0.0.1','--port',String(port),'--no-open'];
  const child=spawn(process.execPath,argv,{env,cwd:f.home,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let probe,held,output='',stderr='';
  child.stdout.on('data',b=>{output=(output+b).slice(-16000);});child.stderr.on('data',b=>{stderr=(stderr+b).slice(-16000);});
  try{
    await once(child,'spawn');probe=f.adapter.handles.open(child.pid);assert.equal(probe?.metadata().parentPid,process.pid);
    held=f.adapter.handles.open(child.pid,{filetime:probe.filetime,signal:true});assert.ok(held?.active());
    const wait=async(label,fn,timeout=30000)=>{const until=Date.now()+timeout;do{assert.ok(held.active(),`${profile} exited before ${label}`);const result=await fn();if(result)return result;await delay(120);}while(Date.now()<until);throw Error(`${profile}: ${label} not observed`);};
    const url=await wait('authenticated loopback entry',()=>output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)/)?.[1]);
    const signed=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(8000)});assert.equal(signed.status,303);
    const origin=new URL(url).origin,cookie=signed.headers.get('set-cookie').split(';')[0];await signed.body?.cancel();
    const post=async(path,value)=>{const r=await fetch(origin+path,{method:'POST',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify(value),signal:AbortSignal.timeout(8000)});assert.equal(r.status,200,path);return r.json();};
    const rpc=async(method,request)=>{const r=await post('/api/'+method,{type:'client-request',rpcId:randomUUID(),method,payload:{args:{request}}});if(r.result?.error?.code==='gateway/service-unavailable')return null;assert.equal(r.result?.ok,true,`${method}: ${JSON.stringify(r.result?.error)}`);return r.result.value;};
    return await use({post,rpc,wait});
  }catch(e){throw Error(`${profile}: ${e.message}\n${stderr}`,{cause:e});}
  finally{try{if(held?.active())held.terminate();else if(!held&&child.exitCode===null&&child.signalCode===null)child.kill();if(held)assert.ok(await waitProcessExit(held,5000));}finally{held?.close();probe?.close();}}
}

test('native Option B Undo after real Widgets and Team and both native writers were used',gated,async()=>{
  const {f,native,record,approved,preview,env}=await stageOptionB({plugins:true});
  const template=preview.input.defaultProfile, dir=join(f.home,'profiles',template), work=join(dir,'storages'), overlay=join(f.home,'fixture-work.patch.yml');
  const sourceWeb=join(f.home,'profiles','web'), original=(await lstat(sourceWeb,{bigint:true})).ino;
  await native.boot({...record,exact:approved.binding},async()=>{},async()=>{});
  const {openPartitionV2,overlayFor}=await import('../lib/partition-launch.mjs');
  const proof=await openPartitionV2({home:f.home,activationId:approved.binding.activationId});
  await writeFile(overlay,overlayFor(proof.profiles.find(r=>r.name===template)));
  const cwdFor=async name=>{const cwd=join(f.home,name);await mkdir(cwd);return cwd;};
  const workCwd=await cwdFor('work-created'), escapeCwd=await cwdFor('escape-created');
  const {workId,sessionId}=await usedNativeWeb(f,env,template,overlay,async({rpc,post,wait})=>{
    const {workspace}=await wait('created work workspace',()=>rpc('workspace/create',{path:workCwd}));
    const workId=workspace.workspaceId, {sessionId}=await rpc('session/create',{workspaceId:workId});
    const team=await post('/oh-my-bbff-team/api',{action:'doctrine-current',sessionId});
    assert.equal(team.ok,true);assert.equal(team.sessionId,sessionId);
    const widgets='/oh-my-bbff-widgets/v6/api', exposure=await post(widgets,{action:'exposure',sessionId});
    assert.equal(exposure.ok,true);
    const view=await wait('ready Widgets view',async()=>{const x=await post(widgets,{action:'state',sessionId});return x.ok&&x.display?.ready?.history&&x;});
    assert.equal(view.session.id,sessionId);
    const widgetsDir=join(dir,'oh-my-bbff-widgets');
    await wait('real derived Widgets snapshot and view on disk',async()=>{
      const exposure=await load(join(widgetsDir,'exposure-snapshots.json')).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
      const view=await load(join(widgetsDir,'session-views',digest(JSON.stringify(sessionId))+'.json')).catch(e=>e.code==='ENOENT'?null:Promise.reject(e));
      return exposure?.sessions?.[sessionId]&&view?.sessionId===sessionId;
    });
    return {workId,sessionId};
  });
  const escapeId=await usedNativeWeb(f,env,'web',null,async({rpc,wait})=>{
    const {workspace}=await wait('created escape workspace',()=>rpc('workspace/create',{path:escapeCwd}));return workspace.workspaceId;
  });
  assert.equal((await load(join(work,'workspace.json'))).tables.workspaces[workId].path,workCwd);
  assert.equal((await load(join(f.paths.legacy,'workspace.json'))).tables.workspaces[escapeId].path,escapeCwd);
  const {createDecisionStore}=await import(pathToFileURL(join(dir,'node_modules','oh-my-bbff-team','lib','decision-store.js')).href);
  const inbox=join(dir,'oh-my-bbff-team','decision-inbox'), decisions=createDecisionStore(inbox);
  const item=decisions.post(sessionId,{title:'Keep this answer',referenceMarkdown:'Fixture note',kind:'single',allowCustom:false,options:[{id:'one',label:'One'}]});
  decisions.submit(sessionId,{batchId:'answer',answers:[{id:item.id,optionIds:['one']}]},3);
  const inboxName=digest(sessionId)+'.json', inboxBytes=await readFile(join(inbox,inboxName));
  const state=await load(join(f.home,'hub','state.json')), previous={direction:'apply',phase:'applied',exact:approved.binding,plan:{id:fingerprint(approved.binding),direction:'apply'},accepted:'fixture',mutated:true};
  const reverse={direction:'rollback',prior:state,previous,plan:await native.planDraft('rollback',{prior:state},previous)};
  const undo=await native.planExact('rollback',reverse,f.cfg.inspectOffline);
  await native.boot({...reverse,exact:undo.binding},async()=>{},async()=>{});
  assert.equal((await lstat(sourceWeb,{bigint:true})).ino,original);
  assert.deepEqual(await readFile(join(sourceWeb,'oh-my-bbff-team','decision-inbox',inboxName)),inboxBytes);
  const restored=await load(join(f.paths.legacy,'workspace.json'));
  assert.equal(restored.tables.workspaces[workId].path,workCwd);assert.equal(restored.tables.workspaces[escapeId].path,escapeCwd);
  assert.equal((await partitionFence({home:f.home})).phase,'rolled-back');
});

test('native Option B restores unused Web by identity and names sealed changes on both sides',gated,async()=>{
  const {f,native,record,approved,preview}=await stageOptionB(), web=join(f.home,'profiles','web');
  const sourceBytes=await readFile(join(web,'cordis.patch.yml')), sourceBirth=(await lstat(web,{bigint:true})).ino;
  await native.boot({...record,exact:approved.binding},async()=>{},async()=>{});
  const state=await load(join(f.home,'hub','state.json'));
  const previous={direction:'apply',phase:'applied',exact:approved.binding,plan:{id:fingerprint(approved.binding),direction:'apply',exact:true},accepted:'fixture',mutated:true};
  await cutoverJournal(f.home).save(previous);
  const healthy=await native.checkTarget();assert.equal(healthy.ok,true,JSON.stringify(healthy.checks));
  assert.equal(healthy.undoAvailability.available,true);
  const reverse={direction:'rollback',prior:state,previous,plan:await native.planDraft('rollback',{prior:state},previous)};
  const edits=[join(web,'owner-note.txt'),join(f.home,'profiles',preview.input.defaultProfile,'owner-note.txt')];
  for(const file of edits)await writeFile(file,'independent edit');
  const beforeFile=await readFile(f.paths.journal);
  const changed=await native.checkTarget();assert.equal(changed.ok,true,JSON.stringify(changed.checks));
  assert.equal(changed.undoAvailability.available,false);
  assert.match(changed.undoAvailability.message,/Undo unavailable: template changed/);
  assert.match(changed.undoAvailability.detail,/template\/owner-note.txt/);
  await assert.rejects(native.planExact('rollback',reverse,f.cfg.inspectOffline),e=>e.code==='UNDO_PROFILE_CHANGED'&&/web\/owner-note.txt/.test(e.message)&&/template\/owner-note.txt/.test(e.message)&&/Keep this setup/.test(e.message));
  assert.deepEqual(await readFile(f.paths.journal),beforeFile);
  for(const [i,file] of edits.entries())await rename(file,join(f.home,`parked-fixture-edit-${i}`));
  const undo=await native.planExact('rollback',reverse,f.cfg.inspectOffline);
  await native.boot({...reverse,exact:undo.binding},async()=>{},async()=>{});
  assert.equal((await lstat(web,{bigint:true})).ino,sourceBirth);
  assert.deepEqual(await readFile(join(web,'cordis.patch.yml')),sourceBytes);
  assert.deepEqual(await load(join(f.paths.legacy,'schedule.json')),f.doc);
  assert.equal((await partitionFence({home:f.home})).phase,'rolled-back');
});

test('native Option B keeps stock Web separate, installs admin only there, and refuses a manual template writer',gated,async()=>{
  const {f,native,record,approved,preview,registration,tmp}=await stageOptionB({admin:true,browserSafe:true}), {home,port}=f;
  const template=preview.input.defaultProfile, stock=join(home,'profiles','web');
  assert.equal(approved.binding.input.adminReinstall,true);
  await native.boot({...record,exact:approved.binding},async()=>{},async()=>{});
  const env={...process.env,DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp};
  const run=nativeProfileRunner({home,entry:f.nativeFile,dshNode:process.execPath,env});
  assert.equal(JSON.parse(await run(['profiles','stock','web'])).adminInstalled,true);
  assert.ok(!JSON.parse(await run(['profiles','composition-facts',template])).bundles.some(b=>b.id==='oh-my-bbff-hub-admin'));
  assert.ok((await lstat(join(stock,'node_modules','oh-my-bbff-hub-admin','package.json'))).isFile());
  const exact=approved.binding, plan={...preview,id:fingerprint(exact),direction:'apply',exact:true};
  await cutoverJournal(home).save({...record,phase:'applied',accepted:new Date().toISOString(),mutated:true,plan,progress:[],exact});
  const actors=nativeFixtureActors(f.adapter), manually=new Set();
  const adapter={...f.adapter,inventory:async reason=>{const r=await windowsAdapter().inventory(reason);return {...r,processes:r.processes.filter(p=>actors.owns(p)||[...manually].some(h=>h.pid===p.pid&&h.metadata().creationKey===p.creationKey)||p.commandLine?.toLowerCase().includes(home.toLowerCase())),uninspectablePids:[]};}};
  const wait=async(label,fn,budget=DSH_STARTUP_MS+5000)=>{const end=performance.now()+budget;do{const r=await fn();if(r)return r;await delay(200);}while(performance.now()<end);throw Error(`${label} was not observed within ${budget}ms`);};
  let hub, request, latest, startOperation, lastAction, nativeOutput;
  const hubErrors=[];
  const startManually=async(profile,exercise)=>{
    const p=await browserTestPort([port]), args=[f.nativeFile,'--profile',profile,'--host','127.0.0.1','--port',String(p),'--no-open'];
    const child=spawn(process.execPath,args,{env,cwd:home,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let probe,handle,stdout='',stderr='';child.stdout.on('data',x=>{stdout=(stdout+x).slice(-8192);});child.stderr.on('data',x=>{stderr=(stderr+x).slice(-8192);});
    try{
      await once(child,'spawn');probe=f.adapter.handles.open(child.pid);assert.equal(probe?.metadata().parentPid,process.pid);
      handle=f.adapter.handles.open(child.pid,{filetime:probe.filetime,signal:true});assert.ok(handle?.active());manually.add(handle);
      const url=await wait(profile+' manual login',()=>{assert.ok(handle.active());return stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)/)?.[1];});
      const response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(6000)});assert.equal(response.status,303);await response.body?.cancel();
      return await exercise(handle,p);
    }catch(e){nativeOutput={profile,pid:child.pid,exitCode:child.exitCode,signal:child.signalCode,stdout:redactLog(stdout),stderr:redactLog(stderr)};throw e;}
    finally{try{if(handle?.active())handle.terminate();else if(!handle&&child.exitCode===null&&child.signalCode===null)child.kill();if(handle)assert.ok(await waitProcessExit(handle,5000));}finally{manually.delete(handle);handle?.close();probe?.close();}}
  };
  try{
    hub=await serveHub({home,port,registration,serviceId:'4'.repeat(32),adapter,env,entry:f.nativeFile,launchOps:actors.launchOps,onError:e=>{if(hubErrors.length<25)hubErrors.push(redactLog(e.stack??e.message));}});
    const signin=await fetch(await hub.launchUrl(),{redirect:'manual'}), cookie=signin.headers.get('set-cookie').split(';')[0], origin=`http://127.0.0.1:${port}`;
    request=async(path,value)=>{const r=await fetch(origin+path,{method:value?'POST':'GET',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:value?JSON.stringify(value):null,signal:AbortSignal.timeout(7000)});return {status:r.status,value:await r.json()};};
    const rows=async()=>{latest=(await request('/api/v1/instances')).value.instances;return latest;};
    const ready=await wait('template READY',async()=>{
      const row=(await rows())?.find(x=>x.profile===template);
      if(row&&['BLOCKED','CONFLICT','FAILED','UNHEALTHY'].includes(row.status))throw Error(`Template startup failed: ${row.status}`);
      return row?.status==='READY'&&row;
    });
    const active=await load(join(home,'hub','state.json'));
    const templateStorage=join(home,'profiles',template,'storages');
    assert.equal(active.instances[template].launch.storageRoot,templateStorage);
    const expected=await readFile(join(templateStorage,'schedule.json'));
    await startManually('web',async()=>{
      assert.equal(ready.pid,(await rows()).find(x=>x.profile===template).pid);
      assert.ok((await lstat(f.paths.legacy)).isDirectory());
      assert.deepEqual(await readFile(join(templateStorage,'schedule.json')),expected);
    });
    await startManually(template,async h=>{
      lastAction=await request('/api/v1/instances/web/actions',{action:'start'});
      startOperation=lastAction.value.operationId;
      assert.ok([202,409].includes(lastAction.status),JSON.stringify(lastAction));
      const refused=await wait('escape Start refused',async()=>{const row=(await rows()).find(x=>x.profile==='web');return ['BLOCKED','CONFLICT','FAILED'].includes(row.status)&&row;},30_000);
      const evidence=JSON.stringify(refused);
      assert.match(evidence,/writer/i);assert.match(evidence,new RegExp(`\\b${h.pid}\\b`));assert.equal(refused.pid,null);
    });
  }catch(e){
    const saved=(await load(join(home,'hub','state.json')).catch(()=>null))?.instances?.[template];
    const gen=saved?.launch?.generation;
    const managedOutput=gen?redactLog((await readFile(hubPaths(home,template).generation(gen).log,'utf8').catch(err=>String(err.code??err.message))).slice(-16_384)):null;
    const operation=startOperation&&request?await request(`/api/v1/operations/${startOperation}`).catch(err=>({readError:err.cause?.message??err.message})):null;
    const details={latest,templateStart:'auto-start (no HTTP operation)',templateGeneration:gen??null,templateIssue:saved?.startIssue??null,managedStdoutAndStderr:managedOutput,manualNativeOutput:nativeOutput??null,escapeAction:lastAction??null,escapeOperation:operation,hubErrors};
    throw Error(`${redactLog(e.message)}; native fixture diagnostics ${redactLog(JSON.stringify(details))}`,{cause:e});
  }finally{try{await hub?.close();}finally{await actors.dispose();}}
  assert.deepEqual((await adapter.inventory()).processes,[]);
});

for(const cut of ['profile-state','storage','restart'])test(`native Option B cold stop at ${cut} launches no ordinary profile`,gated,async()=>{
  const {f,record,approved,preview,original,registration,tmp}=await stageOptionB(), {home,port}=f;
  const originalWeb=(await lstat(join(home,'profiles','web'),{bigint:true})).ino;
  const serviceId='3'.repeat(32), marker=join(home,'cutpoint.json'), journal=cutoverJournal(home);
  const exact=approved.binding, plan={...preview,id:fingerprint(exact),direction:'apply',exact:true};
  const operation={id:randomUUID(),direction:'apply',state:'pending'};
  await journal.save({...record,phase:'applying',accepted:new Date().toISOString(),mutated:false,plan,operation,progress:[],exact});
  const imports=p=>new URL('../lib/'+p,import.meta.url).href;
  const code=`
    import {writeFile} from 'node:fs/promises';
    import {cutoverNative} from ${JSON.stringify(imports('cutover-native.mjs'))};
    import {cutoverJournal,executeCutover} from ${JSON.stringify(imports('cutover.mjs'))};
    import {windowsAdapter} from ${JSON.stringify(imports('windows.mjs'))};
    const {home,port,registration,marker,cut}=JSON.parse(process.argv[1]), raw=windowsAdapter(), worker=await raw.inspect(process.pid);
    const adapter={...raw,inventory:async reason=>{const r=await raw.inventory(reason);return {...r,processes:r.processes.filter(p=>p.pid!==process.pid&&p.commandLine?.toLowerCase().includes(home.toLowerCase())),uninspectablePids:[]};}};
    const j=cutoverJournal(home), r=await j.read();await j.save({...r,worker});
    const native=cutoverNative({home,port,registration,adapter});
    await executeCutover({home,async apply(rec,step,mark){await native.boot(rec,async id=>{await step(id);if(id===cut){await writeFile(marker,JSON.stringify({id,pid:process.pid}));await new Promise(()=>setInterval(()=>{},60000));}},mark);}});
  `;
  const env={...process.env,DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp};
  const child=spawn(process.execPath,['--input-type=module','-e',code,JSON.stringify({home,port,registration,marker,cut})],{env,cwd:home,windowsHide:true,stdio:'ignore'});
  let h,probe;
  try{
    await once(child,'spawn');probe=f.adapter.handles.open(child.pid);assert.equal(probe?.metadata().parentPid,process.pid);
    h=f.adapter.handles.open(child.pid,{filetime:probe.filetime,signal:true});assert.ok(h?.active());
    const deadline=Date.now()+25000;
    for(;;){
      const hit=await load(marker).catch(e=>['ENOENT','SyntaxError'].includes(e.code??e.name)?null:Promise.reject(e));
      if(hit){assert.deepEqual(hit,{id:cut,pid:child.pid});break;}
      assert.ok(h.active()&&Date.now()<deadline,`Cut point ${cut} was not reached: ${JSON.stringify((await journal.read())?.operation)}`);await delay(40);
    }
    const live=await journal.read(), fence=await partitionFence({home});
    assert.equal(live.phase,'applying');assert.equal(live.mutated,true);assert.equal(fence.activationId,exact.activationId);
    if(cut==='restart'){
      assert.equal(fence.phase,'armed');assert.equal((await load(join(home,'hub','state.json'))).defaultWorkProfile,preview.input.defaultProfile);
      assert.equal((await lstat(join(home,'profiles',preview.input.defaultProfile,'storages'),{bigint:true})).ino,original);
    }else{
      assert.equal(fence.phase,'pending');assert.equal((await lstat(f.paths.legacy,{bigint:true})).ino,original);
      assert.equal((await lstat(join(home,'profiles','web'),{bigint:true})).ino===originalWeb,cut==='profile-state');
    }
    h.terminate();assert.equal(await waitProcessExit(h,5000),true);
    const boot=await runCutoverWorker({home,port,registration,serviceId});
    assert.equal(boot.phase,'held');assert.equal(boot.interruptedOnBoot,true);
    const seen=[];
    const hub=await serveHub({home,port,serviceId,registration,cutoverBoot:boot,adapter:f.adapter,env,entry:f.nativeFile,launchOps(){seen.push('ordinary launch constructed');throw Error(seen[0]);}});
    try{
      const login=await fetch(await hub.launchUrl(),{redirect:'manual'}), cookie=login.headers.get('set-cookie').split(';')[0];
      const r=await fetch(`http://127.0.0.1:${port}/api/v1/cutover`,{headers:{Cookie:cookie}}), body=await r.json();
      assert.equal(r.status,200);assert.equal(body.phase,'held');assert.equal(body.repair.status,'STOPPED');
      assert.equal(hub.supervisor.view().pid,null);assert.deepEqual(seen,[]);
      for(const command of ['setup','uninstall'])await assert.rejects(managedCommand(command,{},{home,adapter:f.adapter,service(){throw Error('Lifecycle should not be invoked');}}),/Finish cutover recovery/);
    }finally{await hub.close();}
    if(cut==='restart'){
      await writeFile(join(home,'hub','cutover.json'),'{unreadable');
      await assert.rejects(serveHub({home,port,adapter:f.adapter,entry:f.nativeFile,launchOps(){throw Error('ordinary start');}}),/JSON/);
      for(const command of ['setup','uninstall'])await assert.rejects(managedCommand(command,{},{home,adapter:f.adapter,service(){throw Error('Lifecycle should not be invoked');}}),/Finish cutover recovery/);
    }
  }finally{try{if(h?.active())h.terminate();else if(!h&&child.exitCode===null&&child.signalCode===null)child.kill();if(h)assert.ok(await waitProcessExit(h,5000));}finally{h?.close();probe?.close();}}
});


for(const kept of [false,true])test(`partitioned live Hub adopts an incomplete SampleProfile copy ${kept?'after':'before'} Keep without changing other instances`,gated,async t=>{
  const f=await sample(), {home,port}=f, basePort=await ephemeral(), escapePort=await ephemeral(), paths=hubPaths(home), profile='SampleProfile';
  const archive=process.env.DSH_HUB_BOOTSTRAP_MEMORY_ARCHIVE, pinned=process.env.DSH_HUB_BOOTSTRAP_MEMORY_SHA256;
  assert(typeof archive==='string'&&/^[a-f0-9]{64}$/.test(pinned)&&createHash('sha256').update(await readFile(archive)).digest('hex')===pinned);
  const tmp=join(home,'adopt-tmp');await mkdir(tmp);
  const env={...process.env,DSH_HOME:home,HOME:home,USERPROFILE:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp};
  const run=nativeProfileRunner({home,entry:f.nativeFile,env}), spec='file:'+archive.replaceAll('\\','/');
  const memory={tarball:archive,sha256:pinned,patchSha256:{}};
  for(const [name,role] of [['base','interactive'],['bbff-dreaming','dreaming']]){
    await run(['plugin','--profile',name,'add',spec]);
    memory.patchSha256[role]=digest(await readFile(join(home,'profiles',name,'node_modules','oh-my-bbff-memory',`${role}.patch.yml`)));
  }
  const activation=await planMigration({...f.cfg,memory}), adapter=f.adapter;
  const native={entry:f.nativeFile}, custody=(await planProfileState(f.custody)).id;
  assert.equal(custody,f.profileStateId);
  await applyHubCutover({home,hubPort:port,escapePort,activation:{id:activation.id,ownership:f.own,memory},profileState:{id:custody},native,
    instancePolicy:{base:{publicPort:basePort,publish:false,httpsPort:null,autoStart:false}},inspectComposition:({profile:p})=>{
      const id=p.role==='dreaming'?'worker':'interactive';
      return `- id: storage-json\n  config:\n    root: !!js ctx.get('profileContext').dir + '/storages'\n- id: schedule\n  name: '@deepseek-ai/dsh-schedule'\n  disabled: ${!p.armSchedules}\n- id: bbff-memory-${id}\n  name: oh-my-bbff-memory/${p.role}\n${p.role==='dreaming'?`  config:\n    commissioningId: ${p.commissioningId}\n    commissioningResume: ${p.commissioningResume}\n- id: session-controller\n  disabled: true\n`:''}- id: bbff-memory-${id}-persistence\n  name: oh-my-bbff-memory/profile-persistence\n  config:\n    role: ${p.role}\n- id: oh-my-bbff-memory\n  disabled: true\n- id: session-persistence-jsonl\n  disabled: true\n`;
    }},adapter);

  const {seal}=JSON.parse(await run(['profiles','bootstrap-source','base']));
  await run(['profiles','bootstrap-create',profile,'profile','base',seal,'']);
  const seeded=await load(paths.state);seeded.profiles[profile]={unverified:true};if(kept)seeded.topology.kept=true;else assert(!Object.hasOwn(seeded.topology,'kept'));await json(paths.state,seeded);
  const hub=await serveHub({home,port,adapter,entry:f.nativeFile,env,dreamingControl:{}});
  try{
    const signed=await fetch(await hub.launchUrl(),{redirect:'manual'});assert.equal(signed.status,303);const cookie=signed.headers.get('set-cookie').split(';')[0], origin=`http://127.0.0.1:${port}`;
    async function call(path,payload){const response=await fetch(origin+'/api/v1/'+path,{method:payload?'POST':'GET',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:payload?JSON.stringify(payload):undefined,signal:AbortSignal.timeout(10000)});return [response.status,await response.json()];}
    const [s,setup]=await call('profile-setup');assert.equal(s,200);assert.equal(setup.profiles.find(p=>p.name===profile)?.canAdopt,true);
    const before=await load(paths.state), [a,pending]=await call('profile-setup/adopt',{profile,expectedRevision:setup.revision});assert.equal(a,202,JSON.stringify(pending));
    const deadline=Date.now()+25000;let result;
    while(Date.now()<deadline){const [,data]=await call('profile-setup');if(data.lastOperation?.id===pending.operationId&&data.lastOperation.state!=='pending'){result=data.lastOperation;break;}await delay(100);}
    assert.equal(result?.state,'succeeded',JSON.stringify(result));
    const after=await load(paths.state), row=after.instances[profile];assert(row);assert.equal(row.desired,'stopped');assert.equal(row.autoStart,false);assert.equal(row.launch,null);assert.equal(row.process,null);
    assert(Number.isInteger(row.publicPort));assert(!Object.values(before.instances).some(r=>[r.publicPort,r.backendPort].includes(row.publicPort)));
    assert.equal(after.profiles[profile].derivedFrom,'base');assert.deepEqual(after.workspaceRules,before.workspaceRules);assert.deepEqual(after.worker,before.worker);
    const {[profile]:_new,...others}=after.instances;assert.deepEqual(others,before.instances);
    const {[profile]:_meta,...otherProfiles}=after.profiles,{[profile]:_partial,...baselineProfiles}=before.profiles;assert.deepEqual(otherProfiles,baselineProfiles);
    assert.equal(after.topology.kept,kept||undefined);
    t.diagnostic(JSON.stringify({topology:after.topology.phase,kept,profile,desired:row.desired,autoStart:row.autoStart,launch:row.launch,process:row.process,publicPort:row.publicPort,derivedFrom:after.profiles[profile].derivedFrom,otherRowsUnchanged:true}));
    const target=join(home,'profiles',profile,'storages'), source=join(home,'profiles','base','storages');
    const files=['workspace.json','schedule.json'];
    for(const name of files)await assert.rejects(readFile(join(target,name)),{code:'ENOENT'});
    const [catalogStatus,atlas]=await call('workspaces');assert.equal(catalogStatus,200);const item=atlas.items.find(x=>x.profile==='base'&&x.workspaceId==='work');assert(item);
    const beforeReview=await readFile(paths.state);
    const [reviewStatus,review]=await call('workspaces/move/preview',{workspaceId:item.workspaceId,from:'base',to:profile,expectedRevision:atlas.revision});
    assert.deepEqual(await readFile(paths.state),beforeReview);for(const name of files)await assert.rejects(readFile(join(target,name)),{code:'ENOENT'});
    if(!kept){assert.equal(reviewStatus,409);assert.equal(review.code,'WORKSPACE_KEEP_REQUIRED');return;}
    assert.equal(reviewStatus,200);assert.equal(review.canApply,true,JSON.stringify(review.blockers));assert.deepEqual(review.profilesToStop,[]);
    const [acceptedMove,op]=await call('workspaces/move',{planId:review.planId,confirm:true});assert.equal(acceptedMove,202,JSON.stringify(op));
    const by=Date.now()+25000;let done;
    while(Date.now()<by){const [status,result]=await call('operations/'+op.operationId);assert.equal(status,200);if(result.state!=='pending'){done=result;break;}await delay(100);}
    assert.equal(done?.state,'succeeded',JSON.stringify(done));
    assert.equal((await load(join(source,'workspace.json'))).tables.workspaces.work,undefined);assert.equal((await load(join(source,'schedule.json'))).tables.tasks.ordinary,undefined);
    assert.equal((await load(join(target,'workspace.json'))).tables.workspaces.work.path,item.path);assert.equal((await load(join(target,'schedule.json'))).tables.tasks.ordinary.record.id,'ordinary');
    const moved=await load(paths.state);assert.deepEqual(moved.instances,after.instances);assert.deepEqual(moved.worker,after.worker);assert.deepEqual(moved.workspaceRules,[{path:item.path,profile}]);
    const [,freshCatalog]=await call('workspaces');assert(freshCatalog.items.some(x=>x.workspaceId===item.workspaceId&&x.profile===profile));
    t.diagnostic('Real partitioned Move committed through Hub API into destination with no launch or initialized native stores; source/target native records verified.');
  }finally{await hub.close();}
});
