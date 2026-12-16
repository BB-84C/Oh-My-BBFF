import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile,symlink,lstat,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {buildArgv,createLaunchOps} from '../lib/launch.mjs';
import {applyMigration,planMigration,partitionPaths} from '../lib/migrate-storages.mjs';
import * as api from '../lib/partition-launch.mjs';
import {newInstance} from '../lib/state.mjs';
import {randomUUID} from 'node:crypto';
const root=testScratch('partition-launch');
const sha=b=>createHash('sha256').update(b).digest('hex');
const text=v=>JSON.stringify(v)+'\n';
const bundles=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','oh-my-bbff-memory'];
async function fixture({profileStateId}={}){
  await mkdir(root,{recursive:true});const home=await mkdtemp(join(root,'partition-unit-')),paths=partitionPaths(home),cwd=join(home,'dreaming');
  const archive=join(home,'memory.tgz'),bytes=Buffer.from('pinned tarball fixture');await writeFile(archive,bytes);
  const patchSha256={};
  for(const name of ['base','left','right',api.WORKER]){
    const role=name===api.WORKER?'dreaming':'interactive',id=role==='dreaming'?'worker':role;
    const dir=join(home,'profiles',name), pkg=join(dir,'node_modules','oh-my-bbff-memory');await mkdir(pkg,{recursive:true});
    const patch=Buffer.from(`- insert:\n    - id: bbff-memory-${id}\n      name: oh-my-bbff-memory/${role}\n`);
    await writeFile(join(pkg,`${role}.patch.yml`),patch);patchSha256[role]=sha(patch);
    await writeFile(join(dir,'package.json'),text({dependencies:{'oh-my-bbff-memory':'file:'+archive},dsh:{profile:{bundles}}}));
  }
  await mkdir(paths.legacy);await mkdir(cwd);
  await writeFile(join(paths.legacy,'workspace.json'),text({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:['dream']},tables:{workspaces:{dream:{path:cwd,sessionIds:['session-resident']}}}}));
  await writeFile(join(paths.legacy,'schedule.json'),text({unit:{name:'schedule',version:2},global:null,tables:{tasks:{'resident-task':{status:'active',record:{id:'resident-task',scheduledAt:'2026-12-01T12:00:00.000Z'},target:{kind:'session',sessionId:'session-resident'}}}}}));
  const ownership={dreamingCwd:cwd,residentTaskId:'resident-task',residentSessionId:'session-resident',residentPresetId:'oh-my-bbff-memory-dreaming',workProfiles:['base','left','right'],defaultProfile:'base',workspaceRules:[],sessionCwds:{'session-resident':cwd}};
  const memory={tarball:archive,sha256:sha(bytes),patchSha256}, cfg={home,ownership,memory,inspectOffline:()=>[],...(profileStateId?{profileStateId}:{})};
  const plan=await planMigration(cfg);await applyMigration(cfg,plan.id);
  return {...cfg,paths,activationId:plan.id};
}
function dump(p,armed=p.armSchedules){
  const worker=p.name===api.WORKER, id=worker?'worker':'interactive';
  return `- id: storage-json\n  config:\n    root: !!js ctx.get('profileContext').dir + '/storages'\n- id: schedule\n  name: '@deepseek-ai/dsh-schedule'\n  disabled: ${!armed}\n- id: bbff-memory-${id}\n  name: oh-my-bbff-memory/${p.role}\n${worker?`  config:\n    commissioningId: ${p.commissioningId}\n    commissioningResume: ${p.commissioningResume}\n- id: session-controller\n  disabled: true\n`:''}- id: bbff-memory-${id}-persistence\n  name: oh-my-bbff-memory/profile-persistence\n  config:\n    role: ${p.role}\n- id: oh-my-bbff-memory\n  disabled: true\n- id: session-persistence-jsonl\n  disabled: true\n`;
}
const arm=f=>api.armPartition({...f,inspectComposition:({profile})=>dump(profile)});
test('partition proof refuses partial activation and verifies one exact paused native Resident',async()=>{
  const f=await fixture(), proof=await api.openPartition(f);
  assert.equal(proof.scheduleOwner,api.WORKER);assert.deepEqual(proof.profiles.map(x=>x.name),['base','left','right',api.WORKER]);
  assert.equal(proof.profiles.at(-1).commissioningId,f.activationId);assert.equal(proof.profiles.at(-1).commissioningResume,true);
  assert.equal(proof.escape.storageRoot,f.paths.legacy);assert.equal(await api.partitionFence(f).then(v=>v.phase),'pending');
  await assert.rejects(api.openPartitionV2(f),{code:'PARTITION_NOT_ARMED'});
  const journal=JSON.parse(await readFile(f.paths.journal,'utf8'));journal.phase='prepared';await writeFile(f.paths.journal,text(journal));
  await assert.rejects(api.openPartition(f),{code:'PARTITION_RECOVERY_REQUIRED'});
});
test('inline partition keeps the original store and arms only the work root',async()=>{
  await mkdir(root,{recursive:true});const home=await mkdtemp(join(root,'inline-unit-')),paths=partitionPaths(home);
  await mkdir(paths.legacy);await mkdir(join(home,'profiles','work'),{recursive:true});
  const workspace=text({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}});
  const schedule=text({unit:{name:'schedule',version:2},global:null,tables:{tasks:{}}});
  await writeFile(join(paths.legacy,'workspace.json'),workspace);await writeFile(join(paths.legacy,'schedule.json'),schedule);
  const legacyBirth=await lstat(paths.legacy,{bigint:true}), ownership={policy:{worker:'inline'},defaultProfile:'work',workProfiles:['work'],workspaceRules:[],sessionCwds:{}};
  const config={home,ownership,inspectOffline:()=>[]}, planned=await planMigration(config);
  await applyMigration(config,planned.id);
  const flags={...config,activationId:planned.id}, activated=await api.openPartition(flags);
  assert.equal(activated.scheduleOwner,'work');assert.equal(activated.profiles.length,1);assert.equal(activated.profiles[0].inline,true);
  assert.equal((await lstat(activated.profiles[0].storageRoot,{bigint:true})).ino,legacyBirth.ino);
  assert.deepEqual(await readFile(join(paths.frozen,'schedule.json'),'utf8'),schedule);
  const seen=[];
  await api.armPartition({...flags,inspectComposition:({profile,overlay})=>{
    seen.push(profile.armSchedules);assert.doesNotMatch(overlay,/bbff-memory/);
    return overlay.replace('- id: schedule\n','- id: schedule\n  name: @deepseek-ai/dsh-schedule\n');
  }});
  assert.deepEqual(seen,[false,true]);const opened=await api.openPartitionV2(flags);
  assert.equal(opened.inline,true);assert.equal(opened.profiles[0].armSchedules,true);assert.equal(opened.escape.storageRoot,paths.legacy);
  assert.equal((await api.partitionFence(flags)).phase,'armed');
});
test('installed Memory role checks accept the current contract but reject extra rows and wrong roots',async()=>{
  for(const role of ['interactive','dreaming']){
    const patch=await readFile(new URL(`../../oh-my-bbff-memory/${role}.patch.yml`,import.meta.url),'utf8');
    const profile={name:role==='dreaming'?api.WORKER:'base',role,armSchedules:true,commissioningId:'a'.repeat(64),commissioningResume:true};
    const installed={patch,sharedHome:true};
    assert.doesNotThrow(()=>api.overlayFor(api.verifyMemoryRole(profile,installed)));
    assert.throws(()=>api.verifyMemoryRole(profile,{...installed,abi:2}),{code:'MEMORY_ROLE_INCOMPATIBLE'});
    assert.throws(()=>api.verifyMemoryRole(profile,{...installed,patch:patch+'- id: schedule\n  disabled: true\n'}),{code:'MEMORY_ROLE_INCOMPATIBLE'});
    assert.throws(()=>api.verifyMemoryRole(profile,{...installed,patch:patch.replace("dshHomePath('sessions')","dshHomePath('storages')")}),{code:'MEMORY_ROLE_INCOMPATIBLE'});
  }
});
test('Dreaming recognizes exactly the legacy and native AgentRegistry injection contracts',async()=>{
  const source=await readFile(new URL('../../oh-my-bbff-memory/dreaming.patch.yml',import.meta.url),'utf8');
  const expected=/inject: \[webServer, tools, sessionPersistence(?:, agents)?\]/;
  assert.match(source,expected);
  const legacy='webServer, tools, sessionPersistence', native=legacy+', agents';
  const fixture=inject=>({sharedHome:true,patch:source.replace(expected,`inject: [${inject}]`)});
  const worker={name:api.WORKER,role:'dreaming',armSchedules:true,commissioningId:'a'.repeat(64),commissioningResume:false};
  for(const inject of [legacy,native]){
    const installed=fixture(inject), verified=api.verifyMemoryRole(worker,installed), overlay=api.overlayFor(verified);
    assert.ok(overlay.includes(`      inject: [${inject}]\n`));
    assert.ok(overlay.includes("        root: !!js dshHomePath('sessions')\n"));
    assert.throws(()=>api.verifyMemoryRole(worker,{...installed,patch:installed.patch+'- id: extra\n  disabled: true\n'}),{code:'MEMORY_ROLE_INCOMPATIBLE'});
    assert.throws(()=>api.verifyMemoryRole(worker,{...installed,patch:installed.patch.replace("dshHomePath('sessions')","dshHomePath('storages')")}),{code:'MEMORY_ROLE_INCOMPATIBLE'});
  }
  for(const inject of [legacy+', sessionController',native+', agents','agents, '+legacy])assert.throws(()=>api.verifyMemoryRole(worker,fixture(inject)),{code:'MEMORY_ROLE_INCOMPATIBLE'});
  const interactive=await readFile(new URL('../../oh-my-bbff-memory/interactive.patch.yml',import.meta.url),'utf8');
  assert.throws(()=>api.verifyMemoryRole({name:'base',role:'interactive'},{sharedHome:true,patch:interactive.replace('sessionPersistence]','sessionPersistence, agents]')}),{code:'MEMORY_ROLE_INCOMPATIBLE'});
});
test('runtime opens sealed roots without the old archive or a stopped peer package',async()=>{
  const f=await fixture();await arm(f);
  const receipt=await readFile(f.paths.journal), sealed=await readFile(f.paths.arming);
  await rename(f.memory.tarball,f.memory.tarball+'.parked');
  await rename(join(f.home,'profiles','left','node_modules','oh-my-bbff-memory'),join(f.home,'profiles','left','retained-memory'));
  const proof=await api.openPartitionV2(f);
  assert.equal(proof.activationId,f.activationId);assert.equal(proof.profiles.at(-1).commissioningId,f.activationId);
  assert.equal(proof.approval,f.activationId,'legacy approval ID stays a string');
  assert.deepEqual(proof.routingOwnership,{workProfiles:['base','left','right'],defaultProfile:'base',workspaceRules:[],dreamingCwd:process.platform==='win32'?join(f.home,'dreaming').toLowerCase():join(f.home,'dreaming')});
  assert.deepEqual(await readFile(f.paths.journal),receipt);assert.deepEqual(await readFile(f.paths.arming),sealed);
});
test('canonical roots, archive pin and initial native schedule bytes are enforced',async()=>{
  const alias=await fixture(), dir=join(alias.home,'profiles','left','storages');
  const changed=JSON.parse(await readFile(alias.paths.journal,'utf8'));changed.approval.destinations.left=join(dir,'other');await writeFile(alias.paths.journal,text(changed));
  await assert.rejects(api.openPartition(alias),/fingerprint/i);
  const mutated=await fixture();await writeFile(mutated.memory.tarball,'wrong');await assert.rejects(api.openPartition(mutated),/pin/i);
  const altered=await fixture();const file=join(altered.home,'profiles','base','storages','schedule.json'), worker=await readFile(join(altered.home,'profiles',api.WORKER,'storages','schedule.json'));
  await writeFile(file,worker);await assert.rejects(api.openPartition(altered),/native storage bytes/i);
  const linked=await fixture(),row=join(linked.home,'storages');await symlink(linked.paths.frozen,row,process.platform==='win32'?'junction':'dir');
  await assert.rejects(api.openPartition(linked),/link|alias/i);
});
test('arming requires offline disabled/enabled native readbacks for every partition, then permits runtime changes',async()=>{
  const f=await fixture(),initial=await api.openPartition(f),p=initial.profiles.at(-1);
  assert.throws(()=>api.overlayFor(p,{armSchedules:true}),/arming proof/i);
  assert.throws(()=>api.assertComposition(dump(p).replace("ctx.get('profileContext').dir + '/storages'","dshHomePath('storages')"),p),/effective storage/i);
  assert.throws(()=>api.assertComposition(dump(p).replace('commissioningResume: true','commissioningResume: false'),p),/commissioning/i);
  await assert.rejects(api.armPartition({...f,inspectComposition:({profile})=>dump(profile,false)}),/arming state/i);
  await assert.rejects(api.armPartition({...f,inspectOffline:()=>[{pid:42}],inspectComposition:({profile})=>dump(profile)}),/offline/i);
  const attempts=[];
  const sealed=await api.armPartition({...f,inspectComposition:({profile,overlay})=>{
    attempts.push([profile.name,profile.armSchedules]);
    assert.match(overlay,new RegExp(`- id: schedule\\n  disabled: ${!profile.armSchedules}`));return dump(profile);
  }});
  assert.deepEqual(attempts,initial.profiles.flatMap(p=>[[p.name,false],[p.name,true]]));
  assert.equal(sealed.activationId,f.activationId);
  const armed=await api.openPartitionV2(f);assert.ok(armed.profiles.every(p=>p.armSchedules));assert.equal(armed.activationDigest,initial.activationDigest);
  const cache=join(f.home,'profiles','base','storages','schedule.json'),doc=JSON.parse(await readFile(cache,'utf8'));
  doc.tables.tasks.newlyCreated={record:{id:'newlyCreated',scheduledAt:'2026-12-01T12:00:00Z'},target:{kind:'new'},status:'active'};
  await writeFile(cache,text(doc));assert.equal((await api.openPartitionV2(f)).activationDigest,initial.activationDigest);
  await assert.rejects(api.openPartition(f),/native storage bytes/i);
  const receipt=join(f.home,'memory','.dreaming','worker-commissioning.json');await mkdir(join(receipt,'..'),{recursive:true});
  await writeFile(receipt,text({version:1,id:f.activationId,phase:'prepared',taskId:initial.residentTaskId}));
  await assert.rejects(api.openPartitionV2(f),{code:'PARTITION_RECOVERY_REQUIRED'});
  assert.equal((await api.openPartitionV2({...f,recovery:true})).commissioningRecovery,true);
});
test('combined activation waits for the exact approved profile transfer; restored stale stock tasks stay fenced',async()=>{
  const id='a'.repeat(64),f=await fixture({profileStateId:id});
  await assert.rejects(arm(f),{code:'PARTITION_RECOVERY_REQUIRED'});
  const pending={version:1,phase:'prepared',approval:{id,sourceProfile:'web',targetProfile:'base'}};
  await writeFile(f.paths.profileState,text(pending));await assert.rejects(arm(f),{code:'PARTITION_RECOVERY_REQUIRED'});
  await writeFile(f.paths.profileState,text({...pending,phase:'activated'}));await arm(f);
  assert.equal((await api.partitionFence(f)).phase,'armed');
  await mkdir(f.paths.legacy);
  await writeFile(join(f.paths.legacy,'schedule.json'),await readFile(join(f.paths.frozen,'schedule.json')));
  await assert.rejects(api.openPartitionV2(f),/stale or unapproved native tasks/i);
  await writeFile(f.paths.profileState,text({...pending,phase:'rollback-prepared'}));assert.equal((await api.partitionFence(f)).phase,'pending');
});
test('compensated storage without a custody journal no longer holds the legacy boot fence',async()=>{
  const f=await fixture({profileStateId:'b'.repeat(64)}), cfg={...f,direction:'restore'};
  const reverse=await planMigration(cfg);await applyMigration(cfg,reverse.id);
  assert.equal((await api.partitionFence(f)).phase,'rolled-back');
  await writeFile(f.paths.profileState,text({version:1,phase:'prepared',approval:{id:'b'.repeat(64),sourceProfile:'web',targetProfile:'base'}}));
  assert.equal((await api.partitionFence(f)).phase,'pending','real incomplete custody must continue to hold');
});

