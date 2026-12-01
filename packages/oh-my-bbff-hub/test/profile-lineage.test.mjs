import test from 'node:test';
import assert from 'node:assert/strict';
import * as profiles from '../lib/profiles.mjs';
const bundle=(id,version='1.0.7')=>({id,version,enabled:true,spec:`${id}@${version}`});
const row=(name,bundles)=>({name,isWeb:true,bundles});
const base=row('base',[bundle('oh-my-bbff-team')]);
const re=row('re',[...base.bundles,bundle('@local/rea-mcp'),bundle('@local/bgs-modding-superpowers-dsh')]);
const aip=row('aip',[...base.bundles,bundle('@gaugeforge/dsh-aip-plugin')]);
function manager(meta,root=base){
  return profiles.profileManager({store:{snapshot:()=>({defaultWorkProfile:'base',profiles:meta}),mutate:()=>assert.fail('inspection must not write')},run:async()=>JSON.stringify({names:['base','re','aip'],profiles:[root,re,aip]}),stopped:()=>true});
}
test('an untracked production-shaped derivative cannot preview removing its extra bundles',async()=>{
  const m=manager({re:{derivedFrom:'base'},aip:{derivedFrom:'base',baseRevision:'a'.repeat(64)}});
  for(const id of ['re','aip']){
    const v=await m.inspect(id);assert.equal(v.sync,'untracked');assert.equal(v.can.previewSync,false);
    await assert.rejects(m.previewSync(id,v.revision),{code:'BASELINE_UNAVAILABLE'});
  }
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
  assert.deepEqual(meta.re.delta,{add:['@local/rea-mcp','@local/bgs-modding-superpowers-dsh'],remove:[],replace:[]});
  assert.deepEqual(meta.aip.delta,{add:['@gaugeforge/dsh-aip-plugin'],remove:[],replace:[]});
  const old=manager(meta);assert.equal((await old.inspect('re')).sync,'current');
  const next=manager(meta,row('base',[bundle('oh-my-bbff-team','1.0.8')]));
  for(const id of ['re','aip']){const v=await next.inspect(id),p=await next.previewSync(id,v.revision);assert.equal(v.sync,'available');assert.deepEqual(p.remove,[]);assert.deepEqual(p.replace,[{id:'oh-my-bbff-team',fromVersion:'1.0.7',toVersion:'1.0.8'}]);}
});
