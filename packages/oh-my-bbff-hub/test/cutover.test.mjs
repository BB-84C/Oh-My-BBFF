import test from 'node:test';
import assert from 'node:assert/strict';
import {transferLocalGate} from '../lib/cutover-transaction.mjs';
const phases=['preflight','installInert','verifyInert','stopLegacy','verifyOffline','startWeb','verifyGate','publishRoutes','verifyRoutes','stopHubAndChild','restoreRoutes','restoreLegacy','verifyLegacy'];
function fixture({fail,rollbackFail}={}){const order=[];const ops={receipt:async name=>order.push('receipt:'+name)};for(const k of phases)ops[k]=async()=>{order.push(k);if([fail,rollbackFail].includes(k))throw Error(k);};return{order,ops};}
test('dry-run never installs, signals, starts or changes routes',async()=>{
 const {order,ops}=fixture();assert.deepEqual(await transferLocalGate(ops),{dryRun:true});assert.deepEqual(order,['preflight','receipt:preflight']);
});
test('new web starts only after inert and verified offline; routes only after gate verification',async()=>{
 const {order,ops}=fixture();assert.deepEqual(await transferLocalGate(ops,{dryRun:false}),{committed:true});
 assert.ok(order.indexOf('verifyInert')<order.indexOf('stopLegacy'));assert.ok(order.indexOf('verifyOffline')<order.indexOf('startWeb'));assert.ok(order.indexOf('verifyGate')<order.indexOf('publishRoutes'));
});
test('partial route failure stops replacement before restoring exact routes and legacy',async()=>{
 const {order,ops}=fixture({fail:'publishRoutes'});await assert.rejects(transferLocalGate(ops,{dryRun:false}),/Could not publish/);
 assert.deepEqual(order.slice(-7),['receipt:failed','stopHubAndChild','verifyOffline','restoreRoutes','restoreLegacy','verifyLegacy','receipt:rolled-back']);
});
test('receipts identify the failed check without serializing child text, and disable a partly installed task',async()=>{
 const {order,ops}=fixture();const receipts=[];ops.receipt=async(stage,detail)=>receipts.push({stage,...detail});
 ops.installInert=async()=>{throw Object.assign(Error('Authorization: Bearer private-canary-value'),{code:'private-cookie-value'});};
 await assert.rejects(transferLocalGate(ops,{dryRun:false}));
 assert.deepEqual(receipts.find(r=>r.stage==='failed'),{stage:'failed',check:'hub-install-inert',code:'CUTOVER_CHECK_FAILED',message:'Could not stage the Hub while the legacy process was still live.',mayHaveStopped:false,mayHaveChangedRoutes:false});
 assert.ok(order.includes('stopHubAndChild'));assert.ok(!order.includes('stopLegacy'));assert.ok(!JSON.stringify(receipts).includes('private-'));
});
test('preflight and rollback failures have separately named and safe receipts',async()=>{
 for(const options of [{fail:'preflight'},{fail:'verifyRoutes',rollbackFail:'stopHubAndChild'}]){
  const {ops}=fixture(options);const receipts=[];ops.receipt=async(stage,detail)=>receipts.push({stage,...detail});
  await assert.rejects(transferLocalGate(ops,{dryRun:false}));
  assert.ok(receipts.some(r=>r.stage==='failed'&&typeof r.message==='string'&&r.check===(options.rollbackFail?'routes-verify':'preflight')));
  if(options.rollbackFail)assert.ok(receipts.some(r=>r.stage==='rollback-failed'&&r.check==='hub-disable-and-stop'&&typeof r.message==='string'));
 }
});
test('rollback refuses to start legacy if replacement stop cannot be proved',async()=>{
 const {order,ops}=fixture({fail:'verifyRoutes',rollbackFail:'stopHubAndChild'});await assert.rejects(transferLocalGate(ops,{dryRun:false}),/Could not prove the Hub task/);assert.ok(!order.includes('restoreLegacy'));
});
