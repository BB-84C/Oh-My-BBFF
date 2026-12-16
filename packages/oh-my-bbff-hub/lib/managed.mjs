import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {readFile,realpath,lstat,mkdir,unlink} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import manifest from '../package.json' with {type:'json'};
import {PROFILE,HUB_PORT,hubPaths,isHubProfile,resolveDshHome} from './hub-paths.js';
import {DREAMING_PROFILE,isPort,isV2,managedRows,newInstance,runtimeStamp,validateState} from './state.mjs';
import {nativeProfileRunner} from './profiles.mjs';
import {armPartition,openPartitionV2,partitionFence} from './partition-launch.mjs';
import {applyMigration,prepareMigration,checkedApproval,loadPartitionRecord,partitionPaths,requireOffline,vetPartitionPath} from './migrate-storages.mjs';
import {platformAdapter,sameIdentity} from './platform.mjs';
import {readServiceReceipt,serviceReceipt,lastServiceError,portIsFree} from './service.mjs';
import {isLinuxSetupCarrier} from './linux-process.mjs';
import {linuxPath,systemdWord,verifyLinuxStorage} from './linux-platform.mjs';
import {assertDarwinFilesystem,darwinPath,isDarwinSetupCarrier,verifyDarwinStorage} from './darwin-platform.mjs';
import {plistToken} from './darwin-launchd.mjs';
import {darwinInvalidRegistration,serviceRefusalMessage} from './darwin-service-exit.mjs';
function actorLive(adapter,id){
  if(adapter.platform==='linux'||adapter.platform==='darwin')return adapter.active(id.pid,id.creationKey);
  const h=adapter.handles.open(id.pid,{creationKey:id.creationKey});try{return !!h?.active();}finally{h?.close();}
}
const ownActor=adapter=>adapter.inspect(process.pid);
import {openAuth} from './auth.mjs';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {applyRuntimeRebind,assertRebindStopped,readRuntimeBinding,runtimePairFile,runtimeRebindError,sameRuntimePair,validateRuntimePair,writeRuntimeBinding} from './runtime-rebind.mjs';
import {readSettings} from './hub.mjs';
import {createLaunchOps} from './launch.mjs';
import {connectionRoutes,effectiveConnections,normalizeConnections,readLegacyExposure} from './remote/connections.mjs';
import {openDevices} from './remote/devices.mjs';
import {pairPath} from './remote/gate.mjs';
import {cutoverJournal,cutoverFrozen,terminalPartitionMatches} from './cutover.mjs';
import {commandInvocation,inertNodeFlags} from './native-inventory.mjs';
import {doorManagement} from './door-managed.mjs';
import {adminGrant,adminSetupWarning,ensureAdminGrant,hasVerifiedAdminGrant,provisionAdminEscape,refreshAdminOptOut,uninstallEscapeAdmin} from './admin-provision.mjs';
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&isAbsolute(a)&&isAbsolute(b)&&resolve(a).toLowerCase()===resolve(b).toLowerCase();
function hubCommand(id,{entry,exe}={}){
  // Exact executable and entry; only inert Node flags can precede the bin.
  const line=id?.commandLine??'';
  if(!/^\s*(?:"[^"\r\n]*"|[^\s"]+)(?:[ \t]+(?:"[^"\r\n]*"|[^\s"]+))*[ \t]*$/.test(line))return null;
  const argv=[...line.matchAll(/"([^"]*)"|([^\s"]+)/g)].map(m=>m[1]??m[2]);
  const at=argv.findIndex((value,i)=>i>0&&samePath(value,entry));
  if(!samePath(id.executable,exe)||!(/^(?:node|node\.exe)$/i.test(argv[0]??'')||samePath(argv[0],exe))||at<1||!inertNodeFlags(argv.slice(1,at)))return null;
  return commandInvocation(argv.slice(at+1));
}

