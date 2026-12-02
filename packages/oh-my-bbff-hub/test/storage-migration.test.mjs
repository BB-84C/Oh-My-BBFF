import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,writeFile,rename,symlink,lstat,readdir} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {zstdCompressSync} from 'node:zlib';
const artifact=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/legacy-session-cutover/',import.meta.url));
const load=async name=>import(name).catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL(name,import.meta.url).href)return {};throw e;});
const svc=await load('../lib/migrate-storages.mjs');
const ownership=await load('../../oh-my-bbff-sdk/storage-ownership.js');
const codec=o=>Buffer.from(JSON.stringify(o,null,2)+'\n');
const decode=b=>JSON.parse(b.toString());
const hash=b=>createHash('sha256').update(b).digest('hex');
async function fixture(){
  await mkdir(artifact,{recursive:true});const home=await mkdtemp(join(artifact,'fixture-'));
  for(const name of ['base','re','aip','bbff-dreaming'])await mkdir(join(home,'profiles',name),{recursive:true});
  return {home,base:join(home,'profiles','base','storages'),dreaming:join(home,'profiles','bbff-dreaming','storages'),legacy:join(home,'storages'),frozen:join(home,'storages.bbff-frozen'),manifest:join(home,'hub','partition','activation.json')};
}
const word=(entries,order,extra={})=>codec({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:order,pinnedSessionIds:[],archivedSessionIds:[],...extra},tables:{workspaces:entries}});
const sched=(tasks,version=2)=>codec({unit:{name:'schedule',version},global:null,tables:{tasks}});
const target=(id,sid)=>({record:{id,kind:'rrule',scheduledAt:'2026-12-01T12:30:00.000Z'},status:'active',target:{kind:'session',sessionId:sid},pendingDelivery:{targetSessionId:sid},lastDelivery:{scheduledAt:'2026-11-28T12:30:00.000Z',messageId:`msg-${id}`,targetSessionId:sid},deliveryHistory:{records:[{messageId:`msg-${id}`}],earlierRecordsUnavailable:false}});
function source(f){const resident=target('resident-task','session-resident'), ordinary=target('web-task','session-web');const d=join(f.home,'dreaming'), w=join(f.home,'ordinary');
  return {resident,ordinary,owners:{dreamingCwd:d,residentSessionId:'session-resident',residentTaskId:'resident-task',residentPresetId:'oh-my-bbff-memory-dreaming',defaultProfile:'base',workProfiles:['base','re','aip'],workspaceRules:[],sessionCwds:{'session-web':w,'session-resident':d}}, files:{
    'workspace.json':word({dream:{path:d,sessionIds:['session-resident']},web:{path:w,sessionIds:['session-web']}},['dream','web'],{defaultWorkspaceId:'web',pinnedSessionIds:['session-web','session-resident']}),
    'schedule.json':sched({'resident-task':resident,'web-task':ordinary}),
    'session_projcache/sessions/session-web.json':Buffer.from('{"opaque":"web-cache"}\n'),
    'session_projcache/sessions/session-resident.json':Buffer.from('{"opaque":"worker-cache"}\n')
  }};
}
const fspec=async(root, files)=>{for(const [p,b] of Object.entries(files)){const whole=join(root,...p.split('/'));await mkdir(join(whole,'..'),{recursive:true});await writeFile(whole,b);}};

