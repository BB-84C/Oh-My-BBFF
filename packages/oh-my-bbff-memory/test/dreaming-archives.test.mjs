import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { dirname, join, resolve, basename } from 'node:path'
import { createResidentRuntime } from '../lib/resident-runtime.js'
import { dreamingPaths } from '../lib/dreaming/state.js'

const scratch = resolve(import.meta.dirname, '../../../../.dsh/artifacts/bbff-test-fixtures/dreaming-archives')
assert.equal(basename(scratch), 'dreaming-archives')
const uuid = '74ab7cbe-4996-42a7-9f09-8128b2e8ea9d'
async function fixture(t, { worker = false, hub = false, children = false, noPolicy = false } = {}) {
  await mkdir(scratch,{recursive:true});const home=await mkdtemp(join(scratch,'unit-'))
  t.after(()=>{assert.equal(dirname(home),scratch);return rm(home,{recursive:true,force:true})})
  const work=join(home,'work'), project=join(work,'RE'), other=join(work,'other'), paths=dreamingPaths({home}), profiles=['base','re'].map(name=>({name,storageRoot:join(home,'profiles',name,'storages')}))
  const policy={schemaVersion:1,defaultProfile:'base',workspaceRules:[{path:project,profile:'re'}],workProfiles:profiles}
  let nativeArchives=[];const calls=[], entries=new Map([
    [uuid,{id:uuid,cwd:project}],['owned-base',{id:'owned-base',cwd:other}],['unknown',{id:'unknown'}],['free',{id:'free',cwd:other}],
    ['child',{id:'child',cwd:other,parentSession:'parent'}],['parent',{id:'parent',cwd:other,parentSession:uuid}],
  ])
  async function put(profile, archived=[], patch={}) {
    const directory=profiles.find(p=>p.name===profile).storageRoot;await mkdir(directory,{recursive:true})
    await writeFile(join(directory,'workspace.json'),JSON.stringify({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[],archivedSessionIds:archived,...patch},tables:{workspaces:{}}}))
  }
  if(hub){await put('base');await put('re')}
  const services={workspaceRegistry:{get archivedSessionIds(){return nativeArchives}},sessionPersistence:{open(){assert.fail('Use fixture read cache')},list:async()=>[...entries.values()].map(header=>({header,revision:'fixture-1',eventCount:2}))}}
  const ctx={get:key=>services[key],on:()=>()=>{}}, sessionReads={async read(id,{from=0}={}){
    calls.push(id);const msg={complete:true,human:true,value:{text:'Synthetic '+id,seq:1,time:null},sourceDigest:'d-'+id}
    return {totalEvents:2,revision:'fixture-1',human:new Map(from<=1?[[1,msg]]:[]),invalid:new Map()}
  }}
  const load=archivePolicy=>createResidentRuntime({ctx,paths,settings:()=>({includeSubagentSessions:children,rotationEnabled:false}),resolveRoot:async id=>({resolved:true,rootSessionId:id,cwd:entries.get(id)?.cwd}),sessionReads,get:key=>services[key],warn:()=>{},worker,isArmed:()=>true,archivePolicy})
  return {home,paths,profiles,policy,calls,runtime:load(hub&&!noPolicy?policy:undefined),load,put,setArchives:value=>nativeArchives=value}
}
const listed=async f=>(await f.runtime.kernel.prepareWakeDelta()).entries.map(row=>row.sessionId)

test('standalone filters a manual archive before log read and unarchive resumes the old checkpoint',async t=>{
  const f=await fixture(t);const k=f.runtime.kernel
  const checkpoint={at:100,sessions:{'owned-base':{cursor:1,revision:'fixture-1',complete:false}}}
  k.write({...k.readState().state,checkpoint});f.setArchives(['owned-base'])
  assert.deepEqual(await listed(f),[uuid,'unknown','free'])
  assert.ok(!f.calls.includes('owned-base'));assert.deepEqual(k.cachedDelta().nextCheckpoint.sessions['owned-base'],checkpoint.sessions['owned-base'])
  f.setArchives([]);f.calls.length=0
  const delta=await k.prepareWakeDelta();const returned=delta.entries.find(row=>row.sessionId==='owned-base')
  assert.ok(returned&&f.calls.includes('owned-base'));assert.equal(returned.fromIndex,1)
})

for(const worker of [false,true])test(`${worker?'private worker':'Hub inline'} uses owner archives, including exact bare UUID headers and descendants`,async t=>{
  const f=await fixture(t,{hub:true,worker,children:true})
  f.setArchives(['free']) // unrelated process-local archive does not replace the trusted Hub view
  await f.put('base',[uuid,'owned-base','unknown']);await f.put('re',['free'])
  assert.deepEqual(await listed(f),[uuid,'free','child','parent'],'a foreign archive is not an opt-out, unknown owner conservatively is')
  assert.ok(!f.calls.includes('owned-base')&&!f.calls.includes('unknown'))
  await f.put('re',[uuid,'free']);f.calls.length=0
  assert.deepEqual(await listed(f),['free']);assert.deepEqual(f.calls,['free'],'archive of root excludes its nested descendants before any log read')
})

