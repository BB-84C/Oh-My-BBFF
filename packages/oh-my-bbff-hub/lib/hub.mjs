import {once} from 'node:events';
import {lstat,readFile,realpath,mkdir,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {hubPaths,resolveDshHome,HUB_PORT,PROFILE,isHubProfile} from './hub-paths.js';
import {DREAMING_PROFILE,emptyInstance,isPort,isV2,isInstanceProfile,managedRows,openState,runtimeStamp,validateState} from './state.mjs';
import {join,isAbsolute,relative,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import * as partition from './partition-launch.mjs';
import {windowsAdapter,sameIdentity} from './windows.mjs';
import {createLaunchOps} from './launch.mjs';
import {makeSupervisor} from './supervisor.mjs';
import {openAuth,directLoopback} from './auth.mjs';
import {makeHttpServer} from './http.mjs';
import {portIsFree,serviceReceipt,validServiceId} from './service.mjs';
import {advisoryScan} from './advisory-scan.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {openDevices} from './remote/devices.mjs';
import {createGate,listenPublic,pairPath} from './remote/gate.mjs';
import {registerRelay,startRelayRoutes,tailscalePlan} from './remote/transports.mjs';
import {tailscaleControl,multiTailscaleControl} from './remote/tailscale.mjs';
import {listenerProof} from './listener-proof.mjs';
import {nativeRoute} from './native-route.mjs';
import {censusScope} from './census-scope.mjs';
import {hubCommand,isCommandNonWriter} from './command-proof.mjs';
import {nativeProfileRunner,profileManager} from './profiles.mjs';
import {createCutover,cutoverTopology,cutoverFrozen,consumeRepairRequest,finishRepairedCutover,ownedDescendants,readCutoverInput} from './cutover.mjs';

const failure=(code,status=409)=>Object.assign(Error(code),{code,status});
const keys=(x,...wanted)=>x&&Object.keys(x).length===wanted.length&&wanted.every(k=>Object.hasOwn(x,k));
const shape=(enabled,expectedRevision)=>typeof enabled==='boolean'&&typeof expectedRevision==='string';
const directState=(row,ops)=>({openDirect:!!row&&!!ops?.hasDirectToken?.(row),reason:row?(ops?.hasDirectToken?.(row)?null:'RESTART_REQUIRED'):'NOT_READY'});
async function launchDirect(current,ops){
  const r=current();if(!r)return {code:'NOT_READY'};
  const matches=()=>{const live=current();return live?.launch.generation===r.launch.generation&&live.backendPort===r.backendPort&&sameIdentity(live.process,r.process);};
  const url=await ops?.directUrl?.(r,matches);
  return url?{url}:{code:matches()?'DIRECT_OPEN_RESTART_REQUIRED':'NOT_READY'};
}
const viewerCaps=local=>({open:true,lifecycle:true,devices:local,remote:local,instanceSettings:local,profiles:local,workspaces:local,dreamingControl:local});

async function makeFleet({paths,store,adapter:nativeAdapter,devices,port,tailscale,tailscaleRunner,onError,launchOps=createLaunchOps,authorizeTopology,...options}){
  const nativeMode=!!nativeAdapter.handles, scans=nativeMode?advisoryScan(()=>nativeAdapter.inventory('advisory')):null;
  const scoped=censusScope(nativeAdapter), listenerProofs=new Map(),
    adapter=nativeMode?{...nativeAdapter,inventory:reason=>reason==='adoption'?scans.read():nativeAdapter.inventory(reason)}:scoped.adapter;
  const {sample,passive,fresh}=scoped, censusStatus=scans?.status??scoped.status;
  const native=options.registration??{entry:options.entry,exe:options.dshNode};
  const command=id=>nativeMode?!!hubCommand(id,native):isCommandNonWriter(paths.home,native,id);
  const supervisors=new Map(), opsByName=new Map(), gates=new Map(), receipts=new Map(), pending=new Map();
  const snapshot=store.snapshot, row=key=>key===DREAMING_PROFILE?snapshot().worker:snapshot().instances[key];
  let closed=false,timer,routeTimer,handleTimer,unmanaged=false,tail=Promise.resolve(),workerSupervisor,workerControl;
  let proof=null,commissioningHold=false;
  const topology=()=>snapshot().topology;
  if(topology().phase==='partitioned'&&!authorizeTopology){
    try{proof=await partition.openPartitionV2({home:paths.home,activationId:topology().activationId,recovery:true});commissioningHold=proof.commissioningRecovery;}catch(e){commissioningHold=true;onError(e);}
  }
  const launched=()=>[...Object.entries(snapshot().instances),[DREAMING_PROFILE,row(DREAMING_PROFILE)]].filter(([,r])=>r?.launch);
  const derivatives=new Map();
  const partitionRow=name=>name===proof?.escape.name?proof.escape:proof?.profiles.find(p=>p.name===name)??derivatives.get(name);
  const bindingFor=name=>{const p=partitionRow(name);return p&&{activationDigest:proof.activationDigest,storageRoot:p.storageRoot};};
  const exclusive=fn=>{const p=tail.then(fn);tail=p.catch(()=>{});return p;};
  const stopped=key=>{
    const r=row(key), v=(key===DREAMING_PROFILE?workerSupervisor:supervisors.get(key))?.view();
    return !!r&&!r.launch&&!r.process&&!r.operation&&r.desired==='stopped'&&v?.status==='STOPPED'&&!v.verificationPending;
  };
  const checkReady=key=>{
    const r=row(key), v=supervisors.get(key)?.view();
    return r?.launch&&r.process&&v?.status==='READY'&&!v.verificationPending&&!v.operation?r:null;
  };
  const ports=(except)=>[row(DREAMING_PROFILE)?.backendPort,...Object.entries(snapshot().instances).flatMap(([key,r])=>[r.backendPort,...(key===except?[]:[r.publicPort])])];
  const profileRunner=options.profileRunner??nativeProfileRunner({home:paths.home,entry:options.entry,dshNode:options.dshNode,env:options.env});
  const authorized=async(key,{start=false}={})=>{
    const current=snapshot(), role=key===current.escapeProfile?'escape':key===DREAMING_PROFILE?'dreaming':'work';
    if(current.profiles[key]?.unverified)throw failure('PROFILE_READBACK_FAILED');
    if(authorizeTopology)return await authorizeTopology({paths,state:current,profile:key,role});
    const fence=await partition.partitionFence({home:paths.home});
    if(current.topology.phase==='fresh'){
      if(!['clear','rolled-back'].includes(fence.phase)||role!=='escape'||key!==PROFILE)throw failure('PARTITION_UNVERIFIED');
      return null;
    }
    if(fence.phase!=='armed'||fence.activationId!==topology().activationId||!proof)throw failure('PARTITION_UNVERIFIED');
    if(start)proof=await partition.openPartitionV2({home:paths.home,activationId:topology().activationId});
    if(!partitionRow(key)||start&&derivatives.has(key)){
      const base=proof.profiles.find(x=>x.name===current.defaultWorkProfile), meta=current.profiles[key];
      if(!base||meta?.createdByHub!==true||meta.derivedFrom!==base.name)throw failure('PARTITION_UNVERIFIED');
      const p=JSON.parse(await profileRunner(['profiles','derivative-root',key,base.name]));
      if(p.storageRoot!==join(paths.home,'profiles',key,'storages')||p.profileDir!==join(paths.home,'profiles',key))throw failure('PARTITION_UNVERIFIED');
      derivatives.set(key,{...p,name:key,role:'interactive',armSchedules:true});
    }
    const binding=bindingFor(key), live=row(key)?.launch;
    if(live&&(live.activationDigest!==binding.activationDigest||live.storageRoot!==binding.storageRoot))throw failure('PARTITION_UNVERIFIED');
    return binding;
  };
  async function assertConcurrency(key){
    const peers=launched().filter(([name])=>name!==key).map(([name])=>name);
    if(!peers.length)return;
    for(const p of [...peers,key]){
      let items;
      try{items=JSON.parse(await profileRunner(['profiles','capabilities',p]));}catch{throw Object.assign(failure('SHARED_HOME_UNVERIFIED'),{message:`Cannot verify installed BBFF capabilities for ${p}.`});}
      if(!Array.isArray(items)||items.some(x=>typeof x?.id!=='string'||typeof x.sharedHome!=='boolean'))throw failure('SHARED_HOME_UNVERIFIED');
      const old=items.find(x=>x.sharedHome!==true);
      if(old)throw Object.assign(failure('SHARED_HOME_UNSAFE'),{message:`${p}: ${old.id} does not declare compatible shared-home locking.`});
    }
  }
  async function launchBinding(key){
    const binding=await authorized(key,{start:true});
    if(!binding||key===snapshot().escapeProfile)return binding;
    let installed;
    try{installed=JSON.parse(await profileRunner(['profiles','memory-role',key]));}
    catch{throw partition.memoryRoleFailure(`Cannot start ${key}: install Oh-My-BBFF Memory with the required split role in this profile.`);}
    const p=partition.verifyMemoryRole(partitionRow(key),installed);
    return {...binding,overlay:partition.overlayFor(p,{armSchedules:true}),assertComposition:stdout=>{
      try{partition.assertComposition(stdout,p,{armSchedules:true});}
      catch{throw partition.memoryRoleFailure(`Cannot start ${key}: the effective profile does not provide the required Memory role and storage configuration.`);}
    }};
  }
  const exactReady=key=>listenerProofs.get(key)?.current()??null;
  async function peer(key,id){
    if(await options.peer?.(id)||await command(id))return true;
    const targetRoot=bindingFor(key)?.storageRoot;
    for(const [other,ops] of opsByName){
      if(other===key)continue;
      const binding=bindingFor(other), peerRoot=binding?.storageRoot;
      const distinct=targetRoot&&peerRoot&&resolve(targetRoot).toLowerCase()!==resolve(peerRoot).toLowerCase();
      if((distinct||authorizeTopology)&&await ops.attestPeer?.(row(other),id,binding,{requireListener:false}))return true;
    }
    return false;
  }
  async function bindInstanceGate(key,base,verify){
    if(closed||gates.has(key))return;
    const gate=createGate({devices,onError,onConnectError:verify.connectionError,endpoint:req=>directLoopback(req,row(key)?.publicPort)?{authority:req.headers.host,scheme:'http',local:true,entryUrl:localEntry,profile:key}:externalGate(key,req.headers.host),target:verify.target,exchange:(up,authority)=>{const r=verify.current();return r?.launch.generation===up.generation?base.exchangeAt(r,authority,()=>verify.current()?.launch.generation===up.generation):null;}});
    try{
      const actual=await listenPublic(gate.server,row(key).publicPort??'auto',[port,...ports(key)]);
      if(row(key).publicPort===null)await store.update(r=>{r.publicPort=actual;},key);
      if(closed)await gate.close();else gates.set(key,gate);
    }catch(e){await gate.close();if(e.code!=='EADDRINUSE'&&e.code!=='EACCES')throw e;}
  }
  async function attach(key){
    if(supervisors.has(key))return;
    const p=hubPaths(paths.home,key), isEscape=key===snapshot().escapeProfile;
    await mkdir(p.cwd,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const st=await lstat(p.cwd);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe Hub runtime directory');
    const base=launchOps({...options,paths:p,hubPort:port,adapter,retainHandles:true,stablePort:true,stock:isEscape,excludePorts:()=>ports(key),partitionSpec:()=>launchBinding(key),peer:id=>peer(key,id),authorities:tailscale?[tailscale.hostname]:[],...(isEscape?{overlayFiles:[],heapMiB:undefined}:{})});
    const verify=adapter.handles?nativeRoute({candidate:()=>row(key),active:r=>base.handle(r)?.active(),handshake:base.handshake,onRetire:()=>gates.get(key)?.dropOld(null)}):listenerProof({adapter,candidate:()=>row(key),ready:()=>checkReady(key),pollMs:0,onLost:()=>gates.get(key)?.dropOld(null)});
    listenerProofs.set(key,verify);
    await bindInstanceGate(key,base,verify);
    const ops={...base,async preflight(){
      if(!gates.has(key))throw Error('The assigned public port is not available');
      if(pending.has(key)&&pending.get(key)!=='lifecycle')throw failure('ACTION_PENDING');
      await authorized(key,{start:true});
      await assertConcurrency(key);
      if(isEscape&&!authorizeTopology)await profileRunner(['profiles','stock',key]);
      return await base.preflight();
    },async probe(r,identity){
      await authorized(key);
      return adapter.handles||await adapter.listener(r.backendPort)===identity.pid?base.probe(r,identity):{healthy:false};
    }};
    opsByName.set(key,ops);
    supervisors.set(key,makeSupervisor({store,ops,profile:key,exclusive,fresh,memoryLimit:options.memoryLimit}));
  }
  async function attachWorker(){
    if(options.dreamingControl){workerControl=options.dreamingControl;return;}
    if(!proof)return;
    const worker=partitionRow(DREAMING_PROFILE);if(!worker)return;
    const p=await partition.privateWorkerPaths(hubPaths(paths.home,DREAMING_PROFILE),worker);
    const secretFor=async r=>r?.launch?(await partition.workerGenerationSecret(p,r.launch.generation))??await partition.workerSecret(paths,{initialize:false}):null;
    if(!row(DREAMING_PROFILE)){
      if(options.preserveRuntime)return;
      await store.mutate(s=>{s.worker=emptyInstance();s.worker.desired='running';});
    }
    // An explicit local stop is durable across Hub restarts and plugin edits.
    const workerStore={snapshot:()=>({instances:{[DREAMING_PROFILE]:row(DREAMING_PROFILE)}}),update:fn=>store.mutate(s=>{fn(s.worker);s.worker.lastTransitionUtc=new Date().toISOString();})};
    const control=(getEndpoint,getSecret)=>partition.createDreamingControl({proof,getEndpoint,getSecret});
    const workerReady=()=>{const v=workerSupervisor?.view();return v?.status==='READY'&&!v.verificationPending&&!v.operation?row(DREAMING_PROFILE):null;};
    const verify=nativeMode?nativeRoute({candidate:()=>row(DREAMING_PROFILE),active:r=>base.handle(r)?.active(),handshake:async()=>({state:workerReady()?'verified':'retry'})}):listenerProof({adapter,pollMs:0,candidate:()=>row(DREAMING_PROFILE),ready:workerReady});
    listenerProofs.set(DREAMING_PROFILE,verify);
    const base=launchOps({...options,paths:p,hubPort:port,adapter,retainHandles:true,stablePort:true,excludePorts:()=>ports(),peer:id=>peer(DREAMING_PROFILE,id),partitionSpec:()=>launchBinding(DREAMING_PROFILE),
      spawnEnv:async spec=>({[partition.CONTROL_ENV]:await partition.workerGenerationSecret(p,spec.generation,{initialize:true})}),
      retireGeneration:gen=>partition.retireWorkerSecret(p,gen),authorities:[],privateProbe:async(origin,r,identity)=>{
        try{const binding=bindingFor(DREAMING_PROFILE);if(!binding||!await actorVerified(r,identity,binding))return false;
          await control(()=>origin,()=>secretFor(r)).status();return true;
        }catch{return false;}
      }});
    opsByName.set(DREAMING_PROFILE,base);
    const endpoint=r=>r?`http://127.0.0.1:${r.backendPort}`:null;
    const actorVerified=(r,id,binding)=>nativeAdapter.handles?base.handle(r)?.active():base.attestPeer(r,id,binding);
    workerControl={status:()=>{
      const r=verify.current();return control(()=>endpoint(r),()=>secretFor(r)).status();
    },change:input=>{
      const r=verify.current(), binding=bindingFor(DREAMING_PROFILE);
      return control(async()=>r&&binding&&await actorVerified(r,r.process,binding)?endpoint(r):null,()=>secretFor(r)).change(input);
    }};
    const ops={...base,preflight:async()=>{await authorized(DREAMING_PROFILE,{start:true});await assertConcurrency(DREAMING_PROFILE);return base.preflight();}};
    workerSupervisor=makeSupervisor({store:workerStore,ops,profile:DREAMING_PROFILE,exclusive,fresh,memoryLimit:options.memoryLimit});
  }
  async function dreaming(viewer){
    const runtime=workerSupervisor?.view(), status=runtime?.status??(workerControl?'READY':'STOPPED');
    const processStatus=['STOPPING','BACKOFF'].includes(status)?status==='STOPPING'?'STOPPED':'FAILED':status;
    const off=health=>({revision:`${snapshot().topology.phase}:${processStatus}`,processStatus,schedule:{state:'unavailable',nextDueAt:null},commissioning:proof?{armed:false}:null,health,can:{pause:false,resume:false}});
    if(!workerControl||runtime?.verificationPending||processStatus!=='READY')return off(runtime?.lastError?{code:'worker-unavailable',...(viewer.local?{message:runtime.lastError}:{})}:null);
    try{const v=await workerControl.status();return {...v,processStatus,can:{pause:viewer.local&&!pending.has('dreaming')&&v.can.pause,resume:viewer.local&&!pending.has('dreaming')&&v.can.resume}};}
    catch(e){return off({code:e.code==='DREAMING_WRITER_HELD'?'writer-held':e.code==='PARTITION_RECOVERY_REQUIRED'?'commissioning-recovery-required':'worker-unavailable'});}
  }
  const publicTarget=key=>gates.has(key)?`http://127.0.0.1:${row(key).publicPort}`:null;
  const localEntry=`http://127.0.0.1:${port}/`;
  function policy(s=snapshot()){
    return [{role:'hub',port:s.remote.hubHttpsPort,enabled:s.remote.enabled,target:`http://127.0.0.1:${port}`},...Object.entries(s.instances).map(([profile,r])=>({role:'web',profile,port:r.publish.httpsPort,enabled:s.remote.enabled&&r.publish.enabled,requested:r.publish.enabled,target:publicTarget(profile),settingsRevision:r.settingsRevision}))];
  }
  let expose=null;
  if(tailscale){
    tailscalePlan({...tailscale,hubPort:port,webPort:port===3080?3081:3080}); // validate host/ports without a Serve call
    if(!snapshot().remote)await store.mutate(s=>{s.remote={hubHttpsPort:tailscale.hubHttpsPort,enabled:true};});
    expose=multiTailscaleControl({hostname:tailscale.hostname,snapshotDir:paths.run,run:tailscaleRunner,getPolicy:policy,
      portRules:()=>({min:443,max:65535,reserved:[...new Set([3079,3080,port,...ports()].filter(isPort))].sort((a,b)=>a-b)}),
      checkPublish:async key=>{if(!gates.has(key))throw failure('PORT_CONFLICT');if(commissioningHold||pending.has('dreaming'))throw failure('PARTITION_RECOVERY_REQUIRED');await authorized(key,{start:true});},
      settingsSave:async(before,after)=>store.mutate(s=>{
        if(JSON.stringify(policy(s))!==JSON.stringify(before))throw failure('STALE_PLAN');
        s.remote={hubHttpsPort:after[0].port,enabled:after[0].enabled};
        for(const next of after.slice(1)){
          const r=s.instances[next.profile];r.publish={enabled:next.requested,httpsPort:next.port};r.settingsRevision=next.settingsRevision;
        }
      }),onMove:(before,after)=>{for(const b of before.slice(1)){const a=after.find(x=>x.profile===b.profile);if(b.port!==a?.port||b.enabled!==a?.enabled)gates.get(b.profile)?.dropAuthority(tailscale.hostname+(b.port===443?'':`:${b.port}`));}}
    });
  }
  const hubRoute=()=>expose?.route('hub')??null;
  const remote=()=>{const r=hubRoute(), pair=r?`${r.origin}${pairPath}`:null;return {pairingUrls:pair?[pair]:[],pairingUrl:pair,modeStates:{tailscale:tailscale?(r?'connected':'planned'):'disabled',relay:'disabled'},authorities:[],restartRequired:false,lastError:null};};
  const externalGate=(key,host)=>{const hub=hubRoute(), r=expose?.route('web',key);return hub&&!commissioningHold&&host===r?.authority?{...r,entryUrl:hub.origin,profile:key}:null;};
  const publishView=key=>{
    const r=row(key);
    if(!r.publish.enabled)return {state:'off',url:null,lastError:null};
    const mapped=!commissioningHold&&hubRoute()&&expose?.route('web',key);
    return mapped?{state:'on',url:mapped.origin+'/',lastError:null}:{state:'unavailable',url:null,lastError:null};
  };
  function view(key,local){
    const r=row(key), v=supervisors.get(key)?.view();if(!r||!v)return null;
    const isEscape=key===snapshot().escapeProfile, p=publishView(key), gate=gates.has(key), busy=pending.has(key)||!!v.operation;
    const isReady=gate&&v.status==='READY'&&!v.verificationPending&&!busy, open=isReady&&(local||p.state==='on');
    const status=!gate&&v.status==='STOPPED'?'CONFLICT':v.status;
    const unavailable=open?null:!gate?'UNAVAILABLE':isReady?'NOT_PUBLISHED':status==='STOPPED'?'STOPPED':status==='STARTING'?'STARTING':'UNAVAILABLE';
    const {backendPort,competingPids,...safe}=v;
    const direct=local?directState(!busy&&exactReady(key),opsByName.get(key)):null;
    const expected=sameIdentity(r.process,scans?.value()?.processes.find(x=>x.pid===r.process?.pid));
    const competing=expected&&unmanaged?'WARNING: another serving DSH could share this storage. Inspect ownership before starting another instance.':null;
    return {...safe,status,lastError:!gate?'Assigned public port is unavailable':local?v.lastError??competing:v.lastError||competing?'Instance needs local attention':null,
      role:isEscape?'escape':'work',autoStart:r.autoStart,settingsRevision:r.settingsRevision,models:isEscape?'native-default':'hub-managed',publish:p,
      sessionRisk:isEscape?{sharesSessionList:true,mayHoldOtherWriterLocks:true}:null,
      can:{open,...(direct?{openDirect:direct.openDirect}:{}),start:!busy&&gate&&['STOPPED','FAILED','BACKOFF','CONFLICT','BLOCKED'].includes(status),stop:!busy&&!stopped(key),restart:!busy&&gate&&['READY','UNHEALTHY','BACKOFF','FAILED'].includes(status),autoStart:local&&!busy,publish:local&&gate&&!busy&&!!expose&&!pending.has('serve-settings')},openUnavailableReason:unavailable,...(direct?{directOpenUnavailableReason:direct.reason}: {})};
  }
  function queue(kind,target,viewer,fn,{resource=target,className=kind}={}){
    if(closed||pending.has(resource))throw failure('ACTION_PENDING');
    for(const [id,r] of receipts)if(r.state!=='pending'&&Date.now()-r.finished>600_000)receipts.delete(id);
    if(receipts.size>=256)throw failure('ACTION_PENDING');
    const operationId=randomUUID(), value={operationId,kind,target,state:'pending',error:null,viewer:viewer.local?'local':viewer.deviceId};
    pending.set(resource,className);receipts.set(operationId,value);
    value.work=Promise.resolve().then(fn).then(()=>{value.state='succeeded';},e=>{value.state='failed';value.error={code:e.status?e.code:'OPERATION_FAILED',...(viewer.local&&['SHARED_HOME_UNSAFE','SHARED_HOME_UNVERIFIED','MEMORY_ROLE_INCOMPATIBLE'].includes(e.code)?{message:e.message}:{})};onError(e);}).finally(()=>{value.finished=Date.now();pending.delete(resource);});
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
    await ctl.tick();await listenerProofs.get(key)?.verify();gates.get(key)?.dropOld(row(key).launch?.generation??null);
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
  const profiles=profileManager({store,run:profileRunner,stopped,verifyOffline:inventoryOffline,attach,exclusive,workerStatus:()=>workerSupervisor?.view()??null,
    busy:key=>pending.has(key)||key===DREAMING_PROFILE&&(pending.has('dreaming')||!!workerSupervisor?.isActionPending())||!!supervisors.get(key)?.isActionPending()});
  async function workspaces(){
    const s=snapshot(), rules=s.workspaceRules.slice().sort((a,b)=>b.path.length-a.path.length), items=[], seen=new Set();
    const owns=(dir,p)=>{const r=relative(resolve(dir),resolve(p));return !r||!isAbsolute(r)&&r!=='..'&&!r.startsWith('..\\')&&!r.startsWith('../');};
    for(const key of Object.keys(s.instances)){
      if(key===s.escapeProfile)continue;
      const p=partitionRow(key);
      let native;
      try{
        if(options.workspaceReader)native=await options.workspaceReader(key);
        else if(p){
          const file=join(p.storageRoot,'workspace.json'), st=await lstat(file);
          if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>16*1024*1024)throw failure('WORKSPACES_UNAVAILABLE',503);
          native=JSON.parse(await readFile(file,'utf8'));
        }else continue;
      }catch(e){if(e.code==='ENOENT')continue;if(e.status)throw e;throw failure('WORKSPACES_UNAVAILABLE',503);}
      if(!native)continue;
      if(native.unit?.name!=='workspace'||native.unit.version!==2||!Array.isArray(native.global?.workspaceIds)||!native.tables?.workspaces)throw failure('WORKSPACES_UNAVAILABLE',503);
      for(const id of native.global.workspaceIds){
        const r=native.tables.workspaces[id];
        if(typeof id!=='string'||seen.has(id)||typeof r?.path!=='string'||!isAbsolute(r.path))throw failure('WORKSPACES_UNAVAILABLE',503);
        seen.add(id);
        const explicit=rules.find(x=>owns(x.path,r.path));
        items.push({workspaceId:id,name:typeof r.name==='string'?r.name:r.path,path:r.path,profile:key,source:explicit?.profile===key?'explicit':'default'});
      }
    }
    return {revision:createHash('sha256').update(JSON.stringify([s.defaultWorkProfile,items])).digest('hex'),defaultProfile:s.defaultWorkProfile,items};
  }
  async function call({method,path,u,viewer,body}){
    try{
      if(method==='GET'&&path==='/api/v1/workspaces'){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        return [200,await workspaces()];
      }
      if(method==='GET'&&path==='/api/v1/dreaming')return [200,await dreaming(viewer)];
      if(method==='POST'&&path==='/api/v1/dreaming/schedule'){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        if(pending.has('dreaming')||pending.has(DREAMING_PROFILE)||workerSupervisor?.isActionPending())throw failure('ACTION_PENDING');
        const input=await body();
        if(!input||!['pause','resume'].includes(input.action)||typeof input.expectedRevision!=='string'||Object.keys(input).some(k=>!['action','expectedRevision','confirm'].includes(k))||Object.hasOwn(input,'confirm')&&typeof input.confirm!=='boolean')throw failure('BAD_REQUEST',400);
        const current=await dreaming(viewer);
        if(current.revision!==input.expectedRevision)throw failure('STALE_REVISION');
        if(!current.can[input.action])throw failure('DREAMING_UNAVAILABLE',503);
        if(input.action==='resume'&&current.commissioning?.armed===false&&input.confirm!==true)throw failure('CONFIRMATION_REQUIRED');
        return queue('dreaming-schedule','dreaming',viewer,async()=>{
          try{await workerControl.change(input);commissioningHold=false;}
          catch(e){if(current.commissioning?.armed===false&&['PARTITION_RECOVERY_REQUIRED','DREAMING_OUTCOME_UNKNOWN'].includes(e.code))commissioningHold=true;throw failure(typeof e.code==='string'&&/^[A-Z_]{3,64}$/.test(e.code)?e.code:'DREAMING_OUTCOME_UNKNOWN');}
        });
      }
      const registry=path.match(/^\/api\/v1\/profiles(?:\/([\w.-]{1,64})(?:\/(bundles|base-sync|actions)(\/preview)?)?)?$/);
      if(registry){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        const [,key,command,preview]=registry;
        const privateWorker=key===DREAMING_PROFILE;
        if(key&&!isInstanceProfile(key)&&!(privateWorker&&workerSupervisor))throw failure('NOT_FOUND',404);
        if(privateWorker&&command==='base-sync')throw failure('PROTECTED_PROFILE');
        if(method==='GET'&&!command)return [200,key?await profiles.inspect(key):await profiles.list()];
        if(method!=='POST')return null;
        if(key&&pending.has(key))throw failure('ACTION_PENDING');
        const input=await body();
        if(!key){
          if(!keys(input,'profile','fromBase','expectedRevision')||typeof input.fromBase!=='string'||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
          const create=await profiles.prepareCreate(input);
          return queue('create-profile',input.profile,viewer,create,{resource:'profiles'});
        }
        if(privateWorker&&command==='actions'&&!preview){
          if(!keys(input,'action')||!['start','stop'].includes(input.action))throw failure('BAD_REQUEST',400);
          if(pending.has('dreaming')||workerSupervisor.isActionPending())throw failure('ACTION_PENDING');
          const requested=input.action;
          return queue(requested,key,viewer,async()=>{
            if(requested==='start')await launchBinding(key);
            if(await workerSupervisor.action(requested)===false)throw failure('LIFECYCLE_UNVERIFIED');
            if(requested==='stop'){if(!stopped(key))throw failure('LIFECYCLE_UNVERIFIED');return;}
            const deadline=Date.now()+60_000;
            while(!closed&&Date.now()<deadline){
              await workerSupervisor.tick();await listenerProofs.get(DREAMING_PROFILE)?.verify();
              const v=workerSupervisor.view();if(v.status==='READY'&&!v.verificationPending)return;
              if(['FAILED','BACKOFF','CONFLICT','UNHEALTHY'].includes(v.status))throw failure('LIFECYCLE_UNVERIFIED');
              await delay(500);
            }
            throw failure('LIFECYCLE_UNVERIFIED');
          },{className:'lifecycle'});
        }
        if(command==='bundles'&&!preview){
          if(privateWorker&&pending.has('dreaming'))throw failure('ACTION_PENDING');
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
      const move=path.match(/^\/api\/v1\/remote\/tailscale\/ports(\/preview)?$/), pub=path.match(/^\/api\/v1\/instances\/([\w.-]{1,64})\/publish(\/preview)?$/);
      if(method==='POST'&&(move||pub)){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        if(!expose)throw failure('REMOTE_UNAVAILABLE',503);
        if(pending.has('serve-settings')||pub&&pending.has(pub[1]))throw failure('ACTION_PENDING');
        const input=await body();
        if(move?.[1]){
          if(!keys(input,'target','port','swap','expectedRevision')||input.target!=='hub'&&!isInstanceProfile(input.target)||!shape(input.swap,input.expectedRevision))throw failure('BAD_REQUEST',400);
          return [200,await expose.previewMove(input,viewer)];
        }
        if(pub?.[2]){
          if(!keys(input,'enabled','expectedRevision')||!shape(input.enabled,input.expectedRevision))throw failure('BAD_REQUEST',400);
          return [200,await expose.previewPublish(pub[1],input,viewer)];
        }
        if(!keys(input,'planId')||typeof input.planId!=='string')throw failure('BAD_REQUEST',400);
        const kind=move?'change-https-port':'publish', key=pub?.[1];
        const action=expose.prepare(input.planId,viewer,kind,key);
        return queue(kind,key??'hub',viewer,action,{resource:'serve-settings'});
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
        if(requested!=='stop'){await launchBinding(key);await assertConcurrency(key);}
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
    }catch(e){if(e.status)return [e.status,{code:e.code,...e.details}];throw e;}
  }
  const refresh=async()=>{
    for(const key of supervisors.keys()){
      if(closed)return;
      if(!gates.has(key)){
        const p=row(key).publicPort;
        let free=p===null;
        if(!free)try{free=nativeMode?await portIsFree(p):await adapter.listener(p)===null;}catch{}
        if(free)await bindInstanceGate(key,opsByName.get(key),listenerProofs.get(key));
      }
      await tick(key);
    }
    await workerSupervisor?.tick();await listenerProofs.get(DREAMING_PROFILE)?.verify();
    try{
      const s=nativeMode?await scans.read():await adapter.inventory();if(!s)return;
      const owned=new Map();
      for(const ctl of [...supervisors.values(),...(workerSupervisor?[workerSupervisor]:[])]){
        const {pid,profile,verificationPending,status}=ctl.view(), p=row(profile)?.process;
        if(pid&&!verificationPending&&status==='READY'&&p?.ownerId===s.ownerId&&p.sessionId===s.sessionId&&s.processes.some(x=>sameIdentity(x,p)))owned.set(pid,p);
      }
      const descendant=ownedDescendants(s,owned);
      unmanaged=s.processes.some(x=>(!x.ownerId||x.ownerId===s.ownerId)&&!sameIdentity(x,owned.get(x.pid))&&!descendant(x))||(s.uninspectablePids?.length??0)>0;
    }catch{if(!nativeMode)unmanaged=true;}
  };
  let refreshing, lastSteadyCensus=-Infinity;
  const kick=()=>{
    if(closed)return;
    // Serve verification is independent of the native process census.
    if(!nativeMode)void expose?.status();
    if(refreshing)return;
    const s=snapshot(), rows=managedRows(s).map(([,r])=>r);
    const steady=!nativeMode&&!!nativeAdapter.census&&!pending.size&&rows.every(r=>!r.operation&&(r.desired==='stopped'?!r.launch:!!r.launch&&!!r.process));
    if(steady&&Date.now()-lastSteadyCensus<30000)return;
    if(steady)lastSteadyCensus=Date.now();
    const probe=()=>refresh();
    const ports=[port,...rows.flatMap(r=>[r.publicPort,r.backendPort])];
    refreshing=(steady?sample(ports,probe):probe()).catch(onError).finally(()=>{refreshing=null;});
  };
  try{
    for(const k of Object.keys(snapshot().instances))await attach(k);
    await attachWorker();
    await expose?.reconcileJournal();
    if(expose&&!nativeMode)void expose.status();
    if(!options.preserveRuntime)for(const k of supervisors.keys()){
      const r=row(k);if(!r.launch&&r.desired!==(r.autoStart?'running':'stopped'))await store.update(x=>{x.desired=x.autoStart?'running':'stopped';},k);
    }
  }catch(e){await Promise.allSettled([...gates.values()].map(g=>g.close()));throw e;}
  return {supervisors,worker:workerSupervisor,hasPending:()=>pending.size>0,remote,tailscale:expose,published:host=>{const r=hubRoute();return host===r?.authority?r:null;},call,
    observe:fn=>nativeMode?(scans.value()?fn({...adapter,inventory:async()=>scans.value()}):Promise.reject(Error('No verified ownership scan yet'))):passive(()=>fn(adapter)),
    start(){
      timer=setInterval(kick,5000);timer.unref();kick();
      if(adapter.handles){routeTimer=setInterval(()=>{for(const [k,proof] of listenerProofs)if(k!==DREAMING_PROFILE)void proof.verify({poll:true});},15000);routeTimer.unref();
        handleTimer=setInterval(()=>{for(const proof of listenerProofs.values())proof.pulse?.();},2000);handleTimer.unref();}
    },
    async close(){closed=true;clearInterval(timer);clearInterval(routeTimer);clearInterval(handleTimer);await Promise.allSettled([...gates.values()].map(g=>g.close()));await Promise.allSettled([refreshing,...[...receipts.values()].map(v=>v.work),workerSupervisor?.close(),...[...supervisors.values()].map(s=>s.close())]);},
    instances:viewer=>({schemaVersion:2,revision:String(snapshot().revision),defaultWorkProfile:snapshot().defaultWorkProfile,census:censusStatus(),unmanaged:{detected:unmanaged},viewer:{local:viewer.local,can:viewerCaps(viewer.local)},instances:[...supervisors.keys()].map(k=>view(k,viewer.local))}),
    openDirect:key=>supervisors.has(key)?launchDirect(()=>!pending.has(key)&&exactReady(key),opsByName.get(key)):null,
    async open(viewer,key,generation,cookie){
      if(!supervisors.has(key))return {code:'NOT_FOUND'};
      const external=viewer.local?null:expose?.route('web',key);
      if(!viewer.local&&(!external||!hubRoute()))return {code:'NOT_PUBLISHED'};
      const r=await exactReady(key);
      if(!r||!gates.has(key)||pending.has(key)||generation&&generation!==r.launch.generation)return {code:'NOT_READY'};
      if(!generation)return {generation:r.launch.generation};
      if(external)return {location:external.origin+'/'};
      const grant=await devices.localGrant(cookie);
      return exactReady(key)?.launch.generation===generation?{location:`http://127.0.0.1:${r.publicPort}/`,cookie:devices.cookie(grant)}:{code:'NOT_READY'};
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
  let paths,store,auth,supervisor,ops,devices,gate,gatePort,tunnels,bindGate,tailControl,fleet,cutover,rescue,legacyProof,legacyRefresh;
  const legacyCensus=censusScope(adapter);
  const controlRoutes=new Map(), webRoutes=new Map(), relayState=new Map();
  const pairingUrls=()=>[...webRoutes.values()].map(route=>route.pairingUrl);
  function addRoutes(control,web){
    if(controlRoutes.has(control.authority)||webRoutes.has(web.authority)||controlRoutes.has(web.authority)||webRoutes.has(control.authority)||control.authority===web.authority)throw Error('Duplicate published authority');
    const route={...web,pairingUrl:`${web.scheme}://${control.authority}${pairPath}`};
    controlRoutes.set(control.authority,route);webRoutes.set(web.authority,route);
  }
  const ready=()=>{const r=store?.snapshot().instances[profile], v=supervisor?.view();return r?.launch&&r.process&&v?.status==='READY'&&!v.verificationPending&&!supervisor.isActionPending()?r:null;};
  const api=makeHttpServer({port:()=>port,profile:()=>profile,auth:()=>auth,revision:()=>store?.snapshot().revision??null,onError,serviceId,drain:()=>close(),
    devices:()=>devices,remote:()=>fleet?.remote()??({pairingUrl:pairingUrls()[0]??null,pairingUrls:pairingUrls(),modeStates:{tailscale:tailscale?'planned':'disabled',relay:relay?(relayState.get('hub')&&relayState.get('web')?'connected':'connecting'):'disabled'},authorities:gatePort?[`127.0.0.1:${gatePort}`]:[],web:{publicPort:gatePort??null,publicUrl:gatePort?`http://127.0.0.1:${gatePort}`:null,transports:[...webRoutes.values()].map(route=>route.origin)},restartRequired:false,lastError:null}),
    tailscale:()=>fleet?.tailscale??tailControl,
    multi:()=>fleet,cutover:()=>cutover,
    published:host=>fleet?fleet.published(host):(()=>{const web=controlRoutes.get(host);return web&&{authority:host,scheme:web.scheme};})(),
    openDirect:()=>launchDirect(()=>legacyProof?.current(),ops),
    directAvailability:()=>directState(legacyProof?.current(),ops),
    openInstance:async (generation,authority,cookie)=>{
      const r=legacyProof?.current();if(!r)return null;
      if(generation===undefined)return {generation:r.launch.generation};
      if(r.launch.generation!==generation)return null;
      const external=controlRoutes.get(authority);
      if(external)return {location:external.origin+'/'};
      const result=gatePort?{location:`http://127.0.0.1:${gatePort}/`,cookie:devices.cookie(await devices.localGrant(cookie))}:await ops.openNative(r,()=>legacyProof.current()?.launch.generation===generation);
      return legacyProof.current()?.launch.generation===generation?result:null;
    },
    ctl:{view:()=>supervisor.view(),logs:n=>supervisor.logs(n),isBusy:()=>supervisor?.isActionPending()??true,action:n=>supervisor.action(n)}});
  api.listen({port,host:'127.0.0.1',exclusive:true});
  await once(api,'listening'); // singleton acquired before any directory write
  let timer,startLegacy,legacyRoutes,legacyRouteTimer,legacyHandleTimer;
  let closing;
  const close=()=>closing??=(async()=>{clearInterval(timer);clearInterval(legacyRouteTimer);clearInterval(legacyHandleTimer);tunnels?.stop();const drain=fleet?.close()??supervisor?.close();void legacyProof?.close();await gate?.close();api.closeIdleConnections();await new Promise(resolve=>api.close(resolve));await drain;await legacyRefresh;await rescue?.close();})();
  try{
    const requested=hubPaths(home,profile);
    let actualHome;
    try{actualHome=await realpath(requested.home);}catch(e){if(e.code!=='ENOENT')throw e;actualHome=requested.home;}
    paths=hubPaths(actualHome,profile);
    let boot=options.cutoverBoot, native, identity;
    if(serviceId&&options.registration&&!relay){
      const {cutoverNative}=await import('./cutover-native.mjs');
      native=cutoverNative({home:actualHome,port,registration:options.registration,adapter,tailscaleRunner,env:options.env});
      if(boot?.phase==='held'){
        identity=await adapter.inspect(process.pid);
        if(identity&&(adapter.handles?!await portIsFree(port):await adapter.listener(port)===process.pid)){
          boot=await finishRepairedCutover({home:actualHome,check:()=>native.checkTarget({hubIdentity:identity,requireStopped:true})});
          if(boot?.phase==='applied')options.overlayFiles=boot.exact.input.overlayFiles;
        }
      }
    }
    const pendingPartition=await partition.partitionFence({home:actualHome});
    const maintenance=cutoverFrozen(boot);
    if(pendingPartition.phase==='pending'&&!options.authorizeTopology&&!maintenance)throw Error('Partition migration is pending; no DSH process was started');
    let adoptionPath, adoptionStamp;
    const handoff=join(paths.run,'adopt-only.json');
    if(serviceId)try{
      const st=await lstat(handoff);if(!st.isFile()||st.isSymbolicLink()||st.size>1024)throw Error('Unsafe Hub adoption receipt');
      adoptionStamp=JSON.parse(await readFile(handoff,'utf8')).stamp;
      const saved=await readSettings(actualHome).catch(e=>{throw Error('Hub adoption requires existing state',{cause:e});});
      if(!isV2(saved)||adoptionStamp!==runtimeStamp(saved))throw Error('Hub adoption receipt disagrees with saved generations');
      adoptionPath=handoff;
    }catch(e){if(e.code!=='ENOENT')throw e;}
    store=await openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p),factoryFresh:options.factoryFresh,adoptionStamp});
    if(!isV2(store.snapshot())&&pendingPartition.phase==='armed'&&!maintenance)throw Error('Partition is committed but Hub v2 state has not been activated');
    auth=await openAuth(paths,`127.0.0.1:${port}`);
    devices=await openDevices(paths);
    if(maintenance){
      const view=()=>({profile,desired:'stopped',status:'STOPPED',pid:null,publicPort:null,lastError:'A local cutover is holding DSH offline.'});
      supervisor={view,logs:async()=>({lines:[],truncated:false}),isActionPending:()=>true,close:async()=>{}};
    }else if(isV2(store.snapshot())){
      if(relay)throw Error('Relay is not supported by the multi-profile Hub');
      fleet=await makeFleet({paths,store,adapter,devices,port,tailscale,tailscaleRunner,onError,...options,preserveRuntime:!!adoptionPath});
      supervisor=fleet.supervisors.get(profile);
    } else {
    const saved=store.snapshot().instances[profile];
    if(saved.publicPort!==null&&publicPort!==undefined&&publicPort!=='auto'&&publicPort!==saved.publicPort)throw Error('Public port is already assigned for this profile');
    const requestedPublic=saved.publicPort??publicPort;
    const legacyCandidate=()=>store?.snapshot().instances[profile];
    legacyProof=adapter.handles?nativeRoute({candidate:legacyCandidate,active:r=>ops?.handle(r)?.active(),handshake:r=>ops.handshake(r),onRetire:()=>gate?.dropOld(null)}):listenerProof({adapter:legacyCensus.adapter,candidate:legacyCandidate,ready,pollMs:0,onLost:()=>gate?.dropOld(null)});
    bindGate=async requested=>{
      if(gatePort)return;
      gate=createGate({devices,onError,onConnectError:legacyProof.connectionError,endpoint:req=>directLoopback(req,gatePort)?{authority:req.headers.host,scheme:'http',local:true,hubUrl:`http://127.0.0.1:${port}/`}:webRoutes.get(req.headers.host),
        target:legacyProof.target,
        exchange:(up,authority)=>{const r=legacyProof.current();return r?.launch.generation===up.generation?ops.exchangeAt(r,authority,()=>legacyProof.current()?.launch.generation===up.generation):null;}});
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
    const legacyScans=adapter.handles?advisoryScan(()=>adapter.inventory('advisory')):null;
    const legacyAdapter=legacyScans?{...adapter,inventory:reason=>reason==='adoption'?legacyScans.read():adapter.inventory(reason)}:legacyCensus.adapter;
    const legacyOps=createLaunchOps({paths,hubPort:port,adapter:legacyAdapter,retainHandles:true,...options,excludePorts:excludes,authorities:[...new Set([...(options.authorities??[]),...webRoutes.keys()])]});
    ops={...legacyOps,async probe(r,id){return adapter.handles||await legacyCensus.adapter.listener(r.backendPort)===id.pid?legacyOps.probe(r,id):{healthy:false};}};
    supervisor=makeSupervisor({store,ops,profile,fresh:legacyCensus.fresh,memoryLimit:options.memoryLimit});
    startLegacy=()=>{
      if(registered)tunnels=startRelayRoutes(relay,registered,{hub:port,web:gatePort},(p,on)=>relayState.set(p,on));
      let sampled=-Infinity;
      const tick=()=>{
        if(legacyRefresh)return;
        if(legacyScans)void legacyScans.read().catch(onError);else void tailControl.status();
        const r=store.snapshot().instances[profile], v=supervisor.view();
        const steady=!legacyScans&&!!adapter.census&&!supervisor.isActionPending()&&!r.operation&&(r.desired==='stopped'?!r.launch:!!r.process&&v.status!=='STARTING');
        if(steady&&Date.now()-sampled<30000)return;
        if(steady)sampled=Date.now();
        const refresh=async()=>{await supervisor.tick();await legacyProof.verify();gate?.dropOld(store.snapshot().instances[profile].launch?.generation??null);};
        legacyRefresh=(steady?legacyCensus.sample([port,r.backendPort,r.publicPort],refresh):refresh()).catch(onError).finally(()=>{legacyRefresh=null;});
      };
      timer=setInterval(tick,5000);timer.unref();void tick();
      if(adapter.handles){legacyRouteTimer=setInterval(()=>void legacyProof.verify({poll:true}),15000);legacyRouteTimer.unref();
        legacyHandleTimer=setInterval(()=>legacyProof.pulse(),2000);legacyHandleTimer.unref();}
    };
    legacyRoutes={servePlan,relayRoutes:registered};
    }
    if(serviceId){
      const id=identity??await adapter.inspect(process.pid);
      if(!id||id.pid!==process.pid||!id.creationKey||!id.sessionId||!id.ownerId||!id.commandLine||!id.executable)throw Error('Cannot attest Hub service process');
      await writeFileAtomic(serviceReceipt(paths),JSON.stringify({serviceId,port,id})+'\n');
      if(options.registration&&!relay){
        const input=await readCutoverInput(actualHome,port).catch(e=>{onError(e);return null;});
        const {inspectCutover}=await import('./cutover-native.mjs');
        const {createRepairAssistant}=await import('./repair.mjs');
        if(boot?.phase==='held'){
          rescue=await createRepairAssistant({home:actualHome,port,registration:options.registration,adapter,identity:id,env:options.env,onError});
          if(boot.repairRequested&&await consumeRepairRequest(actualHome))rescue.start();
        }
        const inspectWith=a=>inspectCutover({home:actualHome,port,snapshot:store.snapshot,adapter:a,hubIdentity:id});
        const inspect=()=>inspectWith(adapter), observeInspect=fleet?()=>fleet.observe(inspectWith):inspect;
        const recycle=async()=>{await close();}; // the registered task supplies the next verified boot
        cutover=await createCutover({home:actualHome,config:input,topology:()=>cutoverTopology(store.snapshot()),inspect,observeInspect,draft:native.planDraft,repair:rescue,
          checks:()=>native.checkTarget({hubIdentity:id}),terminalUndo:native.terminalUndo,exact:(direction,record)=>native.planExact(direction,record,async()=>{
            const c=await inspect();return [...c.blockers,...c.stop];
          }),

          async quiesce(observed){
            if(fleet?.hasPending()||runtimeStamp(store.snapshot())!==observed.stamp)throw failure('STALE_PLAN');
            const controls=fleet?new Map([...fleet.supervisors,...(fleet.worker?[[DREAMING_PROFILE,fleet.worker]]:[])]):new Map([[profile,supervisor]]);
            for(const {profile:key} of observed.stop){
              const ctl=controls.get(key);if(!ctl||!await ctl.action('stop'))throw failure('LIFECYCLE_UNVERIFIED');
            }
          },
          async resume(prior){
            await store.mutate(s=>{for(const [key,row] of Object.entries(prior.instances))if(s.instances[key]?.launch===null)s.instances[key].desired=row.desired;if(s.worker&&s.worker.launch===null)s.worker.desired=prior.worker?.desired??'stopped';});
            if(maintenance)setImmediate(()=>void recycle().catch(onError));
          },recycle,onError});
      }
    }
    if(adoptionPath)await unlink(adoptionPath);
    if(!maintenance){if(fleet)fleet.start();else startLegacy();}
    return {port,paths,supervisor,close,...legacyRoutes,launchUrl:async()=>`http://127.0.0.1:${port}/?token=${await auth.mint()}`};
  }catch(e){await close();throw e;}
}
