import test from 'node:test';
import assert from 'node:assert/strict';
import {targetResolver,upgradeImpact} from '../lib/upgrade-impact.mjs';

const rev='fixture-rev', input={kind:'bundle',profile:'work',spec:'@fixture/widget@next',expectedRevision:rev};
const manifest=(name,version)=>({name,version,engines:{dsh:'>=0.2.2'},dsh:{bundle:{patch:'./cordis.patch.yml'}}});
function suite({blocked=false}={}){
  let current='1.0.1', gen='fixture-generation', seal='initial';const calls=[];
  const resolve=targetResolver({request:async (url,options)=>{
    assert.equal(url.origin,'https://registry.npmjs.org');assert.equal(options.cache,'no-store');assert.equal(options.redirect,'error');
    const [name,selector]=url.pathname.slice(1).split('/').map(decodeURIComponent);calls.push({name,selector});
    return Response.json(manifest(name,current));
  },archive:async spec=>({manifest:manifest('@fixture/widget','1.0.1'),seal,spec})});
  const p={profile:'work',role:'work',revision:rev,can:{editBundles:true}};
  const api=upgradeImpact({profile:async()=>p,profiles:async()=>({profiles:[p]}),resolve,generation:()=>gen,
    describeBundle:async(p,t,g)=>({application:g?'applied':'offline',blocked,reason:t.version}),
    describeDsh:async(_,list)=>list.profiles.map(p=>({profile:p.profile,application:'restart-required'}))});
  return {api,calls,tag:v=>{current=v;},rotate:()=>{gen='another-generation';},alterArchive:()=>{seal='changed archive';}};
}
test('preview resolves a live tag and only matching owner can consume that exact pin once',async()=>{
  const h=suite(), plan=await h.api.preview(input,'owner-one');
  assert.equal(plan.target.version,'1.0.1');assert.equal(plan.canApply,true);assert.deepEqual(plan.profiles,[{profile:'work',application:'applied',reason:'1.0.1'}]);
  h.tag('1.0.2'); const next={...input,planId:plan.planId};
  await assert.rejects(h.api.consume('work',next,'owner-two'),{code:'STALE_PLAN'});
  assert.equal(await h.api.consume('work',next,'owner-one'),'@fixture/widget@1.0.1');
  await assert.rejects(h.api.consume('work',next,'owner-one'),{code:'STALE_PLAN'});
  assert.equal((await h.api.preview(input,'owner-one')).target.version,'1.0.2');
  assert.deepEqual(h.calls,[{name:'@fixture/widget',selector:'next'},{name:'@fixture/widget',selector:'next'}]);
});
test('blocked bundle and DSH review never issue install authority',async()=>{
  const h=suite({blocked:true});
  for(const args of [input,{kind:'dsh',version:'latest'}]){const r=await h.api.preview(args,'owner-one');assert.equal(r.canApply,false);assert.equal(r.planId,null);}
  assert.deepEqual(h.calls.at(-1),{name:'@deepseek-ai/dsh',selector:'latest'});
});
test('review expires when either the launched generation or local archive changes',async()=>{
  const h=suite(), plan=await h.api.preview(input,'owner-one');h.rotate();
  await assert.rejects(h.api.consume('work',{...input,planId:plan.planId},'owner-one'),{code:'STALE_PLAN'});
  const offlineArchive={...input,spec:'file:fixture.tgz'}, second=await h.api.preview(offlineArchive,'owner-one');h.alterArchive();
  await assert.rejects(h.api.consume('work',{...offlineArchive,planId:second.planId},'owner-one'),{code:'STALE_PLAN'});
});

test('management bundle is refused even through an aliased local archive',async()=>{
  const id='oh-my-bbff-hub-admin';
  const resolve=targetResolver({request:async()=>Response.json(manifest(id,'0.1.2')),archive:async spec=>({manifest:manifest(id,'0.1.2'),seal:'fixture',spec})});
  await assert.rejects(resolve('bundle',id+'@latest'),{code:'PROTECTED_PROFILE'});
  await assert.rejects(resolve('bundle','file:fixture-unrelated-name.tgz'),{code:'PROTECTED_PROFILE'});
});
