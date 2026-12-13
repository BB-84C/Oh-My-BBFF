import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,readdir,realpath,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hubPaths} from '../lib/hub-paths.js';
import {newInstance} from '../lib/state.mjs';
import {WORKSPACE_FILE,SCHEDULE_FILE} from '../lib/storage-domains.mjs';
import {writeFileAtomic} from '../lib/atomic.mjs';
import {openWorkspaceMoves} from '../lib/workspace-move-controller.mjs';
import {readWorkspaceMoveSessionCwds,literalNativeSessionId} from '../lib/cutover-native.mjs';
import {requireWorkspaceArchiveCapability} from '../lib/workspace-archive-capability.mjs';
import {DREAMING_PROFILE} from '../lib/state.mjs';
const area=testScratch('workspace-move-controller');
const work=(root,items)=>({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:Object.keys(items)},tables:{workspaces:items}});
const sched=tasks=>({unit:{name:'schedule',version:2},global:null,tables:{tasks}});

async function fixture({interrupt=false,fromStopped=false,failBeforeWrite=false,failBeforeRules=false,failAfterRules=false,worker=false,guardWidgets,fresh=false}={}){
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'move-'))), paths=hubPaths(home);
  const rows={base:join(home,'profiles','base','storages'),re:join(home,'profiles','re','storages')};
  for(const dir of [paths.run,...Object.values(rows)])await mkdir(dir,{recursive:true});
  const path=join(home,'workspace-alpha'), item={path,sessionIds:['session-alpha']};
  const task={record:{id:'alpha',scheduledAt:'2039-12-01T12:00:00.000Z'},status:'active',target:{kind:'session',sessionId:'session-alpha'},lastDelivery:{messageId:'prior-receipt'}};
  const pair=[{[WORKSPACE_FILE]:work(rows.base,{alpha:item}),[SCHEDULE_FILE]:sched({alpha:task})},{[WORKSPACE_FILE]:work(rows.re,{}),[SCHEDULE_FILE]:sched({})}];
  for(const [i,key] of ['base','re'].entries())if(!fresh||key==='base')for(const [name,record] of Object.entries(pair[i]))await writeFile(join(rows[key],name),JSON.stringify(record));
  const s={homeId:'fixture-home',revision:40,topology:{phase:'partitioned',activationId:'fixture-activation'},escapeProfile:'web',defaultWorkProfile:'base',profiles:{re:{createdByHub:true}},workspaceRules:[],instances:{base:newInstance(),re:newInstance(),untouched:newInstance()}};
  const events=[], before=[...await Promise.all(Object.values(rows).slice(0,fresh?1:2).flatMap(r=>[readFile(join(r,WORKSPACE_FILE)),readFile(join(r,SCHEDULE_FILE))]))];
  for(const key of Object.keys(s.instances))s.instances[key].desired='running';
  if(fromStopped)s.instances.base.desired='stopped';
  if(fresh)s.instances.re.desired='stopped';
  if(worker)s.worker={...newInstance(),desired:'running'};
  const instance=key=>key===DREAMING_PROFILE?s.worker:s.instances[key];
  const readArchiveCwds=ids=>readWorkspaceMoveSessionCwds(home,ids.filter(literalNativeSessionId));
  const args={paths,store:{snapshot:()=>structuredClone(s),async mutate(f){if(failBeforeRules)throw Error('fixture interrupted rule commit');f(s);s.revision++;if(failAfterRules&&s.workspaceRules.length)throw Error('fixture lost terminal receipt');}},binding:key=>rows[key]?{role:'interactive',storageRoot:rows[key]}:null,
    catalog:async()=>({revision:'fixture-revision',items:[{workspaceId:'alpha',profile:'base',path}]}),
    guardWidgets,extraParticipants:()=>worker?[DREAMING_PROFILE]:[],readArchiveCwds,
    async readSessionCwds(_path,source,target){const [a,b]=[source,target].map(x=>JSON.parse(x[WORKSPACE_FILE]));return {sessionCwds:await readArchiveCwds([...a.global.archivedSessionIds??[],...b.global.archivedSessionIds??[]])};},
    async stop(key){events.push(['stop',key]);instance(key).desired='stopped';},
    async verifyOffline(key){events.push(['prove',key]);return !(failBeforeWrite&&key==='re')&&instance(key).desired==='stopped';},
    async start(key){events.push(['start',key]);instance(key).desired='running';},
    async writeNative(_home,file,content){if(interrupt&&file.startsWith(rows.re))throw Error('fixture interrupted second root');await writeFileAtomic(file,content);}};
  return {paths,rows,s,events,before,task,path,ctl:await openWorkspaceMoves(args),reopen:()=>openWorkspaceMoves(args)};
}
const req={workspaceId:'alpha',from:'base',to:'re',expectedRevision:'fixture-revision'};

