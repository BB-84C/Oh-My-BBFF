import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {randomInt,randomUUID} from 'node:crypto';
import {serveHub} from '../lib/hub.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {newInstance} from '../lib/state.mjs';
const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p2/',import.meta.url));
async function port(){for(let i=0;i<64;i++){const p=randomInt(42000,49000),s=createServer();s.listen(p,'127.0.0.1');try{await once(s,'listening');}catch(e){if(e.code==='EADDRINUSE'||e.code==='EACCES')continue;throw e;}await new Promise(r=>s.close(r));return p;}throw Error('No browser-safe fixture port');}
for(const kind of ['workspace-moves','profile-escrow'])test(`an unreadable ${kind} receipt holds new work launches and returns the recovery guide`,async t=>{
  await mkdir(scratch,{recursive:true});const home=await realpath(await mkdtemp(join(scratch,'catalog-'))), paths=hubPaths(home);
  const hubPort=await port(), escapePort=await port();
  const dir=join(paths.run,kind,randomUUID());await mkdir(dir,{recursive:true});
  const broken=join(dir,'receipt.json');await writeFile(broken,'{"invalid":');
  await writeFile(paths.state,JSON.stringify({schemaVersion:2,revision:1,homeId:randomUUID(),profile:'web',escapeProfile:'web',hubPort,escapePort,
    topology:{phase:'fresh'},workspaceRules:[],defaultWorkProfile:'work',profiles:{},instances:{web:newInstance({publicPort:escapePort}),work:newInstance({autoStart:true}),peer:newInstance()}}));
  let workLaunch=0;
  const hub=await serveHub({home,port:hubPort,publicPort:escapePort,authorizeTopology:async facts=>{if(facts.role==='work')workLaunch++;return null;},adapter:{supported:false,inventory:async()=>({processes:[],uninspectablePids:[]})},profileRunner:async()=>JSON.stringify({profiles:[]})});
  t.after(()=>hub.close());
  const bootstrap=await fetch(await hub.launchUrl(),{redirect:'manual'}), Cookie=bootstrap.headers.get('set-cookie').split(';')[0], Origin=`http://127.0.0.1:${hubPort}`;
  await bootstrap.body?.cancel();assert.equal(bootstrap.status,303);
  const req=(path,body)=>fetch(Origin+path,{method:body?'POST':'GET',headers:{Origin,Cookie,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const response=await req('/api/v1/instances'), view=await response.json();assert.equal(response.status,200);
  for(const row of view.instances.filter(r=>r.role==='work')){assert.equal(row.status,'BLOCKED');assert.equal(row.can.start,false);assert.match(row.lastError,/recovery/i);}
  assert.equal(view.instances.find(r=>r.role==='escape').can.start,true);
  for(const path of ['/api/v1/workspaces/move/preview','/api/v1/workspaces/move','/api/v1/profiles/work/delete/preview','/api/v1/profiles/work/delete']){
    const r=await req(path,{}), result=await r.json();assert.equal(r.status,503,JSON.stringify(result));assert.equal(result.manualUrl,'/api/v1/cutover/manual');assert.match(result.message,/recovery/i);
  }
  assert.equal(workLaunch,0);assert.equal(await readFile(broken,'utf8'),'{"invalid":');
});