async function mixedNativeInventory(){
  const f=await fixture(), s=source(f), {readStorages}=await import('../lib/storage-domains.mjs');
  const metadata=(id,cwd,extra={})=>Buffer.from(JSON.stringify({type:'session',version:4,id,cwd,...extra})+'\n');
  const unknown={
    'ordinary/session-legacy/session.jsonl.zstd':zstdCompressSync(codec({type:'session',version:3,id:'session-legacy',cwd:s.owners.dreamingCwd})),
    'ordinary/session-corrupt/session.v4.jsonl.zstd':Buffer.from('broken zstd'),
    'ordinary/session-missing-header/session.v4.jsonl':Buffer.from('{"type":"turn/start"}\n'),
  };
  await fspec(join(f.home,'sessions'),{...unknown,
    'dreaming/session-resident/session.v4.jsonl.zstd':zstdCompressSync(metadata('session-resident',s.owners.dreamingCwd,{agentPreset:'oh-my-bbff-memory-dreaming'})),
    'ordinary/session-web/session.v4.jsonl':metadata('session-web',s.owners.sessionCwds['session-web']),
  });
  await fspec(join(f.home,'memory','.dreaming'),{'state.json':codec({version:1,residentSessionId:'session-resident',scheduleTaskId:'resident-task'})});
  const orphan='.10c47176-d91f-4285-81e0-c92516c3f9eb.tmp', ignored={
    [orphan]:Buffer.from('root orphan'),['session_projcache/'+orphan]:Buffer.from('cache orphan'),
    ['session_projcache/sessions/'+orphan]:Buffer.from('session cache orphan'),'session_projcache.json':Buffer.from('old projection unit'),
  };
  const files={...s.files,'workspace.json':word({web:{path:s.owners.sessionCwds['session-web'],sessionIds:['session-web']},dream:{path:s.owners.dreamingCwd,sessionIds:['session-resident']}},['web','dream'],{pinnedSessionIds:['session-legacy','session-corrupt','session-missing-header']})};
  await fspec(f.legacy,{...files,...ignored});
  return {f,s,unknown,ignored,files,readStorages};
}

test('legacy Session and unreadable headers do not block unscheduled sessions or copy atomic orphans',async()=>{
  const {f,s,unknown,ignored,files,readStorages}=await mixedNativeInventory();
  const {readCutoverOwnership}=await import('../lib/cutover-native.mjs');
  const own=await readCutoverOwnership(f.home,s.owners,[readStorages(files)]);
  assert.deepEqual(own.sessionCwds,s.owners.sessionCwds);
  const config={home:f.home,ownership:own,inspectOffline:()=>[]};
  const plan=await svc.planMigration(config);await svc.applyMigration(config,plan.id);
  assert.deepEqual(decode(await readFile(join(f.base,'workspace.json'))).global.pinnedSessionIds,['session-legacy','session-corrupt','session-missing-header']);
  for(const [path,bytes] of Object.entries(ignored)){
    assert.deepEqual(await readFile(join(f.frozen,path)),bytes);
    for(const profile of ['base','re','aip','bbff-dreaming'])await assert.rejects(lstat(join(f.home,'profiles',profile,'storages',path)),{code:'ENOENT'});
  }
  for(const [path,bytes] of Object.entries(unknown))assert.deepEqual(await readFile(join(f.home,'sessions',path)),bytes);
});

test('legacy Session target, corrupt pending destination, and missing target header are named refusals',async()=>{
  const {f,s,files,readStorages}=await mixedNativeInventory();
  const {readCutoverOwnership}=await import('../lib/cutover-native.mjs');
  for(const [id,task] of [
    ['session-legacy',target('blocked','session-legacy')],
    ['session-corrupt',{...target('blocked','session-corrupt'),target:{kind:'new',create:{}}}],
    ['session-missing-header',{...target('blocked','session-missing-header'),target:undefined,sessionId:'session-missing-header'}],
  ]){
    const docs=[readStorages({...files,'schedule.json':sched({'resident-task':s.resident,blocked:task})})];
    await assert.rejects(readCutoverOwnership(f.home,s.owners,docs),new RegExp('Schedule task blocked.*'+id));
  }
});