test('preview writes nothing and confirm moves native records once before restarting only the two profiles',async()=>{
  const f=await fixture(), p=await f.ctl.preview(req,'owner');assert.equal(p.canApply,true);assert.deepEqual(f.events,[]);
  assert.deepEqual(await readFile(join(f.rows.base,SCHEDULE_FILE)),f.before[1]);
  assert.throws(()=>f.ctl.prepare({planId:p.planId,confirm:true},'other'),{code:'STALE_PLAN'});
  const op=f.ctl.prepare({planId:p.planId,confirm:true},'owner');await op.run();
  assert.deepEqual(f.events,[['stop','base'],['stop','re'],['prove','base'],['prove','re'],['prove','base'],['prove','re'],['start','base'],['start','re']]);
  const source=JSON.parse(await readFile(join(f.rows.base,SCHEDULE_FILE),'utf8')), target=JSON.parse(await readFile(join(f.rows.re,SCHEDULE_FILE),'utf8'));
  assert.equal(source.tables.tasks.alpha,undefined);assert.deepEqual(target.tables.tasks.alpha,f.task);
  assert.deepEqual((await f.reopen()).committedRules(f.s),[{path:f.path,profile:'re'}]);
  const reopened=await f.reopen();assert.throws(()=>reopened.committedRules({...f.s,workspaceRules:[]}),{code:'WORKSPACE_MOVE_ROUTING_UNVERIFIED'});
  assert.equal(safeStatus(f.s.instances.untouched),'running');
  assert.throws(()=>f.ctl.prepare({planId:p.planId,confirm:true},'owner'),{code:'STALE_PLAN'});
});
const safeStatus=r=>r.desired;

test('second-root interruption keeps both profiles held and preserves original preimages across reopen',async()=>{
  const f=await fixture({interrupt:true}), p=await f.ctl.preview(req,'owner'), op=f.ctl.prepare({planId:p.planId,confirm:true},'owner');
  await assert.rejects(op.run(),{code:'WORKSPACE_MOVE_REPAIR_REQUIRED'});
  const reopened=await f.reopen(), [receipt]=reopened.repairs();assert.ok(receipt);
  for(const key of ['base','re']){assert.equal(reopened.held(key),true);assert.equal(f.s.instances[key].desired,'stopped');}
  assert.deepEqual(f.s.workspaceRules,[]);assert.ok(!f.events.some(([type])=>type==='start'));
  const slot=join(f.paths.run,'workspace-moves',receipt.id);
  assert.deepEqual(await readFile(join(slot,`0-before-${SCHEDULE_FILE}`)),f.before[1]);
  assert.deepEqual(await readFile(join(slot,`1-before-${SCHEDULE_FILE}`)),f.before[3]);
  assert.equal((await reopened.check(receipt.id)).canResolve,false,'mixed roots do not qualify');
  await assert.rejects(reopened.resolve(receipt.id),{code:'REPAIR_NOT_VERIFIED'});
  for(const [i,key] of ['base','re'].entries())for(const name of [WORKSPACE_FILE,SCHEDULE_FILE]){
    await writeFile(join(f.rows[key],name),await readFile(join(slot,`${i}-before-${name}`)));
  }
  const checked=await reopened.check(receipt.id);assert.equal(checked.canResolve,true);assert.equal(checked.outcome,'before');
  await reopened.resolve(receipt.id);assert.equal((await f.reopen()).held('base'),false);
  const terminal=JSON.parse(await readFile(join(slot,'receipt.json'),'utf8'));assert.equal(terminal.phase,'resolved');assert.equal(terminal.resolution,'before');
});


