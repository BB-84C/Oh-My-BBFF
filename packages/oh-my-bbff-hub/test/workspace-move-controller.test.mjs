import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {newInstance} from '../lib/state.mjs';
import {WORKSPACE_FILE,SCHEDULE_FILE} from '../lib/storage-domains.mjs';
import {writeFileAtomic} from '../lib/atomic.mjs';
import {openWorkspaceMoves} from '../lib/workspace-move-controller.mjs';
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p4-phase2/workspace-move/',import.meta.url));
const work=(root,items)=>({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:Object.keys(items)},tables:{workspaces:items}});
const sched=tasks=>({unit:{name:'schedule',version:2},global:null,tables:{tasks}});

async function fixture({interrupt=false}={}){
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'move-'))), paths=hubPaths(home);
  const rows={base:join(home,'profiles','base','storages'),re:join(home,'profiles','re','storages')};
  for(const dir of [paths.run,...Object.values(rows)])await mkdir(dir,{recursive:true});
  const path=join(home,'workspace-alpha'), item={path,sessionIds:['session-alpha']};
  const task={record:{id:'alpha',scheduledAt:'2039-12-01T12:00:00.000Z'},status:'active',target:{kind:'session',sessionId:'session-alpha'},lastDelivery:{messageId:'prior-receipt'}};
  const pair=[{[WORKSPACE_FILE]:work(rows.base,{alpha:item}),[SCHEDULE_FILE]:sched({alpha:task})},{[WORKSPACE_FILE]:work(rows.re,{}),[SCHEDULE_FILE]:sched({})}];
  for(const [i,key] of ['base','re'].entries())for(const [name,record] of Object.entries(pair[i]))await writeFile(join(rows[key],name),JSON.stringify(record));
  const s={homeId:'fixture-home',revision:40,topology:{phase:'partitioned',activationId:'fixture-activation'},escapeProfile:'web',defaultWorkProfile:'base',workspaceRules:[],instances:{base:newInstance(),re:newInstance(),untouched:newInstance()}};
  const events=[], before=[...await Promise.all(Object.values(rows).flatMap(r=>[readFile(join(r,WORKSPACE_FILE)),readFile(join(r,SCHEDULE_FILE))]))];
  for(const key of Object.keys(s.instances))s.instances[key].desired='running';
  const args={paths,store:{snapshot:()=>structuredClone(s),async mutate(f){f(s);s.revision++;}},binding:key=>rows[key]?{role:'interactive',storageRoot:rows[key]}:null,
    catalog:async()=>({revision:'fixture-revision',items:[{workspaceId:'alpha',profile:'base',path}]}),
    async stop(key){events.push(['stop',key]);s.instances[key].desired='stopped';},
    async verifyOffline(key){events.push(['prove',key]);return s.instances[key].desired==='stopped';},
    async start(key){events.push(['start',key]);s.instances[key].desired='running';},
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
});
