import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {validateHubConfig,refuseForeignDsh} from '../lib/managed.mjs';
import {buildArgv} from '../lib/launch.mjs';

test('setup uses a Web profile by default and layers user overlays in order',()=>{
 const home=resolve('.'), defaults=validateHubConfig({},home);
 assert.equal(defaults.profile,'web');assert.equal(defaults.hubPort,3079);assert.equal(defaults.gatePort,3080);assert.equal(defaults.heapMiB,undefined);
 assert.equal(validateHubConfig({gatePort:'auto'},home).gatePort,'auto');
 assert.throws(()=>validateHubConfig({legacyPort:3080},home),/unknown field/i);
 const c=validateHubConfig({profile:'work',hubPort:42979,gatePort:3081,heapMiB:4096,overlayFiles:['a.yml','b.yml']},home,'alternate');
 const a=buildArgv({shim:'shim',entry:'entry',overlay:'generation.yml',overlayFiles:c.overlayFiles,heapMiB:c.heapMiB,profile:c.profile,port:48100});
 assert.deepEqual(a.slice(a.indexOf('--profile'),a.indexOf('--host')),['--profile','alternate','--patch','generation.yml','--patch',resolve(home,'a.yml'),'--patch',resolve(home,'b.yml')]);
 for(const p of ['..','desktop','bbff-hub','a/b','__proto__','constructor'])assert.throws(()=>validateHubConfig({profile:p},home),/profile/i);
 assert.throws(()=>validateHubConfig({hubPort:3080},home),/port/i);
 assert.throws(()=>validateHubConfig({allowPid:123},home),/unknown field/i);
});
test('setup independently refuses any competing process but never echoes its command line',async()=>{
 const carrier={pid:1,creationKey:'1',commandLine:'node -secret unexpected',executable:'node.exe',ownerId:'A',sessionId:1};
 await refuseForeignDsh({inventory:async()=>({ownerId:'A',processes:[carrier]})},[carrier]);
 for(const x of [{...carrier,creationKey:'2'},{pid:40}]){
   await assert.rejects(refuseForeignDsh({inventory:async()=>({ownerId:'A',processes:[carrier,x]})},[carrier]),e=>e.code==='DSH_ALREADY_RUNNING'&&e.message.includes('Stop DSH first')&&!e.message.includes('secret'));
 }
});
