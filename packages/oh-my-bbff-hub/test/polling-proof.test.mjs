import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as next} from 'node:timers/promises';
import {listenerProof} from '../lib/listener-proof.mjs';
import {censusScope} from '../lib/census-scope.mjs';

test('timed out census is stale without rewriting last verified facts or running decisions',async()=>{
  let fail=false, decisions=0;
  const first={ownerId:'fixture',sessionId:1,processes:[{pid:19}],listeners:{41017:19}};
  const verify=censusScope({census:async()=>{
    if(fail){await next();throw Object.assign(Error('injected native census deadline'),{code:'ETIMEDOUT'});}
    return first;
  }});
  assert.deepEqual(verify.status(),{stale:true,checkedAt:null});
  await verify.sample([41017],()=>decisions++);
  const accepted=verify.status();assert.equal(accepted.stale,false);
  fail=true;await assert.rejects(verify.sample([41017],()=>decisions++),{code:'ETIMEDOUT'});
  assert.deepEqual(verify.status(),{...accepted,stale:true});
  assert.equal(decisions,1);
  assert.equal(await verify.passive(()=>verify.adapter.listener(41017)),19);
  fail=false;await verify.sample([41017],()=>decisions++);
  assert.equal(verify.status().stale,false);assert.equal(decisions,2);
});

test('a proxy failure discards the proof without spawning a refresh; next census can recover it',async()=>{
  let clock=0,calls=0,drops=0,owner=17;
  const process={pid:17,creationKey:'17',executable:'node',commandLine:'node bin.js',sessionId:1,ownerId:'fixture'};
  const row={process,backendPort:41017,launch:{generation:'first'}};
  const proof=listenerProof({now:()=>clock,ready:()=>row,adapter:{inspect:()=>{calls++;return process;},listener:()=>{calls++;return owner;}},onLost:()=>drops++});
  await proof.verify();assert.equal(proof.current(),row);
  for(let i=0;i<50;i++)assert.equal(proof.current(),row);
  proof.connectionError({generation:'first',port:41017});await next();await next();
  assert.equal(proof.current(),null);assert.equal(calls,2);assert.equal(drops,1);
  owner=22;clock=30_000;await proof.verify();assert.equal(proof.current(),null);
  owner=17;clock=60_000;await proof.verify();assert.equal(proof.current(),row);
  clock=105_001;assert.equal(proof.current(),null);
});
