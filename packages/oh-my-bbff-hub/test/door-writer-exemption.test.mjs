import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {doorReleasePaths} from '../lib/door-control.mjs';
import {excludeVerifiedDoor} from '../lib/door-writer-exemption.mjs';
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));

test('only verified door PID and FILETIME can be removed from a writer snapshot',async()=>{
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'door-writer-'))), paths=hubPaths(home);
  const digest='a'.repeat(64), {entry}=doorReleasePaths(paths,digest), exe=process.execPath;
  const row={pid:87,creationKey:'639000000000000000',executable:exe,commandLine:`"${exe}" "${entry}" serve`,ownerId:' fixture',sessionId:2};
  const other={...row,pid:88}, observed={ownerId:row.ownerId,sessionId:row.sessionId,processes:[row,other]};
  const stamp={pid:row.pid,filetime:'134405989396434421',digest,port:41904}, reg={directoryLayout:'short',digest,port:41904,exe};
  const opts={home:()=>home,readRegistration:async()=>reg,readStatus:async()=>stamp};
  let reused=false, closed=0;
  const handles={open(pid,proof){assert.equal(pid,87);assert.deepEqual(proof,{filetime:stamp.filetime});return {active:()=>true,filetime:reused?'134405989396434422':stamp.filetime,metadata:()=>row,close:()=>closed++};}};
  assert.deepEqual((await excludeVerifiedDoor(observed,handles,opts)).processes,[other]);assert.equal(closed,1);
  reused=true;assert.equal(await excludeVerifiedDoor(observed,handles,opts),observed);assert.equal(closed,2);
  const noOpen={open:()=>assert.fail('Unbound receipt must not even open the process')};
  assert.equal(await excludeVerifiedDoor(observed,noOpen,{...opts,readStatus:async()=>({...stamp,digest:'b'.repeat(64)})}),observed);
});