test('move leaves a previously stopped participant stopped and reports the actual stop list',async()=>{
  const f=await fixture({fromStopped:true}), preview=await f.ctl.preview(req,'owner');
  assert.deepEqual(preview.profilesToStop,['re']);
  await f.ctl.prepare({planId:preview.planId,confirm:true},'owner').run();
  assert.equal(f.s.instances.base.desired,'stopped');
  assert.deepEqual(f.events.filter(([kind])=>['stop','start'].includes(kind)),[['stop','re'],['start','re']]);
});
test('offline proof failure before mutation restores prior desired state and leaves no hold',async()=>{
  const f=await fixture({fromStopped:true,failBeforeWrite:true}), preview=await f.ctl.preview(req,'owner');
  await assert.rejects(f.ctl.prepare({planId:preview.planId,confirm:true},'owner').run(),{code:'WORKSPACE_WRITER_UNVERIFIED'});
  assert.equal(f.s.instances.base.desired,'stopped');assert.equal(f.s.instances.re.desired,'running');
  assert.deepEqual(f.ctl.repairs(),[]);assert.deepEqual(await readFile(join(f.rows.base,SCHEDULE_FILE)),f.before[1]);
});
test('loss after native and rule commits does not block routing for other profiles and resolves forward',async()=>{
  const f=await fixture({failAfterRules:true}), preview=await f.ctl.preview(req,'owner');
  await assert.rejects(f.ctl.prepare({planId:preview.planId,confirm:true},'owner').run(),{code:'WORKSPACE_MOVE_REPAIR_REQUIRED'});
  const ctl=await f.reopen(), [{id}]=ctl.repairs();assert.equal(ctl.held('untouched'),false);assert.equal(ctl.held('base'),true);
  assert.deepEqual(ctl.committedRules(f.s),f.s.workspaceRules);
  assert.equal((await ctl.check(id)).outcome,'after');await ctl.resolve(id);
  const next=await f.reopen();assert.deepEqual(next.committedRules(f.s),f.s.workspaceRules);assert.equal(next.held('re'),false);
});


test('add folder writes one stopped work root and admits its ownership after reopen',async()=>{
  const f=await fixture(), folder=join(f.paths.home,'new-folder');await mkdir(folder);
  const duplicate=await mkdir(f.path).then(()=>f.ctl.previewAdd({profile:'re',path:f.path,expectedRevision:'fixture-revision'},'owner'));
  assert.equal(duplicate.canApply,false);assert.equal(duplicate.blockers[0].code,'WORKSPACE_ALREADY_ASSIGNED');
  const preview=await f.ctl.previewAdd({profile:'re',path:folder,expectedRevision:'fixture-revision'},'owner');
  assert.equal(preview.canApply,true);assert.equal(preview.requiresStop,true);assert.deepEqual(f.events,[]);
  assert.throws(()=>f.ctl.prepareAdd({planId:preview.planId,confirm:true},'not-owner'),{code:'STALE_PLAN'});
  await f.ctl.prepareAdd({planId:preview.planId,confirm:true},'owner').run();
  assert.deepEqual(f.events.filter(([kind])=>kind!=='prove'),[['stop','re'],['stop','base'],['start','re'],['start','base']]);
  const index=JSON.parse(await readFile(join(f.rows.re,WORKSPACE_FILE)));assert.equal(index.global.workspaceIds.length,1);
  assert.equal(index.tables.workspaces[index.global.workspaceIds[0]].path,folder);
  for(const [i,key] of ['base','re'].entries())assert.deepEqual(await readFile(join(f.rows[key],SCHEDULE_FILE)),f.before[2*i+1]);
  assert.deepEqual(await readFile(join(f.rows.base,WORKSPACE_FILE)),f.before[0]);
  assert.deepEqual(await (await f.reopen()).committedRules(f.s),[{path:folder,profile:'re'}]);
});

