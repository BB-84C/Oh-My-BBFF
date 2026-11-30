import {once} from 'node:events';
import {lstat,readFile,realpath,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {hubPaths,resolveDshHome,HUB_PORT,PROFILE,isHubProfile} from './hub-paths.js';
import {isPort,isV2,isInstanceProfile,openState,validateState} from './state.mjs';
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
import {nativeProfileRunner,profileManager} from './profiles.mjs';

const failure=(code,status=409)=>Object.assign(Error(code),{code,status});
const keys=(x,...wanted)=>x&&Object.keys(x).length===wanted.length&&wanted.every(k=>Object.hasOwn(x,k));
const shape=(enabled,expectedRevision)=>typeof enabled==='boolean'&&typeof expectedRevision==='string';
const viewerCaps=local=>({open:true,lifecycle:true,devices:local,remote:local,instanceSettings:local,profiles:local,workspaces:local,dreamingControl:local});

async function makeFleet({paths,store,adapter,devices,port,tailscale,tailscaleRunner,onError,launchOps=createLaunchOps,authorizeTopology,...options}){
  const supervisors=new Map(), opsByName=new Map(), gates=new Map(), receipts=new Map(), pending=new Map();
  const snapshot=store.snapshot, row=key=>snapshot().instances[key];
  let closed=false,timer,unmanaged=false,tail=Promise.resolve();
  const exclusive=fn=>{const p=tail.then(fn);tail=p.catch(()=>{});return p;};
  const stopped=key=>{
    const r=row(key), v=supervisors.get(key)?.view();
    return !!r&&!r.launch&&!r.process&&!r.operation&&r.desired==='stopped'&&v?.status==='STOPPED'&&!v.verificationPending;
  };
  const checkReady=key=>{
    const r=row(key), v=supervisors.get(key)?.view();
    return r?.launch&&r.process&&v?.status==='READY'&&!v.verificationPending&&!v.operation?r:null;
  };
  const ports=(except)=>Object.entries(snapshot().instances).flatMap(([key,r])=>[r.backendPort,...(key===except?[]:[r.publicPort])]);
  const profileRunner=options.profileRunner??nativeProfileRunner({home:paths.home,entry:options.entry,dshNode:options.dshNode,env:options.env});
  const authorized=async key=>{
    const current=snapshot(), role=key===current.escapeProfile?'escape':'work';
    if(current.profiles[key]?.unverified)throw failure('PROFILE_READBACK_FAILED');
    if(authorizeTopology)return await authorizeTopology({paths,state:current,profile:key,role});
    // Until the migration verifier supplies its attestation, no partitioned
    // process can start merely because a disk row claims it has been migrated.
    if(current.topology.phase!=='fresh'||role!=='escape'||key!==PROFILE)throw failure('PARTITION_UNVERIFIED');
  };
  const exactReady=async key=>{
    const r=checkReady(key);if(!r)return null;
    return await adapter.listener(r.backendPort)===r.process.pid&&checkReady(key)?.launch.generation===r.launch.generation?r:null;
  };
  const target=async key=>{const r=await exactReady(key);return r&&{generation:r.launch.generation,port:r.backendPort};};
  async function attach(key){
    if(supervisors.has(key))return;
    const p=hubPaths(paths.home,key), isEscape=key===snapshot().escapeProfile;
    await mkdir(p.cwd,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const st=await lstat(p.cwd);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe Hub runtime directory');
    const base=launchOps({...options,paths:p,hubPort:port,adapter,stablePort:true,stock:isEscape,excludePorts:()=>ports(key),peer:async id=>{
      if(await options.peer?.(id))return true;
      for(const [other,ops] of opsByName)if(other!==key&&await ops.attestPeer?.(row(other),id))return true;
      return false;
    },authorities:tailscale?[tailscale.hostname]:[],...(isEscape?{overlayFiles:[],heapMiB:undefined}:{})});
    const gate=createGate({devices,onError,endpoint:req=>directLoopback(req,row(key)?.publicPort)?{authority:req.headers.host,scheme:'http',local:true,hubUrl:`http://127.0.0.1:${port}/`}:externalGate(key,req.headers.host),target:()=>target(key),exchange:(up,authority)=>{const r=checkReady(key);return r?.launch.generation===up.generation?base.exchangeAt(r,authority):null;}});
    try{
      const actual=await listenPublic(gate.server,row(key).publicPort??'auto',[port,...ports(key)]);
      if(row(key).publicPort===null)await store.update(r=>{r.publicPort=actual;},key);
      gates.set(key,gate);
    }catch(e){await gate.close();if(e.code!=='EADDRINUSE'&&e.code!=='EACCES')throw e;}
    const ops={...base,async preflight(){
      if(!gates.has(key))throw Error('The assigned public port is not available');
      if(pending.has(key)&&pending.get(key)!=='lifecycle')throw failure('ACTION_PENDING');
      await authorized(key);
      if(isEscape&&!authorizeTopology)await profileRunner(['profiles','stock',key]);
      return await base.preflight();
    },async probe(r,identity){
      await authorized(key);
      return await adapter.listener(r.backendPort)===identity.pid?base.probe(r,identity):{healthy:false};
    }};
    opsByName.set(key,ops);
    supervisors.set(key,makeSupervisor({store,ops,profile:key,exclusive,memoryLimit:options.memoryLimit}));
  }
  // Tailscale configuration is deliberately unavailable until exact published
  // route readback is installed; never infer publish from readiness or intent.
  const remote=()=>({pairingUrls:[],pairingUrl:null,modeStates:{tailscale:tailscale?'planned':'disabled',relay:'disabled'},authorities:[],web:null,restartRequired:false,lastError:null});
  const externalGate=()=>null;
  const publishView=()=>({state:'off',url:null,lastError:null});
  function view(key,local){
    const r=row(key), v=supervisors.get(key)?.view();if(!r||!v)return null;
    const isEscape=key===snapshot().escapeProfile, p=publishView(key), gate=gates.has(key), busy=pending.has(key)||!!v.operation;
    const isReady=gate&&v.status==='READY'&&!v.verificationPending&&!busy, open=isReady&&(local||p.state==='on');
    const status=!gate&&v.status==='STOPPED'?'CONFLICT':v.status;
    const unavailable=open?null:!gate?'UNAVAILABLE':isReady?'NOT_PUBLISHED':status==='STOPPED'?'STOPPED':status==='STARTING'?'STARTING':'UNAVAILABLE';
    const {backendPort,competingPids,...safe}=v;
    return {...safe,status,lastError:!gate?'Assigned public port is unavailable':local?v.lastError:v.lastError?'Instance needs local attention':null,
      role:isEscape?'escape':'work',autoStart:r.autoStart,settingsRevision:r.settingsRevision,models:isEscape?'native-default':'hub-managed',publish:p,
      sessionRisk:isEscape?{sharesSessionList:true,mayHoldOtherWriterLocks:true}:null,
      can:{open,start:!busy&&gate&&['STOPPED','FAILED','BACKOFF','CONFLICT'].includes(status),stop:!busy&&!stopped(key),restart:!busy&&gate&&['READY','UNHEALTHY','BACKOFF','FAILED'].includes(status),autoStart:local&&!busy,publish:false},openUnavailableReason:unavailable};
  }
  function queue(kind,target,viewer,fn,{resource=target,className=kind}={}){
    if(closed||pending.has(resource))throw failure('ACTION_PENDING');
    for(const [id,r] of receipts)if(r.state!=='pending'&&Date.now()-r.finished>600_000)receipts.delete(id);
    if(receipts.size>=256)throw failure('ACTION_PENDING');
    const operationId=randomUUID(), value={operationId,kind,target,state:'pending',error:null,viewer:viewer.local?'local':viewer.deviceId};
    pending.set(resource,className);receipts.set(operationId,value);
    value.work=Promise.resolve().then(fn).then(()=>{value.state='succeeded';},e=>{value.state='failed';value.error={code:e.status?e.code:'OPERATION_FAILED'};onError(e);}).finally(()=>{value.finished=Date.now();pending.delete(resource);});
    return [202,{operationId}];
  }
  function operation(id,viewer){
    const r=receipts.get(id), who=viewer.local?'local':viewer.deviceId;
    if(!r||r.viewer!==who)return [404,{code:'NOT_FOUND'}];
    const {operationId,kind,target,state,error}=r;
    return [200,{operationId,kind,target,state,error}];
  }
  const tick=async key=>{
    const ctl=supervisors.get(key);if(!ctl||pending.has(key)&&pending.get(key)!=='lifecycle')return;
    await ctl.tick();gates.get(key)?.dropOld(row(key).launch?.generation??null);
  };
  const inventoryOffline=async key=>{
    try{
      const found=await adapter.inventory();
      if(found.uninspectablePids?.length)return false;
      for(const candidate of found.processes){
        if(candidate.ownerId&&candidate.ownerId!==found.ownerId||await options.peer?.(candidate))continue;
        let peer=false;
        for(const [name,ops] of opsByName)if(name!==key&&await ops.attestPeer?.(row(name),candidate)){peer=true;break;}
        if(!peer)return false;
      }
      return true;
    }catch{return false;}
  };
  const profiles=profileManager({store,run:profileRunner,stopped,verifyOffline:inventoryOffline,attach,exclusive,busy:key=>pending.has(key)||!!supervisors.get(key)?.isActionPending()});
  async function call({method,path,u,viewer,body}){
    try{
      const registry=path.match(/^\/api\/v1\/profiles(?:\/([\w.-]{1,64})(?:\/(bundles|base-sync)(\/preview)?)?)?$/);
      if(registry){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        const [,key,command,preview]=registry;
        if(key&&!isInstanceProfile(key))throw failure('NOT_FOUND',404);
        if(method==='GET'&&!command)return [200,key?await profiles.inspect(key):await profiles.list()];
        if(method!=='POST')return null;
        if(key&&pending.has(key))throw failure('ACTION_PENDING');
        const input=await body();
        if(!key){
          if(!keys(input,'profile','fromBase','expectedRevision')||typeof input.fromBase!=='string'||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
          const create=await profiles.prepareCreate(input);
          return queue('create-profile',input.profile,viewer,create,{resource:'profiles'});
        }
        if(command==='bundles'&&!preview){
          if((input?.action==='add'?!keys(input,'action','spec','expectedRevision'):input?.action==='remove'?!keys(input,'action','bundleId','expectedRevision'):true)||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
          const edit=await profiles.prepareBundle(key,input);
          return queue('bundles',key,viewer,edit);
        }
        if(command==='base-sync'){
          if(preview){if(!keys(input,'expectedRevision')||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);return [200,await profiles.previewSync(key,input.expectedRevision)];}
          if(!keys(input,'planId')||typeof input.planId!=='string')throw failure('BAD_REQUEST',400);
          const sync=await profiles.prepareSync(key,input.planId);
          return queue('base-sync',key,viewer,sync);
        }
        return null;
      }
      const op=path.match(/^\/api\/v1\/operations\/([a-f0-9-]{36})$/);
      if(method==='GET'&&op)return operation(op[1],viewer);
      const m=path.match(/^\/api\/v1\/instances\/([\w.-]{1,64})\/(actions|logs|auto-start)$/);
      if(!m)return null;
      const [,key,action]=m, ctl=supervisors.get(key);
      if(action==='auto-start'&&!viewer.local)throw failure('LOCAL_ONLY',403);
      if(!isInstanceProfile(key)||!ctl)throw failure('NOT_FOUND',404);
      if(method==='GET'&&action==='logs'){
        const param=u.searchParams.get('lines')??'50', n=Number(param);
        if(!/^\d{1,3}$/.test(param)||n<1||n>200)throw failure('INVALID_LINES',400);
        return [200,viewer.local?await ctl.logs(n):{lines:[],truncated:false}];
      }
      if(method!=='POST')return null;
      if(pending.has(key)||ctl.isActionPending())throw failure('ACTION_PENDING');
      const input=await body();
      if(action==='auto-start'){
        if(!keys(input,'enabled','expectedRevision')||!shape(input.enabled,input.expectedRevision))throw failure('BAD_REQUEST',400);
        await store.update(r=>{
          if(r.settingsRevision!==input.expectedRevision)throw failure('STALE_REVISION');
          if(r.autoStart!==input.enabled){r.autoStart=input.enabled;r.settingsRevision=randomUUID();}
        },key);
        return [200,{instance:view(key,true)}];
      }
      if(action!=='actions')return null;
      if(!keys(input,'action')||!['start','stop','restart'].includes(input.action))throw failure('INVALID_ACTION',400);
      const requested=input.action, before=ctl.view();
      if(requested==='stop'&&stopped(key))return [200,{status:'STOPPED'}];
      if(requested==='start'&&await exactReady(key))return [200,{status:'READY'}];
      return queue(requested,key,viewer,async()=>{
        if(requested!=='stop'&&!gates.has(key))throw failure('PORT_CONFLICT');
        if(requested!=='stop')await authorized(key);
        if(await ctl.action(requested)===false)throw failure('LIFECYCLE_UNVERIFIED');
        if(requested==='stop'){if(!stopped(key))throw failure('LIFECYCLE_UNVERIFIED');return;}
        const end=Date.now()+60_000;
        while(!closed&&Date.now()<end){
          await tick(key);const v=ctl.view();
          if(await exactReady(key)){if(requested!=='restart'||v.pid!==before.pid)return;throw failure('LIFECYCLE_UNVERIFIED');}
          if(['CONFLICT','FAILED','UNHEALTHY','BACKOFF'].includes(v.status))throw failure('LIFECYCLE_UNVERIFIED');
          await delay(500);
        }
        throw failure('LIFECYCLE_UNVERIFIED');
      },{className:'lifecycle'});
    }catch(e){if(e.status)return [e.status,{code:e.code}];throw e;}
  }
  const refresh=async()=>{
    for(const key of supervisors.keys()){
      if(closed)return;
      await tick(key);
    }
    try{
      const s=await adapter.inventory();
      const owned=new Set([...supervisors.values()].map(x=>x.view()).filter(v=>v.pid&&!v.verificationPending&&v.status==='READY').map(v=>v.pid));
      unmanaged=s.processes.some(x=>(!x.ownerId||x.ownerId===s.ownerId)&&!owned.has(x.pid))||(s.uninspectablePids?.length??0)>0;
    }catch{unmanaged=true;}
  };
  let refreshing;
  const kick=()=>{refreshing??=refresh().catch(onError).finally(()=>{refreshing=null;});};
  try{
    for(const k of Object.keys(snapshot().instances))await attach(k);
    for(const k of supervisors.keys()){
      const r=row(k);if(!r.launch&&r.desired!==(r.autoStart?'running':'stopped'))await store.update(x=>{x.desired=x.autoStart?'running':'stopped';},k);
    }
  }catch(e){await Promise.allSettled([...gates.values()].map(g=>g.close()));throw e;}
  return {supervisors,remote,published:()=>null,call,
    start(){timer=setInterval(kick,5000);timer.unref();kick();},
    async close(){closed=true;clearInterval(timer);await Promise.allSettled([...gates.values()].map(g=>g.close()));await Promise.allSettled([refreshing,...[...receipts.values()].map(v=>v.work),...[...supervisors.values()].map(s=>s.close())]);},
    instances:viewer=>({schemaVersion:2,revision:String(snapshot().revision),defaultWorkProfile:snapshot().defaultWorkProfile,unmanaged:{detected:unmanaged},viewer:{local:viewer.local,can:viewerCaps(viewer.local)},instances:[...supervisors.keys()].map(k=>view(k,viewer.local))}),
    async open(viewer,key,generation,cookie){
      if(!supervisors.has(key))return {code:'NOT_FOUND'};
      if(!viewer.local)return {code:'NOT_PUBLISHED'};
      const r=await exactReady(key);
      if(!r||!gates.has(key)||pending.has(key)||generation&&generation!==r.launch.generation)return {code:'NOT_READY'};
      if(!generation)return {generation:r.launch.generation};
      const grant=await devices.localGrant(cookie);
      return checkReady(key)?.launch.generation===generation?{location:`http://127.0.0.1:${r.publicPort}/`,cookie:devices.cookie(grant)}:{code:'NOT_READY'};
    }};
}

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
  let paths,store,auth,supervisor,ops,devices,gate,gatePort,tunnels,bindGate,tailControl,fleet;
  const controlRoutes=new Map(), webRoutes=new Map(), relayState=new Map();
  const pairingUrls=()=>[...webRoutes.values()].map(route=>route.pairingUrl);
  function addRoutes(control,web){
    if(controlRoutes.has(control.authority)||webRoutes.has(web.authority)||controlRoutes.has(web.authority)||webRoutes.has(control.authority)||control.authority===web.authority)throw Error('Duplicate published authority');
    const route={...web,pairingUrl:`${web.scheme}://${control.authority}${pairPath}`};
    controlRoutes.set(control.authority,route);webRoutes.set(web.authority,route);
  }
  const ready=()=>{const r=store?.snapshot().instances[profile];return r?.launch&&r.process&&supervisor?.view().status==='READY'&&!supervisor.isActionPending()?r:null;};
  const api=makeHttpServer({port:()=>port,profile:()=>profile,auth:()=>auth,revision:()=>store?.snapshot().revision??null,onError,serviceId,drain:()=>close(),
    devices:()=>devices,remote:()=>fleet?.remote()??({pairingUrl:pairingUrls()[0]??null,pairingUrls:pairingUrls(),modeStates:{tailscale:tailscale?'planned':'disabled',relay:relay?(relayState.get('hub')&&relayState.get('web')?'connected':'connecting'):'disabled'},authorities:gatePort?[`127.0.0.1:${gatePort}`]:[],web:{publicPort:gatePort??null,publicUrl:gatePort?`http://127.0.0.1:${gatePort}`:null,transports:[...webRoutes.values()].map(route=>route.origin)},restartRequired:false,lastError:null}),
    tailscale:()=>fleet?.tailscale??tailControl,
    multi:()=>fleet,
    published:host=>fleet?fleet.published(host):(()=>{const web=controlRoutes.get(host);return web&&{authority:host,scheme:web.scheme};})(),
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
  let timer,startLegacy,legacyRoutes;
  let closing;
  const close=()=>closing??=(async()=>{clearInterval(timer);tunnels?.stop();const drain=fleet?.close()??supervisor?.close();await gate?.close();api.closeIdleConnections();await new Promise(resolve=>api.close(resolve));await drain;})();
  try{
    const requested=hubPaths(home,profile);
    let actualHome;
    try{actualHome=await realpath(requested.home);}catch(e){if(e.code!=='ENOENT')throw e;actualHome=requested.home;}
    paths=hubPaths(actualHome,profile);
    store=await openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p)});
    auth=await openAuth(paths,`127.0.0.1:${port}`);
    devices=await openDevices(paths);
    if(isV2(store.snapshot())){
      if(relay)throw Error('Relay is not supported by the multi-profile Hub');
      fleet=await makeFleet({paths,store,adapter,devices,port,tailscale,tailscaleRunner,onError,...options});
      supervisor=fleet.supervisors.get(profile);
    } else {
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
    startLegacy=()=>{
      if(registered)tunnels=startRelayRoutes(relay,registered,{hub:port,web:gatePort},(p,on)=>relayState.set(p,on));
      const tick=()=>supervisor.tick().then(()=>gate?.dropOld(store.snapshot().instances[profile].launch?.generation??null)).catch(onError);
      timer=setInterval(tick,5000);timer.unref();void tick();
    };
    legacyRoutes={servePlan,relayRoutes:registered};
    }
    if(serviceId){
      const id=await adapter.inspect(process.pid);
      if(!id||id.pid!==process.pid||!id.creationKey||!id.sessionId||!id.ownerId||!id.commandLine||!id.executable)throw Error('Cannot attest Hub service process');
      await writeFileAtomic(serviceReceipt(paths),JSON.stringify({serviceId,port,id})+'\n');
    }
    if(fleet)fleet.start();else startLegacy();
    return {port,paths,supervisor,close,...legacyRoutes,launchUrl:async()=>`http://127.0.0.1:${port}/?token=${await auth.mint()}`};
  }catch(e){await close();throw e;}
}
