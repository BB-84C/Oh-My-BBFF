import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import test from 'node:test';
import {createCutover,cutoverJournal,consumeRepairRequest,executeCutover,ownedDescendants,validateCutoverInput} from '../lib/cutover.mjs';
import {fingerprint} from '../lib/migrate-storages.mjs';

test('only verified terminal Undo offers ordinary Switch again',async()=>{
  for(const intact of [false,true]){
    const home=await makeHome(), exact={direction:'rollback',custody:'fixture'}, plan={direction:'rollback',exact:true,id:fingerprint(exact)};
    await cutoverJournal(home).save({phase:'rolled-back',direction:'rollback',accepted:'yes',mutated:true,plan,exact,operation:{id:'undo-op',state:'succeeded'},progress:[]});
    let archived=false, stopCalls=0, recycled=0, foreign=!intact;
    const c=await createCutover({home,config:{},topology:()=> 'legacy',inspect:async()=>({stamp:'restored',prior:{},blockers:foreign?[{pid:27,label:'DSH started in a terminal'}]:[],stop:[]}),draft:async()=>({}),
      terminalUndo:async()=>{if(!intact)throw Error('Undo receipt mismatch.');},quiesce:async()=>{stopCalls++;},recycle:async()=>{recycled++;},
      exact:async(_direction,record)=>{assert.equal(record.previous.plan.id,plan.id);archived=true;return {binding:{round:2},public:{}};}});
    const view=await eventually(async()=>{const [,v]=await api(c);return !v.checking&&v;});
    assert.equal(view.can.preview,intact);
    if(!intact){
      assert.equal(view.phase,'held');assert.equal(view.repair.canStart,false);assert.match(view.repair.error,/Stop DSH started in a terminal \(PID 27\), then try again/);
      assert.equal((await api(c,'preview',{direction:'apply'}))[0],409);assert.equal(archived,false);
      const [accepted,blocked]=await api(c,'repair/start',{confirm:true});assert.equal(accepted,202);
      const refusal=await eventually(async()=>{const [,v]=await api(c);return v.operation?.id===blocked.operationId&&v.operation.state==='failed'&&v.operation;});
      assert.equal(refusal.error.code,'DSH_ALREADY_RUNNING');assert.equal(stopCalls,0);
      foreign=false;assert.equal((await api(c,'repair/start',{confirm:true}))[0],202);
      await eventually(()=>recycled===1);assert.equal(stopCalls,1);assert.equal((await cutoverJournal(home).read()).phase,'held');
      assert.equal(await consumeRepairRequest(home),true);assert.equal(await consumeRepairRequest(home),false);continue;
    }
    const [status,draft]=await api(c,'preview',{direction:'apply'});assert.equal(status,200);assert.equal(draft.can.prepare,true);
    assert.equal((await api(c,'prepare',{direction:'apply',planId:draft.plan.id,confirm:true}))[0],202);
    const prepared=await eventually(async()=>{const [,v]=await api(c);return v.can.apply&&v;});assert.equal(archived,true);
    assert.equal((await api(c,'apply',{planId:prepared.plan.id,confirm:true}))[0],202);
    assert.equal((await executeCutover({home,apply:async(_r,_step,mark)=>mark()})).phase,'applied');
  }
});

const scratch=resolve(import.meta.dirname,'../../../../.dsh/artifacts/next-gen-hub/multi-profile/rehearsal/unit');
const makeHome=async()=>{await mkdir(scratch,{recursive:true});const home=await mkdtemp(join(scratch,'cutover-'));await mkdir(join(home,'hub'));return home;};
const callApi=(c,op='',input,session='owner')=>c.call({method:op?'POST':'GET',path:'/api/v1/cutover'+(op?'/'+op:''),session,body:async()=>input});
const api=async(c,op='',input,session='owner')=>{
  const response=await callApi(c,op,input,session);
  if(op!=='preview'||response[0]!==202)return response;
  const v=await eventually(async()=>{const [,view]=await callApi(c);return view.operation?.id===response[1].operationId&&view.operation.state!=='pending'&&view;});
  return v.operation.state==='succeeded'?[200,v]:[409,v.operation.error];
};
const eventually=async fn=>{for(let i=0;i<100;i++){const hit=await fn();if(hit)return hit;await wait(10);}throw Error('Timed out');};