test('maps N-way by membership, path segments, and trusted scheduling facts, copying every cache',async()=>{
  const f=await fixture(), s=source(f), lab=join(f.home,'lab'), analysis=join(f.home,'analysis'), lookalike=lab+'-tools';
  const owners={...s.owners,defaultProfile:'base',workProfiles:['base','lab-work','analysis-work'],workspaceRules:[{path:lab,profile:'lab-work'},{path:analysis,profile:'analysis-work'}],residentPresetId:'oh-my-bbff-memory-dreaming',sessionCwds:{...s.owners.sessionCwds,'session-web':join(analysis,'header-is-not-membership'),'session-ungrouped':join(analysis,'sub')}};
  const tasks={'resident-task':s.resident,'lab-owner':target('lab-owner','session-web'),'unknown':target('unknown','missing'),'one':{...target('one','session-ungrouped'),target:{kind:'new_once',sessionId:'session-ungrouped',create:{cwd:analysis}}},'new':{...target('new','unknown-reservation'),target:{kind:'new',create:{cwd:lookalike}}}};
  const files={...s.files,'workspace.json':word({lab:{path:join(lab,'sub'),sessionIds:['session-web']},edge:{path:lookalike,sessionIds:[]},dream:{path:s.owners.dreamingCwd,sessionIds:['session-resident']}},['lab','edge','dream'],{defaultWorkspaceId:'lab',pinnedSessionIds:['session-web','missing']}),'schedule.json':sched(tasks)};
  const {partitions,residentPreviousStatus}=svc.splitStorages(files,owners);
  const ids=(profile,file,table)=>Object.keys(decode(partitions[profile][file]).tables[table]);
  assert.deepEqual(Object.keys(partitions),['base','analysis-work','lab-work','bbff-dreaming']);
  assert.deepEqual(ids('base','workspace.json','workspaces'),['edge']);assert.deepEqual(ids('lab-work','workspace.json','workspaces'),['lab']);
  assert.deepEqual(ids('base','schedule.json','tasks'),['unknown','new']);assert.deepEqual(ids('lab-work','schedule.json','tasks'),['lab-owner']);assert.deepEqual(ids('analysis-work','schedule.json','tasks'),['one']);
  assert.deepEqual(decode(partitions.base['workspace.json']).global.pinnedSessionIds,['missing']);
  assert.equal(decode(partitions['bbff-dreaming']['schedule.json']).tables.tasks['resident-task'].status,'paused');assert.equal(residentPreviousStatus,'active');
  for(const side of Object.values(partitions))for(const [name,bytes] of Object.entries(s.files).filter(([k])=>k.startsWith('session_projcache/')))assert.deepEqual(side[name],bytes);
  const rolled=svc.mergeStorages(partitions,owners,{original:files});
  assert.deepEqual(decode(rolled['workspace.json']).global.workspaceIds,['lab','edge','dream']);
  assert.deepEqual(decode(rolled['schedule.json']).tables.tasks['lab-owner'],tasks['lab-owner']);
});

test('projection cache changes do not stale approval and apply copies the newest cache',async()=>{
  const f=await fixture(), s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]};const before=await svc.planMigration(cfg);
  const key='session_projcache/sessions/session-resident.json', latest=Buffer.from('{"observed":"newer"}');
  await writeFile(join(f.legacy,key),latest);
  assert.equal((await svc.planMigration(cfg)).id,before.id);
  const receipt=await svc.applyMigration(cfg,before.id);assert.equal(receipt.phase,'activated');
  for(const name of ['base','re','aip','bbff-dreaming'])assert.deepEqual(await readFile(join(f.home,'profiles',name,'storages',key)),latest);
  assert.deepEqual(await readFile(join(f.frozen,key)),latest);
  assert.equal(Object.hasOwn(before.legacyHashes,key),false);
});

for(const freeze of [false,true])test(`dry-run can compensate a prepared split ${freeze?'after':'before'} freeze`,async()=>{
  const f=await fixture(), s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]};const before=await svc.planMigration(cfg);
  await assert.rejects(svc.applyMigration({...cfg,renameDirectory:async(src,dst)=>{
    if(!freeze&&dst===f.dreaming)throw Error('before freeze');
    await rename(src,dst);if(freeze&&dst===f.frozen)throw Error('after freeze');
  }},before.id),/before freeze|after freeze/);
  const initial=await readFile(f.manifest), cfgRollback={...cfg,activationId:before.id};
  const plan=await svc.planStorageRollback(cfgRollback,{mode:'compensate'});
  assert.deepEqual(await readFile(f.manifest),initial);
  assert.equal(plan.direction,'restore');assert.equal(plan.preimage,freeze?'frozen':'already-live');
  let beforeWrites=0;
  await svc.applyStorageRollback({...cfgRollback,beforeMutation:async()=>{
    beforeWrites++;assert.deepEqual(await readFile(f.manifest),initial);
  }},{mode:'compensate',approval:plan.id});
  assert.equal(beforeWrites,1);
  assert.deepEqual(await readFile(join(f.legacy,'schedule.json')),s.files['schedule.json']);
  assert.equal(decode(await readFile(f.manifest)).phase,'rolled-back');
  assert.equal((await svc.applyStorageRollback(cfgRollback,{mode:'compensate',approval:plan.id})).alreadyApplied,true);
});

