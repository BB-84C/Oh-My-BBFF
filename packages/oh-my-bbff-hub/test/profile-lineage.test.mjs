import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {choosePublicPort} from '../lib/public-ports.mjs';
import {testScratch} from './scratch.mjs';
import * as profiles from '../lib/profiles.mjs';
const bundle=(id,version='1.0.7')=>({id,version,enabled:true,spec:`${id}@${version}`});
const row=(name,bundles)=>({name,isWeb:true,bundles});
const base=row('base',[bundle('oh-my-bbff-team')]);
const re=row('re',[...base.bundles,bundle('@local/rea-mcp'),bundle('@local/bgs-modding-superpowers-dsh')]);
const aip=row('aip',[...base.bundles,bundle('@example/third-party-plugin')]);
function manager(meta,root=base){
  return profiles.profileManager({store:{snapshot:()=>({defaultWorkProfile:'base',profiles:meta}),mutate:()=>assert.fail('inspection must not write')},run:async()=>JSON.stringify({names:['base','re','aip'],profiles:[root,re,aip]}),stopped:()=>true});
}
test('legacy base comparison proposes additions and updates, never removals',async()=>{
  const root=row('base',[bundle('cost-fixture','0.3.2'),bundle('oh-my-bbff-team','1.0.8')]);
  const legacy={derivedFrom:'base',baseRevision:'a'.repeat(64),baseBundles:['oh-my-bbff-team','cost-fixture'],delta:{add:[],remove:['cost-fixture'],replace:[]}};
  const m=manager({re:legacy,aip:{derivedFrom:'base'}},root);
  for(const id of ['re','aip']){
    const v=await m.inspect(id);assert.equal(v.sync,'available');assert.equal(v.can.previewSync,true);
    const plan=await m.previewSync(id,v.revision);
    assert.equal(plan.baseline,'conservative');assert.match(plan.notice,/No .*removed/i);
    assert.deepEqual(plan.add,['cost-fixture']);assert.deepEqual(plan.remove,[]);
    assert.deepEqual(plan.replace,[{id:'oh-my-bbff-team',fromVersion:'1.0.7',toVersion:'1.0.8'}]);
  }
});

