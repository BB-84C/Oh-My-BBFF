import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {testScratch} from './scratch.mjs';
import * as catalogue from '../lib/model-catalogue.mjs';
import {makeProfileSetup} from '../lib/profile-setup.mjs';
import {createLaunchOps} from '../lib/launch.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {cutoverNative} from '../lib/cutover-native.mjs';

async function owned(name){const root=testScratch('hub010-review');await mkdir(root,{recursive:true});return realpath(await mkdtemp(join(root,name+'-')));}

test('repeated profile-setup GETs never probe CLI or fetch a live base release',async()=>{
  const home=await owned('poll'), may=await owned('sessions');let launches=0,handshakes=0,baseFetches=0,now=0;
  const release='0.2.2-rc.5', row={launch:{generation:'one'},process:{},backendPort:48100};
  const snapshot=()=>({schemaVersion:1,profile:'base',instances:{base:row}});
  const observations=catalogue.makeModelCatalogue(()=>row,async()=>{handshakes++;return {state:'verified',cookie:'fixture'};},{now:()=>now,request:async(url)=>{
    assert.equal(url,'http://127.0.0.1:48100/');baseFetches++;return new Response(`<script>globalThis["__DSH_BOOT__"] = ${JSON.stringify({rev:'r',entries:[],batches:[],release:{version:release}})}</script>`);
  }});
  await observations('base'); // native / succeeded; mock catalogue RPC is unavailable
  const packages=catalogue.makeBootstrapPackageSelector({current:()=>({key:'base',row}),launch:async()=>{launches++;return release;},cachedRelease:observations.cachedRelease,
    probeRelease:async()=>{baseFetches++;return release;}});
  await packages.prime();assert.deepEqual([launches,handshakes,baseFetches],[1,1,1]);
  const ui=makeProfileSetup({paths:{run:home},snapshot,selectPackages:packages.select,run:async()=>JSON.stringify({names:[],profiles:[]})});
  const get=()=>ui.call({method:'GET',path:'/api/v1/profile-setup',viewer:{local:true,session:may}});
  for(let i=0;i<12;i++){now+=2500;const [status,body]=await get();assert.equal(status,200);assert.equal(body.cleanSources.bbffVersion,'1.1.0');}
  assert.deepEqual([launches,handshakes,baseFetches],[1,1,1]);
  row.launch={generation:'two'};
  assert.equal((await get())[1].cleanSources.bbffVersion,null);
  assert.deepEqual([launches,handshakes,baseFetches],[1,1,1]);
  assert.equal((await packages.select({refresh:true})).umbrella,'1.1.0');
  assert.deepEqual([launches,handshakes,baseFetches],[2,1,2]);
});

test('refresh of the native launcher cannot clear the active pair during prepare',async()=>{
  const home=await owned('launch'),paths=hubPaths(home), bin=join(home,'bin.mjs');
  for(const dir of [paths.cwd,paths.profileDir,paths.overlays,paths.run])await mkdir(dir,{recursive:true});
  await writeFile(bin,"console.log(process.argv.includes('--version')?'0.2.2-rc.5': '[]')\n");
  let calls=0, unblock, entered;
  const gate=new Promise(r=>{unblock=r;}), waiting=new Promise(r=>{entered=r;});
  const adapter={supported:true,handles:{},entryPath:async()=>{if(++calls===2){entered();await gate;}return bin;},inventory:async()=>({processes:[],uninspectablePids:[]})};
  const ops=createLaunchOps({paths,adapter,entry:bin,hubPort:48101});
  const row={publicPort:null,backendPort:null,retry:{consecutiveFailures:0}};
  await ops.preflight(row);
  const refresh=ops.verifyNextLaunch(row);await waiting;
  try{
    const spec=await ops.prepare(randomUUID(),row);
    assert.equal(spec.exe,await realpath(process.execPath));assert.ok(spec.args.includes(bin));
  }finally{unblock();await refresh;ops.close();}
});

test('a null runtime binding on managed successor boot uses the registered pair',async()=>{
  const home=await owned('resume');
  const options={home,port:48102,registration:{config:{profile:'web'},entry:join(home,'registered-bin.js'),exe:process.execPath},adapter:{},runtime:null};
  const native=cutoverNative(options);
  assert.equal(typeof native.boot,'function');
});
