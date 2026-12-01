import test from 'node:test';
import assert from 'node:assert/strict';
import {createLaunchOps} from '../lib/launch.mjs';
import {makeSupervisor} from '../lib/supervisor.mjs';
import {competingWritersMessage,writerHint} from '../lib/writer-diagnostics.mjs';
const start='2026-12-01T10:15:00.000Z';
const foreign={pid:58152,executable:'C:\\Tools\\node.exe',commandLine:'node --require shim.cjs "C:\\Tools\\@deepseek-ai\\dsh\\lib\\bin.js" --profile recovery --port 5038 --patch "C:\\private\\secret.yaml"',creationKey:(621355968000000000n+BigInt(Date.parse(start))*10000n).toString()};

test('a fresh Start re-scans immediately after a writer refusal and the owner sees actionable but redacted identity',async()=>{
  let seen=[foreign], scans=0, prepared=0, clock=1;
  const adapter={supported:true,handles:{},inventory:async reason=>{assert.equal(reason,'launch');scans++;return {processes:seen};}};
  const real=createLaunchOps({paths:{home:'unused'},adapter});
  const row={desired:'running',retry:{consecutiveFailures:0,nextAttemptAtUtc:null,latched:false}};
  const sup=makeSupervisor({store:{snapshot:()=>({instances:{aip:row}}),update:async f=>f(row)},profile:'aip',now:()=>clock,ops:{
    preflight:async r=>{try{await real.preflight(r);}catch(e){if(e.code==='CONFLICT')throw e;}},
    prepare:async()=>{prepared++;return {port:40000,digest:'fixture'};},spawn:async()=>null}});
  await sup.action('start');assert.equal(sup.view().status,'BLOCKED');
  const text=sup.view().lastError;assert.match(text,/PID 58152.*dsh --profile recovery/);assert.ok(text.includes(start));
  assert.match(text,/stop the competing process, then press Start/i);assert.doesNotMatch(text,/secret|private|5038|shim/);
  seen=[];clock+=300;await sup.tick();assert.equal(scans,1,'steady tick still honors the blocked interval');
  await sup.action('start');assert.equal(scans,2);assert.equal(prepared,1);assert.equal(sup.view().status,'STARTING');
});
test('uninspectable writer is identified without inventing argv or birth',()=>{
  assert.match(competingWritersMessage([], [77]),/PID 77 \(DSH profile unavailable, start time unavailable\)/);
});


test('writer hint finds the profile after another option but not after positional arguments',()=>{
  const entry='node "C:\\Tools\\@deepseek-ai\\dsh\\lib\\bin.js"';
  const inspect=args=>writerHint({...foreign,commandLine:`${entry} ${args}`}).profile;
  assert.equal(inspect('--host 127.0.0.1 --patch "fixture name.yaml" --profile recovery --port 5300'),'recovery');
  assert.equal(inspect('--port=5300 --profile=aip'),'aip');
  assert.equal(inspect('--host 127.0.0.1 recovery --profile re'),'recovery');
});