test('reordering source declarations does not create drift or an empty available update',async()=>{
  const before=row('base',[bundle('oh-my-bbff-team'),bundle('tool-fixture')]), after=row('base',before.bundles.slice().reverse());
  const derivative=row('work',[...before.bundles,bundle('personal-fixture')]);
  const metadata=profiles.recordProfileLineage(before,derivative,{trackInheritance:true});
  const m=profiles.profileManager({store:{snapshot:()=>({defaultWorkProfile:'base',profiles:{work:metadata}}),mutate:()=>assert.fail()},run:async()=>JSON.stringify({names:['base','work'],profiles:[after,derivative]}),stopped:()=>true});
  const d=await m.inspect('work');assert.equal(d.sync,'current');assert.equal(d.can.previewSync,false);
});
test('private worker edits require a stopped worker and do not inspect or mark work profiles',async()=>{
  const worker='bbff-dreaming', id='oh-my-bbff-memory';let status='READY', version='1.0.7';const calls=[];
  const m=profiles.profileManager({store:{snapshot:()=>({defaultWorkProfile:'base',profiles:{}}),mutate:()=>assert.fail('worker edit must not add work-profile metadata')},
    workerStatus:()=>({status}),stopped:name=>name===worker&&status==='STOPPED',verifyOffline:async name=>name===worker,
    run:async argv=>{
      calls.push(argv);
      if(argv.join(' ')==='profiles worker')return JSON.stringify(row(worker,[bundle(id,version)]));
      assert.deepEqual(argv,['plugin','--profile',worker,'add',id+'@1.0.8']);version='1.0.8';
    }});
  const detail=await m.inspect(worker);assert.equal(detail.role,'dreaming');assert.equal(detail.can.editBundles,false);
  const request={action:'add',spec:id+'@1.0.8',expectedRevision:detail.revision};
  await assert.rejects(m.prepareBundle(worker,request),{code:'PROFILE_MUST_STOP'});
  status='STOPPED';const edit=await m.prepareBundle(worker,request);await edit();
  assert.equal((await m.inspect(worker)).bundles[0].version,'1.0.8');
  assert.equal(calls.filter(args=>args[0]==='plugin').length,1);
});
test('view-time drift compares the recorded effective composition, not today’s template',async()=>{
  const meta={re:profiles.recordProfileLineage(base,re)};
  const changedBase=row('base',[bundle('oh-my-bbff-team','1.0.8')]);
  const inspect=async actual=>{
    const m=profiles.profileManager({store:{snapshot:()=>({defaultWorkProfile:'base',profiles:meta}),mutate:()=>assert.fail('read-only view')},
      run:async args=>{assert.deepEqual(args,['profiles','list']);return JSON.stringify({names:['base','re'],profiles:[changedBase,actual]});},stopped:()=>true});
    return (await m.inspect('re')).drift;
  };
  assert.deepEqual(await inspect(re),{state:'clean',added:[],removed:[],changed:[]});
  const edited=row('re',[re.bundles[0],bundle('@local/rea-mcp','1.0.9'),bundle('new-external')]);
  assert.deepEqual(await inspect(edited),{state:'changed',added:['new-external'],removed:['@local/bgs-modding-superpowers-dsh'],changed:['@local/rea-mcp']});
});
test('existing work profiles seed once and official DSH upgrade is not local drift',async()=>{
  const s={defaultWorkProfile:'base',profiles:{},instances:{base:{},web:{}},escapeProfile:'web'};
  const items=[bundle('@deepseek-ai/dsh-base','0.2.2'),bundle('my-bundle','1.0.0')];let writes=0;
  const m=profiles.profileManager({store:{snapshot:()=>s,mutate:async fn=>{writes++;fn(s);}},
    run:async argv=>{assert.deepEqual(argv,['profiles','list']);return JSON.stringify({names:['base','web'],profiles:[row('base',items),row('web',[])]});},stopped:()=>true});
  assert.equal((await m.inspect('base')).drift.state,'untracked');assert.equal(writes,0);
  await m.seedBaselines();assert.equal(writes,1);assert.equal(s.profiles.web,undefined);
  items[0]=bundle('@deepseek-ai/dsh-base','0.2.3');assert.equal((await m.inspect('base')).drift.state,'clean');
  items[1]=bundle('my-bundle','1.0.1');await m.seedBaselines();assert.equal(writes,1);
  assert.deepEqual((await m.inspect('base')).drift.changed,['my-bundle']);
});
test('a staged derivative has a current baseline and retains personal bundles after a real base change',async()=>{
  const meta={re:profiles.recordProfileLineage(base,re),aip:profiles.recordProfileLineage(base,aip)};
  assert.deepEqual(meta.re.delta,{add:['@local/bgs-modding-superpowers-dsh','@local/rea-mcp'],remove:[],replace:[]});
  assert.deepEqual(meta.aip.delta,{add:['@example/third-party-plugin'],remove:[],replace:[]});
  const old=manager(meta);assert.equal((await old.inspect('re')).sync,'current');
  const next=manager(meta,row('base',[bundle('oh-my-bbff-team','1.0.8')]));
  for(const id of ['re','aip']){const v=await next.inspect(id),p=await next.previewSync(id,v.revision);assert.equal(v.sync,'available');assert.deepEqual(p.remove,[]);assert.deepEqual(p.replace,[{id:'oh-my-bbff-team',fromVersion:'1.0.7',toVersion:'1.0.8'}]);}
});


