import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {withHubRun} from './hub-run.mjs';

// Small lifecycle contract test. Never touches a real gate run or its cache.
const artifacts=await fs.realpath(new URL('../../.dsh/artifacts/',import.meta.url));
const scope=join(artifacts,'hub-gate-hygiene');await fs.mkdir(scope,{recursive:true});
const area=await fs.mkdtemp(join(await fs.realpath(scope),'unit-'));
const commit='1'.repeat(40), params={area,commit,label:'lifecycle',reproduce:'node scripts/test-hub-run.mjs'};
const external=join(area,'untouched');await fs.mkdir(external);await fs.writeFile(join(external,'sentinel'),'owner');
let go, started;const released=new Promise(r=>go=r), entered=new Promise(r=>started=r);
try{
  const first=withHubRun({...params,keepPayload:true},async({payload,evidence,certifyClosed})=>{
    const installed=join(payload,'node_modules');await fs.mkdir(installed);await fs.writeFile(join(installed,'module'),'fixture payload');
    await fs.symlink(external,join(payload,'linked-store'),process.platform==='win32'?'junction':'dir');
    await fs.writeFile(join(evidence,'gate.json'),'{"result":"old"}');
    started();await released;certifyClosed();
  });
  await entered;
  try{await assert.rejects(withHubRun(params,()=>{throw Error('Concurrent body must not run');}),{code:'EEXIST'});}finally{go();}
  const debug=await first;assert.equal(debug.report.debugRetained,true);assert(debug.report.overThresholdObjects>0);assert.equal(debug.report.bytesCleaned,0);
  await assert.rejects(withHubRun(params,async({payload,evidence,certifyClosed})=>{
    await fs.writeFile(join(payload,'one.tgz'),'recreated');await fs.writeFile(join(evidence,'failure.log'),'evidence');certifyClosed();throw Error('Intended test failure');
  }),/Intended test failure/);
  assert.equal(await fs.readFile(join(external,'sentinel'),'utf8'),'owner');
  assert.deepEqual(JSON.parse(await fs.readFile(join(debug.evidence,'prior-gate.json'),'utf8')),{result:'old'});
  await assert.rejects(fs.lstat(join(debug.run,'payload')),{code:'ENOENT'});
  const failed=JSON.parse(await fs.readFile(join(debug.evidence,'hygiene.json'),'utf8'));assert(!failed.testPassed&&failed.custodyVerified&&failed.bytesCleaned>=23&&failed.overThresholdObjects===0);
  const next=await withHubRun(params,async({evidence,certifyClosed})=>{await fs.writeFile(join(evidence,'gate.json'),'{"result":"new"}');certifyClosed();});
  assert.equal(next.run,debug.run);assert.equal(next.report.overThresholdObjects,0);assert.equal(await fs.readFile(join(next.evidence,'failure.log'),'utf8'),'evidence');
  const held={...params,label:'unverified'};
  await assert.rejects(withHubRun(held,async({payload})=>fs.writeFile(join(payload,'keep.txt'),'custody not proven')),/prove fixture custody/);
  await assert.rejects(withHubRun(held,()=>{throw Error('Must not rerun');}),/may still be in use/);
  console.log('PASS: rerun, exclusive lock, exact cleanup, junction containment, debug opt-out, failure and fail-closed custody');
}finally{
  // This tiny self-test owns the entire newly created tree and no children.
  assert.equal(dirname(area),await fs.realpath(scope));assert.match(area,/[\\/]unit-[A-Za-z0-9]+$/);
  await fs.rm(area,{recursive:true});
}
