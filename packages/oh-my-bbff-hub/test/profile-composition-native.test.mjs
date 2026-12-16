import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {nativeProfileRunner} from '../lib/profiles.mjs';
import {testScratch} from './scratch.mjs';

const entry=process.env.DSH_HUB_NATIVE_TEST_ENTRY;
const exec=promisify(execFile);
test('native profile inspection resolves selected bundle layers without a manifest rewrite',{
  skip:!entry?'Set DSH_HUB_NATIVE_TEST_ENTRY to installed DSH native entry':false,timeout:70000,
},async()=>{
  const root=testScratch('native-profile-layers');await mkdir(root,{recursive:true});
  const home=await mkdtemp(join(root,'home-')), tmp=join(home,'tmp');await mkdir(tmp);
  const env={...process.env,DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp};
  await exec(process.execPath,[entry,'--profile','web','--dump-config'],{env,cwd:home,windowsHide:true,timeout:30000,maxBuffer:4*1024*1024});
  const dir=join(home,'profiles','web'), files=['package.json','cordis.patch.yml'];
  const before=await Promise.all(files.map(file=>readFile(join(dir,file))));
  const run=nativeProfileRunner({home,entry,dshNode:process.execPath,env});
  const facts=JSON.parse(await run(['profiles','composition-facts','web']));
  assert.deepEqual(facts.bundles.map(b=>[b.id,b.enabled]),[['@deepseek-ai/dsh-base',true],['@deepseek-ai/dsh-web-app',true]]);
  assert.ok(facts.bundleLayers.length>=2&&facts.bundleLayers.every(h=>/^[a-f\d]{64}$/.test(h)));
  assert.equal(typeof facts.versions['@deepseek-ai/dsh-workspace'],'string');
  assert.deepEqual(JSON.parse(await run(['profiles','widgets-routing','web'])),{widgetsRouting:false,widgetsInstalled:false,foreignSessionRoutingNoRevisionRestore:false});
  assert.equal(JSON.parse(await run(['profiles','dreaming-archive-capability','web'])),false);
  assert.deepEqual(await Promise.all(files.map(file=>readFile(join(dir,file)))),before);
});
