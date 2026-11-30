import {once} from 'node:events';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {hubPaths,resolveDshHome,HUB_PORT} from './hub-paths.js';
import {isPort,openState,validateState} from './state.mjs';
import {windowsAdapter} from './windows.mjs';
import {createLaunchOps} from './launch.mjs';
import {makeSupervisor} from './supervisor.mjs';
import {openAuth} from './auth.mjs';
import {makeHttpServer} from './http.mjs';
import {serviceReceipt,validServiceId} from './service.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {openDevices} from './remote/devices.mjs';
import {createGate,listenPublic} from './remote/gate.mjs';
import {registerRelay,startRelayRoutes,tailscalePlan} from './remote/transports.mjs';
import {WORKER,openPartition,partitionStartup,privateWorkerPaths,workerSecret,peerOf} from './partition-launch.mjs';

export async function readSettings(home=resolveDshHome()){
  const paths=hubPaths(home);
  const item=await lstat(paths.state);
  if(!item.isFile()||item.isSymbolicLink())throw Error('Invalid Hub state file');
  return validateState(JSON.parse(await readFile(paths.state,'utf8')));
}
export async function createOpenUrl(home=resolveDshHome()){
  const settings=await readSettings(home), authority=`127.0.0.1:${settings.hubPort}`;
  const auth=await openAuth(hubPaths(home),authority,{initialize:false});
  return `http://${authority}/?token=${await auth.mint()}`;
}
export async function serveHub({home=resolveDshHome(),port=HUB_PORT,adapter=windowsAdapter(),onError=()=>{},serviceId,publicPort,relay,tailscale,partition,localCutover,...options}={}){
  if(!isPort(port)||[3080,3081].includes(port))throw Error('Invalid Hub port');
  if(localCutover&&(partition||relay||publicPort!==undefined||tailscale||!isPort(localCutover.gatePort)||[port,3079,3081].includes(localCutover.gatePort)||!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(localCutover.hostname??'')))throw Error('Invalid single-profile local cutover');
  const requestedTailnet=localCutover?{hostname:localCutover.hostname,hubHttpsPort:8443}:tailscale;
  if(serviceId!==undefined&&(!adapter.supported||!validServiceId(serviceId)))throw Error('Invalid Windows service identity');
  let paths,store,auth,supervisor,worker,ops,devices,gate,gatePort,tunnels,bindGate;
  const startup=partitionStartup();
  const controlRoutes=new Map(), webRoutes=new Map(), relayState=new Map();
  function addRoutes(control,web){
    if(controlRoutes.has(control.authority)||webRoutes.has(web.authority)||controlRoutes.has(web.authority)||webRoutes.has(control.authority)||control.authority===web.authority)throw Error('Duplicate published authority');
    controlRoutes.set(control.authority,web);webRoutes.set(web.authority,web);
  }
  const ready=()=>{const r=store?.snapshot().instances.web;return r?.launch&&r.process&&supervisor?.view().status==='READY'&&!supervisor.isActionPending()?r:null;};
  const api=makeHttpServer({port:()=>port,auth:()=>auth,revision:()=>store?.snapshot().revision??null,onError,serviceId,drain:()=>close(),
    devices:()=>devices,remote:()=>({modeStates:{tailscale:requestedTailnet?'planned':'disabled',relay:relay?(relayState.get('hub')&&relayState.get('web')?'connected':'connecting'):'disabled'},authorities:gatePort?[`127.0.0.1:${gatePort}`]:[],web:{publicPort:gatePort??null,publicUrl:gatePort?`http://127.0.0.1:${gatePort}`:null,transports:[...webRoutes.values()].map(route=>route.origin)},restartRequired:false,lastError:null}),
    published:host=>{const web=controlRoutes.get(host);return web&&{authority:host,scheme:web.scheme};},
    openInstance:async (generation,authority)=>{
      const r=ready();if(!r)return null;
      if(generation===undefined)return {generation:r.launch.generation};
      if(r.launch.generation!==generation)return null;
      const external=controlRoutes.get(authority);
      if(external)return {location:external.origin+'/'};
      const result=gatePort?{location:`http://127.0.0.1:${gatePort}/`,cookie:devices.cookie(await devices.localGrant())}:await ops.openNative(r);
      return ready()?.launch.generation===generation?result:null;
    },
    ctl:{view:()=>supervisor.view(),logs:n=>supervisor.logs(n),isBusy:()=>supervisor?.isActionPending()??true,action:n=>supervisor.action(n)}});
  api.listen({port,host:'127.0.0.1',exclusive:true});
  await once(api,'listening'); // singleton acquired before any directory write
  let timer;
  let closing;
  const close=()=>closing??=(async()=>{clearInterval(timer);tunnels?.stop();const drain=Promise.all([supervisor?.close(),worker?.close()]);await gate?.close();api.closeIdleConnections();await new Promise(resolve=>api.close(resolve));await drain;})();
  try{
    const requested=hubPaths(home);
    let actualHome;
    try{actualHome=await realpath(requested.home);}catch(e){if(e.code!=='ENOENT')throw e;actualHome=requested.home;}
    paths=hubPaths(actualHome);
    if(partition&&(relay||tailscale||publicPort!==undefined))throw Error('P3 commissioning may not publish either profile');
    const cfg=partition?{...partition,home:paths.home}:null;
    const proof=cfg?await openPartition(cfg):null;
    store=await openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p),partitioned:!!proof,cutoverGate:!!localCutover});
    if(proof&&store.snapshot().instances.web.publicPort!==null)throw Error('A public gate cannot open during P3 commissioning');
    auth=await openAuth(paths,`127.0.0.1:${port}`);
    devices=await openDevices(paths);
    const saved=store.snapshot().instances.web;
    if(saved.publicPort!==null&&publicPort!==undefined&&publicPort!=='auto'&&publicPort!==saved.publicPort)throw Error('Public port is already assigned for this profile');
    const requestedPublic=saved.publicPort??publicPort;
    bindGate=async requested=>{
      if(gatePort)return;
      let checked;
      gate=createGate({devices,onError,endpoint:req=>req.headers.host===`127.0.0.1:${gatePort}`?{authority:req.headers.host,scheme:'http'}:webRoutes.get(req.headers.host),
        target:async()=>{
          const r=ready();if(!r)return null;
          const gen=r.launch.generation;
          if(checked?.gen!==gen||Date.now()-checked.time>=1000){
            checked={gen,time:Date.now(),promise:adapter.listener(r.backendPort).then(pid=>pid===r.process.pid)};
          }
          return await checked.promise&&ready()?.launch.generation===gen?{port:r.backendPort,generation:gen}:null;
        },
        exchange:(up,authority)=>{const r=ready();return r?.launch.generation===up.generation?ops.exchangeAt(r,authority):null;}});
      gatePort=await listenPublic(gate.server,requested,[port,saved.backendPort],{cutover:!!localCutover});
      if(saved.publicPort===null)await store.update(r=>{if(r.publicPort!==null)throw Error('Public port assigned concurrently');r.publicPort=gatePort;});
    }
    if(requestedPublic!==undefined)await bindGate(requestedPublic);
    if((relay||tailscale)&&!gatePort)throw Error('A public port is required for remote transports');
    const registered=relay?await registerRelay(relay,['hub','web']):null;
    if(registered)addRoutes(registered.hub,registered.web);
    const servePlan=requestedTailnet?tailscalePlan({...requestedTailnet,hubPort:port,webPort:gatePort??localCutover.gatePort}):null;
    if(servePlan)addRoutes(servePlan.hub,{...servePlan.web,scheme:'https',origin:`https://${servePlan.web.authority}`});
    const excludes=()=>Object.values(store.snapshot().instances).flatMap(r=>[r.backendPort,r.publicPort]);
    function configFor(profile){
      if(!proof)return {};
      const item=proof.profiles.find(p=>p.name===profile);
      return {peer:peerOf(store,profile,proof),excludePorts:excludes,partition:{...item,activationDigest:proof.activationDigest,async verify(){
        const current=await openPartition(cfg);
        if(current.activationDigest!==proof.activationDigest)throw Error('Activation proof changed');
      }}};
    }
    ops=createLaunchOps({paths,hubPort:port,adapter,...options,...configFor('web'),localCutover:!!localCutover,authorities:[...new Set([...(options.authorities??[]),...webRoutes.keys()])]});
    if(proof){
      const workerPaths=await privateWorkerPaths(paths,proof.profiles.find(p=>p.name===WORKER));
      const workerOps=createLaunchOps({...options,paths:workerPaths,hubPort:port,adapter,...configFor(WORKER),controlToken:await workerSecret(paths),authorities:[]});
      worker=makeSupervisor({store,ops:workerOps,profile:WORKER,exclusive:startup,memoryLimit:options.memoryLimit});
    }
    const watched={...ops,async preflight(){const safe=await ops.preflight();if(localCutover&&!gatePort)await bindGate(localCutover.gatePort);return safe;},async terminate(identity){gate?.dropOld(null);return ops.terminate(identity);}};
    supervisor=makeSupervisor({store,ops:watched,exclusive:startup,memoryLimit:options.memoryLimit});
    if(serviceId){
      const id=await adapter.inspect(process.pid);
      if(!id||id.pid!==process.pid||!id.creationKey||!id.sessionId||!id.ownerId||!id.commandLine||!id.executable)throw Error('Cannot attest Hub service process');
      await writeFileAtomic(serviceReceipt(paths),JSON.stringify({serviceId,port,id})+'\n');
    }
    if(localCutover&&saved.desired!=='stopped'&&!gatePort)throw Error('Cannot recover active web without its previously assigned gate');
    if(registered)tunnels=startRelayRoutes(relay,registered,{hub:port,web:gatePort},(p,on)=>relayState.set(p,on));
    const tick=()=>Promise.all([supervisor.tick().then(()=>gate?.dropOld(ready()?.launch.generation)),worker?.tick()]).catch(onError);
    timer=setInterval(tick,5000);timer.unref();void tick();
    return {port,paths,supervisor,worker,close,servePlan,relayRoutes:registered,launchUrl:async()=>`http://127.0.0.1:${port}/?token=${await auth.mint()}`};
  }catch(e){await close();throw e;}
}
