import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {inlineArchiveOverlay,assertArchiveOverlay,archivePolicyFor} from '../lib/dreaming-archive-policy.mjs';
import {overlayFor} from '../lib/partition-launch.mjs';

const scratch=resolve(process.env.DSH_HUB_NATIVE_TEST_SCRATCH??resolve(import.meta.dirname,'../../../../.dsh/artifacts/next-gen-hub/multi-profile/rehearsal/archive-policy'));
assert.match(scratch,/[\\/]\.dsh[\\/]artifacts[\\/](?:next-gen-hub[\\/]multi-profile[\\/]rehearsal[\\/]|hub-cross-platform[\\/]win-[0-9a-f]{12}-[a-z0-9-]+[\\/]native-scratch$)/i);

test('legacy Memory and a failed optional capability probe keep the worker overlay unchanged',async()=>{
  const {probeDreamingArchiveCapability}=await import('../lib/dreaming-archive-policy.mjs');
  const profile='bbff-dreaming', warnings=[], observe=e=>warnings.push(e);
  const expected=['profiles','dreaming-archive-capability',profile];
  assert.equal(await probeDreamingArchiveCapability(async args=>{assert.deepEqual(args,expected);return 'false';},profile,observe),false);
  assert.deepEqual(warnings,[],'an older Memory normally does not advertise the capability');
  assert.equal(await probeDreamingArchiveCapability(async()=>{throw Object.assign(Error('sensitive input'),{code:'COMPOSITION_UNVERIFIED'});},profile,observe),false);
  assert.equal(await probeDreamingArchiveCapability(async()=>'{"unexpected":true}',profile,observe),false);
  assert.equal(await probeDreamingArchiveCapability(async()=>'true',profile,observe),true);
  assert.equal(warnings.length,2);
  assert.match(warnings[0].message,/bbff-dreaming.*COMPOSITION_UNVERIFIED/);
  assert.doesNotMatch(warnings[0].message,/sensitive input/);
});

test('archive policy projects verified work roots, preserves inline config, and extends worker commissioning',async()=>{
  await mkdir(scratch,{recursive:true});const home=await realpath(await mkdtemp(join(scratch,'archive-'))), base=join(home,'storages'), research=join(home,'profiles','research','storages');
  for(const dir of [base,research])await mkdir(dir,{recursive:true});
  const spec={defaultProfile:'base',workspaceRules:[{path:join(home,'work'),profile:'research'}],privateWorkspace:{path:join(home,'dream'),profile:'bbff-dreaming'}};
  const policy=await archivePolicyFor(home,spec,[{name:'base',storageRoot:base},{name:'research',storageRoot:research}]);
  assert.deepEqual(policy,{schemaVersion:1,...spec,workProfiles:[{name:'base',storageRoot:base},{name:'research',storageRoot:research}]});
  await assert.rejects(archivePolicyFor(home,spec,[{name:'base',storageRoot:base},{name:'research',storageRoot:base}]),/ambiguous/);
  const input="- id: oh-my-bbff-memory\n  name: oh-my-bbff-memory/legacy\n  config:\n    retained: !!js 'ctx.get(\"profileContext\").name'\n";
  const patch=inlineArchiveOverlay(input,policy);assert.match(patch,/retained: !!js/);assertArchiveOverlay(patch,'oh-my-bbff-memory',policy);
  assert.throws(()=>assertArchiveOverlay(patch,'oh-my-bbff-memory',{...policy,defaultProfile:'research'}),/does not match/);
  const worker=overlayFor({name:'bbff-dreaming',role:'dreaming',armSchedules:true,commissioningId:'a'.repeat(64),commissioningResume:false,rolePatch:'- insert:\n    - id: bbff-memory-worker\n      name: oh-my-bbff-memory/dreaming'},{dreamingArchivePolicy:policy});
  assert.match(worker,/commissioningResume: false\n\s+dreamingArchivePolicy:/);
});