test('terminal archival resumes after activation rename and permits an exact fresh attempt',async()=>{
  const custodyId='c'.repeat(64), f=await fixture({profileStateId:custodyId});
  const cfg={...f,direction:'restore'}, reverse=await planMigration(cfg);await applyMigration(cfg,reverse.id);
  await writeFile(f.paths.profileState,text({version:1,phase:'rolled-back',approval:{id:custodyId,sourceProfile:'web',targetProfile:'base'}}));
  const active=join(f.paths.legacy,'schedule.json'), restored=await readFile(active), terminal=await readFile(f.paths.journal), {archiveRolledBackPartition}=await import('../lib/migrate-storages.mjs');
  await assert.rejects(archiveRolledBackPartition({...f,renamePath:async(from,to)=>{
    await rename(from,to);if(from===f.paths.journal)throw Error('interrupted after archiving activation');
  }}),/after archiving activation/);
  assert.equal((await api.partitionFence(f)).phase,'pending');
  await assert.rejects(lstat(f.paths.journal),{code:'ENOENT'});
  await assert.rejects(planMigration(f),/archive.*pending/i);
  const receipt=await archiveRolledBackPartition(f);assert.equal(receipt.phase,'archived');
  assert.equal((await api.partitionFence(f)).phase,'clear');
  assert.deepEqual(await readFile(active),restored);
  assert.deepEqual(await readFile(join(receipt.archiveRoot,'activation.json')),terminal);
  assert.equal(JSON.parse(await readFile(join(receipt.archiveRoot,'profile-state.json'),'utf8')).approval.id,custodyId);
  assert.equal((await archiveRolledBackPartition(f)).archiveId,receipt.archiveId);
  const fresh=await planMigration(f);assert.equal(fresh.id,f.activationId);
  assert.equal((await applyMigration(f,fresh.id)).phase,'activated');
  assert.deepEqual(await readFile(join(receipt.archiveRoot,'frozen','schedule.json')),restored);
});

