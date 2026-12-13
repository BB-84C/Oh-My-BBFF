import test from 'node:test';
import assert from 'node:assert/strict';
import {profileManager} from '../lib/profiles.mjs';
import {installLiveBundle,nativePluginManager,verifyLiveBundle} from '../lib/live-plugin-manager.mjs';

function fixture(application='applied'){
  const s={defaultWorkProfile:'base',profiles:{},instances:{base:{}}};let version='1.0.0',generation='child-1',mutations=0;
  const m=profileManager({store:{snapshot:()=>s,mutate:async f=>f(s)},stopped:()=>false,verifyOffline:()=>assert.fail('not offline'),
    run:async ([_,command])=>{assert.equal(command,'list','never use external plugin CLI');return JSON.stringify({names:['base'],profiles:[{name:'base',isWeb:true,bundles:[{id:'fixture-bundle',version,enabled:true,spec:`fixture-bundle@${version}`}]}]});},
    liveGeneration:()=>generation,editLive:async (profile,input,g)=>{assert.equal(profile,'base');assert.equal(g,generation);mutations++;version='1.0.1';return {application,bundle:'fixture-bundle',version};}});
  return {m,s,mutations:()=>mutations,rotate:()=>{generation='child-2';}};
}
test('running profile uses native bundle path and verifies installed readback before reporting applied',async()=>{
  const x=fixture(), before=await x.m.inspect('base');assert.equal(before.can.editBundles,true);assert.equal(before.can.removeBundles,false);
  const f=await x.m.prepareBundle('base',{action:'add',spec:'fixture-bundle@1.0.1',expectedRevision:before.revision});
  const result=await f();assert.equal(result.application,'applied');assert.equal(x.mutations(),1);assert.equal(x.s.profiles.base.unverified,false);
  assert.equal((await x.m.inspect('base')).bundles[0].version,'1.0.1');
});
test('a new generation refuses an accepted but not yet issued live request',async()=>{
  const x=fixture(), before=await x.m.inspect('base'), exec=await x.m.prepareBundle('base',{action:'add',spec:'fixture-bundle@1.0.1',expectedRevision:before.revision});
  x.rotate();await assert.rejects(exec,{code:'NATIVE_PROFILE_CHANGED'});assert.equal(x.mutations(),0);
});
test('a native restart result retains the current process and returns the new revision',async()=>{
  const x=fixture('restart-required'), before=await x.m.inspect('base');
  const result=await (await x.m.prepareBundle('base',{action:'add',spec:'fixture-bundle@1.0.1',expectedRevision:before.revision}))();
  assert.equal(result.application,'restart-required');assert.equal(result.generation,'child-1');assert.equal(result.revision,(await x.m.inspect('base')).revision);
  assert.deepEqual(x.s.profiles.base.pendingRestart,{bundle:'fixture-bundle',version:'1.0.1',generation:'child-1'});
  assert.deepEqual((await x.m.inspect('base')).pendingRestart,x.s.profiles.base.pendingRestart);
  x.rotate();assert.equal((await x.m.inspect('base')).pendingRestart,null);
});

