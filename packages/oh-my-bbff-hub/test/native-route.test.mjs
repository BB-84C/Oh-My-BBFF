import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeRoute} from '../lib/native-route.mjs';
const row=(generation,pid=9)=>({launch:{generation},process:{pid,creationKey:'42'},backendPort:41033});
const verified={state:'verified'}, retry={state:'retry'}, refused={code:'ECONNREFUSED',syscall:'connect'};

test('admitted HTTP snapshots require no work; a late handshake cannot admit a replacement',async()=>{
  let current=row('first'), alive=true, status=verified, inspected=0, retire=[];
  const proof=nativeRoute({candidate:()=>current,active:()=>{inspected++;return alive;},handshake:()=>status,onRetire:g=>retire.push(g)});
  await proof.verify();const start=inspected;
  for(let i=0;i<50;i++)assert.equal(proof.target().generation,'first');assert.equal(inspected,start);
  const old=Promise.withResolvers();status=old.promise;const pending=proof.verify({poll:true});
  current=row('replacement',10);assert.equal(proof.target(),null);old.resolve(verified);await pending;
  assert.equal(proof.target(),null);status=verified;await proof.verify();assert.equal(proof.target().generation,'replacement');assert.deepEqual(retire,['first']);
  alive=false;proof.pulse();assert.equal(proof.target(),null);assert.deepEqual(retire,['first','replacement']);
});

test('failed health and stale signed timestamps preserve routes; refusal plus two failures does not destroy sockets',async()=>{
  let result=verified, retired=0, attempts=0;
  const r=row('only'), routes=nativeRoute({candidate:()=>r,active:()=>true,handshake:()=>{attempts++;return result;},onRetire:()=>retired++});
  await routes.verify();const start=routes.target();
  routes.connectionError(start,{code:'ECONNRESET'});assert.equal(attempts,1);
  result=retry;await routes.verify({poll:true});assert.ok(routes.current());
  routes.connectionError(start,refused);assert.ok(routes.current());assert.equal(attempts,2);
  result={state:'retry',reason:'freshness'};await routes.verify();await routes.verify();assert.ok(routes.current());
  result=retry;await routes.verify();assert.ok(routes.current());await routes.verify();assert.equal(routes.current(),null);assert.equal(retired,0);
  result=verified;await routes.verify({poll:true});assert.ok(routes.current());
  result={state:'contradiction'};await routes.verify({poll:true});assert.equal(routes.current(),null);assert.equal(retired,0);
});
