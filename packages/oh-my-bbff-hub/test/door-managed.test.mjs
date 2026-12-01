import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {doorManagement} from '../lib/door-managed.mjs';
import {openDevices} from '../lib/remote/devices.mjs';
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));

test('the existing device ledger must validate before any staging or Scheduler actions',async()=>{
  await mkdir(area,{recursive:true});const home=await mkdtemp(join(area,'preflight-')),paths=hubPaths(home);await mkdir(paths.auth,{recursive:true});
  const saved={home,config:{hubPort:43290},exe:process.execPath,entry:join(home,'fixture.js')}, state={instances:{}};
  const calls=[], stop=new Error('stage witness');
  const door=doorManagement(home,{}, {stage:async()=>{calls.push('stage');throw stop;},service:()=>assert.fail('Unexpected scheduler call')});
  await writeFile(paths.deviceState,'{');
  await assert.rejects(door.configure(saved,state),/invalid or unreadable device ledger/i);
  assert.deepEqual(calls,[]);assert.equal(await readFile(paths.deviceState,'utf8'),'{');
  await writeFile(paths.deviceState,JSON.stringify({version:1,devices:[],pairings:[],sessions:[]}));
  await assert.rejects(door.configure(saved,state),/invalid or unreadable device ledger/i);assert.deepEqual(calls,[]);
  const writer=await openDevices(paths);await writer.pair((await writer.issue({name:'Fixture',access:'web'})).code);
  await assert.rejects(door.configure(saved,state),e=>e===stop);assert.deepEqual(calls,['stage']);
});
