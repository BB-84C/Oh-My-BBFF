import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {actorReceipt} from '../lib/generation-handle.mjs';
const {publishDoorRoutes,openDoorRoutes,doorRoutesPath}=await import('../lib/door-routes.mjs').catch(e=>{
  if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/door-routes.mjs',import.meta.url).href)return {publishDoorRoutes:async()=>null};throw e;
});
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));
const pk='a'.repeat(64), birth='134405989396434421';
async function fixture(){
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'routes-')));await mkdir(paths.run,{recursive:true});
  const generation=randomUUID(), state={schemaVersion:2,revision:4,hubPort:40000,instances:{web:{publicPort:40800,backendPort:null,launch:null,process:null,publish:{enabled:false}},base:{publicPort:40500,backendPort:40100,launch:{generation,specDigest:pk},process:{pid:88},publish:{httpsPort:8443,enabled:true}}},remote:{enabled:true,hubHttpsPort:443}};
  const base=hubPaths(paths.home,'base');await writeFile(actorReceipt(base,generation),JSON.stringify({version:1,generation,specDigest:pk,pid:88,filetime:birth}));
  const legacy={hostname:'example.invalid',hubHttpsPort:8443};return {paths,state,legacy,generation,base};
}
test('door publisher is revision-stable across Hub restart and proof unavailability',async()=>{
  const f=await fixture();const one=await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy});assert.ok(one,'publish durable route state');
  const row=one.routes.find(r=>r.profile==='base');assert.equal(row.filetime,birth);assert.equal(row.generation,f.generation);assert.equal(row.logPath,f.base.generation(f.generation).log);
  assert.deepEqual(row.authorities,['example.invalid:8443']);assert.equal(one.routes.find(r=>r.profile==='web').backendPort,null);
  const bytes=await readFile(doorRoutesPath(f.paths));f.state.revision=92;assert.equal((await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy})).revision,one.revision);
  assert.deepEqual(await readFile(doorRoutesPath(f.paths)),bytes);
  const declared={listen:'local',public:[{role:'hub',origin:'https://example.invalid'},{role:'instance',profile:'base',origin:'https://example.invalid:8443'}]};
  assert.equal((await publishDoorRoutes(f.paths,{...f.state,connections:declared})).revision,one.revision);
  assert.deepEqual(await readFile(doorRoutesPath(f.paths)),bytes,'no v1 route bytes change on migration');
  await writeFile(actorReceipt(f.base,f.generation),'{');
  assert.equal((await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy})).revision,one.revision);
  assert.deepEqual(await readFile(doorRoutesPath(f.paths)),bytes,'unverifiable receipt must not withdraw an admitted route');
  f.state.instances.web.publish={enabled:true,httpsPort:2083};
  const updated=await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy});
  assert.equal(updated.revision,one.revision+1);assert.deepEqual(updated.routes.find(r=>r.profile==='base'),row);
  assert.deepEqual(updated.routes.find(r=>r.profile==='web').authorities,['example.invalid:2083']);
  Object.assign(f.state.instances.base,{launch:null,process:null});const two=await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy});assert.equal(two.revision,updated.revision+1);assert.equal(two.routes.find(r=>r.profile==='base').filetime,null);
});
test('only opt-in Door v2 publishes LAN endpoints without changing the managed actor',async()=>{
  const f=await fixture(), prior=await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy});
  const connections={listen:'lan',browserPort:40001,public:[{role:'hub',origin:'http://192.0.2.7:40001'},{role:'instance',profile:'base',origin:'http://192.0.2.7:40500'}]};
  const next={...f.state,connections};
  await assert.rejects(publishDoorRoutes(f.paths,next),/opt-in Door runtime/);
  const actual=await publishDoorRoutes(f.paths,next,{doorVersion:2});assert.equal(actual.schema,2);assert.equal(actual.hubPort,40001);assert.equal(actual.bindHost,'0.0.0.0');
  const row=actual.routes.find(r=>r.profile==='base');assert.equal(row.filetime,birth);assert.equal(row.generation,prior.routes.find(r=>r.profile==='base').generation);
  assert.deepEqual(row.endpoints,[{scheme:'http',authority:'192.0.2.7:40500',entryUrl:'http://192.0.2.7:40001/'}]);
  assert.equal((await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy,doorVersion:2})).schema,1,'v2 supports returning to the original route with no second recycle');
});

test('door keeps its last good snapshot on schema, revision, location or parse errors',async t=>{
  const f=await fixture(), good=await publishDoorRoutes(f.paths,f.state,{legacy:f.legacy});assert.ok(good);
  const cache=openDoorRoutes(f.paths);t.after(()=>cache.close());await cache.refresh();assert.deepEqual(cache.current(),good);
  for(const bad of [null,{...good,schema:9},{...good,revision:0,routes:[]},{...good,revision:good.revision,routes:[]},{...good,revision:good.revision+1,routes:good.routes.map(r=>({...r,entryUrl:''}))},{...good,revision:good.revision+1,routes:good.routes.map(r=>r.logPath?{...r,logPath:join(f.paths.home,'wrong.log')}:r)}]){
    await writeFile(doorRoutesPath(f.paths),bad===null?'{':JSON.stringify(bad));await cache.refresh({force:true});assert.deepEqual(cache.current(),good);
  }
});
