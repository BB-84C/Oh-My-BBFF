import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hubPaths} from '../lib/hub-paths.js';
import {newInstance} from '../lib/state.mjs';
const area=testScratch('profile-escrow');
async function fixture({fail=false}={}){
  const {openProfileEscrow}=await import('../lib/profile-escrow.mjs');
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'escrow-'))), paths=hubPaths(home), profile='unused', dir=join(home,'profiles',profile);
  await mkdir(dir,{recursive:true});await mkdir(paths.run,{recursive:true});
  await writeFile(join(dir,'package.json'),'{}\n');await writeFile(join(dir,'owner.txt'),'retain exact bytes\r\n');
  const data={homeId:'fixture-home',profile:'web',escapeProfile:'web',defaultWorkProfile:'base',instances:{unused:newInstance()},profiles:{unused:{createdByHub:true}},workspaceRules:[]};
  const events=[];let template=null, pinned=false,busy=false,offline=true,revision='profile-revision';
  const args={paths,store:{snapshot:()=>structuredClone(data),async mutate(fn){if(fail)throw Error('interrupted after rename');fn(data);}},
    inspect:async()=>({revision}), template:async()=>template, pinned:()=>pinned, busy:()=>busy, verifyOffline:async()=>offline,
    detach:async key=>events.push(['detach',key]),attach:async key=>events.push(['attach',key])};
  const esc=await openProfileEscrow(args);
  return {esc,open:()=>openProfileEscrow(args),paths,profile,dir,data,events,
    setTemplate:v=>{template=v;},setPinned:v=>{pinned=v;},setBusy:v=>{busy=v;},setOffline:v=>{offline=v;},setRevision:v=>{revision=v;}};
}
const input=profile=>({profile,expectedRevision:'profile-revision'});
const owner='fixture-owner';

test('escrow preview names dependencies and does not change disk or state',async()=>{
  const x=await fixture(), p=x.profile;
  x.setTemplate(p);x.setPinned(true);x.data.workspaceRules.push({profile:p,path:x.dir});x.data.instances[p].desired='running';x.setBusy(true);
  const plan=await x.esc.preview(input(p),owner);
  assert.equal(plan.canApply,false);
  assert.deepEqual(plan.blockers.map(x=>x.code).sort(),['PROFILE_MAPPED','PROFILE_PENDING','PROFILE_PINNED','PROFILE_RUNNING','PROFILE_TEMPLATE']);
  assert.deepEqual(await x.esc.list(),{entries:[]});assert.equal(await readFile(join(x.dir,'owner.txt'),'utf8'),'retain exact bytes\r\n');
});
test('confirmed delete renames, detaches, and restores an eligible profile stopped',async()=>{
  const x=await fixture(), p=x.profile;
  const plan=await x.esc.preview(input(p),owner);assert.equal(plan.canApply,true);
  await assert.rejects(x.esc.remove(p,{planId:plan.planId,confirm:true},'other'),{code:'STALE_PLAN'});
  const archived=await x.esc.remove(p,{planId:plan.planId,confirm:true},owner);
  assert.equal(x.data.instances[p],undefined);await assert.rejects(access(x.dir),{code:'ENOENT'});
  assert.equal((await x.esc.list()).entries[0].id,archived.id);
  assert.equal(await readFile(join(x.paths.run,'profile-escrow',archived.id,'profile','owner.txt'),'utf8'),'retain exact bytes\r\n');
  await x.esc.restore({id:archived.id,confirm:true});
  assert.equal(await readFile(join(x.dir,'owner.txt'),'utf8'),'retain exact bytes\r\n');
  assert.equal(x.data.instances[p].desired,'stopped');assert.equal(x.data.instances[p].autoStart,false);
  assert.deepEqual(x.events,[['detach',p],['attach',p]]);assert.deepEqual(await x.esc.list(),{entries:[]});
});
test('writer ambiguity and stale revisions refuse before rename',async()=>{
  const x=await fixture(), plan=await x.esc.preview(input(x.profile),owner);
  x.setOffline(false);await assert.rejects(x.esc.remove(x.profile,{planId:plan.planId,confirm:true},owner),{code:'PROFILE_WRITER_UNVERIFIED'});
  const stale=await x.esc.preview(input(x.profile),owner);x.setRevision('different');
  await assert.rejects(x.esc.remove(x.profile,{planId:stale.planId,confirm:true},owner),{code:'STALE_REVISION'});await access(x.dir);
});
test('an interruption after rename holds the profile and preserves the exact escrow bytes across Hub reopen',async()=>{
  const x=await fixture({fail:true}), plan=await x.esc.preview(input(x.profile),owner);
  await assert.rejects(x.esc.remove(x.profile,{planId:plan.planId,confirm:true},owner),{code:'PROFILE_ESCROW_REPAIR_REQUIRED'});
  const next=await x.open(), {entries:[receipt]}=await next.list();assert.equal(receipt.state,'repair-needed');
  assert.equal(next.holds(x.profile),true);await assert.rejects(access(x.dir),{code:'ENOENT'});
  const slot=join(x.paths.run,'profile-escrow',receipt.id);
  assert.equal(await readFile(join(slot,'profile','owner.txt'),'utf8'),'retain exact bytes\r\n');
  assert.equal((await next.check(receipt.id)).canResolve,false,'registry and birth disagree');
  await assert.rejects(next.resolve(receipt.id),{code:'REPAIR_NOT_VERIFIED'});
  delete x.data.instances[x.profile];delete x.data.profiles[x.profile];
  const ready=await next.check(receipt.id);assert.equal(ready.canResolve,true);assert.equal(ready.outcome,'archived');
  await next.resolve(receipt.id);const reopened=await x.open();assert.equal(reopened.holds(x.profile),false);
  assert.equal((await reopened.list()).entries[0].canRestore,true);
  const terminal=JSON.parse(await readFile(join(slot,'receipt.json'),'utf8'));assert.equal(terminal.state,'resolved');assert.equal(terminal.resolution,'archived');
});


test('partial native profile can be escrowed and restored without inventing a managed instance',async()=>{
  const x=await fixture(), p=x.profile;delete x.data.instances[p];x.data.profiles[p]={unverified:true};
  const plan=await x.esc.preview(input(p),owner);assert.equal(plan.canApply,true);
  const archived=await x.esc.remove(p,{planId:plan.planId,confirm:true},owner);
  assert.equal(x.data.profiles[p],undefined);await assert.rejects(access(x.dir),{code:'ENOENT'});
  await x.esc.restore({id:archived.id,confirm:true});assert.deepEqual(x.data.profiles[p],{unverified:true});
  assert.equal(x.data.instances[p],undefined);assert.deepEqual(x.events,[['detach',p]]);
  assert.equal(await readFile(join(x.dir,'owner.txt'),'utf8'),'retain exact bytes\r\n');
});
