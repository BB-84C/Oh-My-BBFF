import test from 'node:test';
import assert from 'node:assert/strict';
import {hubActor,makeMcpOperations} from '../lib/mcp-operations.mjs';
const principal={id:'fixture-admin',kind:'hub-admin-mcp',audience:'hub-admin'};

test('MCP shares the preview and existing Hub guards without sharing local browser receipts',async()=>{
  let frozen=false,status='READY';const calls=[];
  const fleet={instances:()=>({revision:'rev',instances:[{profile:'work',status}]}),async call({method,path,viewer,body}){
    assert.equal(hubActor(viewer),'mcp:fixture-admin');assert.notEqual(hubActor(viewer),hubActor({local:true}));
    calls.push({method,path,input:await body()});return [200,{ok:true}];
  }};
  const ops=makeMcpOperations({fleet:()=>fleet,setup:()=>null,cutover:()=>({frozen:()=>frozen}),port:()=>43000});
  const bundle={profile:'work',spec:'fixture-widget@latest',expectedRevision:'rev'};
  await ops.applyLivePlugin(bundle,{principal});
  assert.deepEqual(calls[0],{method:'POST',path:'/api/v1/upgrade-impact/preview',input:{...bundle,kind:'bundle'}});
  await ops.applyLivePlugin({...bundle,planId:'fixture-plan'},{principal});
  assert.deepEqual(calls[1],{method:'POST',path:'/api/v1/profiles/work/bundles',input:{...Object.fromEntries(Object.entries(bundle).filter(([key])=>key!=='profile')),action:'add',planId:'fixture-plan'}});
  status='STOPPED';assert.deepEqual(await ops.applyLivePlugin(bundle,{principal}),[409,{code:'NOT_READY'}]);
  assert.deepEqual(await ops.instanceAction({profile:'work',action:'stop'},{principal}),[409,{code:'CONFIRMATION_REQUIRED'}]);
  frozen=true;assert.deepEqual(await ops.instanceAction({profile:'work',action:'start'},{principal}),[409,{code:'CUTOVER_IN_PROGRESS'}]);
  assert.equal(calls.length,2);
});

test('bootstrap operation receipts belong only to the grant that requested Create',async()=>{
  const setup={async call({method}){
    if(method==='POST')return [202,{operationId:'owned-fixture'}];
    return [200,{lastOperation:{id:'owned-fixture',state:'succeeded',profile:'work'}}];
  }};
  const ops=makeMcpOperations({fleet:()=>({}),setup:()=>setup,cutover:()=>null,port:()=>43000});
  assert.equal((await ops.createProfile({}, {principal}))[0],202);
  const q={operationId:'owned-fixture'};
  assert.equal((await ops.operationStatus(q,{principal:{...principal,id:'other'}}))[0],404);
  assert.deepEqual(await ops.operationStatus(q,{principal}),[200,{operationId:'owned-fixture',state:'succeeded',profile:'work'}]);
});
