import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {openDevices} from '../lib/remote/devices.mjs';
const {openDoorDevices}=await import('../lib/remote/door-devices.mjs').catch(e=>{
  if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/remote/door-devices.mjs',import.meta.url).href)return {openDoorDevices:openDevices};throw e;
});
const base=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));
async function fixture(options){
  await mkdir(base,{recursive:true});const paths=hubPaths(await mkdtemp(join(base,'ledger-')));await mkdir(paths.auth,{recursive:true});
  const writer=await openDevices(paths,options), grant=async name=>writer.pair((await writer.issue({name,access:'operator'})).code);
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


test('unchanged Door observes positive local revocations before aged rows are purged',async t=>{
  let now=10_000;const f=await fixture({now:()=>now}), door=await openDoorDevices(f.paths);t.after(()=>door.close());
  const legacy=await f.writer.localGrant();
  const sid='l.'+randomBytes(32).toString('base64url'), row=await f.writer.localSignIn(sid,{issue:true});
  const events=[];door.onRevoke(id=>events.push(id));
  await f.writer.revoke(row.id);await f.writer.revoke('local-owner');await door.refresh({force:true});
  const read=async()=>JSON.parse(await readFile(f.paths.deviceState,'utf8'));
  const before=await read();assert.equal(before.devices.find(d=>d.id===row.id).revokedAt,now);
  assert.ok(events.includes(row.id)&&events.includes('local-owner'));
  assert.equal(await door.authenticate(f.writer.cookie(legacy).split(';',1)[0]),null);
  now+=5001;await f.writer.localSignIn('l.'+randomBytes(32).toString('base64url'),{issue:true});
  const after=await read();assert.ok(!after.devices.some(d=>d.id===row.id||d.id==='local-owner'));assert.equal(after.revokedLocalGrants,undefined);
  assert.equal(await f.writer.localSignIn(sid),null);assert.equal(await f.writer.localSignIn(sid,{issue:true}),null);
  const sidecar=JSON.parse(await readFile(join(f.paths.auth,'local-grant-tombstones.json'),'utf8'));assert.equal(sidecar.length,1);
});
test('new local sign-in evicts the least-recently-used local grant, not a paired device',async()=>{
  let now=10000;const f=await fixture({now:()=>now}), rows=[];
  for(let i=0;i<16;i++){const sid='l.'+randomBytes(32).toString('base64url');rows.push({sid,device:await f.writer.localSignIn(sid,{issue:true})});now++;}
  await f.writer.localSignIn(rows[0].sid);now++;
  const active=await f.writer.localSignIn('l.'+randomBytes(32).toString('base64url'),{issue:true});assert.ok(active);
  assert.ok(await f.writer.localSignIn(rows[0].sid));assert.equal(await f.writer.localSignIn(rows[1].sid),null);
  assert.ok(await f.writer.authenticate(f.cookie(f.b)));assert.equal((await f.writer.list()).devices.filter(d=>d.kind==='local-sign-in'&&!d.revokedAt).length,16);
});
