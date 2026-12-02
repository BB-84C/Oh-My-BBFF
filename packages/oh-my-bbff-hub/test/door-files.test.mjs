import test from 'node:test';
import assert from 'node:assert/strict';
import {cp,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {hubPaths} from '../lib/hub-paths.js';
import {stageDoorFiles,verifyDoorFiles} from '../lib/door-files.mjs';
import {stageDoorV2} from '../lib/door-files-v2.mjs';
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));

test('the versioned door runtime is self-contained, stable, and refuses changed bytes',{skip:process.platform!=='win32',timeout:12000},async()=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'stage-')));await mkdir(paths.root,{recursive:true});
  const a=await stageDoorFiles(paths), b=await stageDoorFiles(paths);
  const expected=process.env.DSH_HUB_EXPECTED_DOOR_DIGEST;if(expected)assert.equal(a.digest,expected,'exact gate retains the production 0.7.0 staged Door hash');assert.deepEqual(b,a);assert.ok(a.dir.startsWith(paths.root));
  const bytes=await readFile(a.entry);await writeFile(a.entry,Buffer.concat([bytes,Buffer.from('\n// fixture modification')]));
  await assert.rejects(verifyDoorFiles(paths,a.digest),/verification failed/);
});


const exec=promisify(execFile);
const homeOnly=['lib/state.mjs','lib/generation-handle.mjs','lib/remote/devices.mjs','lib/auth.mjs','lib/door-routes.mjs','lib/hub.mjs','web/app.mjs','scripts/service.ps1','lib/hub-paths.js','lib/remote/gate.mjs'];
const allowed=['bin/bbff-door.mjs','lib/door-contract.mjs','lib/door-paths.js','lib/door-control.mjs','lib/door-files.mjs','lib/door-route-reader.mjs','lib/door-runtime.mjs','lib/private-snapshot.mjs','lib/native-route.mjs','lib/native-handle.mjs','lib/native-handshake.mjs','lib/remote/door-devices.mjs','lib/remote/door-gate.mjs','lib/atomic.mjs','lib/storage-atomic.js'];

test('the real door entry resolves only door runtime modules and pinned dependencies',{skip:process.platform!=='win32',timeout:16000},async()=>{
  await mkdir(area,{recursive:true});const root=await mkdtemp(join(area,'door-graph-')), paths=hubPaths(root);await mkdir(paths.root,{recursive:true});
  const stage=await stageDoorFiles(paths), hook=join(root,'graph.cjs');
  await writeFile(hook,`const {registerHooks}=require('node:module'),{fileURLToPath}=require('node:url'),{relative}=require('node:path');
const stage=${JSON.stringify(stage.dir)};const allowed=new Set(${JSON.stringify(allowed)});
registerHooks({resolve(specifier,context,next){const found=next(specifier,context);const parent=context.parentURL;
if(found.url.startsWith('file:')&&(parent?.startsWith('file:')||found.url.endsWith('/bbff-door.mjs'))){
const path=relative(stage,fileURLToPath(found.url)).replaceAll('\\\\','/');
if(!allowed.has(path)&&!path.startsWith('node_modules/'))throw Error('Unexpected door import '+path);
}return found;}});`);
  const {stdout}=await exec(process.execPath,['--require',hook,stage.entry,'service-home'],{windowsHide:true,env:{...process.env,DSH_HOME:root},timeout:8000});
  assert.equal(JSON.parse(stdout),root);
  for(const file of homeOnly)await assert.rejects(readFile(join(stage.dir,file)),{code:'ENOENT'});
});

test('a counterfactual Hub-only release leaves the actual staged door hash unchanged',{skip:process.platform!=='win32',timeout:25000},async()=>{
  await mkdir(area,{recursive:true});const root=await mkdtemp(join(area,'door-hub-only-')), paths=hubPaths(join(root,'home'));
  await mkdir(paths.root,{recursive:true});const first=await stageDoorFiles(paths);
  const src=fileURLToPath(new URL('../',import.meta.url)), release=join(root,'candidate');await mkdir(release);
  for(const piece of ['lib','bin','scripts','web','package.json'])await cp(join(src,piece),join(release,piece),{recursive:true});
  for(const dependency of ['yaml','koffi',`@koromix/koffi-win32-${process.arch}`]){
    const d=join(release,'node_modules',dependency);await mkdir(dirname(d),{recursive:true});
    await cp(await realpath(join(src,'node_modules',dependency)),d,{recursive:true});
  }
  const manifest=join(release,'package.json'), meta=JSON.parse(await readFile(manifest,'utf8'));meta.version='99.0.0';await writeFile(manifest,JSON.stringify(meta));
  for(const relative of homeOnly){const f=join(release,relative);await writeFile(f,Buffer.concat([await readFile(f),Buffer.from('\n// independent management release\n')]));}
  const {stageDoorFiles:releaseStage}=await import(pathToFileURL(join(release,'lib','door-files.mjs')).href);
  const next=await releaseStage(paths);assert.equal(next.digest,first.digest);assert.equal(next.dir,first.dir);
});


test('LAN capability stages a distinct self-contained Door without changing the default digest',{skip:process.platform!=='win32'},async()=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'door-v2-')));await mkdir(paths.root,{recursive:true});
  const v1=await stageDoorFiles(paths), v2=await stageDoorV2(paths);
  assert.notEqual(v2.digest,v1.digest);assert.deepEqual(await stageDoorV2(paths),v2);assert.deepEqual(await stageDoorFiles(paths),v1);
  await verifyDoorFiles(paths,v1.digest);await verifyDoorFiles(paths,v2.digest);
  const {parseDoorRoutesV2}=await import(pathToFileURL(join(v2.dir,'lib','door-route-reader-v2.mjs')).href);
  assert.equal(typeof parseDoorRoutesV2,'function');
});