test('slow Undo draft queues immediately and polling returns that operation fingerprint',async()=>{
  const home=await makeHome(), planner=Promise.withResolvers(), entered=Promise.withResolvers();
  const c=await createCutover({home,config:{},topology:()=> 'partitioned',inspect:async()=>({stamp:'fixture',prior:{},blockers:[],stop:[]}),draft:async()=>{entered.resolve();return planner.promise;}});
  const call=callApi(c,'preview',{direction:'rollback'});
  try{
    const queued=await Promise.race([call,wait(300).then(()=>null)]);
    assert.equal(queued?.[0],202,'Undo preview must respond without waiting for native work');
    await entered.promise;
    const [,pending]=await api(c);
    assert.equal(pending.checking,true);assert.equal(pending.operation.id,queued[1].operationId);assert.equal(pending.operation.state,'pending');
    assert.equal((await api(c,'preview',{direction:'rollback'}))[0],409);
    planner.resolve({example:'reviewed'});
    const ready=await eventually(async()=>{const [,v]=await api(c);return v.operation?.state==='succeeded'&&v;});
    assert.equal(ready.operation.id,queued[1].operationId);assert.equal(ready.phase,'preview');
    assert.equal(ready.plan.id,fingerprint({example:'reviewed',direction:'rollback',exact:false,stop:[]}));
  }finally{planner.resolve({example:'reviewed'});await call;}
});

test('blocker prevents all stops; exact confirmed digest survives fresh service and enters only approved journal phase',async()=>{
  const home=await makeHome(), pid=31;
  const blockers=[{profile:'stock',pid:42,label:'Stock Web'}];
  let stopped=false, restarted=0, native=0, epoch=0, resumes=0, recycleApproval;
  const deps={home,config:{},topology:()=> 'legacy',inspect:async()=>({stamp:String(stopped),prior:{state:'original'},blockers,stop:stopped?[]:[{profile:'web',pid}]}),draft:async()=>({policy:'plan'}),
    exact:async()=>({binding:{value:epoch},public:{policy:'exact'}}),async quiesce(){stopped=true;},async recycle(approved){recycleApproval=approved;restarted++;},async resume(){stopped=false;resumes++;}};
  let c=await createCutover(deps);
  let [,view]=await api(c,'preview',{direction:'apply'});
  assert.deepEqual(view.blockers,[{profile:'stock',pid:42,label:'Stock Web',manual:true}]);assert.equal(view.can.prepare,false);
  assert.equal((await api(c,'prepare',{direction:'apply',planId:view.plan.id,confirm:true}))[0],409);assert.equal(stopped,false);
  blockers.length=0;
  assert.equal((await api(c,'prepare',{direction:'apply',planId:view.plan.id,confirm:true},'other'))[0],409);
  const [queued]=await api(c,'prepare',{direction:'apply',planId:view.plan.id,confirm:true});assert.equal(queued,202);
  view=await eventually(async()=>{const [,now]=await api(c);return now.can.apply&&now;});
  assert.equal(c.frozen(),true);assert.equal(view.plan.exact,true);assert.deepEqual(view.plan.stop,[{profile:'web',pid,state:'stopped'}]);
  assert.equal((await api(c,'apply',{planId:view.plan.id,confirm:false}))[0],400);
  epoch++;assert.equal((await api(c,'apply',{planId:view.plan.id,confirm:true},'new-owner-session'))[0],202);
  await eventually(()=>restarted===1);
  const prewrite=await executeCutover({home,apply:async()=>{throw Object.assign(Error('Input changed'),{code:'STALE_PLAN'});}});
  assert.equal(prewrite.phase,'failed');assert.equal(prewrite.accepted,null);
  assert.ok(prewrite.progress.some(x=>x.id==='verify'&&x.state==='failed'&&x.direction==='apply'));
  assert.doesNotMatch(await readFile(join(home,'hub','cutover.json'),'utf8'),/new-owner-session|"session"/);
  c=await createCutover(deps);
  // A stale exact approval does not become a new approval silently. Cancel,
  // obtain another draft and explicitly confirm it at the newer revision.
  assert.equal((await api(c,'cancel',{planId:view.plan.id,confirm:true}))[0],200);assert.equal(resumes,1);
  [,view]=await api(c,'preview',{direction:'apply'});
  assert.equal((await api(c,'prepare',{direction:'apply',planId:view.plan.id,confirm:true}))[0],202);
  view=await eventually(async()=>{const [,now]=await api(c);return now.can.apply&&now;});
  assert.equal((await api(c,'apply',{planId:view.plan.id,confirm:true}))[0],202);
  await eventually(()=>restarted===2);
  const durable=await cutoverJournal(home).read();assert.equal(durable.phase,'applying');assert.equal(durable.plan.id,view.plan.id);
  assert.deepEqual(recycleApproval,{operationId:durable.operation.id,planId:durable.plan.id,direction:'apply'});
  await executeCutover({home,async apply(record,step){native++;assert.equal(record.plan.id,durable.plan.id);await step('profile-state');},rollback:()=>assert.fail()});
  await executeCutover({home,apply:()=>assert.fail('Routine restart cannot re-run migration')});
  const latest=JSON.parse(await readFile(join(home,'hub','cutover.json'),'utf8'));
  assert.equal(latest.phase,'applied');assert.equal(native,1);assert.equal(latest.operation.state,'succeeded');
});

