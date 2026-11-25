import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile, readdir} from 'node:fs/promises';
import {isAbsolute, join, basename, dirname, resolve} from 'node:path';
import { fileURLToPath } from 'node:url';
async function load(spec) {return import(spec).catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL(spec,import.meta.url).href)return {};throw e;});}
const paths=await load('../lib/hub-paths.js'), state=await load('../lib/state.mjs'), atomic=await load('../lib/atomic.mjs');
const artifactRoot=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
async function fixture(){await mkdir(artifactRoot,{recursive:true});const home=await mkdtemp(join(artifactRoot,'unit-state-')); assert.ok(isAbsolute(home)); return home;}
const port=41379;
test('home matches DSH tilde, unset and relative semantics',()=>{
  const home=resolve(artifactRoot,'fake-user'), cwd=resolve(home,'invoked');
  const r=(env)=>paths.resolveDshHome({env,homedir:()=>home,cwd});
  assert.equal(r({DSH_HOME:'  '}),join(home,'.dsh'));
  assert.equal(r({DSH_HOME:'~\\x'}),join(home,'x'));
  assert.equal(r({DSH_HOME:'a'}),join(cwd,'a'));
});
test('hub paths reject other profiles and path traversal',()=>{
  assert.throws(()=>paths.hubPaths(artifactRoot,'../web'),/profile/);
  const p=paths.hubPaths(artifactRoot);
  assert.deepEqual([basename(dirname(p.state)),basename(p.cwd)],[ 'hub','web']);
  assert.throws(()=>p.generation('../outside'),/generation/);
});
test('fresh initialized home stays stopped and one port owns its state',async()=>{
  const home=await fixture(), p=paths.hubPaths(join(home,'new-home'));
  const s=await state.openState(p,port);
  assert.equal(s.snapshot().instances.web.desired,'stopped');
  assert.equal(s.snapshot().instances.web.publicPort,null);
  assert.deepEqual(await readdir(p.cwd),[]);
  await assert.rejects(state.openState(p,port+1),/port/);
  const reopen=await state.openState(p,port); assert.equal(reopen.snapshot().homeId,s.snapshot().homeId);
});
test('concurrent state writers do not lose revisions and invalid state is preserved',async()=>{
  const p=paths.hubPaths(await fixture());
  const a=await state.openState(p,port), b=await state.openState(p,port);
  await Promise.all([a,b,a,b,a].map(s=>s.update(row=>row.retry.consecutiveFailures++)));
  const result=(await state.openState(p,port)).snapshot();
  assert.equal(result.revision,5);assert.equal(result.instances.web.retry.consecutiveFailures,5);
  await writeFile(p.state,'{"corrupt":'); await assert.rejects(state.openState(p,port),/state/i);
  assert.equal(await readFile(p.state,'utf8'),'{"corrupt":');
});
test('takes over only proven dead lock holder, never malformed or EPERM',async()=>{
  const name=join(await fixture(),'state'), lock=name+'.lock';
  const kill=(pid)=>{throw Object.assign(new Error(),{code:pid===1111?'ESRCH':'EPERM'});};
  await writeFile(lock,'1111\n'); assert.equal(await atomic.withFileLock(name,async()=>42,{kill}),42);
  for(const rec of ['2222\n','torn']){await writeFile(lock,rec);await assert.rejects(atomic.withFileLock(name,async()=>{}, {kill,waitMs:45}),/lock/i);assert.equal(await readFile(lock,'utf8'),rec);}
});
test('atomic rename failure leaves previous complete content',async()=>{
  const name=join(await fixture(),'state'); await writeFile(name,'prior');
  await assert.rejects(atomic.writeFileAtomic(name,'next',{rename:()=>{throw new Error('abort commit');}}),/abort commit/);
  assert.equal(await readFile(name,'utf8'),'prior');assert.deepEqual(await readdir(dirname(name)),['state']);
});