for(const mode of ['move','add'])test(`${mode}: bare UUID and subagent carry the previous owner’s archive choices; worker reloads`,async()=>{
  const f=await fixture({worker:true}), home=f.paths.home, folder=mode==='move'?f.path:join(home,'new-folder');
  await mkdir(folder,{recursive:true});
  const source=['b9a79916-c2c3-4dde-a18c-da64cd457906','agent-subfolder'], stale=['57a1747e-9d08-4b13-823f-5757fdb808a8'], unknown='session-pre-v4';
  for(const [id,v4] of [...source,...stale,unknown].map(id=>[id,id!==unknown])){
    const dir=join(home,'sessions','fixture',id);await mkdir(dir,{recursive:true});
    await writeFile(join(dir,v4?'session.v4.jsonl':'session.v3.jsonl'),JSON.stringify({type:'header',version:v4?4:3,id,cwd:join(folder,'nested')})+'\n');
  }
  for(const [key,archives] of [['base',source],['re',[...stale,unknown]]]){
    const file=join(f.rows[key],WORKSPACE_FILE), record=JSON.parse(await readFile(file));record.global.archivedSessionIds=archives;
    await writeFile(file,JSON.stringify(record));
  }
  const add=mode==='add', preview=await (add?f.ctl.previewAdd({profile:'re',path:folder,expectedRevision:req.expectedRevision},'owner'):f.ctl.preview(req,'owner'));
  assert.equal(preview.canApply,true,JSON.stringify(preview));assert.ok(preview.profilesToStop.includes(DREAMING_PROFILE));
  await (add?f.ctl.prepareAdd:f.ctl.prepare)({planId:preview.planId,confirm:true},'owner').run();
  const target=JSON.parse(await readFile(join(f.rows.re,WORKSPACE_FILE)));
  assert.deepEqual(target.global.archivedSessionIds,[unknown,...source]);
  assert.deepEqual(f.events.filter(([,key])=>key===DREAMING_PROFILE).filter(([kind])=>kind!=='prove'),[['stop',DREAMING_PROFILE],['start',DREAMING_PROFILE]]);
});

test('a Widgets-free work profile passes, but an installed or unverified Host with no live capability refuses',async()=>{
  const absent=async()=>({widgetsInstalled:false});
  await requireWorkspaceArchiveCapability('clean',{running:false,installed:absent});
  await requireWorkspaceArchiveCapability('clean',{running:true,live:async()=>({graph:[{moduleName:'native',enabled:true}]})});
  await requireWorkspaceArchiveCapability('capable',{running:true,live:async()=>({family:{foreignSessionRoutingNoRevisionRestore:true}})});
  for(const check of [{running:false,installed:async()=>({widgetsInstalled:true})},{running:true,installed:absent,live:async()=>{throw Error('unreachable');}},{running:true,live:async()=>({graph:[{moduleName:'oh-my-bbff-widgets',enabled:true}]})}])
    await assert.rejects(requireWorkspaceArchiveCapability('research',check),e=>e.code==='WORKSPACE_WIDGETS_UPDATE_REQUIRED'&&/research.*Update Widgets/.test(e.message));
  let enabled=true;const guardWidgets=()=>requireWorkspaceArchiveCapability('research',{running:true,live:async()=>({family:{foreignSessionRoutingNoRevisionRestore:enabled}})});
  const f=await fixture({guardWidgets}), preview=await f.ctl.preview(req,'owner');assert.equal(preview.canApply,true);
  enabled=false;await assert.rejects(f.ctl.prepare({planId:preview.planId,confirm:true},'owner').run(),{code:'WORKSPACE_WIDGETS_UPDATE_REQUIRED'});
  assert.deepEqual(f.events,[]);assert.deepEqual(await readFile(join(f.rows.re,WORKSPACE_FILE)),f.before[2]);
});


test('move to a fresh Hub-created stopped profile preserves physical absence until Apply',async()=>{
  const f=await fixture({fresh:true,worker:true}), p=await f.ctl.preview(req,'owner');
  assert.equal(p.canApply,true,JSON.stringify(p.blockers));assert.deepEqual(await readdir(f.rows.re),[]);
  assert.deepEqual(f.events,[]);assert.deepEqual(p.profilesToStop,['base',DREAMING_PROFILE]);
  await f.ctl.prepare({planId:p.planId,confirm:true},'owner').run();
  assert.equal(f.s.instances.re.desired,'stopped');assert(!f.events.some(([action,key])=>key==='re'&&['start','stop'].includes(action)));
  const [id]=await readdir(join(f.paths.run,'workspace-moves')), slot=join(f.paths.run,'workspace-moves',id), receipt=JSON.parse(await readFile(join(slot,'receipt.json')));
  assert.deepEqual(receipt.before.slice(2),[null,null]);
  for(const name of [WORKSPACE_FILE,SCHEDULE_FILE])await assert.rejects(readFile(join(slot,`1-before-${name}`)),{code:'ENOENT'});
  assert.deepEqual(JSON.parse(await readFile(join(f.rows.re,SCHEDULE_FILE))).tables.tasks.alpha,f.task);
  assert.deepEqual((await f.reopen()).committedRules(f.s),[{path:f.path,profile:'re'}]);
});

