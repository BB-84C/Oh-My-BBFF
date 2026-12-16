import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import * as runtime from '../lib/runtime-rebind.mjs';
import {testScratch} from './scratch.mjs';
import {mkdir,mkdtemp,writeFile,readFile,realpath,copyFile} from 'node:fs/promises';
import {nativeProfileRunner} from '../lib/profiles.mjs';
import {makeHttpServer} from '../lib/http.mjs';
import {once} from 'node:events';

test('a pending runtime fences browser actions and the MCP route but permits service verification and shutdown',async()=>{
  let port, pending=true, starts=0, mcpCalls=0, drains=0;
  const server=makeHttpServer({port:()=>port,runtimeBlocked:async()=>pending,runtimeStatus:async()=>({pending,exe:process.execPath}),serviceId:'owned-service',drain:async()=>{drains++;},
    auth:()=>({cookieValue:()=> 'service-session',renew:()=>null}),mcp:({res})=>{mcpCalls++;res.writeHead(204);res.end();},
    ctl:{view:()=>({profile:'web',status:'STOPPED'}),isBusy:()=>false,action:async()=>{starts++;}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');port=server.address().port;
  const origin=`http://127.0.0.1:${port}`;
  const get=(path,service=false)=>fetch(origin+path,{headers:{Cookie:'fixture=one',...(service?{'x-bbff-hub-service':'owned-service'}:{})}});
  const post=(path,body,service=false)=>fetch(origin+path,{method:'POST',headers:{Cookie:'fixture=one',Origin:origin,'Content-Type':'application/json',...(service?{'x-bbff-hub-service':'owned-service'}:{})},body:JSON.stringify(body)});
  try{
    const start='/api/v1/instances/web/actions';
    for(const path of [start,'/api/v1/profiles/bbff-dreaming/actions','/api/v1/cutover/repair','/mcp']){
      const response=await post(path,{action:'start'});assert.equal(response.status,409,path);assert.equal((await response.json()).code,'RUNTIME_REBIND_PENDING');
    }
    assert.equal(starts,0);assert.equal(mcpCalls,0);
    assert.equal((await get('/api/v1/hub/runtime')).status,403);
    assert.deepEqual(await (await get('/api/v1/hub/runtime',true)).json(),{pending:true,exe:process.execPath});
    pending=false;assert.equal((await post(start,{action:'start'})).status,202);assert.equal(starts,1);
    pending=true;assert.equal((await post('/api/v1/hub/shutdown',{},true)).status,202);assert.equal(drains,1);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('only the exact staged candidate committed to disk can lift its startup fence',async()=>{
  const root=testScratch('runtime-rebind');await mkdir(root,{recursive:true});const home=await realpath(await mkdtemp(join(root,'binding-'))), file=join(home,'runtime.json');
  const active={exe:process.execPath,entry:join(home,'legacy.js'),release:'0.2.2-rc.2'}, pair={exe:process.execPath,entry:join(home,'next.js'),release:'0.3.0-rc.1'};
  const pending={id:'f86cae64-ccf8-4838-a336-af9cd5ccc152',pair};
  await runtime.writeRuntimeBinding(file,{active,pending});
  assert.deepEqual(await runtime.readRuntimeBinding(file),{active,pending});
  assert.equal(await runtime.runtimeCommitObserved(file,pair),false);
  await runtime.writeRuntimeBinding(file,{active,pending:null});
  assert.equal(await runtime.runtimeCommitObserved(file,pair),false);
  await runtime.writeRuntimeBinding(file,{active:pair,pending:null});
  assert.equal(await runtime.runtimeCommitObserved(file,pair),true);
});

test('native package imports execute on the selected Node rather than the Hub carrier', {skip:process.platform!=='win32'},async()=>{
  const root=testScratch('runtime-rebind');await mkdir(root,{recursive:true});const home=await realpath(await mkdtemp(join(root,'node-proof-')));
  const nodeDir=join(home,'selected-node'), packages=join(home,'dsh','node_modules','@deepseek-ai'), entry=join(home,'dsh','bin.js');
  await mkdir(nodeDir);await copyFile(process.execPath,join(nodeDir,'node.exe'));await mkdir(packages,{recursive:true});await writeFile(entry,'');
  for(const [name,code] of [['dsh-app-boot',`import {basename,dirname,join} from 'node:path';export const PROFILES_DIR=basename(dirname(process.execPath));export const resolveProfileDir=(name,home)=>join(home,PROFILES_DIR,name);`],['dsh-official-bundles','export const PROFILE_TEMPLATES={web:{bundles:[]}};']]){
    const dir=join(packages,name);await mkdir(dir);await writeFile(join(dir,'package.json'),JSON.stringify({name,type:'module',exports:'./index.js'}));await writeFile(join(dir,'index.js'),code);
  }
  await writeFile(join(nodeDir,'selected-runtime-probe'),'fixture');
  const run=nativeProfileRunner({home,entry,dshNode:join(nodeDir,'node.exe')});
  assert.deepEqual(JSON.parse(await run(['profiles','list'])).names,['node.exe','selected-runtime-probe','web']);
  const layout=JSON.parse(await run(['profiles','custody-layout','base']));
  assert.equal(layout.source,join(nodeDir,'web'));assert.equal(layout.target,join(nodeDir,'base'));
});

test('a failed rebind cannot leave the candidate runtime active or services started',async()=>{
  const old={exe:'old',entry:'old'}, next={exe:'new',entry:'new'};
  for(const fail of ['prepare','start','verify','commit']){
    let record={active:old}, service=true, actions=[];
    const run=runtime.applyRuntimeRebind({old,next,
      check:async()=>{actions.push('check');},
      stop:async()=>{actions.push('stop');service=false;},
      stage:async()=>{actions.push('prepare');record={active:old,pending:next};if(fail==='prepare')throw Error(fail);},
      start:async()=>{actions.push('start');service=true;if(fail==='start')throw Error(fail);},
      verify:async()=>{actions.push('verify');if(fail==='verify')throw Error(fail);},
      commit:async()=>{actions.push('commit');if(fail==='commit')throw Error(fail);record={active:next};},
      restore:async()=>{assert.equal(service,false);record={active:old};},
    });
    await assert.rejects(run,new RegExp(fail));assert.deepEqual(record,{active:old});assert.equal(service,false);
  }
});

const state=()=>({instances:{base:{desired:'stopped',autoStart:false,launch:null,process:null,operation:null}},worker:{desired:'stopped',launch:null,process:null,operation:null}});
test('runtime rebind refuses any live generation, pending operation or restart policy before mutation',()=>{
  assert.doesNotThrow(()=>runtime.assertRebindStopped(state()));
  for(const value of [{desired:'running'},{autoStart:true},{launch:{generation:'old'}},{process:{pid:1}},{operation:{id:'queued'}}]){
    const s=state();Object.assign(s.instances.base,value);assert.throws(()=>runtime.assertRebindStopped(s),{code:'RUNTIME_REBIND_BUSY'});
  }
  const worker=state();worker.worker.process={pid:2};assert.throws(()=>runtime.assertRebindStopped(worker),{code:'RUNTIME_REBIND_BUSY'});
});
test('runtime rebind verifies actual canonical pair and refuses incompatible Node before calling rc.1',async()=>{
  const root=testScratch('runtime-rebind');await mkdir(root,{recursive:true});const home=await realpath(await mkdtemp(join(root,'pair-')));
  const exe=join(home,'node.exe'), packageDir=join(home,'dsh'), entry=join(packageDir,'lib','bin.js');await mkdir(join(packageDir,'lib'),{recursive:true});
  await writeFile(exe,'fixture');await writeFile(entry,'fixture');const manifest=join(packageDir,'package.json');
  const pack=version=>writeFile(manifest,JSON.stringify({name:'@deepseek-ai/dsh',version,bin:{dsh:'lib/bin.js'}}));
  await pack('0.3.0-rc.1');let nodeVersion='v24.22.1', live='0.3.0-rc.1', args=[];
  const run=async (binary,argv)=>{assert.equal(binary,exe);args.push(argv);return argv.length===1?nodeVersion:live;};
  await assert.rejects(runtime.validateRuntimePair({exe,entry},{run}),{code:'START_NODE_UNSUPPORTED'});assert.deepEqual(args,[['--version']]);
  nodeVersion='v24.24.0';const pair=await runtime.validateRuntimePair({exe,entry},{run});assert.deepEqual(pair,{exe,entry,release:live});
  live='0.2.2-rc.2';await assert.rejects(runtime.validateRuntimePair({exe,entry},{run}),{code:'RUNTIME_PAIR_UNVERIFIED'});
  await pack(live);nodeVersion='v24.22.1';assert.deepEqual(await runtime.validateRuntimePair({exe,entry},{run}),{exe,entry,release:live});
  const file=join(home,'runtime.json');await runtime.writeRuntimeBinding(file,{active:pair,pending:null});assert.deepEqual((await runtime.readRuntimeBinding(file)).active,pair);assert.match(await readFile(file,'utf8'),/0.3.0-rc.1/);
});
