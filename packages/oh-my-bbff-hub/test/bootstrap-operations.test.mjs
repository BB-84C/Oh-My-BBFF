import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {hubPaths} from '../lib/hub-paths.js';
import {makeProfileSetup} from '../lib/profile-setup.mjs';

const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/bootstrap-ui/backend/',import.meta.url));

test('a partial Create quarantines only that profile, not bootstrap readiness',async()=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'partial-create-')));await mkdir(paths.run,{recursive:true});
  const snapshot={schemaVersion:2,profile:'web',topology:{phase:'partitioned'},escapeProfile:'web',defaultWorkProfile:'base',profiles:{},instances:{}};
  let count=0, partial=false, closed=false;
  const setup=makeProfileSetup({paths,snapshot:()=>snapshot,failedCreate:name=>{snapshot.profiles[name]={unverified:true};closed=true;},run:async(_args)=>{
    const [,verb]=_args;
    if(verb==='list')return JSON.stringify({names:['base',...(partial?['partial']:[])],profiles:[{name:'base',isWeb:true},...(partial?[{name:'partial',isWeb:true}]:[])]});
    if(verb==='bootstrap-source-stamp')return 'same-stamp';
    if(verb==='bootstrap-source'){count++;return JSON.stringify({seal:'a'.repeat(64)});}
    partial=true;throw Object.assign(Error('Fixture partial create'),{code:'PROFILE_READBACK_FAILED',status:409,partial:true});
  }});
  const invoke=(method,path,input)=>setup.call({method,path,viewer:{local:true,session:'fixture'},body:()=>input});
  const home=async()=>{const [status,data]=await invoke('GET','/api/v1/profile-setup');assert.equal(status,200);return data;};
  const before=await home();assert.equal(before.state,'ready');await home();assert.equal(count,1,'same manifest/patch stat does not walk the source twice');
  const [status,receipt]=await invoke('POST','/api/v1/profiles',{profile:'partial',source:{kind:'clean-dsh'},expectedRevision:before.revision});assert.equal(status,202);
  let result;for(let n=0;n<30;n++){result=await home();if(result.lastOperation?.id===receipt.operationId&&result.lastOperation.state==='failed')break;await wait(25);}
  assert.equal(result.state,'ready');assert.ok(result.can.create);assert.equal(result.lastOperation.state,'failed');assert.equal(closed,true);
  assert.equal(result.profiles.find(x=>x.name==='partial').canUseAsSource,false);
  assert.equal(result.profiles.find(x=>x.name==='base').canUseAsSource,true);
});
