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
 const {order,ops}=fixture({fail:'publishRoutes'});await assert.rejects(transferLocalGate(ops,{dryRun:false}),/publishRoutes/);
 assert.deepEqual(order.slice(-7),['receipt:failed','stopHubAndChild','verifyOffline','restoreRoutes','restoreLegacy','verifyLegacy','receipt:rolled-back']);
});
test('rollback refuses to start legacy if replacement stop cannot be proved',async()=>{
 const {order,ops}=fixture({fail:'verifyRoutes',rollbackFail:'stopHubAndChild'});await assert.rejects(transferLocalGate(ops,{dryRun:false}),/stopHubAndChild/);assert.ok(!order.includes('restoreLegacy'));
});
