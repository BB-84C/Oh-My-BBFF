import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {setTimeout as delay,setImmediate as tick} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {openInstanceDoor as openV1} from '../lib/door-runtime.mjs';
import {openInstanceDoor as openV2} from '../lib/door-runtime-v2.mjs';
import {openLinuxDoor as openPosix} from '../lib/linux-door-runtime.mjs';
import {openPosixRoutes} from '../lib/linux-door-routes.mjs';
import {doorLink,doorOpenable} from '../lib/door-link.mjs';
import {darwinServiceId} from '../lib/darwin-binding.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {openDevices} from '../lib/remote/devices.mjs';
import {actorReceipt} from '../lib/generation-handle.mjs';
import {legacyTicks} from '../lib/native-handle.mjs';

async function bind(){const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');return s;}
const release=s=>new Promise((ok,no)=>s.close(e=>e?no(e):ok()));
async function free(){const s=await bind(),n=s.address().port;await release(s);return n;}
const filetime='134405989396434421', birth='darwin:1a000000-a000-4000-8000-a00000000001:354', digest='a'.repeat(64);
async function partialFleet(open,runtime,platform){
  const area=resolve(process.env.DSH_HUB_NATIVE_TEST_SCRATCH??resolve(import.meta.dirname,'../../..','.test-artifacts'));
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'door-partial-'))), paths=hubPaths(home);
  const held=await bind(), blocked=held.address().port;
  let door,devices;
  try{
    for(const dir of paths.directories)await mkdir(dir,{recursive:true});
    const publicPort=await free(), backendPort=await free(), hubPort=await free(), port=await free();
    assert.equal(new Set([blocked,publicPort,backendPort,hubPort,port]).size,5);
    const ownServiceId=platform?darwinServiceId('door',home):'b'.repeat(32);
    const registration={digest,port,runtime,platform,token:'private-fixture-token'}, faults=[];
    const f={schema:1,digest,port,serviceId:ownServiceId,pid:50,...(platform?{birth}:{filetime})};
    devices=await openDevices(paths);
    const opts={paths,controlPort:port,onError:e=>{if(e.code!=='EADDRINUSE')faults.push(e);},
      handles:{open:()=>({active:()=>true,close(){}})},
      ...(platform?{isLive:()=>true,openRoutes:(p,fn)=>openPosixRoutes(p,fn,'darwin')}: {})};
    door=await open(opts);
    const status=()=>({...f,...door.status()});
    const generation=randomUUID(), specDigest='c'.repeat(64), identity={pid:23,creationKey:platform?birth:legacyTicks(filetime),platform:platform??'win32',ownerId:'fixture',sessionId:1,executable:'fixture',commandLine:'fixture'};
    const web={backendPort,publicPort,process:identity,launch:{generation,specDigest}}, escape={backendPort:null,publicPort:blocked,process:null,launch:null};
    if(!platform)await writeFile(actorReceipt(paths,generation),JSON.stringify({version:1,generation,specDigest,pid:identity.pid,filetime}));
    // The POSIX runtime reads its real route snapshot, even on the Windows
    // cross-platform test host. Only the preceding native birth is a fixture.
    const posixSnapshot={schema:1,platform:'darwin',revision:1,hubPort,remoteEntry:null,routes:[
      {profile:'web',publicBind:publicPort,backendPort,pid:identity.pid,generation,birth,logPath:paths.generation(generation).log,entryUrl:`http://127.0.0.1:${hubPort}/`,authorities:[]},
      {profile:'escape',publicBind:blocked,backendPort:null,pid:null,generation:null,birth:null,logPath:null,entryUrl:`http://127.0.0.1:${hubPort}/`,authorities:[]}]};
    const link=()=>doorLink(paths,{registration,devices,connectionConfig:{},onError:e=>faults.push(e),
      ...(platform?{publish:async()=>{await writeFile(join(paths.run,'darwin-routes.json'),JSON.stringify(posixSnapshot));return posixSnapshot;}}:{}),
      readStatus:async()=>({...status(),at:Date.now()}),request:async()=>new Response(JSON.stringify(status()))});
    const saved={schemaVersion:1,hubPort,homeId:'fixture',revision:2,instances:{web,escape}};
    const advance=async l=>{
      for(let n=0;n<120;n++){
        await l.sync(saved);await tick();if(faults.length)throw faults[0];
        if(doorOpenable(l,'web',web))return;
        await delay(25);
      }
      const raw=await readFile(join(paths.run,platform?'darwin-routes.json':'routes.json'),'utf8');
      assert.fail(`Healthy Web never opened beside occupied slot: ${JSON.stringify({door:door.status(),routes:JSON.parse(raw).routes.map(r=>({profile:r.profile,hasGeneration:!!r.generation}))})}`);
    };
    const first=link();await advance(first);assert.equal(door.status().ports.includes(blocked),false);assert.equal(doorOpenable(first,'escape',escape),false);
    const restartedHub=link();assert.equal(doorOpenable(restartedHub,'web',web),false);await advance(restartedHub);
    assert.equal(door.status().ports.includes(blocked),false);assert.equal(doorOpenable(restartedHub,'escape',escape),false);
  }finally{try{await door?.close();await devices?.close?.();}finally{await release(held);await rm(home,{recursive:true});}}
}

test('Windows Door v1 opens other profiles beside an occupied port after start and Hub restart',()=>partialFleet(openV1,1));
test('Windows Door v2 opens other profiles beside an occupied port after start and Hub restart',()=>partialFleet(openV2,2));
test('POSIX Door opens other profiles beside an occupied port after start and Hub restart',()=>partialFleet(openPosix,2,'darwin'));