test('pretraffic compensation accepts a sealed arming record but not a commissioned worker or mutated native rows',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  let calls=0;const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[],beforeMutation:async()=>{
    await assert.rejects(lstat(f.manifest),{code:'ENOENT'});calls++;
  }};
  const initial=await svc.planMigration(cfg);assert.equal(calls,0);
  await svc.applyMigration(cfg,initial.id);assert.equal(calls,1);
  const p=svc.partitionPaths(f.home);await writeFile(p.arming,codec({activationId:initial.id,version:1}));
  const rollback={home:f.home,ownership:s.owners,inspectOffline:()=>[],activationId:initial.id};
  const plan=await svc.planStorageRollback(rollback,{mode:'compensate'});assert.equal(plan.preimage,'frozen');
  const schedule=join(f.dreaming,'schedule.json'), saved=await readFile(schedule);const edited=decode(saved);edited.tables.tasks['resident-task'].status='active';
  await writeFile(schedule,codec(edited));await assert.rejects(svc.planStorageRollback(rollback,{mode:'compensate'}),/partition data changed/i);await writeFile(schedule,saved);
  const commission=join(f.home,'memory','.dreaming','worker-commissioning.json');
  await mkdir(join(commission,'..'),{recursive:true});
  await writeFile(commission,codec({version:1,id:initial.id,phase:'armed',taskId:'resident-task'}));
  await assert.rejects(svc.planStorageRollback(rollback,{mode:'compensate'}),/partition data changed/i);
  await assert.rejects(svc.applyStorageRollback(rollback,{mode:'compensate',approval:plan.id}),/partition data changed/i);
  await assert.rejects(lstat(f.legacy),{code:'ENOENT'});
  assert.equal(decode(await readFile(f.manifest)).phase,'activated');
});

test('reverse merge keeps latest authoritative receipts and deduplicates rebuildable caches',async()=>{
  const f=await fixture(),s=source(f), {partitions}=svc.splitStorages(s.files,s.owners);
  const newer={...s.resident,record:{...s.resident.record,scheduledAt:'2026-12-02T12:30:00.000Z'},lastDelivery:{messageId:'latest-resident-receipt'}};
  const hints='session_projcache/sessions/session-resident.json';partitions['bbff-dreaming'][hints]=Buffer.from('latest-worker-hint');
  partitions['bbff-dreaming']['schedule.json']=sched({'resident-task':newer});
  const result=svc.mergeStorages(partitions,s.owners,{original:s.files});
  assert.deepEqual(decode(result['schedule.json']).tables.tasks,{'resident-task':newer,'web-task':s.ordinary});
  assert.deepEqual(decode(result['workspace.json']).global.workspaceIds,['dream','web']);
  assert.deepEqual(result[hints],partitions['bbff-dreaming'][hints]);
  partitions.base['schedule.json']=sched({'web-task':s.ordinary,'resident-task':newer});
  assert.throws(()=>svc.mergeStorages(partitions,s.owners),/duplicate|wrong partition/i);
});
test('final freeze keeps exact legacy bytes; reverse merge promotes latest receipts back to native default',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]};const plan=await svc.planMigration(cfg);
  const receipt=await svc.applyMigration(cfg,plan.id);assert.equal(receipt.phase,'activated');
  await assert.rejects(lstat(f.legacy),{code:'ENOENT'});
  assert.deepEqual(await readFile(join(f.frozen,'schedule.json')),s.files['schedule.json']);
  assert.deepEqual(decode(await readFile(join(f.base,'workspace.json'))).global.workspaceIds,['web']);
  const moved=decode(await readFile(join(f.dreaming,'schedule.json'))).tables.tasks;
  assert.deepEqual(moved,{'resident-task':{...s.resident,status:'paused'}});assert.equal(receipt.residentPreviousStatus,'active');
  assert.deepEqual(await readFile(join(f.base,'session_projcache','sessions','session-resident.json')),s.files['session_projcache/sessions/session-resident.json']);
  assert.equal(receipt.outputs.base['schedule.json'],hash(await readFile(join(f.base,'schedule.json'))));
  assert.equal((await svc.applyMigration(cfg,plan.id)).alreadyApplied,true);
  await writeFile(join(f.dreaming,'schedule.json'),sched({'resident-task':{...moved['resident-task'],lastDelivery:{messageId:'latest'}}}));
  const rollback={...cfg,direction:'merge',activationId:plan.id};const restore=await svc.planMigration(rollback);await svc.applyMigration(rollback,restore.id);
  const merged=decode(await readFile(join(f.legacy,'schedule.json'))).tables.tasks;
  assert.equal(merged['resident-task'].lastDelivery.messageId,'latest');assert.equal(merged['resident-task'].status,'active');
  assert.deepEqual(await readFile(join(f.frozen,'schedule.json')),s.files['schedule.json']);
});
test('crash after the last same-volume rename recovers without exposing a legacy root',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]},p=await svc.planMigration(cfg);
  await assert.rejects(svc.applyMigration({...cfg,renameDirectory:async(a,b)=>{await rename(a,b);if(b===f.frozen)throw Error('power loss after freeze');}},p.id),/power loss/);
  assert.equal(decode(await readFile(f.manifest)).phase,'prepared');
  await assert.rejects(lstat(f.legacy),{code:'ENOENT'});assert.deepEqual(await readFile(join(f.frozen,'schedule.json')),s.files['schedule.json']);
  assert.equal((await svc.applyMigration(cfg,p.id)).phase,'activated');
  const rollback={...cfg,direction:'restore',activationId:p.id},restore=await svc.planMigration(rollback);
  assert.equal((await svc.applyMigration(rollback,restore.id)).phase,'rolled-back');
  assert.deepEqual(await readFile(join(f.legacy,'schedule.json')),s.files['schedule.json']);
});
for(const mode of ['merge','compensate'])test(`promoted no-escape ${mode} previews exact journal and finishes after a crash`,async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]};const forward=await svc.planMigration(cfg);await svc.applyMigration(cfg,forward.id);
  const rollback={...cfg,activationId:forward.id}, plan=await svc.planStorageRollback(rollback,{mode});assert.equal(plan.escapeHashes,null);
  await assert.rejects(svc.applyStorageRollback({...rollback,renameDirectory:async(src,dst)=>{await rename(src,dst);if(dst===f.legacy)throw Error('interrupted after restoring legacy');}},{mode,approval:plan.id}),/after restoring legacy/);
  const before=await readFile(f.manifest);assert.equal(decode(before).phase,'rollback-prepared');
  const promoted=await readFile(join(f.legacy,'schedule.json'));
  assert.deepEqual(decode(promoted),decode(s.files['schedule.json']));
  const retry=await svc.planStorageRollback(rollback,{mode});assert.equal(retry.id,plan.id);
  assert.deepEqual(await readFile(f.manifest),before);
  assert.equal((await svc.applyStorageRollback(rollback,{mode,approval:retry.id})).phase,'rolled-back');
  assert.deepEqual(await readFile(join(f.legacy,'schedule.json')),promoted);
});