test('unknown native failure remains held across triggers, without unconfirmed retry',async()=>{
  const home=await makeHome();
  const c=await createCutover({home,config:{},topology:()=> 'legacy',inspect:async()=>({stamp:'same',prior:{},blockers:[],stop:[]}),draft:async()=>({}),exact:async()=>({binding:{value:1},public:{}}),quiesce:async()=>{},recycle:async()=>{}});
  const [,{plan}]=await api(c,'preview',{direction:'apply'});
  assert.equal((await api(c,'prepare',{direction:'apply',planId:plan.id,confirm:true}))[0],202);
  const exact=await eventually(async()=>{const [,v]=await api(c);return v.can.apply&&v.plan;});
  assert.equal((await api(c,'apply',{planId:exact.id,confirm:true}))[0],202);
  let calls=0;
  const deps={home,apply:async(_r,step,mark)=>{calls++;await step('storage');await mark();throw Object.assign(Error('Serve changed'),{code:'REMOTE_CONFLICT'});}};
  assert.equal((await executeCutover(deps)).phase,'held');assert.equal((await executeCutover(deps)).phase,'held');assert.equal(calls,1);
  const rebuilt=await createCutover({home,config:{},topology:()=> 'legacy',inspect:async()=>({prior:{},blockers:[],stop:[]}),
    recycle:()=>assert.fail('Cannot automatically retry a partial apply'),resume:()=>assert.fail('Cannot cancel a partial apply')});
  assert.equal(rebuilt.frozen(),true);
  const [,first]=await api(rebuilt);assert.equal(first.checking,true);assert.ok(Object.values(first.can).every(v=>v===false));
  assert.equal(first.repair.needed,true);
  assert.equal((await api(rebuilt,'preview',{direction:'rollback'}))[0],409);
  assert.equal((await api(rebuilt,'apply',{planId:exact.id,confirm:true},'other'))[0],409);
  assert.equal((await api(rebuilt,'cancel',{planId:exact.id,confirm:true},'other'))[0],409);
  assert.equal((await cutoverJournal(home).read()).phase,'held');
});

