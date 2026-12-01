import test from 'node:test';
import assert from 'node:assert/strict';
import {advisoryScan} from '../lib/advisory-scan.mjs';
import {servingDsh} from '../lib/native-inventory.mjs';
import {multiTailscaleControl} from '../lib/remote/tailscale.mjs';
import {fileURLToPath} from 'node:url';

test('every waiting profile shares a five-minute advisory scan including failures',async()=>{
  let now=0, samples=0, fail=false;
  const scans=advisoryScan(()=>{samples++;if(fail)throw Error('unavailable');return {sample:samples};},{now:()=>now});
  await Promise.all(Array.from({length:15},()=>scans.read()));assert.equal(samples,1);
  now=299999;await scans.read();assert.equal(samples,1);
  now=300000;fail=true;await assert.rejects(scans.read(),/unavailable/);await scans.read();assert.equal(samples,2);
  assert.equal(scans.status().stale,true);assert.deepEqual(scans.value(),{sample:1});
  now=600000;fail=false;await scans.read();assert.equal(samples,3);assert.equal(scans.status().stale,false);
});

test('native writer scan does not treat command-composition or dump invocations as serving',()=>{
  const row=commandLine=>({executable:'C:\\Tools\\node.exe',commandLine});
  const entry='"C:\\Tools\\@deepseek-ai\\dsh\\lib\\bin.js"';
  const dsh=args=>row(`"C:\\Tools\\node.exe" ${entry} ${args}`);
  assert.equal(servingDsh(dsh('base')),true);
  assert.equal(servingDsh(dsh('re')),true);
  assert.equal(servingDsh(dsh('--profile base')),true);
  assert.equal(servingDsh(dsh('--profile web plugin add package')),false);
  assert.equal(servingDsh(dsh('--profile re web')),true);
  assert.equal(servingDsh(dsh('--profile re --port 55322')),true);
  assert.equal(servingDsh(dsh('--profile re --dump-config')),false);
  assert.equal(servingDsh(dsh('bbff-hub setup')),false);
  assert.equal(servingDsh(row('node misc.mjs --port 55322')),false);
});

test('Serve route and pairing authorities do not depend on CLI or stale diagnostics',async()=>{
  let now=0,calls=0;
  const policy=[{role:'hub',enabled:true,port:443,target:'http://127.0.0.1:3079'},{role:'web',profile:'base',port:8443,enabled:true,target:'http://127.0.0.1:3082'}];
  const control=multiTailscaleControl({hostname:'fixture.example',snapshotDir:fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url)),getPolicy:()=>policy,portRules:()=>({}),now:()=>now,run:async()=>{calls++;throw Error('Serve unavailable');}});
  for(let tick=0;tick<15;tick++){
    now+=2500;await control.status({local:true,passive:true});
    assert.equal(control.route('hub').authority,'fixture.example');assert.equal(control.route('web','base').authority,'fixture.example:8443');
  }
  assert.equal(calls,0);await control.status({local:true});await control.status({local:true});assert.equal(calls,1);
  assert.equal(control.route('web','base').authority,'fixture.example:8443');
  policy[1].enabled=false;assert.equal(control.route('web','base'),null);
});
