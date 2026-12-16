import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {mkdir,mkdtemp,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {testScratch} from './scratch.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {openAuth} from '../lib/auth.mjs';
import {newInstance,openState} from '../lib/state.mjs';
import {serveHub} from '../lib/hub.mjs';

async function freePort(){
  const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(done=>s.close(done));return p;
}
const pause=ms=>new Promise(done=>setTimeout(done,ms));
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}

for(const scenario of ['slow ready','exit','hang','last probe'])test(`start operation is bounded without rejecting an alive cold generation (${scenario})`,{timeout:15000},async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,13)});
  const root=testScratch('late-start');await mkdir(root,{recursive:true});const home=await realpath(await mkdtemp(join(root,'fleet-')));
  const ports=new Set();while(ports.size<3)ports.add(await freePort());const [port,escapePort,publicPort]=ports;
  const paths=hubPaths(home), store=await openState(paths,port,{factoryFresh:true,factoryEscapePort:escapePort});
  await store.mutate(s=>{s.instances.web.autoStart=false;s.instances.base=newInstance({publicPort});s.profiles.base={};s.defaultWorkProfile='base';});
  const first=deferred(), startupAt=Date.now();
  const cap=180_000;
  const actor={pid:1234,creationKey:'1234',sessionId:1,ownerId:'fixture',executable:process.execPath,commandLine:'fixture'};
  let healthy=false, token=false, alive=true, launches=0, launchedGeneration;
  const seen=[], reconciled=[];
  const hub=await serveHub({home,port,adapter:{supported:true,inventory:async()=>({processes:[],uninspectablePids:[]})},authorizeTopology:async()=>null,
    profileRunner:async argv=>argv[1]==='runtime-release'?'0.2.2-rc.2':JSON.stringify({names:[],profiles:[]}),
    launchOps:({paths})=>({
      handle:()=>({active:()=>paths.profile==='base'&&launches===1&&alive}),preflight:async()=>{},prepare:async generation=>({generation,port:54102,digest:'a'.repeat(64)}),
      spawn:async({generation})=>{launches++;launchedGeneration=generation;return actor;},reconcile:async()=>{
        reconciled.push(Date.now()-startupAt);
        return alive?{state:'owned',identity:actor}:{state:'gone',code:'PROCESS_EXITED'};
      },probe:async()=>({healthy,rss:null}),
      handshake:async(_row,options)=>{
        if(paths.profile!=='base'||options?.skipHealth)return {state:'retry'};
        seen.push({at:Date.now()-startupAt,token});
        if(seen.length===1)first.resolve();if(seen.length===2)second.resolve();
        if(token){healthy=true;return {state:'verified'};}return {state:'retry'};
      },close(){},log:async()=>[]})});
  try{
    const origin=`http://127.0.0.1:${port}`, auth=await openAuth(paths,new URL(origin).host,{initialize:false});
    const call=(path,body)=>fetch(origin+path,{method:body?'POST':'GET',headers:{Cookie:auth.serviceCookie(),Origin:origin,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(4000)}).then(async r=>({status:r.status,value:await r.json()}));
    const start=await call('/api/v1/instances/base/actions',{action:'start'});assert.equal(start.status,202);
    const operation=async()=>{const result=await call(`/api/v1/operations/${start.value.operationId}`);assert.equal(result.status,200);return result.value;};
    const advance=ms=>t.mock.timers.setTime(startupAt+ms);
    const until=async predicate=>{
      for(let i=0;i<30;i++){
        const value=await operation();
        if(value.state!=='pending'||predicate(value))return value;
        await pause(80);
      }
      return operation();
    };
    const pendingAt=async ms=>{
      advance(ms);const value=await until(()=>seen.some(x=>x.at===ms));
      assert.equal(value.state,'pending',JSON.stringify({value,seen}));
      assert(seen.some(x=>x.at===ms),'Expected an actual pending-generation probe');
    };
    await first.promise;
    if(scenario==='exit'){alive=false;advance(400);}
    else {
      await pendingAt(60_500);
      if(scenario==='slow ready'){token=true;advance(90_000);}
      else {await pendingAt(cap-1000);token=scenario==='last probe';advance(cap);}
    }
    const receipt=await until(()=>false);
    t.diagnostic(JSON.stringify({receipt,probeTrace:seen,reconciled,launches}));
    assert.equal(launches,1);
    assert.equal(receipt.state,['slow ready','last probe'].includes(scenario)?'succeeded':'failed');
    if(scenario==='exit'){
      assert.equal(receipt.error.code,'START_PROCESS_EXITED');
      assert.equal(receipt.error.startIssue.generation,launchedGeneration);
      assert(reconciled.includes(400));
    }
    if(scenario==='hang')assert.equal(receipt.error.code,'START_ENDPOINT_UNVERIFIED');
    if(scenario==='hang'||scenario==='last probe')assert.equal(seen.at(-1)?.at,cap);
  }finally{await hub.close({switching:true});}
});