test('a named profile argv assigns an explicit nonreserved loopback port',()=>{
  const settings={profile:api.WORKER,shim:'shim',entry:'bin',overlay:'overlay',port:48177};
  const args=buildArgv(settings);assert.deepEqual(args.slice(3),['--profile',api.WORKER,'--patch','overlay','--host','127.0.0.1','--port','48177','--no-open']);
  assert.throws(()=>buildArgv({...settings,port:3080}),/port/);assert.throws(()=>buildArgv({...settings,profile:'../outside'}),/profile/i);
});
test('shared startup mutex queues proof and process transitions',async()=>{
  const serialize=api.partitionStartup();let ready,release;const entered=new Promise(r=>ready=r);
  const a=serialize(async()=>{ready();await new Promise(r=>release=r);});await entered;
  let second=false;const b=serialize(()=>{second=true;});await new Promise(r=>setImmediate(r));assert.equal(second,false);release();await Promise.all([a,b]);assert.equal(second,true);
});
test('commissioned launch refuses unknown owners, aliased roots and reused peer PIDs',async()=>{
  const f=await fixture();await arm(f);const proof=await api.openPartitionV2(f), peerId={pid:500,ownerId:'fixture-owner',sessionId:1,creationKey:'10000',commandLine:'node worker',executable:'node.exe'};
  const row={process:peerId,launch:{activationDigest:proof.activationDigest,storageRoot:proof.profiles.at(-1).storageRoot}};
  const store={snapshot:()=>({worker:row,instances:{}})}, peer=api.peerOf(store,'base',proof);
  assert.equal(await peer(peerId),true);
  assert.equal(await peer({...peerId,creationKey:'10001'}),false);
  assert.equal(await peer({...peerId,sessionId:2}),false);
  row.launch.storageRoot=proof.profiles[0].storageRoot;assert.equal(await peer(peerId),false);
  for(const other of [{...peerId,creationKey:'10001'},{pid:501}]){
    const ops=createLaunchOps({paths:{home:f.home,profileDir:'unused'},adapter:{supported:true,handles:{},inventory:async()=>({ownerId:'fixture-owner',sessionId:1,processes:[other]})},peer});
    await assert.rejects(ops.preflight(),{code:'CONFLICT'});
  }
});
test('initial local confirmation restores prior policy with arm, later pause/resume verifies only dreamAutoWake and native state',async()=>{
  const f=await fixture(),proof=await api.openPartition(f), secret='k'.repeat(43), calls=[];
  const view={ok:true,enabled:true,autoWake:true,residentSessionId:proof.residentSessionId,commissioning:{armed:false},schedule:{available:true,taskId:proof.residentTaskId,status:'paused',nextDueAt:null},health:{code:'commissioning-required'}};
  const controller=api.createDreamingControl({proof,getEndpoint:()=> 'http://127.0.0.1:57001',getSecret:()=>secret,async fetchImpl(url,options){
    assert.equal(url,'http://127.0.0.1:57001'+api.CONTROL_PATH);assert.equal(options.headers.Authorization,'Bearer '+secret);assert.equal(options.redirect,'error');
    if(!options.body)return Response.json(view);
    const args=JSON.parse(options.body);calls.push(args);
    if(args.action==='manage'){
      assert.equal(args.version,1);
      if(args.command==='rotate')return Response.json({ok:false,code:'worker-busy',private:'do not expose'},{status:409});
      if(args.command==='configure')return Response.json({ok:true,result:{revision:'owner-revision',settings:{modelRoute:null,wakeIntervalHours:6,rotationEnabled:true,rotationContextRatio:0.8},effective:{modelRoute:null,lastRequestRoute:null,wakeIntervalHours:6},pending:['commissioning'],private:'do not expose'}},{status:202});
      assert.fail('Unexpected management command');
    }
    if(args.action==='arm'){
      assert.deepEqual(args,{action:'arm',confirm:true,commissioningId:f.activationId,residentSessionId:proof.residentSessionId,taskId:proof.residentTaskId});
      view.commissioning={armed:true,route:{provider:'owner-private',model:'saved-model'}};view.schedule.status='active';view.health={code:null};return Response.json({ok:true,commissioning:view.commissioning});
    }
    assert.deepEqual(args,{action:'configure',confirm:true,settings:{dreamAutoWake:false}});view.autoWake=false;view.schedule.status='paused';return Response.json({ok:true});
  }});
  const initial=await controller.status();assert.deepEqual(initial.can,{pause:false,resume:true});
  assert.equal(Object.hasOwn(initial,'lastRun'),false,'an older worker is not a completed run');
  view.lastRun=null;assert.equal((await controller.status()).lastRun,null);
  const lastRun={startedAt:1710000000000,endedAt:1710000005000,outcome:'failed',wakeBudget:{used:2,limit:120},reasonCode:'turn-error',reason:'The Resident turn failed.'};
  view.lastRun={...lastRun,reason:'raw worker private message',route:{token:'private-worker-credential'}};
  const completed=await controller.status();assert.deepEqual(completed.lastRun,lastRun);
  assert.notEqual(completed.revision,initial.revision,'a finished run changes the card revision even if schedule and commissioning did not change');
  view.lastRun={...lastRun,endedAt:lastRun.startedAt-1};assert.equal(Object.hasOwn(await controller.status(),'lastRun'),false);
  await assert.rejects(controller.change({action:'resume',expectedRevision:initial.revision}),{code:'CONFIRMATION_REQUIRED'});assert.deepEqual(calls,[]);
  assert.deepEqual(await controller.manage({version:1,command:'view'}),[409,{ok:false,code:'manage-unavailable'}]);
  view.manageVersion=1;
  assert.deepEqual(await controller.manage({version:1,command:'view',confirm:true}),[400,{ok:false,code:'invalid-manage-command'}]);
  assert.deepEqual(await controller.manage({version:1,command:'rotate',expectedRevision:'owner-revision',confirm:true}),[409,{ok:false,code:'commissioning-required'}]);
  assert.deepEqual(calls,[]);
  const [saved,answer]=await controller.manage({version:1,command:'configure',expectedRevision:'owner-revision',confirm:true,settings:{wakeIntervalHours:6}});
  assert.equal(saved,202);assert.deepEqual(answer.result.pending,['commissioning']);assert.equal(answer.result.private,undefined);
  calls.length=0;
  const done=await controller.change({action:'resume',expectedRevision:initial.revision,confirm:true});assert.equal(done.schedule.state,'active');assert.equal(done.commissioning.armed,true);assert.ok(!JSON.stringify(done).includes('owner-private'));
  await assert.rejects(controller.change({action:'pause',expectedRevision:initial.revision}),{code:'STALE_REVISION'});
  const paused=await controller.change({action:'pause',expectedRevision:done.revision});assert.equal(paused.schedule.state,'paused');assert.equal(calls.length,2);
});