test('partial rollback scratch is archived and rebuilt on exact retry without overwriting evidence',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]};const forward=await svc.planMigration(cfg);await svc.applyMigration(cfg,forward.id);
  const rollback={...cfg,activationId:forward.id}, request={mode:'merge',approval:(await svc.planStorageRollback(rollback,{mode:'merge'})).id};
  await assert.rejects(svc.applyStorageRollback({...rollback,renameDirectory:async()=>{throw Error('stopped before promotion');}},request),/before promotion/);
  const journal=decode(await readFile(f.manifest)), scratch=journal.rollbackStage, partial=Buffer.from('{"interrupted":');
  await writeFile(join(scratch,'schedule.json'),partial);
  assert.equal((await svc.applyStorageRollback(rollback,request)).phase,'rolled-back');
  assert.deepEqual(decode(await readFile(join(f.legacy,'schedule.json'))),decode(s.files['schedule.json']));
  const parked=(await readdir(f.home)).filter(name=>name.startsWith(basename(scratch)+'.interrupted-'));
  assert.equal(parked.length,1);assert.deepEqual(await readFile(join(f.home,parked[0],'schedule.json')),partial);
});

test('Undo merges independent escape writes and preserves the complete stock preimage',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]}, p=await svc.planMigration(cfg);await svc.applyMigration(cfg,p.id);
  const cwd=s.owners.sessionCwds['session-web'],stamp='2026-11-30T03:05:00Z', stockRow={path:cwd,title:basename(cwd),sessionIds:['session-web'],createdAt:stamp,updatedAt:stamp};
  const newCwd=join(f.home,'new-stock-workspace'), newId='session-stock';
  const stockTask=target('stock-task',newId);delete stockTask.pendingDelivery;
  const stock=word({boot:stockRow,stockDream:{...stockRow,path:s.owners.dreamingCwd,title:'dreaming',sessionIds:['session-resident']},created:{...stockRow,path:newCwd,title:'New stock workspace',sessionIds:[newId]}},['boot','stockDream','created']);
  await fspec(f.legacy,{'workspace.json':stock,'schedule.json':sched({'stock-task':stockTask})});
  const rollback={...cfg,ownership:{...s.owners,sessionCwds:{...s.owners.sessionCwds,[newId]:newCwd}},direction:'merge',activationId:p.id};
  const {routingForVerifiedWork}=await import('../lib/foreign-routing.mjs');
  for(const name of ['re','aip']){
    const dir=join(f.home,'profiles',name), path=join(dir,'storages','workspace.json'), doc=decode(await readFile(path));
    doc.global.archivedSessionIds=['session-web'];await writeFile(path,codec(doc));
    await fspec(dir,{'oh-my-bbff-widgets/foreign-session-policy.json':codec(routingForVerifiedWork({name,role:'interactive'},s.owners))});
  }
  const approved=await svc.planMigration(rollback);await svc.applyMigration(rollback,approved.id);
  assert.deepEqual(await readFile(join(f.home,'storages.bbff-escape-before-rollback','workspace.json')),stock);
  const merged=decode(await readFile(join(f.legacy,'workspace.json')));
  assert.equal(merged.tables.workspaces.boot,undefined);assert.equal(merged.tables.workspaces.stockDream,undefined);
  assert.deepEqual(merged.tables.workspaces.dream.sessionIds,['session-resident']);assert.deepEqual(merged.tables.workspaces.created.sessionIds,[newId]);
  assert.ok(merged.global.pinnedSessionIds.includes('session-web'));assert.ok(!merged.global.archivedSessionIds.includes('session-web'));
  assert.deepEqual(decode(await readFile(join(f.legacy,'schedule.json'))).tables.tasks['stock-task'],stockTask);
});
test('Undo refuses a competing escape schedule ID before writes',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={home:f.home,ownership:s.owners,inspectOffline:()=>[]}, p=await svc.planMigration(cfg);await svc.applyMigration(cfg,p.id);
  const current=sched({'web-task':target('web-task','session-web')});
  await fspec(f.legacy,{'schedule.json':current});
  const rollback={...cfg,direction:'merge',activationId:p.id};
  await assert.rejects(svc.planMigration(rollback),/Schedule web-task is also present/i);
  assert.deepEqual(await readFile(join(f.legacy,'schedule.json')),current);
});
test('refuses alias, an active process, pre-existing target, unknown domain and mutated approval',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={...f,ownership:s.owners,inspectOffline:()=>[]};
  await assert.rejects(svc.planMigration({...cfg,inspectOffline:()=>[{pid:42}]}),/offline|writer/i);
  const plan=await svc.planMigration(cfg);
  await mkdir(f.base,{recursive:true});await assert.rejects(svc.applyMigration(cfg,plan.id),/target.*exists/i);
  await rename(f.base,f.base+'.held');
  await writeFile(join(f.legacy,'schedule.json'),sched({'web-task':s.ordinary,'resident-task':{...s.resident,status:'paused'}}));
  await assert.rejects(svc.applyMigration(cfg,plan.id),/fingerprint|approval/i);
  await mkdir(join(f.dreaming,'..'),{recursive:true});await symlink(f.legacy,f.dreaming,process.platform==='win32'?'junction':'dir');
  await assert.rejects(svc.planMigration(cfg),/alias|link/i);
  for(const files of [{...s.files,'schedule.json':sched({},99)},{...s.files,'unknown.json':codec({})}])assert.throws(()=>svc.splitStorages(files,s.owners),/version|unknown/i);
});
test('refuses wrong Resident target, conflicting known destinations and pending workspace mutation',async()=>{
  const f=await fixture(),s=source(f);
  for(const [tasks,error] of [[{'resident-task':target('resident-task','session-web')},/resident.*target/i],[{'resident-task':s.resident,'conflict':{...s.ordinary,record:{...s.ordinary.record,id:'conflict'},pendingDelivery:{targetSessionId:'session-other'}}},/conflicting schedule destination/i]])assert.throws(()=>svc.splitStorages({...s.files,'schedule.json':sched(tasks)},s.owners),error);
  const w=decode(s.files['workspace.json']);w.global.pendingMutation={operation:'delete'};assert.throws(()=>svc.splitStorages({...s.files,'workspace.json':codec(w)},s.owners),/pending workspace/i);
});
test('failed second directory rename is journaled; exact retry finishes, tampered stage refuses',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={...f,ownership:s.owners,inspectOffline:()=>[]};const plan=await svc.planMigration(cfg);
  await assert.rejects(svc.applyMigration({...cfg,renameDirectory:(a,b)=>b===f.dreaming?Promise.reject(Error('fault stage rename')):rename(a,b)},plan.id),/fault stage rename/);
  assert.equal(JSON.parse(await readFile(f.manifest,'utf8')).phase,'prepared');
  const stage=JSON.parse(await readFile(f.manifest,'utf8')).stages['bbff-dreaming'];
  const path=join(stage,'schedule.json'), good=await readFile(path);await writeFile(path,'tompered');
  await assert.rejects(svc.applyMigration(cfg,plan.id),/hash|changed/i);await writeFile(path,good);
  assert.equal((await svc.applyMigration(cfg,plan.id)).phase,'activated');
  assert.equal((await svc.applyMigration(cfg,plan.id)).alreadyApplied,true);
});
test('SDK resolves declared physical paths, rejects unsafe scope and process roles',async()=>{
  const f=await fixture();const p={name:'web',dir:join(f.home,'profiles','web')};await mkdir(p.dir,{recursive:true});
  const cfg={home:f.home,profileContext:p,declarations:{settings:{kind:'shared-locked',scope:'global',segments:['bbff','settings.json']},cache:{kind:'per-profile',scope:'profile',segments:['bbff','cache.json']},resident:{kind:'exclusive',scope:'global',owner:'bbff-dreaming',segments:['memory','.dreaming','state.json']}}};
  assert.equal(ownership.resolveStorage({...cfg,scope:'profile',storeId:'cache'}).path,join(p.dir,'bbff','cache.json'));
  assert.equal(ownership.inventoryStorage(cfg).length,3);
  assert.throws(()=>ownership.resolveStorage({...cfg,scope:'global',storeId:'bad'}),/unknown/i);
  assert.throws(()=>ownership.resolveStorage({...cfg,scope:'global',storeId:'resident',write:true}),/owner/i);
  assert.throws(()=>ownership.resolveStorage({...cfg,profileContext:{name:'web',dir:f.home},scope:'profile',storeId:'cache'}),/profile/i);
});
test('legacy mixed lock fails closed; compatible sync and async locks serialize; dead holder takeover works',async()=>{
  const f=await fixture(),p=join(f.home,'mutation'),lock=p+'.lock';
  await writeFile(lock,'{"pid":321,"token":"legacy"}\n');const dead=()=>{throw Object.assign(Error('dead'),{code:'ESRCH'});};
  await assert.rejects(ownership.withFileLock(p,()=>{}, {kill:dead,waitMs:25}),/lock/i);
  assert.match(await readFile(lock,'utf8'),/legacy/);
  await writeFile(lock,'321\n');
  assert.equal(ownership.withFileLockSync(p,()=>{assert.throws(()=>ownership.withFileLockSync(p,()=>{}),/lock/i);return 12;},{kill:dead}),12);
  await ownership.withFileLock(p,()=>assert.throws(()=>ownership.withFileLockSync(p,()=>{}),/lock/i));
});
test('two Node processes transact distinct shared fields without dropping either edit',async()=>{
  const f=await fixture(), cmd=promisify(execFile), url=new URL('../../oh-my-bbff-sdk/storage-ownership.js',import.meta.url).href;
  const src=`import {resolveStorage,transactShared} from ${JSON.stringify(url)};
    const handle=resolveStorage({home:process.argv[1],scope:'global',storeId:'settings',declarations:{settings:{kind:'shared-locked',scope:'global',segments:['data','store.json']}}});
    await transactShared(handle,async tx=>{const raw=await tx.read();const state=raw?JSON.parse(raw):{};await new Promise(r=>setTimeout(r,120));state[process.argv[2]]=true;await tx.write(JSON.stringify(state));});`;
  await Promise.all(['first','second'].map(key=>cmd(process.execPath,['--input-type=module','--eval',src,f.home,key],{cwd:f.home,windowsHide:true,timeout:6000,env:{...process.env,TEMP:f.home,TMP:f.home,npm_config_store_dir:join(f.home,'store')}})));
  assert.deepEqual(decode(await readFile(join(f.home,'data','store.json'))),{first:true,second:true});
});
