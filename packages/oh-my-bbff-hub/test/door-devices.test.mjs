import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {openDevices} from '../lib/remote/devices.mjs';
const {openDoorDevices}=await import('../lib/remote/door-devices.mjs').catch(e=>{
  if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/remote/door-devices.mjs',import.meta.url).href)return {openDoorDevices:openDevices};throw e;
});
const base=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));
async function fixture(){
  await mkdir(base,{recursive:true});const paths=hubPaths(await mkdtemp(join(base,'ledger-')));await mkdir(paths.auth,{recursive:true});
  const writer=await openDevices(paths), grant=async name=>writer.pair((await writer.issue({name,access:'operator'})).code);
  const a=await grant('fixture A'),b=await grant('fixture B');
  return {paths,writer,a,b,cookie:grant=>writer.cookie(grant.sid).split(';',1)[0]};
}
test('door keeps the last device facts while the ledger is missing and tears down only positive revocations',async t=>{
  const f=await fixture();let clock=0;
  const door=await openDoorDevices(f.paths,{now:()=>clock,wallNow:()=>99_000});t.after(()=>door.close?.());
  const events=[];door.onRevoke(id=>events.push(id));
  assert.equal((await door.authenticate(f.cookie(f.a))).id,f.a.device.id);
  const backup=f.paths.deviceState+'.fixture-original';await rename(f.paths.deviceState,backup);await door.refresh?.();clock=3000;
  assert.equal((await door.authenticate(f.cookie(f.a)))?.id,f.a.device.id,'temporary unreadability must not erase trusted devices');
  assert.deepEqual(events,[]);clock=10_001;assert.equal(await door.authenticate(f.cookie(f.a)),null);assert.deepEqual(events,[]);
  await rename(backup,f.paths.deviceState);await door.refresh?.();
  const before=await readFile(f.paths.deviceState);assert.ok(await door.authenticate(f.cookie(f.b)));assert.deepEqual(await readFile(f.paths.deviceState),before);
  await f.writer.revoke(f.a.device.id);assert.deepEqual(events,[],'read-only door is not the ledger writer');await door.refresh?.();
  assert.deepEqual(events,[f.a.device.id]);assert.equal(await door.authenticate(f.cookie(f.a)),null);assert.ok(await door.authenticate(f.cookie(f.b)));
});
test('a just-issued grant authenticates before the background watcher, with bounded refresh work',async t=>{
  const f=await fixture();let clock=0;const door=await openDoorDevices(f.paths,{now:()=>clock});t.after(()=>door.close());
  const first=await f.writer.pair((await f.writer.issue({name:'New device',access:'web'})).code);
  assert.equal((await door.authenticate(f.cookie(first)))?.id,first.device.id);
  const second=await f.writer.pair((await f.writer.issue({name:'Second new device',access:'web'})).code);
  assert.equal(await door.authenticate(f.cookie(second)),null,'miss reload is globally rate limited');
  clock=500;assert.equal((await door.authenticate(f.cookie(second)))?.id,second.device.id);
});

test('empty ledger, invalid rows and session pruning are not socket revocations',async t=>{
  const f=await fixture(), original=JSON.parse(await readFile(f.paths.deviceState,'utf8'));
  const door=await openDoorDevices(f.paths);t.after(()=>door.close?.());const events=[];door.onRevoke(id=>events.push(id));
  for(const x of [{version:1,devices:[],sessions:[],pairings:[]},{...original,devices:[{...original.devices[0],revokedAt:'not a date'}]}]){
    await writeFile(f.paths.deviceState,JSON.stringify(x));await door.refresh?.({force:true});assert.ok(await door.authenticate(f.cookie(f.a)));assert.deepEqual(events,[]);
  }
  await writeFile(f.paths.deviceState,JSON.stringify({...original,sessions:original.sessions.filter(s=>s.id!==f.a.device.id)}));await door.refresh?.({force:true});
  assert.equal(await door.authenticate(f.cookie(f.a)),null);assert.ok(await door.authenticate(f.cookie(f.b)));assert.deepEqual(events,[]);
});