test('kept setup can boot remaining roots after an unused profile goes to escrow without resealing',async()=>{
  const f=await fixture();await arm(f);
  const before=await api.openPartitionV2(f), sealed=await readFile(f.paths.journal), arming=await readFile(f.paths.arming);
  const old=join(f.home,'profiles','left'), parked=join(f.home,'left-escrow');await rename(old,parked);
  await assert.rejects(api.openPartitionV2(f),/required partition path is missing/i);
  const state={schemaVersion:2,revision:3,homeId:randomUUID(),hubPort:3079,profile:'web',escapeProfile:'web',defaultWorkProfile:'base',
    topology:{phase:'partitioned',activationId:f.activationId,kept:true},workspaceRules:[],profiles:{},instances:{web:newInstance({publicPort:3080}),base:newInstance(),right:newInstance()}};
  await writeFile(join(f.home,'hub','state.json'),text(state));
  const after=await api.openPartitionV2(f);
  assert.deepEqual(after.profiles.map(p=>p.name),['base','right',api.WORKER]);assert.equal(after.activationDigest,before.activationDigest);
  assert.deepEqual(await readFile(f.paths.journal),sealed);assert.deepEqual(await readFile(f.paths.arming),arming);
  await rename(parked,old);state.instances.left=newInstance();await writeFile(join(f.home,'hub','state.json'),text(state));
  assert.ok((await api.openPartitionV2(f)).profiles.some(p=>p.name==='left'));
});