test('Hub reader fails closed on missing, malformed, unready, or pending native archive stores',async t=>{
  const f=await fixture(t,{hub:true,worker:true}), k=f.runtime.kernel
  await listed(f);const preserved=await readFile(f.paths.deltaPath);f.calls.length=0
  const bad=join(f.profiles[1].storageRoot,'workspace.json');await rm(bad)
  const blocked=()=>assert.rejects(k.prepareWakeDelta(),{code:'archive-policy-unavailable',profile:'re'})
  await blocked();await writeFile(bad,'{bad json');await blocked();await f.put('re',[],{initialized:false});await blocked();await f.put('re',[],{pendingMutation:{operation:'delete'}});await blocked()
  assert.deepEqual(f.calls,[]);assert.deepEqual(await readFile(f.paths.deltaPath),preserved)
  const n=await fixture(t,{worker:true});await assert.rejects(n.runtime.kernel.prepareWakeDelta(),{code:'archive-policy-unavailable'});assert.deepEqual(n.calls,[])
})

for(const manual of [false,true])test(`cold owning-profile handoff ${manual?'carries manual archive':'does not carry the old foreign archive'}`,async t=>{
  const f=await fixture(t,{hub:true,worker:true}), before=f.runtime
  await f.put('base',[uuid]);await f.put('re',manual?[uuid]:[])
  assert.equal((await listed(f)).includes(uuid),!manual)
  // The Hub's verified offline move installs the new owner's exact archive slice, not a union.
  await f.put('base',manual?[uuid]:[]);await f.put('re')
  await before.dispose();f.calls.length=0
  const next=f.load({...f.policy,workspaceRules:[]})
  const delta=await next.kernel.prepareWakeDelta()
  assert.equal(delta.entries.some(row=>row.sessionId===uuid),!manual);assert.equal(f.calls.includes(uuid),!manual)
})

test('a bound Hub review pages and commits through an unrelated foreign archive',async t=>{
  const f=await fixture(t,{hub:true,worker:true,children:true}),k=f.runtime.kernel, delta=await k.prepareWakeDelta()
  k.recordWake({kind:'native-schedule',runId:'fixture',deltaId:delta.deltaId})
  // Widgets hides a newly created peer session and another review entry (also foreign here).
  await f.put('base',['new-foreign',uuid]);f.calls.length=0
  assert.equal((await k.delta()).deltaId,delta.deltaId)
  const page=await k.page({sessionId:uuid,cursor:0})
  assert.ok(page.parts.length>0&&f.calls.includes(uuid));assert.equal((await k.commit({note:'Review remains safe'})).runId,'fixture')
})

test('owner archive revokes the bound review, including ancestor lineage, and discards only its stage',async t=>{
  const f=await fixture(t,{hub:true,worker:true,children:true}),k=f.runtime.kernel
  // The root is already fully reviewed, so the delta only includes child inputs.
  k.write({...k.readState().state,checkpoint:{at:100,sessions:{[uuid]:{cursor:2,revision:'fixture-1',complete:true}}}})
  const delta=await k.prepareWakeDelta()
  assert.ok(!delta.entries.some(row=>row.sessionId===uuid)&&delta.entries.some(row=>row.sessionId==='child'))
  const held=f.runtime.lease.acquire();assert.ok(held.acquired)
  try{
    k.recordWake({kind:'native-schedule',runId:'other-parked',deltaId:null})
    k.stage({file:'other.md',content:'# Independent stage',reason:'Fixture',evidence:'Fixture evidence'})
    k.recordWake({kind:'native-schedule',runId:'fixture',deltaId:delta.deltaId})
    k.stage({file:'staged.md',content:'# Purge this stage',reason:'Fixture',evidence:'Fixture evidence'})
    await f.put('re',[uuid]);f.calls.length=0
    await assert.rejects(k.page({sessionId:'child',cursor:1}),{code:'archive-policy-changed'});assert.deepEqual(f.calls,[])
    assert.deepEqual(k.statusSync().stagedRuns.map(x=>x.runId),['other-parked'])
    assert.throws(()=>k.stage({file:'staged.md',content:'# Must not revive a revoked stage',reason:'Fixture',evidence:'Fixture evidence'}),{code:'archive-policy-changed'})
    await f.put('re',[])
    await assert.rejects(k.commit({note:'Old review must not resurrect'}),{code:'archive-policy-changed'})
  }finally{f.runtime.lease.release()}
})

test('trusted mayBeAbsent permits only ENOENT, never malformed archive data',async t=>{
  const f=await fixture(t,{hub:true,worker:true}), root=f.profiles[1].storageRoot, path=join(root,'workspace.json')
  await rm(path);const next=f.load({...f.policy,workProfiles:f.profiles.map(row=>row.name==='re'?{...row,mayBeAbsent:true}:row)})
  assert.ok((await next.kernel.prepareWakeDelta()).entries.some(row=>row.sessionId===uuid))
  await f.put('re',[uuid]);assert.ok(!(await next.kernel.prepareWakeDelta()).entries.some(row=>row.sessionId===uuid))
  await rm(path);await assert.rejects(next.kernel.prepareWakeDelta(),{code:'archive-policy-unavailable',profile:'re'})
  await writeFile(path,'{bad json')
  await assert.rejects(next.kernel.prepareWakeDelta(),{code:'archive-policy-unavailable',profile:'re'})
})
