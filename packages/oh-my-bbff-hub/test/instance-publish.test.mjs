import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {nativeFixtureActors} from './native-fixture-actors.mjs';
import {randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {serveHub} from '../lib/hub.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {newInstance,openState} from '../lib/state.mjs';
import {runDoor,doorRegistrationPath,doorTaskName,readDoorStatus} from '../lib/door-control.mjs';
import {openDevices} from '../lib/remote/devices.mjs';
import {windowsAdapter} from '../lib/windows.mjs';
import {testScratch} from './scratch.mjs';
import {browserTestPort} from './browser-test-port.mjs';

function http(port,host,path,{origin,cookie,body,headers}={}){
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,method:body?'POST':'GET',headers:{Host:host,...(origin?{Origin:origin}:{}),...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{}),...headers},signal:AbortSignal.timeout(17000)},r=>{
      const chunks=[];r.on('data',x=>chunks.push(x));r.on('error',reject);r.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8');let value;try{value=JSON.parse(text);}catch{value=text;}resolve({status:r.statusCode,headers:r.headers,value});});
    });req.on('error',reject);req.end(body&&JSON.stringify(body));
  });
}

const nativeEntry=process.env.DSH_HUB_NATIVE_TEST_ENTRY;
for(const live of [false,true])test(live?'publish a running native profile, report restart required, then open through paired Door after explicit restart':'locally publish a later profile, allocate a collision-free port, and verify enable and disable at the real Door',{skip:process.platform!=='win32'||live&&!nativeEntry,timeout:420000},async t=>{
  const area=testScratch('instance-publish');await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'publish-'))), paths=hubPaths(home);
  const ports=[];while(ports.length<7)ports.push(await browserTestPort(ports));const [hubPort,doorPort,escapePort,basePort,rePort,aipPort,unitPort]=ports;
  const store=await openState(paths,hubPort,{factoryFresh:true,factoryEscapePort:escapePort});
  const hostname='publish-fixture.invalid', remoteOrigin=`https://${hostname}`;
  const declarations={listen:'local',public:[{role:'hub',origin:remoteOrigin}]};
  await store.mutate(s=>{s.instances.web.autoStart=false;
    for(const [profile,p,httpsPort] of [['base',basePort,8443],['re',rePort,2053],['aip',aipPort,2083],['SampleProfile',unitPort,null]]){
      s.instances[profile]=newInstance({publicPort:p,httpsPort});
      if(httpsPort){s.instances[profile].publish.enabled=true;declarations.public.push({role:'instance',profile,origin:`${remoteOrigin}:${httpsPort}`});}
    }
    s.defaultWorkProfile='base';s.connections=declarations;
  });
  const registration={schema:1,home,taskName:doorTaskName(home),digest:'a'.repeat(64),port:doorPort,exe:process.execPath,dshEntry:process.execPath,token:randomBytes(32).toString('base64url')};
  await writeFile(doorRegistrationPath(paths),JSON.stringify(registration));
  const door=await runDoor({paths,registration,serviceId:'1'.repeat(32)});let hub;
  const native=windowsAdapter(), actors=nativeFixtureActors(native), adapter={...native,inventory:async()=>({processes:[],uninspectablePids:[]})};
  t.after(async()=>{try{await hub?.close({switching:true});}finally{try{await actors.dispose();}finally{await door.close();}}});
  const entry=live?await realpath(nativeEntry):process.execPath, tmp=join(home,'tmp');await mkdir(tmp);
  const env={...process.env,DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:tmp,TMP:tmp,TMPDIR:tmp,DSH_TELEMETRY_DISABLED:'1'};
  if(live)await promisify(execFile)(process.execPath,[entry,'--profile','SampleProfile','--from-default-profile','web','--dump-config'],{cwd:home,env,windowsHide:true,timeout:30000,maxBuffer:4*1024*1024});
  hub=await serveHub({home,port:hubPort,entry,env,registration:{config:{},entry,exe:process.execPath},serviceId:'2'.repeat(32),adapter,authorizeTopology:async()=>null,launchOps:actors.launchOps,
    readPortPolicy:async()=>({excluded:[[2087,2087]],dynamic:[]}),profileRunner:async argv=>argv[1]==='runtime-release'?'0.2.2-rc.2':JSON.stringify({names:[],profiles:[]})});
  const localHost=`127.0.0.1:${hubPort}`, localOrigin=`http://${localHost}`, signed=await fetch(await hub.launchUrl(),{redirect:'manual'}), owner=signed.headers.getSetCookie()[0].split(';')[0];await signed.body?.cancel();
  const devices=await openDevices(paths), issued=await devices.issue({name:'Pair fixture',access:'operator'}), paired=await devices.pair(issued.code), cookie=devices.cookie(paired.sid,true).split(';')[0];
  const local=(path,body)=>http(hubPort,localHost,path,{origin:localOrigin,cookie:owner,body});
  const remote=(path,body)=>http(hubPort,hostname,path,{origin:remoteOrigin,cookie,body});
  const instances='/api/v1/instances', action=`${instances}/SampleProfile/publish`;
  const card=async(send=local)=>(await send(instances)).value.instances.find(r=>r.profile==='SampleProfile');
  const config=async()=>JSON.parse(await readFile(paths.state,'utf8'));
  const doorRoutes=async()=>JSON.parse(await readFile(join(paths.run,'routes.json'),'utf8'));
  async function ready(what){
    const sent=await local(`${instances}/SampleProfile/actions`,{action:what});
    assert.equal(sent.status,202,JSON.stringify(sent.value));let operation;
    for(const end=Date.now()+185000;Date.now()<end;){
      operation=(await local(`/api/v1/operations/${sent.value.operationId}`)).value;
      if(operation.state==='failed')assert.fail(JSON.stringify(operation));
      const observed=await card();if(operation.state==='succeeded'&&observed.status==='READY')return observed;
      await delay(250);
    }
    assert.fail(JSON.stringify({operation,card:await card(),logs:(await local(`${instances}/SampleProfile/logs?lines=50`)).value}));
  }
  if(live)await ready('start');
  const before=await config(), row=await card();
  assert.equal((await remote(instances)).status,200,'paired request reaches the Hub before being refused');
  const remoteRefusal=await remote(action,{enabled:true,expectedRevision:row.settingsRevision});
  assert.equal(remoteRefusal.status,403,JSON.stringify(remoteRefusal.value));assert.equal(remoteRefusal.value.code,'LOCAL_ONLY');
  const {openAuth}=await import('../lib/auth.mjs'), signer=await openAuth(paths,localHost,{initialize:false});
  const servicePost=await http(hubPort,localHost,action,{origin:localOrigin,cookie:signer.serviceCookie(),body:{enabled:true,expectedRevision:row.settingsRevision}});
  assert.equal(servicePost.status,403);assert.equal(servicePost.value.code,'LOCAL_ONLY');
  assert.equal(row.can.publish,true);
  assert.equal((await local(action,{enabled:true,expectedRevision:'stale'})).status,409);
  assert.deepEqual(await config(),before);
  const enabled=await local(action,{enabled:true,expectedRevision:row.settingsRevision});assert.equal(enabled.status,200,JSON.stringify(enabled));
  const updated=await config(), published=await card(remote), authority=`${hostname}:2096`;
  assert.deepEqual(updated.instances.SampleProfile.launch,before.instances.SampleProfile.launch,'the toggle must not restart this instance');
  assert.deepEqual(updated.instances.SampleProfile.publish,{enabled:true,httpsPort:2096,...(live?{restartGeneration:before.instances.SampleProfile.launch.generation}:{})});
  assert.deepEqual(updated.connections.public.at(-1),{role:'instance',profile:'SampleProfile',origin:`https://${authority}`});
  assert.deepEqual(published.publish,{state:'on',url:`https://${authority}/`,lastError:null,httpsPort:2096,...(live?{restartRequired:true}:{})});
  assert.equal(published.can.publish,false);
  assert.equal((await doorRoutes()).routes.find(r=>r.profile==='SampleProfile').authorities[0],authority);
  if(live){
    assert.equal(published.can.open,false);assert.equal(published.openUnavailableReason,'PUBLISH_RESTART_REQUIRED');
    assert.equal((await remote(`${instances}/SampleProfile/open`,{})).status,409);
    const restarted=await ready('restart');assert.notEqual(restarted.pid,row.pid);assert.equal((await card(remote)).can.open,true);
    const landing=await http(unitPort,authority,'/',{cookie,headers:{Accept:'text/html'}});assert.equal(landing.status,303);assert.match(landing.headers.location,/^\/_bbff\/launch\//);
    const login=await http(unitPort,authority,landing.headers.location,{cookie,headers:{Accept:'text/html'}});assert.equal(login.status,303);
    const nativeCookie=login.headers['set-cookie'].find(c=>c.startsWith('dsh-auth-')).split(';')[0];
    assert.equal((await http(unitPort,authority,login.headers.location,{cookie:cookie+'; '+nativeCookie,headers:{Accept:'text/html'}})).status,200);
    await readyStop();
  }else assert.equal((await http(unitPort,authority,'/api/session/list',{cookie})).status,503,'paired remote authority reaches Door instead of being forbidden; backend intentionally stopped');
  async function readyStop(){
    const sent=await local(`${instances}/SampleProfile/actions`,{action:'stop'});assert.equal(sent.status,202);
    for(const end=Date.now()+30000;Date.now()<end;){
      const op=(await local(`/api/v1/operations/${sent.value.operationId}`)).value;
      if(op.state==='succeeded')return;if(op.state==='failed')assert.fail(JSON.stringify(op));await delay(200);
    }
    assert.fail('Stop did not settle');
  }
  assert.equal((await local(action,{enabled:false,expectedRevision:row.settingsRevision})).status,409);
  const beforeDisable=await card(), beforeDisableState=await config(), doorBefore=await readDoorStatus(paths);
  const disabled=await local(action,{enabled:false,expectedRevision:beforeDisable.settingsRevision});assert.equal(disabled.status,200,JSON.stringify(disabled));
  const final=await config(), routes=await doorRoutes(), confirmed=await readDoorStatus(paths);
  assert.deepEqual(final.instances.SampleProfile.publish,{enabled:false,httpsPort:2096});
  assert.deepEqual(final.connections,before.connections);assert.deepEqual(routes.routes.find(r=>r.profile==='SampleProfile').authorities,[]);
  assert.equal((await http(unitPort,authority,'/api/session/list',{cookie})).status,403,'old externally forwarded authority is no longer accepted');
  assert.equal((await card()).publish.httpsPort,2096);
  assert.equal(confirmed.filetime,doorBefore.filetime);assert.equal(confirmed.pid,doorBefore.pid);
  assert.deepEqual(final.instances.SampleProfile.launch,beforeDisableState.instances.SampleProfile.launch);
  const reenabled=await local(action,{enabled:true,expectedRevision:(await card()).settingsRevision});
  assert.equal(reenabled.status,200,JSON.stringify(reenabled.value));assert.equal(reenabled.value.instance.publish.httpsPort,2096);
});
