import {once} from 'node:events';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {hubPaths,resolveDshHome,HUB_PORT,PROFILE,isHubProfile} from './hub-paths.js';
import {isPort,openState,validateState} from './state.mjs';
import {windowsAdapter} from './windows.mjs';
import {createLaunchOps} from './launch.mjs';
import {makeSupervisor} from './supervisor.mjs';
import {openAuth,directLoopback} from './auth.mjs';
import {makeHttpServer} from './http.mjs';
import {serviceReceipt,validServiceId} from './service.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {openDevices} from './remote/devices.mjs';
import {createGate,listenPublic,pairPath} from './remote/gate.mjs';
import {registerRelay,startRelayRoutes,tailscalePlan} from './remote/transports.mjs';
import {tailscaleControl} from './remote/tailscale.mjs';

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
export async function serveHub({home=resolveDshHome(),port=HUB_PORT,adapter=windowsAdapter(),onError=()=>{},serviceId,publicPort,relay,tailscale,tailscaleRunner,profile=PROFILE,...options}={}){
  if(!isPort(port)||port===3080||!isHubProfile(profile))throw Error('Invalid Hub port or profile');
  if(serviceId!==undefined&&(!adapter.supported||!validServiceId(serviceId)))throw Error('Invalid Windows service identity');
  let paths,store,auth,supervisor,ops,devices,gate,gatePort,tunnels,bindGate,tailControl;
  const controlRoutes=new Map(), webRoutes=new Map(), relayState=new Map();
  const pairingUrls=()=>[...webRoutes.values()].map(route=>route.pairingUrl);
  function addRoutes(control,web){
    if(controlRoutes.has(control.authority)||webRoutes.has(web.authority)||controlRoutes.has(web.authority)||webRoutes.has(control.authority)||control.authority===web.authority)throw Error('Duplicate published authority');
    const route={...web,pairingUrl:`${web.scheme}://${control.authority}${pairPath}`};
    controlRoutes.set(control.authority,route);webRoutes.set(web.authority,route);
  }
  const ready=()=>{const r=store?.snapshot().instances[profile];return r?.launch&&r.process&&supervisor?.view().status==='READY'&&!supervisor.isActionPending()?r:null;};
  const api=makeHttpServer({port:()=>port,profile:()=>profile,auth:()=>auth,revision:()=>store?.snapshot().revision??null,onError,serviceId,drain:()=>close(),
    devices:()=>devices,remote:()=>({pairingUrl:pairingUrls()[0]??null,pairingUrls:pairingUrls(),modeStates:{tailscale:tailscale?'planned':'disabled',relay:relay?(relayState.get('hub')&&relayState.get('web')?'connected':'connecting'):'disabled'},authorities:gatePort?[`127.0.0.1:${gatePort}`]:[],web:{publicPort:gatePort??null,publicUrl:gatePort?`http://127.0.0.1:${gatePort}`:null,transports:[...webRoutes.values()].map(route=>route.origin)},restartRequired:false,lastError:null}),
    tailscale:()=>tailControl,
    published:host=>{const web=controlRoutes.get(host);return web&&{authority:host,scheme:web.scheme};},
    openInstance:async (generation,authority,cookie)=>{
      const r=ready();if(!r)return null;
      if(generation===undefined)return {generation:r.launch.generation};
      if(r.launch.generation!==generation)return null;
      const external=controlRoutes.get(authority);
      if(external)return {location:external.origin+'/'};
      const result=gatePort?{location:`http://127.0.0.1:${gatePort}/`,cookie:devices.cookie(await devices.localGrant(cookie))}:await ops.openNative(r);
      return ready()?.launch.generation===generation?result:null;
    },
    ctl:{view:()=>supervisor.view(),logs:n=>supervisor.logs(n),isBusy:()=>supervisor?.isActionPending()??true,action:n=>supervisor.action(n)}});
  api.listen({port,host:'127.0.0.1',exclusive:true});
  await once(api,'listening'); // singleton acquired before any directory write
  let timer;
  let closing;
  const close=()=>closing??=(async()=>{clearInterval(timer);tunnels?.stop();const drain=supervisor?.close();await gate?.close();api.closeIdleConnections();await new Promise(resolve=>api.close(resolve));await drain;})();
  try{
    const requested=hubPaths(home,profile);
    let actualHome;
    try{actualHome=await realpath(requested.home);}catch(e){if(e.code!=='ENOENT')throw e;actualHome=requested.home;}
    paths=hubPaths(actualHome,profile);
    store=await openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p)});
    auth=await openAuth(paths,`127.0.0.1:${port}`);
    devices=await openDevices(paths);
    const saved=store.snapshot().instances[profile];
    if(saved.publicPort!==null&&publicPort!==undefined&&publicPort!=='auto'&&publicPort!==saved.publicPort)throw Error('Public port is already assigned for this profile');
    const requestedPublic=saved.publicPort??publicPort;
    bindGate=async requested=>{
      if(gatePort)return;
      let checked;
      gate=createGate({devices,onError,endpoint:req=>directLoopback(req,gatePort)?{authority:req.headers.host,scheme:'http',local:true,hubUrl:`http://127.0.0.1:${port}/`}:webRoutes.get(req.headers.host),
        target:async()=>{
          const r=ready();if(!r)return null;
          const gen=r.launch.generation;
          if(checked?.gen!==gen||Date.now()-checked.time>=1000){
            checked={gen,time:Date.now(),promise:adapter.listener(r.backendPort).then(pid=>pid===r.process.pid)};
          }
          return await checked.promise&&ready()?.launch.generation===gen?{port:r.backendPort,generation:gen}:null;
        },
        exchange:(up,authority)=>{const r=ready();return r?.launch.generation===up.generation?ops.exchangeAt(r,authority):null;}});
      gatePort=await listenPublic(gate.server,requested,[port,saved.backendPort]);
      if(saved.publicPort===null)await store.update(r=>{if(r.publicPort!==null)throw Error('Public port assigned concurrently');r.publicPort=gatePort;});
    }
    if(requestedPublic!==undefined)await bindGate(requestedPublic);
    if((relay||tailscale)&&!gatePort)throw Error('A public port is required for remote transports');
    const registered=relay?await registerRelay(relay,['hub','web']):null;
    if(registered)addRoutes(registered.hub,registered.web);
    const servePlan=tailscale?tailscalePlan({...tailscale,hubPort:port,webPort:gatePort}):null;
    if(servePlan)addRoutes(servePlan.hub,{...servePlan.web,scheme:'https',origin:`https://${servePlan.web.authority}`});
    tailControl=tailscaleControl(servePlan,{snapshotDir:paths.run,run:tailscaleRunner});
    const excludes=()=>Object.values(store.snapshot().instances).flatMap(r=>[r.backendPort,r.publicPort]);
    ops=createLaunchOps({paths,hubPort:port,adapter,...options,excludePorts:excludes,authorities:[...new Set([...(options.authorities??[]),...webRoutes.keys()])]});
    supervisor=makeSupervisor({store,ops,profile,memoryLimit:options.memoryLimit});
    if(serviceId){
      const id=await adapter.inspect(process.pid);
      if(!id||id.pid!==process.pid||!id.creationKey||!id.sessionId||!id.ownerId||!id.commandLine||!id.executable)throw Error('Cannot attest Hub service process');
      await writeFileAtomic(serviceReceipt(paths),JSON.stringify({serviceId,port,id})+'\n');
    }
    if(registered)tunnels=startRelayRoutes(relay,registered,{hub:port,web:gatePort},(p,on)=>relayState.set(p,on));
    const tick=()=>supervisor.tick().then(()=>gate?.dropOld(store.snapshot().instances[profile].launch?.generation??null)).catch(onError);
    timer=setInterval(tick,5000);timer.unref();void tick();
    return {port,paths,supervisor,close,servePlan,relayRoutes:registered,launchUrl:async()=>`http://127.0.0.1:${port}/?token=${await auth.mint()}`};
  }catch(e){await close();throw e;}
}
