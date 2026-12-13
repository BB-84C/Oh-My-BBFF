import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {hubPaths} from '../lib/hub-paths.js';
import {makeProfileSetup} from '../lib/profile-setup.mjs';

const area=testScratch('bootstrap-operations');

test('a partial Create quarantines only that profile, not bootstrap readiness',async()=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'partial-create-')));await mkdir(paths.run,{recursive:true});
  const snapshot={schemaVersion:2,profile:'web',topology:{phase:'partitioned'},escapeProfile:'web',defaultWorkProfile:'base',profiles:{},instances:{}};
  let count=0, partial=false, closed=false;
  const nativeCause=Object.assign(Error('private diagnostic'),{code:'SOURCE_BLOCKED',startDetail:'Destination contains a junction.'});
  const setup=makeProfileSetup({paths,snapshot:()=>snapshot,adopt:async(profile)=>{snapshot.instances[profile]={desired:'stopped'};delete snapshot.profiles[profile].unverified;},failedCreate:name=>{snapshot.profiles[name]={unverified:true};closed=true;},run:async(_args)=>{
    const [,verb]=_args;
    if(verb==='list')return JSON.stringify({names:['base',...(partial?['partial']:[])],profiles:[{name:'base',isWeb:true},...(partial?[{name:'partial',isWeb:true}]:[])]});
    if(verb==='bootstrap-source-stamp')return 'same-stamp';
    if(verb==='bootstrap-source'){count++;return JSON.stringify({seal:'a'.repeat(64)});}
    partial=true;throw Object.assign(Error('Fixture partial create',{cause:nativeCause}),{code:'PROFILE_READBACK_FAILED',status:409,partial:true});
  }});
  const invoke=(method,path,input)=>setup.call({method,path,viewer:{local:true,session:'fixture'},body:()=>input});
  const home=async()=>{const [status,data]=await invoke('GET','/api/v1/profile-setup');assert.equal(status,200);return data;};
  const before=await home();assert.equal(before.state,'ready');await home();assert.equal(count,1,'same manifest/patch stat does not walk the source twice');
  const [status,receipt]=await invoke('POST','/api/v1/profiles',{profile:'partial',source:{kind:'clean-dsh'},expectedRevision:before.revision});assert.equal(status,202);
  let result;for(let n=0;n<30;n++){result=await home();if(result.lastOperation?.id===receipt.operationId&&result.lastOperation.state==='failed')break;await wait(25);}
  assert.equal(result.state,'ready');assert.ok(result.can.create);assert.equal(result.lastOperation.state,'failed');assert.equal(closed,true);
  assert.equal(result.profiles.find(x=>x.name==='partial').canUseAsSource,false);
  assert.equal(result.profiles.find(x=>x.name==='base').canUseAsSource,true);
  assert.equal(result.lastOperation.error.cause.code,'SOURCE_BLOCKED');
  assert.equal(result.lastOperation.error.cause.detail,'Destination contains a junction.');
  assert.equal(result.profiles.find(x=>x.name==='partial').canAdopt,true);
  const [accepted,adoption]=await invoke('POST','/api/v1/profile-setup/adopt',{profile:'partial',expectedRevision:result.revision});assert.equal(accepted,202);
  for(let n=0;n<30;n++){result=await home();if(result.lastOperation?.id===adoption.operationId&&result.lastOperation.state!=='pending')break;await wait(25);}
  assert.equal(result.lastOperation.state,'succeeded');assert.equal(snapshot.instances.partial.desired,'stopped');
  assert.equal(result.profiles.find(x=>x.name==='partial').canAdopt,false);
});


test('blocked adoption stays hidden, and failed adoption preserves the interrupted-create recovery marker',async()=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'interrupted-adopt-')));await mkdir(paths.run,{recursive:true});
  const state={schemaVersion:2,profile:'web',topology:{phase:'partitioned'},escapeProfile:'web',defaultWorkProfile:'base',profiles:{},instances:{}};
  const source={kind:'profile',profile:'base'}, id='9581974d-7a8a-4c19-a646-07ca9a84b14f';
  await writeFile(join(paths.run,'profile-setup.json'),JSON.stringify({schema:1,state:'ready',templateProfile:'base',escapeProfile:'web',undo:null,lastOperation:{id,kind:'create',state:'pending',profile:'partial',source}}));
  let hold='PROFILE_ESCROW_REPAIR_REQUIRED', passedSource;
  const setup=makeProfileSetup({paths,snapshot:()=>state,adoptionBlocker:()=>hold,failedCreate:(name,s)=>{state.profiles[name]={unverified:true,bootstrapSource:s};},
    adopt:async(name,s)=>{passedSource=s;assert(state.profiles[name].unverified);throw Object.assign(Error('fixture validation failed'),{code:'PROFILE_READBACK_FAILED',status:409});},
    run:async([,verb])=>verb==='list'?JSON.stringify({names:['base','partial'],profiles:[{name:'base',isWeb:true},{name:'partial',isWeb:true}]}):verb==='bootstrap-source'?JSON.stringify({seal:'a'.repeat(64)}):'stamp'});
  const invoke=(method,path,body)=>setup.call({method,path,viewer:{local:true,browserOwner:true,session:'owner'},body:()=>body});
  const read=async()=>(await invoke('GET','/api/v1/profile-setup'))[1], request=revision=>invoke('POST','/api/v1/profile-setup/adopt',{profile:'partial',expectedRevision:revision});
  for(const blocked of ['PROFILE_ESCROW_REPAIR_REQUIRED','WORKSPACE_MOVE_REPAIR_REQUIRED']){
    hold=blocked;const f=await read();assert.equal(f.profiles.find(x=>x.name==='partial').canAdopt,false);
    const [status,denied]=await request(f.revision);assert.equal(status,409);assert.equal(denied.code,blocked);
  }
  hold=null;const f=await read();const [status,operation]=await request(f.revision);assert.equal(status,202);
  for(let i=0;i<40&&(await read()).lastOperation.state==='pending';i++)await wait(20);
  const out=await read();assert.equal(out.lastOperation.id,operation.operationId);assert.equal(out.lastOperation.state,'failed');
  assert.deepEqual(passedSource,source);assert.equal(out.profiles.find(x=>x.name==='partial').canAdopt,true);
});
