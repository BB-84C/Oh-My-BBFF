import test from 'node:test';
import assert from 'node:assert/strict';
const mod=await import('../lib/service.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/service.mjs',import.meta.url).href)return {};throw e;});
const fixture={port:45617,serviceId:'a'.repeat(32),id:{pid:123456,creationKey:'42',executable:'node.exe',commandLine:'node hub serve',sessionId:1,ownerId:'test'}};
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
test('drain sends only authenticated HTTP when the held Hub exits normally',async()=>{
  const events=[];let alive=true;
  const adapter={handles:{open(pid,proof){assert.equal(pid,fixture.id.pid);assert.equal(proof.creationKey,fixture.id.creationKey);events.push('handle');return {pid,active:()=>alive,terminate:()=>assert.fail('No signal after graceful exit'),close:()=>events.push('close')};}}};
  const result=await mod.controlService('drain',fixture.serviceId,fixture.port,{adapter,readReceipt:async()=>fixture,free:async()=>!alive,
    sessionCookie:()=>{events.push('authenticate');return 'signed-cookie';},request:async(url,opts)=>{assert.equal(url,`http://127.0.0.1:${fixture.port}/api/v1/hub/shutdown`);assert.equal(opts.headers.Cookie,'signed-cookie');events.push('HTTP');alive=false;return {status:202};}});
  assert.equal(result.stoppedPid,fixture.id.pid);assert.deepEqual(events,['handle','authenticate','HTTP','close']);
});
test('a missing matching handle and occupied port never receive authenticated HTTP',async()=>{
  const adapter={handles:{open:()=>null}};
  await assert.rejects(mod.controlService('drain',fixture.serviceId,fixture.port,{adapter,readReceipt:async()=>fixture,free:async()=>false,request:()=>assert.fail('unexpected HTTP')}),/unverified service/);
});