const old={name:'fixture-bundle',version:'1.0.0',installed:true,enabled:true,rows:[{entryId:'fixture-bundle'}]};
const target={...old,version:'1.0.1'};
const readArchive=async()=>target;
test('native applied does not hide failure in Memory overlay or client fibers',async()=>{
  const name='oh-my-bbff-memory', memory={name,version:'1.0.11',installed:true,enabled:true,rows:[{entryId:name}]};
  const rows=[{entryId:name,moduleName:name+'/legacy',enabled:false,fiberPhase:null},
    {entryId:'bbff-memory-interactive',moduleName:name+'/interactive',enabled:true,fiberPhase:'active'},
    {entryId:'bbff-memory-interactive-persistence',moduleName:name+'/profile-persistence',enabled:true,fiberPhase:'active'},
    {entryId:'bbff-memory-ui',moduleName:name,enabled:true,fiberPhase:'failed',diagnostic:'Fixture duplicate route'}];
  const calls=[];
  await assert.rejects(installLiveBundle({async call(method){calls.push(method);
    if(method==='installBundle')return {changed:true,application:'applied'};
    if(method==='listBundles')return calls.includes('installBundle')?[memory]:[{...memory,version:'1.0.10'}];
    return rows;
  }},'file:fixture.tgz',{readArchive:async()=>memory,memoryRole:'work',settleMs:0}),e=>e.code==='NATIVE_PLUGIN_FIBER_FAILED'&&/bbff-memory-ui.*Fixture duplicate route/.test(e.message));
  assert.equal(calls.filter(m=>m==='installBundle').length,1);
});
test('generated Memory row ids must settle even if no package row or specifier reports them',async()=>{
  const name='oh-my-bbff-memory',memory={name,version:'1.0.11',enabled:true,rows:[]};let attempts=0;
  await verifyLiveBundle({async call(method){assert.equal(method,'listPlugins');attempts++;
    return [{entryId:'bbff-memory-interactive',moduleName:'fixture-runtime-alias',enabled:true,fiberPhase:attempts===1?'loading':'active'},
      {entryId:'bbff-memory-interactive-persistence',enabled:true,fiberPhase:'active'}];
  }},memory,{installed:memory,memoryRole:'base',settleMs:400});
  assert.equal(attempts,2);
});
const file='file:fixture.tgz';
test('an in-place archive replacement cannot report live activation from unchanged active rows',async()=>{
  let ran=false;const saved=[];
  const result=await installLiveBundle({async call(method,args){
    if(method==='listBundles')return [ran?target:old];
    if(method==='installBundle'){assert.equal(args.spec,file);ran=true;return {changed:true,application:'applied'};}
    if(method==='listPlugins')return [{entryId:target.name,enabled:true,fiberPhase:'active'}];
    assert.fail(method);
  }},file,{readArchive,onSaved:row=>saved.push({...row})});
  assert.deepEqual(result,{application:'restart-required',bundle:target.name,version:target.version});assert.deepEqual(saved,[result]);
});
test('a new archive and native registry replacement retain live activation',async()=>{
  for(const [before,input,expectedMethod] of [[[],file,'installBundle'],[[{...old,update:'registry'}],`${target.name}@${target.version}`,'updateBundle']]){
    const result={changed:true,application:'applied'};let ran=false;
    const answer=await installLiveBundle({async call(method){
      if(method==='listBundles')return ran?[target]:before;
      if(method==='listPlugins')return [{entryId:target.name,enabled:true,fiberPhase:'active'}];
      assert.equal(method,expectedMethod);ran=true;return method==='updateBundle'?{result}:result;
    }},input,{readArchive});
    assert.equal(answer.application,'applied');
  }
});
test('lost native reply recovers only by request id; it never resends the write',async()=>{
  const seen=[];let id;
  const result=await installLiveBundle({async call(method,args){
    seen.push(method);
    if(method==='listBundles')return [id?target:old];
    if(method==='installBundle'){id=args.options.requestId;throw Error('lost response');}
    if(method==='waitForInstall'){assert.equal(args.requestId,id);return {changed:true,application:'applied'};}
    if(method==='listPlugins')return [{entryId:target.name,enabled:true,fiberPhase:'active'}];
    assert.fail(method);
  }},file,{readArchive});
  assert.equal(result.application,'restart-required');assert.deepEqual(seen,['listBundles','installBundle','waitForInstall','listBundles','listPlugins']);
});
test('a native failed result with disk changes cannot authorize a restart',async()=>{
  let writes=0;
  await assert.rejects(installLiveBundle({async call(method){
    if(method==='listBundles')return [old];
    assert.equal(method,'installBundle');writes++;return {changed:true,application:'failed',error:{code:'operation-error'}};
  }},file,{readArchive}),{code:'NATIVE_PLUGIN_SAVED_NOT_APPLIED'});assert.equal(writes,1);
});
test('no mutation for same version or an unverified BBFF bundle in a shared home',async()=>{
  const readOnly={async call(method){assert.equal(method,'listBundles');return [old];}};
  assert.equal((await installLiveBundle(readOnly,file,{readArchive:async()=>old})).application,'unchanged');
  await assert.rejects(installLiveBundle(readOnly,file,{sharedHome:true,readArchive:async()=>({...target,name:'oh-my-bbff-memory'})}),{code:'NATIVE_BBFF_ARCHIVE_REQUIRED'});
});
test('fixed loopback transport refuses an uncorrelated reply and will not dispatch to a stale generation',async()=>{
  let live=true,calls=0;
  const rpc=nativePluginManager({port:43310,cookie:'dsh-auth-fixture=v1.payload.signature',current:()=>live,request:async (url,o)=>{
    calls++;assert.equal(url,'http://127.0.0.1:43310/api/pluginManager/listBundles');assert.equal(o.redirect,'error');
    return Response.json({type:'server-response',rpcId:'another-call',result:{ok:true,value:[]}});
  }});
  await assert.rejects(rpc.call('listBundles'),{code:'NATIVE_PLUGIN_UNAVAILABLE'});
  live=false;await assert.rejects(rpc.call('installBundle'),{code:'NATIVE_PROFILE_CHANGED'});assert.equal(calls,1);
});
