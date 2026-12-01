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

const identity={pid:17,creationKey:'17',executable:'node',commandLine:'node bin.js',sessionId:1,ownerId:'fixture'};
const initial={process:identity,backendPort:41017,launch:{generation:'first'}};
const refused=Object.assign(Error('refused'),{code:'ECONNREFUSED',syscall:'connect'});
const unknown=Object.assign(Error('injected WMI deadline'),{code:'ETIMEDOUT'});
const target=p=>p.target?.()??(p.current()?{generation:'first',port:41017}:null);

test('an aged proof survives a slow/failed census and transient supervisor readiness',async()=>{
  let clock=0, row=initial, healthy=true, hooks=0, census;
  const adapter={inspect:()=>{hooks++;return census?.promise??identity;},listener:()=>{hooks++;return 17;}};
  const proof=listenerProof({adapter,candidate:()=>row,ready:()=>healthy?row:null,now:()=>clock,pollMs:0});
  await proof.verify();assert.equal(proof.current(),row);
  census=Promise.withResolvers();const pending=proof.verify();clock=120_000;
  assert.equal(proof.current(),row,'in-flight census must not expire a matching proof');
  healthy=false;
  assert.equal(proof.current(),row,'supervisor uncertainty is not a proof failure');
  census.reject(unknown);await pending;
  for(let i=0;i<50;i++)assert.equal(proof.current(),row,'failed census must keep the last verified route');
  assert.equal(hooks,4,'readers must not start observations');
  row={...row,process:{...identity,creationKey:'18'}};assert.equal(proof.current(),null);
});

test('client abort and old request errors cannot revoke a newer proof; an older census cannot resurrect a refused proof',async()=>{
  let clock=0, sampledAt, owner=17, drops=0;
  const proof=listenerProof({candidate:()=>initial,ready:()=>initial,pollMs:0,now:()=>clock,
    adapter:{inspect:()=>identity,listener:()=>owner,observationStartedAt:()=>sampledAt},onLost:()=>drops++});
  await proof.verify();const old=target(proof);assert.ok(old);
  proof.connectionError(old,Object.assign(Error('client closed'),{code:'ECONNRESET'}));
  assert.equal(proof.current(),initial,'client disconnect is not failed ownership proof');
  clock=30_000;await proof.verify();const current=target(proof);
  proof.connectionError(old,refused);assert.equal(proof.current(),initial,'late error refers to an older observation');
  sampledAt=31_000;clock=32_000;proof.connectionError(current,refused);
  assert.equal(proof.current(),null);assert.equal(drops,1);
  clock=35_000;await proof.verify();assert.equal(proof.current(),null,'census started before invalidation');
  sampledAt=36_000;clock=36_000;await proof.verify();assert.equal(proof.current(),initial);
  sampledAt=37_000;clock=37_000;owner=22;await proof.verify();assert.equal(proof.current(),null);assert.equal(drops,2);
});