test('a newly materialized target invalidates a reviewed empty-root Move before stopping anyone',async()=>{
  const f=await fixture({fresh:true}), p=await f.ctl.preview(req,'owner');assert.equal(p.canApply,true);
  await writeFile(join(f.rows.re,WORKSPACE_FILE),JSON.stringify(work(f.rows.re,{})));
  await writeFile(join(f.rows.re,SCHEDULE_FILE),JSON.stringify(sched({})));
  await assert.rejects(f.ctl.prepare({planId:p.planId,confirm:true},'owner').run(),{code:'STALE_PLAN'});
  assert.deepEqual(f.events,[]);assert.deepEqual(f.s.workspaceRules,[]);
});

test('an interrupted fresh-target Move can verify the original side with both target files absent',async()=>{
  const f=await fixture({fresh:true,interrupt:true}), p=await f.ctl.preview(req,'owner');assert.equal(p.canApply,true);
  await assert.rejects(f.ctl.prepare({planId:p.planId,confirm:true},'owner').run(),{code:'WORKSPACE_MOVE_REPAIR_REQUIRED'});
  const ctl=await f.reopen(), [{id}]=ctl.repairs();assert.equal((await ctl.check(id)).canResolve,false);
  for(const [index,name] of [WORKSPACE_FILE,SCHEDULE_FILE].entries())await writeFile(join(f.rows.base,name),f.before[index]);
  assert.deepEqual(await readdir(f.rows.re),[]);
  const check=await ctl.check(id);assert.equal(check.canResolve,true,check.reason);assert.equal(check.outcome,'before');
  await ctl.resolve(id);assert.equal((await f.reopen()).held('re'),false);
});

test('a fresh-target Move with native outputs but no rule commit must restore absence to verify before',async()=>{
  const f=await fixture({fresh:true,failBeforeRules:true}), p=await f.ctl.preview(req,'owner');assert.equal(p.canApply,true);
  await assert.rejects(f.ctl.prepare({planId:p.planId,confirm:true},'owner').run(),{code:'WORKSPACE_MOVE_REPAIR_REQUIRED'});
  const ctl=await f.reopen(), [{id}]=ctl.repairs(), slot=join(f.paths.run,'workspace-moves',id);
  assert.deepEqual(f.s.workspaceRules,[]);assert.equal(ctl.held('base'),true);assert.equal(ctl.held('re'),true);
  for(const [i,key] of ['base','re'].entries())for(const name of [WORKSPACE_FILE,SCHEDULE_FILE])
    assert.deepEqual(await readFile(join(f.rows[key],name)),await readFile(join(slot,`${i}-after-${name}`)));
  assert.equal((await ctl.check(id)).canResolve,false,'matching native outputs with old rules cannot verify after');
  for(const [i,name] of [WORKSPACE_FILE,SCHEDULE_FILE].entries())await writeFile(join(f.rows.base,name),f.before[i]);
  assert.equal((await ctl.check(id)).canResolve,false,'written target files are not the absent preimage');
  for(const name of [WORKSPACE_FILE,SCHEDULE_FILE])await unlink(join(f.rows.re,name));
  assert.deepEqual(await readdir(f.rows.re),[]);
  const check=await ctl.check(id);assert.equal(check.canResolve,true,check.reason);assert.equal(check.outcome,'before');
});

test('missing target files are not interpreted as empty when there is other native data',async()=>{
  const f=await fixture({fresh:true});await writeFile(join(f.rows.re,WORKSPACE_FILE),JSON.stringify(work(f.rows.re,{})));
  const p=await f.ctl.preview(req,'owner');assert.equal(p.canApply,false);assert.equal(p.planId,null);
  assert.equal(p.blockers[0].code,'WORKSPACE_STORAGE_MISSING');assert.match(p.blockers[0].reason,/schedule.json/);
});
