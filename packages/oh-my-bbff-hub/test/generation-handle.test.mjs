import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {actorReceipt,generationHandles} from '../lib/generation-handle.mjs';
import {legacyTicks} from '../lib/native-handle.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {openState,runtimeStamp} from '../lib/state.mjs';
const dir=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
const filetime='133841952001234567';
const processIdentity={pid:77,creationKey:legacyTicks(filetime),ownerId:'fixture',sessionId:1,executable:'node.exe',commandLine:'node bin'};
async function fixture(){await mkdir(dir,{recursive:true});const paths=hubPaths(await mkdtemp(join(dir,'generation-')));await mkdir(paths.run,{recursive:true});return paths;}
function actor(birth=filetime){let closing=0;return {pid:77,filetime:birth,active:()=>true,rss:()=>17,metadata:()=>processIdentity,close:()=>closing++,closes:()=>closing};}
const row=process=>({process,launch:{generation:randomUUID(),specDigest:'a'.repeat(64)}});

test('legacy adoption opens a handle first, proves a fresh native response, and keeps old row bytes',async()=>{
  const paths=await fixture(), h=actor(), events=[], live=row(processIdentity), before=structuredClone(live);
  const g=generationHandles({paths,handles:{open:()=>{events.push('open');return h;}},prove:async()=>{events.push('handshake');return {state:'verified'};}});
  assert.equal((await g.adopt(live)).state,'owned');assert.deepEqual(events,['open','handshake']);
  const receipt=JSON.parse(await readFile(actorReceipt(paths,live.launch.generation),'utf8'));assert.equal(receipt.filetime,filetime);
  assert.deepEqual(live,before);assert.equal(g.held(live),h);g.close();assert.equal(h.closes(),1);
  const reuse=actor('133841952001234999'), later=generationHandles({paths,handles:{open:()=>reuse},prove:()=>{throw Error('sealed receipt must compare exact birth');}});
  assert.equal((await later.adopt(live)).state,'gone');assert.equal(reuse.closes(),1);
});

test('hung legacy generation can retain custody only with matching WMI birth',async()=>{
  const paths=await fixture(), wrong=actor('133841952001234600'), live=row(processIdentity);
  const ambiguous=generationHandles({paths,handles:{open:()=>wrong},prove:async()=>assert.fail('A handshake cannot substitute for a legacy birth')});
  assert.equal((await ambiguous.adopt(live)).state,'unknown');assert.equal(ambiguous.held(live),null);assert.equal(wrong.closes(),1);
  const good=actor(), g=generationHandles({paths,handles:{open:()=>good}});
  assert.equal((await g.adopt(live)).state,'owned');assert.equal(g.held(live),good);g.close();
});

test('missing or changed adopt-only state cannot be initialized or mutated',async()=>{
  const paths=await fixture(), bad='a'.repeat(64);
  await assert.rejects(openState(paths,41071,{factoryFresh:true,adoptionStamp:bad}),/adoption receipt/);
  await assert.rejects(readFile(paths.state),{code:'ENOENT'});
  const store=await openState(paths,41071,{factoryFresh:true}), before=await readFile(paths.state);
  await assert.rejects(openState(paths,41071,{factoryFresh:true,adoptionStamp:bad}),/adoption receipt/);
  assert.deepEqual(await readFile(paths.state),before);
  await openState(paths,41071,{adoptionStamp:runtimeStamp(store.snapshot())});assert.deepEqual(await readFile(paths.state),before);
});
