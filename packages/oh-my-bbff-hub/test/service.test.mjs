import test from 'node:test';
import assert from 'node:assert/strict';
const mod=await import('../lib/service.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/service.mjs',import.meta.url).href)return {};throw e;});
const fixture={port:45617,serviceId:'a'.repeat(32),id:{pid:123456,creationKey:'42',executable:'node.exe',commandLine:'node hub serve',sessionId:1,ownerId:'test'}};
test('service drain verifies listener identity before auth and only signals by HTTP',async()=>{
  let sequence=[];const adapter={inspect:async()=>{sequence.push('identity');return fixture.id;},listener:async p=>{assert.equal(p,fixture.port);sequence.push('listener');return fixture.id.pid;}};
  const request=async(url,opts)=>{sequence.push('HTTP');assert.equal(url,`http://127.0.0.1:${fixture.port}/api/v1/hub/shutdown`);assert.equal(opts.headers.Cookie,'signed-cookie');assert.equal(opts.headers.Origin,`http://127.0.0.1:${fixture.port}`);return {status:202};};
  await mod.requestVerifiedDrain(fixture,{adapter,sessionCookie:()=>{sequence.push('auth');return 'signed-cookie';},request});assert.deepEqual(sequence,['identity','listener','auth','HTTP']);
});
test('a positively acknowledged old Hub drain hands off a stuck exact Hub but never touches a foreign listener',async()=>{
  for(const foreign of [false,true]){
    let at=0, listener=fixture.id.pid, active=fixture.id, stopped=[];
    const adapter={inspect:async()=>active,listener:async()=>listener,terminateHub:async id=>{stopped.push(id);active=null;}};
    const deps={adapter,readReceipt:async()=>fixture,sessionCookie:()=> 'fixture',now:()=>at,sleep:async n=>{at+=n;},request:async()=>{listener=foreign?44556:null;return {status:202};}};
    if(foreign)await assert.rejects(mod.controlService('drain',fixture.serviceId,fixture.port,deps),/unverified|listener/i);
    else{const outcome=await mod.controlService('drain',fixture.serviceId,fixture.port,deps);assert.equal(outcome.running,false);assert.deepEqual(stopped,[fixture.id]);}
    if(foreign)assert.deepEqual(stopped,[]);
  }
});
test('native takeover waits on one exact root handle and checks post-drain port freedom',async()=>{
  for(const foreign of [false,true]){
    let now=0, ack=false, alive=true, stops=0, closes=0, opens=0;
    const h={pid:fixture.id.pid,active:()=>alive,terminate:()=>{stops++;alive=false;},close:()=>closes++};
    const adapter={handles:{open:(pid,proof)=>{opens++;assert.equal(pid,fixture.id.pid);assert.equal(proof.creationKey,fixture.id.creationKey);assert.equal(proof.signal,true);return h;}}};
    const deps={adapter,readReceipt:async()=>fixture,sessionCookie:()=> 'fixture',now:()=>now,sleep:async n=>{now+=n;},free:async()=>ack&&!foreign,request:async()=>{ack=true;return {status:202};}};
    if(foreign)await assert.rejects(mod.controlService('drain',fixture.serviceId,fixture.port,deps),/did not finish/);
    else assert.equal((await mod.controlService('drain',fixture.serviceId,fixture.port,deps)).completedBySignal,true);
    assert.equal(opens,1);assert.equal(closes,1);assert.equal(stops,foreign?0:1);
  }
});
test('drain refuses a reused PID and a foreign listener without sending HTTP',async()=>{
  let called=0;const request=()=>{called++;};
  for(const adapter of [{inspect:async()=>({...fixture.id,creationKey:'wrong'}),listener:async()=>fixture.id.pid},{inspect:async()=>fixture.id,listener:async()=>24680}]){
    await assert.rejects(mod.requestVerifiedDrain(fixture,{adapter,sessionCookie:()=>{throw Error('should not mint');},request}),/identity|listener/i);
  }
  assert.equal(called,0);
});