test('a tracked removal only removes unchanged inherited plugins, never extras or local overrides',async()=>{
 const origin=row('base',[bundle('inherited'),bundle('changed-local'),bundle('common')]);
 const copy=row('work',[...origin.bundles,bundle('personal')]);
 const meta=profiles.recordProfileLineage(origin,copy,{trackInheritance:true});
 const current=row('work',[bundle('inherited'),bundle('changed-local','2.0.0'),bundle('common'),bundle('personal')]);
 const root=row('base',[bundle('common'),bundle('new-fixture','2.0.1')]);
 const m=profiles.profileManager({store:{snapshot:()=>({defaultWorkProfile:'base',profiles:{work:meta}}),mutate:()=>assert.fail()},run:async()=>JSON.stringify({names:['base','work'],profiles:[root,current]}),stopped:()=>true});
 const v=await m.inspect('work'), preview=await m.previewSync('work',v.revision);
 assert.equal(preview.baseline,'tracked');assert.deepEqual(preview.remove,['inherited']);assert.deepEqual(preview.add,['new-fixture']);
 assert.deepEqual(preview.details,[{action:'add',id:'new-fixture',fromVersion:null,toVersion:'2.0.1'},{action:'remove',id:'inherited',fromVersion:'1.0.7',toVersion:null}]);
});


test('labels update only owner metadata and local bundle discovery exposes opaque reusable sources',async()=>{
  const s={defaultWorkProfile:'base',escapeProfile:'web',instances:{base:{},re:{},web:{}},profiles:{re:{derivedFrom:'base'}}};
  const local={id:'local-fixture',version:'3.0.0',enabled:true,spec:'file:C:/not-a-real-fixture/local.tgz'};
  const m=profiles.profileManager({store:{snapshot:()=>s,mutate:async fn=>fn(s)},run:async argv=>{assert.deepEqual(argv,['profiles','list']);return JSON.stringify({names:['base','re','web'],profiles:[row('base',[local]),row('re',[]),row('web',[])]});},stopped:()=>true});
  const before=await m.inspect('re');assert.ok(before.can.renameLabel);const result=await m.setLabel('re',{label:'Research',expectedRevision:before.revision});
  assert.equal(result.profile.profile,'re');assert.equal(result.profile.label,'Research');assert.deepEqual(s.instances.re,{});
  await assert.rejects(m.setLabel('re',{label:'Stale',expectedRevision:before.revision}),{code:'STALE_REVISION'});
  const {items:[item]}=await m.localBundles('re');assert.equal(item.id,local.id);assert.deepEqual(item.profiles,['base']);assert.equal(item.spec,undefined);assert.equal(await m.resolveLocalBundle(item.sourceId),local.spec);
});


test('a reviewed live base sync installs exact changes without editing personal extras or stopping the profile',async()=>{
  const original=row('base',[bundle('old-inherited'),bundle('core-fixture')]);
  let actual=row('work',[...original.bundles,bundle('personal-plugin')]);
  const source=row('base',[bundle('new-plugin','2.0.1'),bundle('core-fixture','2.3.0')]);
  const s={defaultWorkProfile:'base',profiles:{work:profiles.recordProfileLineage(original,actual,{trackInheritance:true})}}, edits=[];
  const m=profiles.profileManager({store:{snapshot:()=>s,mutate:async fn=>fn(s)},run:async argv=>{
    assert.deepEqual(argv,['profiles','list']);return JSON.stringify({profiles:[source,actual],names:['base','work']});
  },stopped:()=>false,verifyOffline:()=>assert.fail('live sync does not stop'),liveGeneration:()=> 'fixture-generation',async editLive(key,{spec,remove,onSaved},generation){
    assert.equal(key,'work');assert.equal(generation,'fixture-generation');edits.push(spec??'remove:'+remove);
    if(remove)actual=row('work',actual.bundles.filter(b=>b.id!==remove));
    else{const [id,version]=spec.split('@');actual=row('work',[...actual.bundles.filter(b=>b.id!==id),bundle(id,version)]);}
    const out={application:'applied',bundle:remove??spec.split('@')[0],version:null};await onSaved(out);return out;
  }});
  const v=await m.inspect('work'), p=await m.previewSync('work',v.revision);assert.equal(p.canApply,true);
  await (await m.prepareSync('work',p.planId))();assert.deepEqual(edits,['new-plugin@2.0.1','core-fixture@2.3.0','remove:old-inherited']);
  assert.deepEqual(actual.bundles.map(x=>x.id).sort(),['core-fixture','new-plugin','personal-plugin']);
  assert.equal((await m.inspect('work')).sync,'current');
});