test('browser observation is single flight and never waits for a slow native census',async()=>{
  const home=await makeHome();let calls=0, now=100, release;
  const observed={prior:{},stop:[],blockers:[],stamp:'a'};
  const controller=await createCutover({home,config:{},topology:()=> 'legacy',inspect:async()=>{if(++calls===1)return observed;return new Promise(resolve=>{release=()=>resolve(observed);});},draft:async()=>({}),now:()=>now});
  assert.equal((await api(controller,'preview',{direction:'apply'}))[0],200);
  now+=5000;
  const look=Promise.all(Array.from({length:10},()=>api(controller)));
  const rows=await Promise.race([look,wait(250).then(()=>null)]);
  try{assert.ok(rows);assert.ok(rows.every(([,v])=>v.checking));assert.equal(calls,2);}
  finally{release?.();}
});

test('only exact owned same-login descendants are excluded from unmanaged inventory',()=>{
  const child={pid:3,creationKey:'500',ownerId:'o',sessionId:1};
  const census={ownerId:'o',sessionId:1,parents:[{pid:3,parentPid:2,creationKey:'500'},{pid:2,parentPid:1,creationKey:'400'},{pid:1,parentPid:0,creationKey:'300'}]};
  assert.equal(ownedDescendants(census,new Map([[1,{creationKey:'300'}]]))(child),true);
  assert.equal(ownedDescendants(census,new Map([[1,{creationKey:'301'}]]))(child),false);
  assert.equal(ownedDescendants(census,new Map([[1,{creationKey:'300'}]]))({...child,sessionId:2}),false);
});

test('owner config needs distinct valid addresses, pins and known working profiles',async()=>{
  const home=await makeHome(), sha='f'.repeat(64), raw={workProfiles:['base','re'],defaultProfile:'base',workspaceRules:[{path:join(home,'re'),profile:'re'}],memory:{tarball:'memory.tgz',sha256:sha,patchSha256:{interactive:sha,dreaming:sha}},overlayFiles:['model.yml'],instances:{base:{publish:true,httpsPort:8443,publicPort:20960}},hubHttpsPort:443};
  const p=validateCutoverInput(raw,3079===0?'':home,3079);
  assert.equal(p.instances.web.publicPort,3080);assert.equal(p.instances.base.autoStart,true);assert.equal(p.instances.re.autoStart,false);
  assert.throws(()=>validateCutoverInput({...raw,escapePort:20960},home,3079),/Conflicting/);
  assert.throws(()=>validateCutoverInput({...raw,memory:{...raw.memory,sha256:'unknown'}},home,3079),/Invalid/);
  assert.throws(()=>validateCutoverInput({...raw,instances:{scope:{}}},home,3079),/Unknown/);
});


test('Keep setup is a local-owner action that expires earlier Undo plans without a stop',async()=>{
  const home=await makeHome(), exact={direction:'apply',activationId:'fixture'}, id=fingerprint(exact), plan={direction:'apply',id};
  await cutoverJournal(home).save({phase:'applied',direction:'apply',accepted:'yes',mutated:true,plan,exact,operation:{id:'apply',state:'succeeded'},progress:[]});
  let kept=false, calls=0;
  const options={home,config:{},topology:()=>kept?'kept':'partitioned',inspect:async()=>({blockers:[],stop:[]}),draft:async()=>({}),
    quiesce:()=>assert.fail('Keep does not stop an instance'),keepSetup:async r=>{assert.equal(r.plan.id,id);kept=true;calls++;}};
  const c=await createCutover(options);assert.equal((await callApi(c))[1].can.keep,true);
  const keep=(browserOwner,planId=id)=>c.call({method:'POST',path:'/api/v1/cutover/keep',session:'owner',browserOwner,body:async()=>({planId,confirm:true})});
  assert.equal((await keep(false))[0],403);assert.equal((await keep(true,'stale'))[0],409);
  assert.deepEqual(await keep(true),[200,{kept:true}]);assert.equal(calls,1);
  const reopened=await createCutover(options);const [,v]=await callApi(reopened);assert.equal(v.available,false);assert.equal(v.can.keep,undefined);
  assert.notEqual((await callApi(reopened,'preview',{direction:'rollback'}))[0],202);
  assert.equal((await keep(true))[0],409);assert.equal(calls,1);
});