const exec=promisify(execFile);
const {hubTaskName:namedTask,hubRegistrationPath}=platformAdapter();
const allowed=new Set(['profile','hubPort','instancePort','gatePort','heapMiB','overlayFiles','connections','legacyExposure','tailscale','setupTimeoutSeconds']);
// Cutover is validated and loaded by the local Hub, never by routine setup.
const installSettings=raw=>{if(!raw||typeof raw!=='object'||Array.isArray(raw))return raw;const {multiProfile,...config}=raw;return config;};
export const managementPath=hubRegistrationPath;
export function validateHubConfig(raw={},home,override){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!allowed.has(key)))throw Error('Invalid Hub configuration: unknown field');
  if(raw.instancePort!==undefined&&raw.gatePort!==undefined&&raw.instancePort!==raw.gatePort)throw Error('Conflicting instance port settings');
  const config={profile:override??raw.profile??PROFILE,hubPort:raw.hubPort??HUB_PORT,instancePort:raw.instancePort??raw.gatePort??3080,...(raw.heapMiB===undefined?{}:{heapMiB:raw.heapMiB}),setupTimeoutSeconds:raw.setupTimeoutSeconds??90,overlayFiles:raw.overlayFiles??[],...(raw.connections===undefined?{}:{connections:normalizeConnections(raw.connections)})};
  // In-process backward compatibility, never serialized into a new registration.
  Object.defineProperty(config,'gatePort',{get:()=>config.instancePort});
  if(!isHubProfile(config.profile)||!isPort(config.hubPort)||!(config.instancePort==='auto'||isPort(config.instancePort))||config.hubPort===3080||config.hubPort===config.instancePort)throw Error('Invalid Hub profile or port assignment');
  if(!Number.isInteger(config.setupTimeoutSeconds)||config.setupTimeoutSeconds<5||config.setupTimeoutSeconds>1800)throw Error('Invalid Hub setup timeout');
  if(config.heapMiB!==undefined&&(!Number.isInteger(config.heapMiB)||config.heapMiB<128))throw Error('Invalid Hub heap limit');
  if(!Array.isArray(config.overlayFiles)||config.overlayFiles.length>16||config.overlayFiles.some(p=>typeof p!=='string'||!p||/[\r\n\0]/.test(p)))throw Error('Invalid Hub overlay list');
  config.overlayFiles=config.overlayFiles.map(p=>resolve(home,p));
  if(raw.tailscale!==undefined&&raw.legacyExposure!==undefined)throw Error('Conflicting legacy address records');
  const legacy=raw.legacyExposure??raw.tailscale;
  if(legacy!==undefined)config.legacyExposure=readLegacyExposure(legacy);
  return config;
}
async function json(path,{registration=false}={}){
  try{const t=await lstat(path);if(!t.isFile()||t.isSymbolicLink()||t.size>65536){const error=Error('Invalid Hub settings file');if(registration)error.code='DARWIN_REGISTRATION_INVALID';throw error;}return JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
/** Resolve the current native DSH carrier using the owning package's public bin field. */
export async function dshInvocation(scriptPath=process.argv[1],exe=process.execPath){
  const entry=await realpath(scriptPath);let dir=dirname(entry);
  for(;;){
    const manifest=await json(join(dir,'package.json'));
    if(manifest?.name==='@deepseek-ai/dsh'&&typeof manifest.bin?.dsh==='string'&&await realpath(resolve(dir,manifest.bin.dsh))===entry)return {entry,exe:await realpath(exe)};
    const parent=dirname(dir);if(parent===dir)break;dir=parent;
  }
  throw Error('Run this command through the installed DSH launcher: dsh bbff-hub');
}
export const isSetupCarrier=(identity,native)=>identity?.platform==='linux'?isLinuxSetupCarrier(identity,native):identity?.platform==='darwin'?isDarwinSetupCarrier(identity,native):hubCommand(identity,native)==='setup';
export async function readManagement(home,path=managementPath(home)){
  const mac=process.platform==='darwin', s=await json(path,{registration:mac});if(!s)return null;
  try{
    if(s.home!==home||s.taskName!==namedTask(home)||!isAbsolute(s.entry??'')||!isAbsolute(s.exe??'')||!s.carrier?.creationKey||!Number.isInteger(s.carrier?.pid)||!isSetupCarrier(s.carrier,s)||s.factoryFresh!==undefined&&typeof s.factoryFresh!=='boolean')throw Error('Invalid Hub registration receipt');
    return {...s,config:validateHubConfig(s.config,home)};
  }catch(error){if(mac)error.code='DARWIN_REGISTRATION_INVALID';throw error;}
}
export function nativeService(s){
  const adapter=platformAdapter();
  if(adapter.platform==='linux')return async action=>(await import('./linux-service.mjs')).linuxHubService(s,adapter)(action);
  if(adapter.platform==='darwin')return async action=>(await import('./darwin-service.mjs')).darwinHubService(s,adapter)(action);
  return adapter.hubService(s);
}
function client(reg,request=fetch){
 const p=reg.config, paths=hubPaths(reg.home,p.profile), authority=`127.0.0.1:${p.hubPort}`, origin='http://'+authority;
 async function cookie(){const a=await openAuth(paths,authority,{initialize:false});return a.serviceCookie();}
 async function call(path,{method='GET',body,serviceId,timeout=6000}={}){
   return request(origin+path,{method,redirect:'manual',signal:AbortSignal.timeout(timeout),headers:{Origin:origin,Cookie:await cookie(),...(body?{'Content-Type':'application/json'}:{}),...(serviceId?{'x-bbff-hub-service':serviceId}:{})},body:body?JSON.stringify(body):undefined});
 }
 return {
   async instances(){const r=await call('/api/v1/instances');if(!r.ok)throw Error('Hub instance status unavailable');return await r.json();},
   async runtime(serviceId){const r=await call('/api/v1/hub/runtime',{serviceId,timeout:10000});if(!r.ok)throw Error('Hub runtime verification is unavailable');return r.json();},
    async status(profile=p.profile){const r=await call('/api/v1/instances');if(!r.ok)throw Error('Hub instance status unavailable');const data=await r.json();const row=data.instances?.find(x=>x.profile===profile);if(!row)throw Error('Managed profile does not match running Hub');return {...row,...(data.version?{hubVersion:data.version}:{})};},
   async action(action,profile=p.profile){const r=await call('/api/v1/instances/'+encodeURIComponent(profile)+'/actions',{method:'POST',body:{action}});if(![200,202].includes(r.status))throw Error(`Hub refused ${action} (${r.status})`);},

   async open(){const a=await openAuth(paths,authority,{initialize:false});return `${origin}/?token=${await a.mint()}`;}
 };
}
async function wait(label,fn,ms=90000){const end=Date.now()+ms;while(Date.now()<end){const result=await fn();if(result)return result;await sleep(550);}throw Error(label);}
const waitWarning='Do not start DSH another way until `dsh bbff-hub status` shows installed:false.';
export async function waitForSetup({web,config,attest,interrupted=()=>false,now=Date.now,sleep:delay=sleep,onView=()=>{}}){
 const deadline=now()+config.setupTimeoutSeconds*1000;
 for(;;){
   const v=await web.status();onView(v);
   if(!v.verificationPending&&['CONFLICT','FAILED','BACKOFF'].includes(v.status))throw Error('Managed DSH did not start: '+(v.lastError??v.status));
   if((v.status==='READY'||v.doorRoutingPending===true)&&!v.verificationPending)return true;
   if(interrupted()||now()>=deadline){
     // An unavailable inventory cannot prove launch failure. Leave the Hub in
     // place to reconcile rather than rolling back a potentially healthy boot.
     if(v.verificationPending)return false;
     if(v.desired==='running'&&['STARTING','UNHEALTHY'].includes(v.status)){
       try{if(await attest())return false;}catch{return false;}
     }
     throw Error('Managed DSH did not become ready and no live generation could be verified');
   }
   await delay(550);
 }
}
export async function stopOfflineGeneration(ops,adapter,row){
 if(!row?.launch)return;
 const stopped={...row,desired:'stopped'};
 const found=await ops.reconcile(stopped);
 if(found.state==='gone'){await ops.retire?.(row);return;}
 if(found.state==='owned'){
   if(ops.terminate)await ops.terminate(found.identity,row);else await adapter.terminate(found.identity);
   if((await ops.reconcile(stopped)).state==='gone'){await ops.retire?.(row);return;}
 }
 throw Error(`Saved DSH generation cannot be stopped safely${row.process?.pid?` (saved PID ${row.process.pid})`:''}. ${waitWarning}`);
}
async function confirmedProcesses(s,home,adapter){
  const found=[];
  for(const [name,row] of managedRows(s))if(row.launch&&row.process){
    const ops=createLaunchOps({paths:hubPaths(home,name),adapter});
    const live=await ops.reconcile(row);
    if(live.state==='owned'&&sameIdentity(live.identity,row.process))found.push(live.identity);
  }
  return found;
}
async function currentProcesses(home,adapter,profile){
 const record=await readServiceReceipt(home).catch(()=>null), row=(await readSettings(home).catch(()=>null))?.instances?.[profile];
 const items=[];
 for(const [label,id] of [['Hub',record?.id],['DSH',row?.process]]){
   if(id&&await Promise.resolve().then(()=>actorLive(adapter,id)).catch(()=>false))items.push(`${label} PID ${id.pid}`);
 }
 return items.length?'Still running: '+items.join(', ')+'.':'No live identity could be confirmed; check status.';
}
const isCandidate=(r,rows)=>!r.ownerId||r.ownerId===rows.ownerId;
export async function refuseForeignDsh(adapter,known){
 const rows=await adapter.inventory('launch');
 const foreign=rows.processes.filter(r=>isCandidate(r,rows)&&!known.some(p=>sameIdentity(r,p)));
 const unseen=rows.uninspectablePids?.filter(Number.isInteger)??[];
 if(unseen.length)console.warn('Could not inspect these Node/DSH command lines: '+unseen.join(', ')+'.');
 if(foreign.length||(adapter.handles||adapter.platform==='linux'||adapter.platform==='darwin')&&unseen.length)throw Object.assign(Error(`Stop DSH first. Other possible DSH processes: ${[...foreign.map(p=>p.pid),...unseen].filter(Number.isInteger).join(', ')||'unknown'}. Nothing was stopped.`),{code:'DSH_ALREADY_RUNNING'});
}
// Keep the exact Windows inventory, not the subset saved in Hub state.
// An uninspectable process is uncertainty, not permission to move a writer's files.
export function cutoverInspector(adapter,{hubPort=HUB_PORT,carrier,native}={}){
  const allowed=carrier&&native&&isSetupCarrier(carrier,native)?carrier:null;
  return async()=>{
    if(!adapter.supported)throw Error('Offline cutover requires a supported process inventory');
    const sample=await adapter.inventory();
    if(!sample.sessionId||!Array.isArray(sample.processes))throw Error('Offline cutover process inventory is incomplete');
    const foreign=sample.processes.filter(row=>!allowed||!sameIdentity(row,allowed));
    const uncertain=(sample.uninspectablePids??[]).map(pid=>({pid,unverified:true}));
    const occupied=!await portIsFree(hubPort);
    return [...foreign,...uncertain,...(occupied?[{pid:null,hubListener:true}]:[])];
  };
}

/** Consumes two explicitly approved offline digests. There is no automatic
 * upgrade or destructive public CLI path to this function. */
export async function applyHubCutover({home,hubPort=HUB_PORT,escapePort=3080,activation,profileState,instancePolicy={},profiles={},remote,connections,adminReinstall=false,native,inspectComposition,onStep=async()=>{},beforeMutation=async()=>{}},adapter=platformAdapter()){
  home=await realpath(home);
  const inspectOffline=cutoverInspector(adapter,{hubPort});
  await requireOffline(inspectOffline,home);
  if(!/^[a-f0-9]{64}$/.test(activation?.id??'')||!/^[a-f0-9]{64}$/.test(profileState?.id??'')||typeof inspectComposition!=='function')throw Error('Exact offline activation, profile-state approvals and composition probe required');
  const {ownership,memory}=activation;
  const migration={home,ownership,memory,profileStateId:profileState.id,inspectOffline,beforeMutation};
  const relocation={home,sourceProfile:PROFILE,targetProfile:ownership.defaultProfile,entry:native.entry,inspectOffline,beforeMutation};
  // Resolve optional migration machinery before any state is moved.
  const {applyProfileState,sealInlineProfileState}=await import('./profile-state.mjs');
  if(ownership.policy?.worker==='inline'){
    // Both journal fences are already durable before the Web directory moves.
    await prepareMigration(migration,activation.id);
    await onStep('profile-state');await applyProfileState(relocation,profileState.id);
    await onStep('storage');await applyMigration(migration,activation.id);
    const paths=hubPaths(home), run=nativeProfileRunner({home,entry:native.entry,dshNode:native.exe,env:native.env});
    if(await adminGrant(paths))await provisionAdminEscape({paths,profile:PROFILE,run,replaceVerifiedSource:adminReinstall});
    const facts=await Promise.all([PROFILE,ownership.defaultProfile].map(async key=>JSON.parse(await run(['profiles','composition-facts',key]))));
    await sealInlineProfileState(relocation,profileState.id,facts);
  }else{
    await onStep('storage');await applyMigration(migration,activation.id);
    await onStep('profile-state');await applyProfileState(relocation,profileState.id);
  }
  await armPartition({home,activationId:activation.id,inspectOffline,inspectComposition});
  const proof=await openPartitionV2({home,activationId:activation.id});
  const paths=hubPaths(home), migrationPaths=partitionPaths(home), committed=checkedApproval((await loadPartitionRecord(migrationPaths,migrationPaths.journal,{required:true})).approval);
  if(committed.id!==proof.activationId||committed.ownership.defaultProfile!==ownership.defaultProfile)throw Error('Committed topology does not match the cutover');
  return withFileLock(paths.state,async()=>{
    await requireOffline(inspectOffline,home);
    await vetPartitionPath(home,paths.state,{file:true});
    const old=await readSettings(home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(old&&(old.hubPort!==hubPort||(old.profile??PROFILE)!==PROFILE))throw Error('Saved Hub binding differs from the approved cutover');
    if(isV2(old)&&old.topology.phase==='partitioned'){
      if(old.topology.activationId!==activation.id)throw Error('Another partition is active');
      return old;
    }
    const names=[PROFILE,...proof.profiles.filter(p=>p.name!==DREAMING_PROFILE).map(p=>p.name)];
    if(Object.keys(instancePolicy).some(k=>!names.includes(k))||Object.keys(profiles).some(k=>!names.includes(k)||k===PROFILE))throw Error('Unapproved profile settings');
    const rows=names.map(name=>{const policy=instancePolicy[name]??{}, escape=name===PROFILE;
      if(policy.autoStart!==undefined&&typeof policy.autoStart!=='boolean'||policy.publish!==undefined&&typeof policy.publish!=='boolean')throw Error('Invalid instance policy');
      const r=newInstance({autoStart:policy.autoStart??(name===committed.ownership.defaultProfile),publicPort:escape?escapePort:policy.publicPort??null,httpsPort:policy.httpsPort??null});
      r.publish.enabled=policy.publish===true;
      return [name,r];
    });
    const state=validateState({schemaVersion:2,revision:(old?.revision??0)+1,homeId:old?.homeId??randomUUID(),hubPort,profile:PROFILE,escapeProfile:PROFILE,defaultWorkProfile:committed.ownership.defaultProfile,...(escapePort===3080?{}:{escapePort}),topology:{phase:'partitioned',activationId:proof.activationId},workspaceRules:committed.ownership.workspaceRules,profiles,instances:Object.fromEntries(rows),...(remote?{remote}:{}),...(connections?{connections}: {})});
    await writeFileAtomic(paths.state,JSON.stringify(state,null,2)+'\n');
    return state;
  });
}

export async function managedCommand(command,options={},deps={}){
  const adapter=deps.adapter??platformAdapter(), linux=adapter.platform==='linux', mac=adapter.platform==='darwin', posix=linux||mac;
  if(!adapter.supported||!adapter.handles&&!posix)throw Error('Hub lifecycle installation requires Windows, Linux systemd or a macOS GUI login session');
  const home=await realpath(deps.home??resolveDshHome()), path=managementPath(home), serviceFor=deps.service??nativeService;
  if(linux&&command==='setup'){systemdWord(home);await adapter.manager.preflight(home);}
  if(mac&&command==='setup'){plistToken(home);await adapter.manager.preflight();await assertDarwinFilesystem(home);}
  const useClient=s=>client(s,deps.request??fetch);
  // An injected scheduler service is a deterministic unit fixture, unless it
  // supplies its own door lifecycle too. The real carrier always uses both.
  const door=deps.door??(deps.service?null:linux?(await import('./linux-door-managed.mjs')).linuxDoorManagement(home,adapter):mac?(await import('./darwin-door-managed.mjs')).darwinDoorManagement(home,adapter):doorManagement(home,adapter));
  if(!['setup','uninstall','status','pair'].includes(command))throw Error('Unknown Hub command');
  if(command==='pair')return withFileLock(path,async()=>{
    const saved=await readManagement(home);if(!saved)throw Error('Run dsh bbff-hub setup first.');
    if(!(await serviceFor(saved)('status')).runtime?.running)throw Error('The Hub is not running. Check dsh bbff-hub status.');
    const {config}=saved, state=await readSettings(home), publicPort=state.instances[config.profile]?.publicPort;
    if(state.hubPort!==config.hubPort||!publicPort)throw Error('The Hub gate is not configured.');
    const declared=connectionRoutes(effectiveConnections({connections:config.connections,legacy:config.legacyExposure,profile:config.profile},state),state.instances);
    const pairingUrl=declared.primary?declared.primary.origin+pairPath:null;
    const {code,expiresAt}=await (await openDevices(hubPaths(home,config.profile))).issue({name:options.name,access:'operator'});
    return {code,expiresAt,pairingUrl};
  });
  if(command==='status'){
    const invalidRegistration={installed:true,running:false,lastStartupError:serviceRefusalMessage};
    let saved;
    try{saved=await readManagement(home);}catch(error){if(mac&&darwinInvalidRegistration(error))return invalidRegistration;throw error;}
    if(!saved){const lastStartupError=await lastServiceError(home);return lastStartupError?{installed:false,lastStartupError}:{installed:false};}
    const doorStartupError=linux?await (await import('./linux-service.mjs')).linuxServiceStartupError(adapter.manager,'door',home).catch(()=>null):mac?await (await import('./darwin-service.mjs')).darwinStartupError(home,'door',adapter).catch(()=>null):null;
    const doorReport=doorStartupError?{door:{running:false,lastStartupError:doorStartupError}}:{};
    const pending=await cutoverJournal(home).read().catch(()=>({phase:'held',unreadable:true}));
    if(pending?.unreadable)return {installed:true,running:false,port:saved.config.hubPort,...doorReport,cutover:{phase:'held',checks:[{id:'switch-receipt',ok:false,message:'The cutover receipt is unreadable; ordinary starts are blocked.'}]}};
    if(['applying','rolling-back'].includes(pending?.phase)){
      const worker=pending.worker&&sameIdentity(await adapter.inspect(pending.worker.pid),pending.worker)?pending.worker:null;
      const refusal=posix?(await serviceFor(saved)('status').catch(()=>null))?.runtime?.lastStartupError:null;
      return {installed:true,running:false,port:saved.config.hubPort,profile:saved.config.profile,...(refusal?{lastStartupError:refusal}:{}),...doorReport,cutover:{phase:pending.phase,operationId:pending.operation.id,worker:worker?{pid:worker.pid,creationKey:worker.creationKey}:null}};
    }
    let service;
    try{service=await serviceFor(saved)('status');}catch(error){if(mac&&darwinInvalidRegistration(error))return {...invalidRegistration,port:saved.config.hubPort,profile:saved.config.profile,...doorReport};throw error;}
    const view=service.runtime?.running?await useClient(saved).instances():null;
    const binding=await readRuntimeBinding(runtimePairFile(hubPaths(home)));
    const runtimeReport={...(binding.active?{runtime:binding.active}:{}),...(binding.pending?{runtimeRebindPending:true}:{})};
    let cutover;
    if(pending?.accepted&&pending.mutated){
      const {cutoverNative}=await import('./cutover-native.mjs');
      const caller=await ownActor(adapter);
      const report=await cutoverNative({home,port:saved.config.hubPort,registration:saved,adapter,runtime:binding.active??saved}).checkTarget({caller});
      cutover={phase:pending.phase,...report};
    }
    // Offline reads do not require a live Hub and never edit a receipt.
    const offlineRecovery=[];
    const snapshot=await readSettings(home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(isV2(snapshot)){
      const paths=hubPaths(home), store={snapshot:()=>snapshot}, watched=new Map();
      let offlineScan;
      const verifyOffline=async key=>{
        if(!watched.has(key))watched.set(key,(async()=>{
          offlineScan??=(async()=>({known:await confirmedProcesses(snapshot,home,adapter),caller:await ownActor(adapter),service:(await readServiceReceipt(home).catch(()=>null))?.id,inventory:await adapter.inventory('recovery-status')}))();
          const {known,caller,service,inventory}=await offlineScan;
          const own=snapshot.instances[key]?.process;
          return !inventory.uninspectablePids?.length&&inventory.processes.every(r=>!isCandidate(r,inventory)||[caller,service,...known.filter(x=>!sameIdentity(x,own))].some(p=>sameIdentity(r,p)));
        })().catch(()=>false));
        return watched.get(key);
      };
      for(const [kind,load] of [['workspace-move',async()=>(await import('./workspace-move-controller.mjs')).openWorkspaceMoves({paths,store,verifyOffline})],['profile-escrow',async()=>(await import('./profile-escrow.mjs')).openProfileEscrow({paths,store,verifyOffline})]]){
        try{const driver=await load();for(const {id} of driver.repairs())offlineRecovery.push(await driver.check(id));}
        catch{offlineRecovery.push({kind,canResolve:false,reason:'A recovery receipt could not be safely read.'});}
      }
    }
    const selected=view?.instances?.find(x=>x.profile===saved.config.profile);
    if(view&&!selected)throw Error('Managed profile does not match running Hub');
    return {installed:service.installed,running:!!service.runtime?.running,port:saved.config.hubPort,profile:saved.config.profile,...runtimeReport,lastStartupError:service.runtime?.lastStartupError??await lastServiceError(home),...doorReport,...(cutover?{cutover}:{}),...(offlineRecovery.length?{offlineRecovery}:{}),...(selected?{instance:{...selected,...(view.version?{hubVersion:view.version}:{})}}:{}),...(view?.schemaVersion===2?{instances:view.instances,defaultWorkProfile:view.defaultWorkProfile}:{})};
  }
  return withFileLock(path,async()=>{
    let saved=await readManagement(home);
    const file=runtimePairFile(hubPaths(home)), binding=saved?await readRuntimeBinding(file):null;
    const rebind=command==='setup'&&(options['runtime-node']!==undefined||options['runtime-entry']!==undefined);
    if(binding?.pending&&!rebind)throw Error('A runtime rebind is incomplete. Repeat setup with both explicit runtime paths to recover.');
    const cutover=await cutoverJournal(home).read().catch(()=>({phase:'held'}));
    const cutoverFence=await partitionFence({home});
    if(cutoverFrozen(cutover)||cutoverFence.phase==='pending'||!terminalPartitionMatches(cutoverFence,cutover))throw Error('Finish cutover recovery before changing the Hub installation. No service was stopped.');
    if(command==='uninstall'){
      if(!saved)return {installed:false};
      const cutover=await cutoverJournal(home).read();
      if(['applying','rolling-back'].includes(cutover?.phase)||cutover?.phase==='held'&&cutover.mutated)throw Error('Finish cutover recovery in the local Hub before uninstalling. No service was stopped.');
      try{
        const prior=await readSettings(home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
        const web=useClient(saved), svc=serviceFor(saved), paths=hubPaths(home), key=prior?.escapeProfile;
        const runtime=binding.active??saved;
        const run=deps.profileRunner??nativeProfileRunner({home,entry:runtime.entry,dshNode:runtime.exe});
        await uninstallEscapeAdmin({paths,profile:key,kind:prior?.profiles?.[key]?.bootstrapRecovery?'bootstrap-recovery':'stock',run,credentials:deps.adminCredentials,
          async stopAndProve(profile){
            const live=await svc('status');
            if(live.runtime?.running){
              const v=await web.status(profile);
              if(v.status!=='STOPPED'||v.desired!=='stopped'||v.pid!==null){await web.action('stop',profile);await wait('Escape did not stop before removing its management bundle',async()=>{
                const r=await web.status(profile);return r.status==='STOPPED'&&r.desired==='stopped'&&r.pid===null;
              });}
            }else{
              const r=(await readSettings(home)).instances[profile];
              if(r.launch)await stopOfflineGeneration(createLaunchOps({paths:hubPaths(home,profile),adapter}),adapter,r);
            }
            const current=await readSettings(home), durable=current.instances[profile];
            if(live.runtime?.running&&(durable.launch||durable.process||durable.operation||durable.desired!=='stopped'))throw Error('Escape writer is not verified stopped. Hub and Door are still installed.');
            await refuseForeignDsh(adapter,[await ownActor(adapter),...(await confirmedProcesses(current,home,adapter)),(await readServiceReceipt(home))?.id].filter(x=>x&&x.pid!==durable.process?.pid));
          }});
        // Only after native admin removal verifies may uninstall disable Hub
        // or cut the independent Door. Failure above retains registration.
        await removeManaged(saved,svc,adapter,web,door);
        if(binding.active)await unlink(file);
        await unlink(path);return {installed:false};
      }
      catch(e){throw Error(`${e.message} ${await currentProcesses(home,adapter,saved.config.profile)} ${waitWarning}`,{cause:e});}
    }
    if(options['rollback-door']){
      if(!saved||!door||options.profile||options['runtime-node']!==undefined||options['runtime-entry']!==undefined)throw Error('Door rollback requires the current managed Hub and no other setup options.');
      if(!await door.remove({state:await readSettings(home)}))throw Error('No independent door is installed');
      await (await openDevices(hubPaths(home))).prepareCredentialRollback();
      return {doorRemoved:true};
    }
    async function optionalAdmin(native,readPrior,initial=false){
      if(!deps.adminCredentials?.resolve||!deps.adminCredentials?.set)return deps.adminCarrier?adminSetupWarning('credentials'):undefined;
      let stage='state';const step=value=>{stage=value;};
      try{
        const prior=await readPrior(), paths=hubPaths(home), key=initial?PROFILE:prior?.escapeProfile??null;
        if(!key){step('grant');await ensureAdminGrant(paths,deps.adminCredentials);return;}
        const row=prior?.instances[key];
        const run=deps.profileRunner??nativeProfileRunner({home,entry:native.entry,dshNode:native.exe}), kind=prior?.profiles?.[key]?.bootstrapRecovery?'bootstrap-recovery':'stock';
        step('stock');const current=JSON.parse(await run(['profiles',kind,key]));
        // The native stock probe checks the installed bundle's pinned bytes.
        // If its grant also verifies, there is no provisioning write to fence.
        step('grant');if(current.adminInstalled===true&&await hasVerifiedAdminGrant(paths,deps.adminCredentials))return;
        if(row&&(row.launch||row.process||row.operation||row.desired!=='stopped'))return adminSetupWarning('running');
        step('optOut');if(await refreshAdminOptOut(paths,key,current.adminInstalled,deps.adminCredentials))return;
        step('writers');if(!initial)await refuseForeignDsh(adapter,[await ownActor(adapter),...(await confirmedProcesses(prior,home,adapter)),(await readServiceReceipt(home))?.id].filter(Boolean));
        step('grant');await ensureAdminGrant(paths,deps.adminCredentials);
        step('stock');await provisionAdminEscape({paths,profile:key,kind,run,step});
      }catch(error){return adminSetupWarning(stage,error);}
    }
    if(rebind){
      if(!saved||options.profile!==undefined||!options['runtime-node']||!options['runtime-entry'])throw Error('Runtime rebind requires an existing Hub and both explicit runtime paths with no other setup options.');
      const service=serviceFor(saved), web=useClient(saved), paths=hubPaths(home);
      const old=binding.active??await validateRuntimePair(saved), next=await validateRuntimePair({exe:options['runtime-node'],entry:options['runtime-entry']});
      const prior=await service('status');
      if(!prior.installed)throw Error('The registered Hub service must be installed before rebinding.');
      if(prior.runtime?.running&&(await web.instances()).version!==manifest.version)throw Error('Upgrade the registered Hub with regular setup before rebinding its runtime.');
      const doorIdentity=async()=>{
        const d=await door?.status(), birth=d?.creationKey??d?.filetime;
        if(!d?.running||!Number.isSafeInteger(d.pid)||!birth)throw Error('The independent Door identity could not be verified.');
        return {pid:d.pid,birth:String(birth)};
      };
      const doorBefore=await doorIdentity(), id=randomUUID(), pending={id,pair:next};
      let started;
      return applyRuntimeRebind({old,next,
        async check(){
          const state=await readSettings(home);assertRebindStopped(state);
          if(state.hubPort!==saved.config.hubPort||(state.profile??PROFILE)!==saved.config.profile)throw Error('Saved Hub binding does not match its service');
          if(cutoverFrozen(await cutoverJournal(home).read()))throw Error('Finish cutover recovery before rebinding the runtime.');
          if(isV2(state)){
            const {openWorkspaceMoves}=await import('./workspace-move-controller.mjs'), {openProfileEscrow}=await import('./profile-escrow.mjs');
            const store={snapshot:()=>state};
            if((await openWorkspaceMoves({paths,store})).repairs().length||(await openProfileEscrow({paths,store})).repairs().length)throw Error('Finish offline profile and workspace recovery before rebinding the runtime.');
          }
          await refuseForeignDsh(adapter,[await ownActor(adapter),(await readServiceReceipt(home))?.id].filter(Boolean));
        },
        async stop(){
          const result=await service('stop');
          if(result.running!==false||!await portIsFree(saved.config.hubPort))throw Error('The registered Hub did not drain.');
        },
        stage:({active})=>writeRuntimeBinding(file,{active,pending}),
        async start(){started=await service('start');},
        async verify(){
          const proof=await readServiceReceipt(home), identity=proof?.id;
          if(!started?.running||!started.creationKey||started.creationKey===prior.runtime?.creationKey||!identity||started.pid!==identity.pid||started.creationKey!==identity.creationKey||!await actorLive(adapter,identity))throw Error('The new Hub service identity could not be verified.');
          const view=await web.runtime(proof.serviceId);
          if(view?.id!==id||view.pid!==started.pid||view.version!==manifest.version||view.pending!==true||!sameRuntimePair(view.probe,next))throw runtimeRebindError('RUNTIME_REBIND_VERIFICATION_FAILED','The restarted Hub could not verify the selected runtime under its own Node.');
          const current=await doorIdentity();
          if(current.pid!==doorBefore.pid||current.birth!==doorBefore.birth)throw Error('The independent Door identity changed during the rebind.');
          return {ok:true,previousRuntime:old,runtime:next,nodeVersion:view.probe.node,hubPid:started.pid,doorPid:current.pid};
        },
        async commit(active){
          const staged=await readRuntimeBinding(file);
          if(staged.pending?.id!==id||!sameRuntimePair(staged.pending.pair,active))throw Error('The runtime rebind receipt changed before commit.');
          await writeRuntimeBinding(file,{active,pending:null});
        },
        restore:active=>writeRuntimeBinding(file,{active,pending:null}),
      });
    }
    if(saved){
      if(options.profile&&options.profile!==saved.config.profile)throw Error('Uninstall the currently managed profile before changing it.');
      const service=serviceFor(saved), web=useClient(saved), live=await service('status');
      const view=live.runtime?.running?await web.status():null;
      if(view?.hubVersion===manifest.version){
        if(door)await (await door.configure(saved,await readSettings(home))).activate();
        const warning=await optionalAdmin(binding.active??saved,()=>readSettings(home));
        return {profile:view.profile,url:await web.open(),alreadyInstalled:true,doorRoutingPending:view.doorRoutingPending,warning};
      }
      const upgrade=await restartHub(saved,service,adapter,web,live,door);
      const warning=await optionalAdmin(binding.active??saved,()=>readSettings(home));
      return {profile:upgrade.profile,url:await web.open(),alreadyInstalled:true,upgrade,doorRoutingPending:upgrade.doorRoutingPending,warning};
    }
    const config=validateHubConfig(installSettings(await json(join(home,'hub.config.json'))??{}),home,options.profile), caller=await ownActor(adapter);
    if(!caller?.ownerId||!caller.sessionId||!caller.creationKey||!caller.commandLine)throw Error('Cannot verify the interactive Hub command process');
    await refuseForeignDsh(adapter,[caller]);
    for(const port of [config.hubPort,...(config.instancePort==='auto'?[]:[config.instancePort])])if(!await portIsFree(port))throw Error(`Stop DSH or free port ${port} first. Nothing was stopped.`);
    const native=await (deps.dshInvocation??dshInvocation)();
    // Verify the DSH loader accepts this profile and declared overlays before starting any service.
    if(posix)for(const v of [native.entry,native.exe,...config.overlayFiles])(mac?plistToken:systemdWord)(v);
    let dump;
    try{dump=await (deps.compose??compose)(native,home,config);}
    catch(e){throw Error('DSH profile or overlay could not be composed. No service was installed.',{cause:e});}
    const servicePath=mac?darwinPath(native.exe):linux?linuxPath(native.exe):undefined;
    if(posix){
      await (mac?verifyDarwinStorage:verifyLinuxStorage)(dump,{home,profileDir:hubPaths(home,config.profile).profileDir});
      const advisory=await adapter.manager.checkEnvironment(dump,mac?{PATH:servicePath,DSH_HOME:home,HOME:adapter.manager.userHome}:undefined);if(advisory)process.emitWarning(advisory.message,{code:advisory.code});
    }
    await refuseForeignDsh(adapter,[caller]);
    const prior=await readSettings(home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    const fence=await partitionFence({home});
    if(fence.phase==='pending'||fence.phase==='armed'&&(!isV2(prior)||prior.topology.activationId!==fence.activationId))throw Error('Finish offline partition recovery before setup. No service was installed.');
    let factoryFresh=!prior&&config.profile===PROFILE&&(config.instancePort===3080||mac&&isPort(config.instancePort))&&!config.overlayFiles.length&&config.heapMiB===undefined;
    let bootstrapFirstRun=false;
    if(factoryFresh)try{await (deps.profileRunner??nativeProfileRunner({home,entry:native.entry,dshNode:native.exe}))(['profiles','stock',PROFILE]);}
    catch(error){
      if(error.code!=='STOCK_NOT_PRISTINE')throw error;
      // A customized Web is work, not a stock recovery profile. Install the
      // management UI without implicitly starting or altering that profile.
      factoryFresh=false;bootstrapFirstRun=true;
    }
    const adminWarning=await optionalAdmin(native,()=>prior,factoryFresh);
    saved={...native,home,taskName:namedTask(home),carrier:caller,config,factoryFresh,...(posix?{path:servicePath}:{})};
    await writeFileAtomic(path,JSON.stringify(saved)+'\n');
    const service=serviceFor(saved), web=useClient(saved);
    let interrupted=false;const signal=()=>{
      interrupted=true;
      const paths=hubPaths(home,config.profile), pids=[];
      // DSH's own SIGINT handler may exit the process as soon as its app tree
      // is disposed, so emit the warning synchronously before that handler.
      for(const [label,file,read] of [['Hub',serviceReceipt(paths),x=>x.id?.pid],['DSH',paths.state,x=>x.instances?.[config.profile]?.process?.pid]]){
        try{const pid=read(JSON.parse(readFileSync(file,'utf8')));if(Number.isInteger(pid))pids.push(`${label} ${pid}`);}catch{}
      }
      console.error(`Setup interrupted. ${pids.length?'Last recorded PIDs, which may still be running: '+pids.join(', ')+'. ':'A scheduled install may still be active. '}${waitWarning}`);
    };process.prependListener('SIGINT',signal);
    try{
      if(door){
        // Prepare a protected door root before any lifecycle action. Stock
        // first boot will publish its route after creating durable state.
        await openDoorRoot(home,adapter,config.hubPort,config.profile,prior);
        await (await door.configure(saved,prior)).activate();
      }
      const staged=await service('install');if(!staged.installed||staged.enabled!==false)throw Error('Hub task did not install disabled');
      const started=await service('start');
      const id=(await readServiceReceipt(home))?.id;
      if(!started?.running||started.pid!==id?.pid||started.creationKey!==id.creationKey||!await actorLive(adapter,id))throw Error('Hub task does not own its listener');
      let doorRoutingPending=false;const onView=v=>{doorRoutingPending=v.doorRoutingPending===true;};
      const v2Boot=factoryFresh||isV2(prior);
      const bootState=v2Boot?await readSettings(home):null;
      await refuseForeignDsh(adapter,[caller,id,...(v2Boot?await confirmedProcesses(bootState,home,adapter):[])]);
      if(v2Boot){
        const v=await web.status();
        if(bootState.instances[config.profile].autoStart){
          const attest=async()=>{const r=(await readSettings(home)).instances[config.profile];return !!r.launch&&(await createLaunchOps({paths:hubPaths(home,config.profile),adapter}).reconcile(r)).state==='owned';};
          const ready=await waitForSetup({web,config,attest,interrupted:()=>interrupted,onView});
          return {profile:config.profile,url:await web.open(),alreadyInstalled:false,starting:!ready,doorRoutingPending,warning:adminWarning};
        }
        return {profile:v.profile,url:await web.open(),alreadyInstalled:false,warning:adminWarning};
      }
      const inert=await web.status();if(inert.status!=='STOPPED'||inert.pid!==null||inert.desired!=='stopped')throw Error('Hub is not inert before profile Start');
      if(bootstrapFirstRun)return {profile:config.profile,url:await web.open(),bootstrapFirstRun:true,warning:adminWarning};
     if(interrupted)return {profile:config.profile,url:await web.open(),startNotSent:true,warning:`Setup interrupted. ${await currentProcesses(home,adapter,config.profile)} ${waitWarning}`};
      await web.action('start');
      const attested=async()=>{const row=(await readSettings(home)).instances[config.profile];return (await createLaunchOps({paths:hubPaths(home,config.profile),adapter}).reconcile(row)).state==='owned';};
      const ready=await waitForSetup({web,config,attest:attested,interrupted:()=>interrupted,onView});
      return {profile:config.profile,url:await web.open(),alreadyInstalled:false,starting:!ready,doorRoutingPending,warning:ready?undefined:`${await currentProcesses(home,adapter,config.profile)} ${waitWarning}`};
    }catch(e){
      if(mac&&e.code==='LAUNCHD_START_UNVERIFIED'&&e.preserveLaunchd)throw e;
      try{await removeManaged(saved,service,adapter,web,door);await unlink(path);}
      catch(rollback){throw Error(`${e.message} Automatic cleanup could not be verified. ${await currentProcesses(home,adapter,config.profile)} ${waitWarning}`,{cause:rollback});}
      throw e;
    }finally{process.off('SIGINT',signal);}
  });
}
async function openDoorRoot(home,adapter,port,profile,prior){
  if(prior)return;
  // The product already has a private-root initializer, but do not create its
  // state.json here; the boot owns the v1/v2 policy decision.
  const paths=hubPaths(home,profile);
  for(const dir of [paths.root,paths.run,...(['linux','darwin'].includes(adapter.platform)?[paths.logs]:[])]){
    await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const item=await lstat(dir);if(!item.isDirectory()||item.isSymbolicLink())throw Error('Unsafe Door root');
    if(dir===paths.root)await adapter.privateDirectory(dir);
  }
}
const upgradeProofReasons=new Set(['launch-log','launch-token','launch-token-rejected','signing-key','timeout','transport','backend-unavailable','freshness','signed-response']);
export async function attestUpgradeEndpoint(profile,{check,probe,pause=sleep,now=()=>performance.now(),deadline=now()+60_000,progress=()=>{},signal}){
  const start=now(), attempts=3;
  let n=0, proof={state:'retry',reason:'timeout'};
  while(n<attempts&&now()<deadline&&!signal?.aborted){
    await check();
    const timeoutMs=Math.min(15_000,Math.floor(deadline-now()));
    if(timeoutMs<1||signal?.aborted)break;
    progress({profile,attempt:++n,attempts});
    proof=await probe({timeoutMs,signal});await check();
    if(proof?.state==='verified'&&now()<=deadline&&!signal?.aborted)return;
    if(proof?.state!=='retry')break;
    if(n<attempts&&deadline-now()>2)await pause(Math.min(500*n,Math.floor(deadline-now())-1));
  }
  const retry=proof?.state==='retry'||proof?.state==='verified';
  const kind=retry?'retry-exhausted':'contradiction', reason=upgradeProofReasons.has(proof?.reason)?proof.reason:retry?'timeout':'unavailable';
  const elapsed=Math.max(0,Math.round(now()-start)), code=retry?'DSH_ENDPOINT_RETRY_EXHAUSTED':'DSH_ENDPOINT_CONTRADICTION';
  throw Object.assign(Error(`The saved DSH generation's endpoint could not be verified (${profile}): ${code}; ${kind}/${reason}, ${n} attempt${n===1?'':'s'} in ${elapsed} ms.`),{code});
}

// Charge only endpoint proof time, not Task Scheduler or adoption time.
// Every round gets some of the original budget even if an earlier peer stalls.
export function setupProofBudget(seconds,now=()=>performance.now()){
  const total=Math.min(60_000,seconds*1000), reserved=Math.min(12_000,Math.floor(total/5));
  let spent=0, round=0;
  return async fn=>{
    const start=now(), after=2-round++;
    try{return await fn(start+Math.max(0,total-spent-after*reserved));}
    finally{spent+=Math.max(0,now()-start);}
  };
}

async function restartHub(saved,service,adapter,web,task,door){
  const {home,config}=saved, {profile,hubPort}=config;
  // The status call attested the registered task and old listener.
  if(!task.installed)throw Error('The owned Hub task is missing. No restart was attempted.');
  const readRow=async()=>{
    const state=await readSettings(home);
    if(state.hubPort!==hubPort||(state.profile??PROFILE)!==profile)throw Error('Saved Hub binding does not match its task');
    for(const [,row] of managedRows(state))if(row.operation||!(row.desired==='stopped'&&!row.launch||row.desired==='running'&&row.launch&&row.process))throw Error('Managed DSH is changing state. Wait for it to settle before restarting the Hub.');
    return state;
  };
  const before=await readRow(), primary=before.instances[profile];
  const spendProof=setupProofBudget(config.setupTimeoutSeconds);
  const attest=state=>spendProof(async deadline=>{
    if(runtimeStamp(before)!==runtimeStamp(state))throw Error('The saved DSH generation changed during the Hub restart');
    const abort=new AbortController();let first;
    const peers=managedRows(state).filter(([,row])=>row.process).map(async([name,row])=>{
      const ops=createLaunchOps({paths:hubPaths(home,name),adapter});
      const check=async()=>{
        if(runtimeStamp(await readRow())!==runtimeStamp(before))throw Error('The saved DSH generation changed during the Hub restart');
        const found=await ops.reconcile(row);
        if(found.state!=='owned'||!sameIdentity(found.identity,row.process))throw Error(`The saved DSH generation could not be verified by identity (${name})`);
      };
      try{
        if(name===DREAMING_PROFILE)await check();
        else await attestUpgradeEndpoint(name,{check,deadline,signal:abort.signal,
          progress:({attempt,attempts})=>console.error(`Waiting for ${name} to answer… ${attempt}/${attempts}`),
          probe:({timeoutMs,signal})=>ops.handshake(row,{diagnose:true,timeoutMs,signal})});
      }catch(e){if(!first){first=e;abort.abort();}}finally{ops.close();}
    });
    await Promise.all(peers);if(first)throw first;
  });
  await attest(before);
  const stagedDoor=await door?.configure(saved,before);
  let stopAttempted=false,startAttempted=false;
  try{
    // Preserve existing child policy even if the legacy stop path stalls
    // after disabling its task and recovery must re-enable it.
    if(isV2(before))await writeFileAtomic(join(hubPaths(home,profile).run,'adopt-only.json'),JSON.stringify({stamp:runtimeStamp(before)})+'\n');
    stopAttempted=true;
    const stopped=await service('stop');
    if(stopped.running!==false||!await portIsFree(hubPort))throw Error('The old Hub did not drain');
    await attest(await readRow());
    const activeDoor=await stagedDoor?.activate();
    startAttempted=true;
    const started=await service('start');
    if(!started.running||!started.creationKey||started.creationKey===task.runtime?.creationKey)throw Error('The new Hub listener could not be verified');
    const identity=(await readServiceReceipt(home))?.id;
    if(started.pid!==identity?.pid||!await actorLive(adapter,identity))throw Error('The new Hub identity could not be verified');
    const result=await wait('Timed out waiting for the new Hub to adopt DSH',async()=>{
      const data=await web.instances();
      if(data.version!==manifest.version)throw Error('The registered task did not start Hub '+manifest.version);
      for(const [name,row] of Object.entries(before.instances)){
        const view=data.instances?.find(x=>x.profile===name);
        if(!view||view.pid!==(row.process?.pid??null)||view.desired!==row.desired)throw Error(`The new Hub did not retain the saved DSH generation (${name})`);
        // A stopped escape with an occupied public port needs no adoption.
        if(isV2(before)&&name===before.escapeProfile&&!row.process&&row.desired==='stopped'&&view.status==='CONFLICT')continue;
        if(!view.verificationPending&&['CONFLICT','FAILED','BACKOFF'].includes(view.status))throw Error(`The new Hub could not adopt DSH (${name}): ${view.status}`);
        if(view.verificationPending||view.status!==(row.process?'READY':'STOPPED')&&!(row.process&&view.doorRoutingPending===true))return null;
      }
      return {hubVersion:data.version,pid:primary.process?.pid??null,doorRoutingPending:data.instances?.some(x=>x.doorRoutingPending===true)};
    },config.setupTimeoutSeconds*1000);
    await attest(await readRow());
    return {profile,hubVersion:result.hubVersion,hubPid:started.pid,dshPid:result.pid,doorPid:activeDoor?.pid??null,doorRoutingPending:result.doorRoutingPending};
  }catch(error){
    let recovery='';
    if(stopAttempted&&!startAttempted){
      // A failure after DisableOwned must not abandon the scheduled task disabled.
      try{await service('start');recovery=' The registered Hub task was re-enabled.';}
      catch(e){recovery=` Hub task recovery did not verify (${e.message}).`;}
    }
    throw Error(`${error.message}. No DSH stop or restart was requested.${recovery} Run dsh bbff-hub status before retrying setup.`,{cause:error});
  }
}
async function compose(native,home,config){
  const {stdout}=await exec(native.exe,[native.entry,'--profile',config.profile,...config.overlayFiles.flatMap(p=>['--patch',p]),'--dump-config'],{env:{...process.env,DSH_HOME:home},windowsHide:true,timeout:25000,maxBuffer:4**20});
  if(!/^\- id: webserver\s*$/m.test(stdout)||!/^\- id: web-runtime\s*$/m.test(stdout))throw Error('The selected DSH profile is not a Web application');
  return stdout;
}
async function removeManaged(saved,service,adapter,web,door){
  const disabled=await service('disable');
  if(disabled?.enabled!==false)throw Error('Hub task disable could not be verified');
  const paths=hubPaths(saved.home,saved.config.profile);
  const live=await service('status');
  const read=()=>readSettings(saved.home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  const prior=await read();
  if(live.runtime?.running){
    const profiles=isV2(prior)?Object.keys(prior.instances):[saved.config.profile];
    for(const profile of profiles){
      const v=await web.status(profile);
      if(v.status!=='STOPPED'||v.desired!=='stopped'||v.pid!==null){await web.action('stop',profile);await wait('Managed DSH did not stop',async()=>{const r=await web.status(profile);if(r.status==='CONFLICT')throw Error(`Managed DSH identity conflict. ${waitWarning}`);return r.status==='STOPPED'&&r.pid===null&&r.desired==='stopped';});}
    }
  }else for(const [name,row] of managedRows(prior))if(row?.launch)await stopOfflineGeneration(createLaunchOps({paths:hubPaths(saved.home,name),adapter}),adapter,row);
  const off=await service('uninstall');
  if(off.installed!==false||!await portIsFree(saved.config.hubPort))throw Error('Hub task or listener did not disappear');
  await door?.remove({state:await read()});
  // An already-dispatched trigger can leave a newer child before the Hub
  // drains. Now that the task and Hub listener are gone, attest the final row.
  const state=await readSettings(saved.home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(!state)return;
  if(state.hubPort!==saved.config.hubPort||(state.profile??PROFILE)!==saved.config.profile)throw Error('Saved Hub binding changed during uninstall; preserving the runtime state');
  for(const [name,final] of managedRows(state))if(final.launch)await stopOfflineGeneration(createLaunchOps({paths:hubPaths(saved.home,name),adapter}),adapter,final);
  if(isV2(state)){
    // Retire runtime generations without losing the committed topology and
    // the owner’s row policies. Setup can reattach these same addresses later.
    await withFileLock(paths.state,async()=>{
      const latest=await read();if(!isV2(latest)||runtimeStamp(latest)!==runtimeStamp(state))throw Error('Hub state changed after drain; preserving it');
      for(const [,r] of managedRows(latest)){r.launch=null;r.process=null;r.operation=null;r.desired='stopped';r.lastFailure=null;r.retry={consecutiveFailures:0,nextAttemptAtUtc:null,latched:false};}
      ++latest.revision;
      await writeFileAtomic(paths.state,JSON.stringify(latest,null,2)+'\n');
    });
  }else await unlink(paths.state);
}
