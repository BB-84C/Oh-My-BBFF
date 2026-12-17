import test from 'node:test';
import assert from 'node:assert/strict';
import * as runtime from '../lib/model-catalogue.mjs';
import * as admin from '../lib/admin-provision.mjs';
import {makeProfileSetup} from '../lib/profile-setup.mjs';
import {testScratch} from './scratch.mjs';
import {mkdir,mkdtemp} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const boot=(version,rev='fixture')=>new Response(`<script>globalThis["__DSH_BOOT__"] = ${JSON.stringify({rev,release:{version},entries:[],batches:[]})}</script>`);
const rc5='0.2.2-rc.5', rc1='0.3.0-rc.1', rc3='0.3.0-rc.3';
test('bootstrap package pins use the released Host contract, with executed CLI evidence for an empty profile',async()=>{
  for(const [version,umbrella,adminVersion] of [[rc5,'1.1.0','0.1.2'],[rc1,'1.2.2','1.2.0'],[rc3,'1.2.2','1.2.0']]){
    let observations=0;
    const actual=await runtime.authenticatedDshRelease({port:45100,cookie:'fixture',request:async (url,options)=>{
      assert.equal(url,'http://127.0.0.1:45100/');assert.equal(options.headers.Cookie,'fixture');return boot(version);
    }});
    const launch=async()=>{observations++;return version;};
    assert.deepEqual(await runtime.bootstrapPackageSelection({launch}),{release:version,live:null,umbrella,admin:adminVersion});
    const live={release:actual,generation:'child'};
    assert.deepEqual(await runtime.bootstrapPackageSelection({live,launch}),{release:version,live,umbrella,admin:adminVersion});
    assert.equal(observations,2);
  }
});
test('mismatched, unverifiable and unknown release evidence never picks a default package family',async()=>{
  for(const inputs of [{live:{release:rc5,generation:'child'},launch:()=>rc1},{live:{release:null,generation:'child'},launch:()=>rc5},{launch:()=> '0.4.0'}, {launch:()=> 'log '+rc5}]){
    await assert.rejects(runtime.bootstrapPackageSelection(inputs),{code:'BOOTSTRAP_RUNTIME_UNVERIFIED'});
  }
});
test('profile setup installs the reviewed generation of BBFF or refuses a stale runtime without creating profiles',async()=>{
  const dir=testScratch('bootstrap-release');await mkdir(dir,{recursive:true});
  for(const [initial,replacement,wanted] of [[rc5,rc5,'1.1.0'],[rc3,rc3,'1.2.2'],[rc5,rc1,null]]){
    const runDir=await mkdtemp(join(dir,'setup-')), writes=[];let release=initial;
    const flow=makeProfileSetup({paths:{run:runDir},snapshot:()=>({schemaVersion:1,profile:'web',instances:{}}),
      selectPackages:()=>runtime.bootstrapPackageSelection({launch:()=>release}),preflightEscape:()=>null,configure:()=> 'verified',
      run:async argv=>{if(argv[1]==='list')return JSON.stringify({names:[],profiles:[]});writes.push(argv);return JSON.stringify({name:argv[2],seal:'fixture'});}});
    const api=(path,body)=>flow.call({method:body?'POST':'GET',path:'/api/v1/profile-setup'+path,viewer:{local:true,session:'owner'},body:async()=>body});
    const [,overview]=await api(''), [,review]=await api('/preview',{action:'configure',choice:'clean-bbff',expectedRevision:overview.revision});
    assert.equal(review.canApply,true);release=replacement;
    assert.equal((await api('/apply',{planId:review.planId,confirm:true}))[0],202);
    let result;for(const end=Date.now()+3000;Date.now()<end;){result=(await api(''))[1].lastOperation;if(result?.state&&result.state!=='pending')break;await sleep(20);}
    if(wanted){assert.equal(result.state,'succeeded');assert.deepEqual(writes.map(x=>[x[3],x[6]]),[['clean-dsh-bbff',wanted],['recovery',wanted]]);}
    else{assert.equal(result.error?.code,'STALE_PLAN');assert.deepEqual(writes,[]);}
  }
});
test('Admin requires the pinned manifest of the exact runtime family, not the legacy pin for every release',()=>{
  const digest='0'.repeat(64), pin=(version)=>({version,digest,members:{'package.json':digest,'cordis.patch.yml':digest}});
  const fixture={'0.1.2':pin('0.1.2'),'1.2.0':pin('1.2.0')};
  assert.equal(admin.adminBundlePin(rc5,fixture).version,'0.1.2');
  assert.equal(admin.adminBundlePin(rc1,fixture).version,'1.2.0');
  assert.throws(()=>admin.adminBundlePin(rc1,{'0.1.2':pin('0.1.2')}),{code:'ADMIN_BUNDLE_UNVERIFIED'});
  assert.throws(()=>admin.adminBundlePin(rc1,{'1.2.0':pin('0.1.2')}),{code:'ADMIN_BUNDLE_UNVERIFIED'});
});
