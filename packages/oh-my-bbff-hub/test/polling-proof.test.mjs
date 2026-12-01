import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as next} from 'node:timers/promises';
import {listenerProof} from '../lib/listener-proof.mjs';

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