async function createFromBaseFixture(t,{full=false}={}){
  const area=testScratch('legacy-create-port');await mkdir(area,{recursive:true});
  const home=await mkdtemp(join(area,'profile-create-'));
  assert.equal(dirname(home),area);t.after(()=>rm(home,{recursive:true}));
  const profile='go-dream', nativeDir=join(home,profile), events=[], probed=[];
  const state={defaultWorkProfile:'base',escapeProfile:'web',profiles:{},instances:{base:{publicPort:3082}}};
  let copy=null, exclusive=false, mutations=0;
  const manager=profiles.profileManager({store:{snapshot:()=>structuredClone(state),async mutate(fn){mutations++;fn(state);}},
    stopped:()=>true,async exclusive(fn){assert.equal(exclusive,false);exclusive=true;try{return await fn();}finally{exclusive=false;}},
    async reservePort(name,source){
      assert(exclusive,'reserve the port inside the create transaction');assert.equal(name,profile);assert.deepEqual(source,{kind:'profile',profile:'base'});
      events.push('reserve');assert.equal(mutations,0);await assert.rejects(access(nativeDir),{code:'ENOENT'});
      return choosePublicPort({policy:async()=>({dynamic:[[1024,15000]],excluded:[[3081,3081]]}),excluded:[state.instances.base.publicPort],
        tryBind:async p=>{probed.push(p);return !full&&p!==3083;}});
    },
    async run(args){
      if(args[0]==='profiles'&&args[1]==='list'){const entries=[base,...(copy?[copy]:[])];return JSON.stringify({profiles:entries,names:entries.map(x=>x.name)});}
      if(args[0]==='profiles'&&args[1]==='initialize'){assert.deepEqual(args,['profiles','initialize',profile,'base']);events.push('initialize');await mkdir(nativeDir);copy=row(profile,[]);return '';}
      if(args[0]==='plugin'){assert.deepEqual(args,['plugin','--profile',profile,'add','oh-my-bbff-team@1.0.7']);events.push('install');copy.bundles=structuredClone(base.bundles);return '';}
      assert.deepEqual(args,['--profile',profile,'--dump-config']);events.push('verify');return '- id: webserver\n- id: web-runtime\n';
    },async attach(name){assert.equal(name,profile);events.push('attach');}});
  const observed=await manager.list(), create=await manager.prepareCreate({profile,fromBase:'base',expectedRevision:observed.revision});
  return {create,state,profile,nativeDir,events,probed,mutations:()=>mutations};
}

test('prepareCreate reserves the first free Hub port before initializing the base copy',async t=>{
  const f=await createFromBaseFixture(t);await f.create();
  assert.deepEqual(f.events,['reserve','initialize','install','verify','attach']);
  assert.deepEqual(f.probed,[3083,3084]);await access(f.nativeDir);
  assert.equal(f.state.instances[f.profile].publicPort,3084);assert.equal(f.state.instances[f.profile].desired,'stopped');
  assert.equal(f.state.profiles[f.profile].unverified,false);
});

test('prepareCreate does not initialize a native profile or change Hub state when every Hub port is busy',async t=>{
  const f=await createFromBaseFixture(t,{full:true}), before=structuredClone(f.state);
  await assert.rejects(f.create(),{code:'PUBLIC_PORT_BAND_FULL'});
  assert.deepEqual(f.events,['reserve']);assert.equal(f.probed.at(-1),3112);
  await assert.rejects(access(f.nativeDir),{code:'ENOENT'});assert.equal(f.mutations(),0);assert.deepEqual(f.state,before);
});
