import {choosePublicPort,probePublicPort,startPublicPortPolicy} from './public-ports.mjs';
import {authenticatedDshRelease,makeBootstrapPackageSelector,currentModelFinding,makeModelCatalogue,modelObservations} from './model-catalogue.mjs';
import {modelBlockers,sharedTeamModelHints,visibleModelBlockers} from './model-startup.mjs';
import {createServer as httpServer} from 'node:http';
import {competingWritersMessage,writerHint} from './writer-diagnostics.mjs';
import {once} from 'node:events';
import manifest from '../package.json' with {type:'json'};
import {makeProfileSetup} from './profile-setup.mjs';
import {bootstrapTopology,keptWebLayout,keptWebCopy,workspaceAuthority} from './bootstrap-topology.mjs';
import {vetPartitionPath} from './migrate-storages.mjs';
import {readDoorRegistration} from './door-control.mjs';
import {readLinuxDoor} from './linux-door-control.mjs';
import {doorLink,doorOpenable} from './door-link.mjs';
import {doorManagement} from './door-managed.mjs';
import {optionalLaunchRouting,routingOverlay,assertForeignRouting} from './foreign-routing.mjs';
import {containsPath} from './workspace-routing.js';
import {lexicalPathKey,physicalWriteRoot,sameWriteRoot} from './path-identity.mjs';
import {lstat,open as openFile,readFile,realpath,mkdir,rename,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {hubPaths,resolveDshHome,HUB_PORT,PROFILE,isHubProfile} from './hub-paths.js';
import {DREAMING_PROFILE,emptyInstance,isPort,isV2,isInstanceProfile,managedRows,openState,runtimeStamp,validateState} from './state.mjs';
import {join,isAbsolute,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import * as partition from './partition-launch.mjs';
import {platformAdapter,sameIdentity} from './platform.mjs';
import {createLaunchOps} from './launch.mjs';
import {DSH_STARTUP_MS,makeSupervisor} from './supervisor.mjs';
import {openAuth,directLoopback} from './auth.mjs';
import {makeHttpServer} from './http.mjs';
import {assertRebindStopped,runtimeCommitObserved} from './runtime-rebind.mjs';
import {portIsFree,serviceReceipt,validServiceId} from './service.mjs';
import {advisoryScan} from './advisory-scan.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {openDevices} from './remote/devices.mjs';
import {pairingDiagnostics} from './pair-resume.mjs';
import {createGate,listenPublic,pairPath} from './remote/gate.mjs';
import {registerRelay,startRelayRoutes} from './remote/transports.mjs';
import {browserBinding,connectionRoutes,effectiveConnections} from './remote/connections.mjs';
import {connectionSettings} from './remote/connection-settings.mjs';
import {planInstancePublish} from './remote/instance-publish.mjs';
import {nativeRoute} from './native-route.mjs';
import {nativeProfileRunner,profileManager} from './profiles.mjs';
import {nativePluginManager,installLiveBundle,removeLiveBundle,verifyLiveBundle} from './live-plugin-manager.mjs';
import {targetResolver,upgradeImpact} from './upgrade-impact.mjs';
import {ADMIN_GRANT_FILE,authenticateAdminGrant,createHubMcp} from './mcp/index.mjs';
import {hubActor,makeMcpOperations} from './mcp-operations.mjs';
import {adminPortOverride,provisionAdminEscape} from './admin-provision.mjs';
import {openProfileEscrow} from './profile-escrow.mjs';
import {openWorkspaceMoves} from './workspace-move-controller.mjs';
import {readStorages} from './storage-domains.mjs';
import {archivePolicyFor,inlineArchiveOverlay,assertArchiveOverlay,probeDreamingArchiveCapability} from './dreaming-archive-policy.mjs';
import {requireWorkspaceArchiveCapability} from './workspace-archive-capability.mjs';
import {navigationForHub,resolveOpenIntent} from './hub-open-intent.mjs';
import {normalizeDreamingManage,writesDreaming} from './dreaming-manage.mjs';
import {createCutover,cutoverTopology,cutoverFrozen,cutoverJournal,terminalPartitionMatches,consumeRepairRequest,finishRepairedCutover,ownedDescendants,readCutoverInput,timeCutover} from './cutover.mjs';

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
async function bindPublicListener(server,wanted,excluded,policy){
  if(wanted!=='auto')return {port:await listenPublic(server,wanted,excluded),dynamic:false};
  return choosePublicPort({policy,excluded,async tryBind(p){
    try{await listenPublic(server,p,excluded);return true;}
    catch(e){if(['EADDRINUSE','EACCES','EADDRNOTAVAIL'].includes(e.code))return false;throw e;}
  }});
}
function selectPublicPort(wanted,excluded,policy,host){
  if(wanted!=='auto')return {port:wanted,dynamic:false};
  return choosePublicPort({policy,excluded,tryBind:p=>probePublicPort(p,host)});
}
const isolationHelp='This profile stays stopped until it has isolated storage. Use a verified multi-profile setup, or copy the kept Web profile instead.';
const actionReasons={
  PROFILE_ISOLATION_REQUIRED:isolationHelp,DOOR_ROUTE_PENDING:'The Door has not verified this profile’s listening port yet. Try again when it is ready.',
  PROFILE_ROUTING_STOP_REQUIRED:'Stop the other work profiles before adding this folder so all profiles reopen with the same session routing.',
  COPY_STORAGE_UNVERIFIED:'Hub could not verify the copy’s own native storage patch.',
  COPY_STORAGE_OVERRIDE_CONFLICT:'This copy already declares a different storage root. Review its profile patch before starting it.',
  COPY_STORAGE_REPAIR_STOP_REQUIRED:'Stop this copy and any unverified DSH writers before Hub can repair its native storage patch.',
  BAD_REQUEST:'Review the supplied values and try again.',ACTION_PENDING:'Wait for the current operation to finish.',STALE_REVISION:'The profile or workspace changed; reload and review it again.',STALE_PLAN:'This review is no longer current; review the change again.',PROFILE_MUST_STOP:'Stop the profile and make sure no other process can write to it.',
  PROFILE_READBACK_FAILED:'Hub could not verify the installed plugin set; review the profile before applying another change.',PROFILE_UNAVAILABLE:'Hub could not read the native profile list.',PROFILE_EXISTS:'That native profile name is already in use.',PROFILE_WRITER_UNVERIFIED:'Hub could not confirm that every possible writer was stopped.',
  PROTECTED_PROFILE:'This action is not allowed on a protected profile.',LOCAL_ONLY:'Open Hub directly on this computer to make this change.',NOT_FOUND:'That item no longer exists in Hub.',INVALID_LABEL:'Enter a display name of 1–64 characters, or clear it.',INVALID_SPEC:'Choose a supported npm bundle or local archive.',LOCAL_BUNDLE_CHANGED:'The installed source changed; pick it again from the local list.',
  WORKSPACE_KEEP_REQUIRED:'Keep the current setup before assigning folders to a profile created after the switch, so an older Undo cannot miss the new profile.',CONFIRMATION_REQUIRED:'Review and explicitly confirm this change.',PROFILE_PINNED:'Keep the current setup before deleting this profile.',PROFILE_ESCROW_UNVERIFIED:'Hub could not verify the profile’s directory or recovery storage.',WORKSPACE_MOVE_UNVERIFIED:'Hub could not verify the native storage for this folder.',NATIVE_PROFILE_CHANGED:'The running profile changed; open a new review.',PARTITION_UNVERIFIED:'Hub could not verify a separate storage root for this profile.',
  NATIVE_PLUGIN_REFUSED:'DSH refused this plugin change; check the bundle and review again.',NATIVE_PLUGIN_UNAVAILABLE:'Hub could not verify the running profile’s plugin manager.',NATIVE_PLUGIN_RESTART_PENDING:'Restart this profile to finish its pending plugin change.',NATIVE_PLUGIN_OUTCOME_UNKNOWN:'DSH did not confirm the result; reload the installed plugins before retrying.',NATIVE_BBFF_ARCHIVE_REQUIRED:'Use a verified local BBFF archive for this live change.',NATIVE_ARCHIVE_UNVERIFIED:'Hub could not verify the selected local archive.',BASE_UNAVAILABLE:'The recorded base profile is unavailable.'
};
const trustedReasonCodes=new Set(['MODEL_PROVIDER_UNAVAILABLE','MODEL_OVERLAY_DUPLICATE','MODEL_COMPOSITION_UNVERIFIED','WORKSPACE_WIDGETS_UPDATE_REQUIRED','WORKSPACE_MOVE_COLLISION','PROFILE_WRITER_UNVERIFIED','PROFILE_MAPPED','PROFILE_TEMPLATE','PROFILE_RUNNING','PROFILE_PENDING','PROFILE_STORAGE_UNVERIFIED','PROFILE_ESCROW_UNVERIFIED','PROFILE_ESCROW_REPAIR_REQUIRED','REPAIR_NOT_VERIFIED','WORKSPACE_DIRECTORY_UNVERIFIED','WORKSPACE_ALREADY_ASSIGNED','WORKSPACE_MOVE_UNVERIFIED','WORKSPACE_MOVE_REPAIR_REQUIRED','WORKSPACE_MOVED_START_FAILED','WORKSPACE_WRITER_UNVERIFIED','SHARED_HOME_UNSAFE','SHARED_HOME_UNVERIFIED','MEMORY_ROLE_INCOMPATIBLE','NATIVE_PLUGIN_FIBER_FAILED','CONNECTION_UNAVAILABLE','CONNECTION_UNVERIFIED','CONNECTION_RECOVERY_REQUIRED','PUBLISH_HTTPS_REQUIRED','PUBLISH_LISTENER_REQUIRED','PUBLISH_PORT_UNAVAILABLE','PUBLIC_PORT_POLICY_UNVERIFIED']);
const actionReason=(e,kind,local)=>local&&e.startIssue?.message||local&&trustedReasonCodes.has(e.code)&&e.message!==e.code&&e.message||actionReasons[e.code]||({['profile-delete']:'Hub could not move this profile to recovery storage; check its current status and recovery details.', ['profile-restore']:'Hub could not restore this profile; check its name and recovery receipt.', ['workspace-add']:'Hub could not register this folder; check the target profile and reopen the review.', ['base-sync']:'Hub could not finish the base update; review what is now installed in the target profile.', bundles:'Hub could not verify the plugin change; reload its installed plugin list before retrying.'})[kind]||'Hub could not verify the result; reload the affected item before retrying.';
const viewerCaps=local=>({open:true,lifecycle:true,devices:local,remote:local,instanceSettings:local,profiles:local,workspaces:local,dreamingControl:local,upgradeImpact:local,dshUpgradeImpact:local,profileEscrow:local,moveWorkspaces:local,openIntent:true});

function fleetWriters(sample,rows,hasHandle){
  if(!sample)return null;
  const owned=new Map();
  for(const [key,row] of rows){
    const p=row.process;
    if(p?.ownerId===sample.ownerId&&(sample.platform==='linux'||p?.sessionId===sample.sessionId)&&hasHandle(key,row))owned.set(p.pid,p);
  }
  const descendant=ownedDescendants(sample,owned);
  return {rows:sample.processes.filter(x=>(!x.ownerId||x.ownerId===sample.ownerId)&&!sameIdentity(x,owned.get(x.pid))&&!descendant(x)),pids:sample.uninspectablePids??[]};
}
const writersDetected=writers=>writers?!!(writers.rows.length||writers.pids.length):null;
export const fleetWriterStatus=(sample,rows,hasHandle)=>writersDetected(fleetWriters(sample,rows,hasHandle));
export function fleetAdvisoryScan({ownedRows,hasHandle,inventory},options){
  const capture=()=>ownedRows().filter(([key,r])=>hasHandle(key,r)).map(([key,r])=>[key,{process:{...r.process}}]);
  return advisoryScan(async()=>{
    // A completed sample keeps its ownership classification when Stop
    // subsequently retires one of the exact births held during the capture.
    const before=capture(), sample=await inventory(), after=capture();
    if(!sample)return null;
    const observed=new Map(sample.processes.map(p=>[p.pid,p]));
    const held=[...before,...after].filter(([,r])=>!observed.has(r.process.pid)||sameIdentity(r.process,observed.get(r.process.pid)));
    return {...sample,writers:fleetWriters(sample,held,()=>true)};
  },options);
}
export function observeFleet(scans,adapter,fn){
  const observed=scans.value();if(!observed)throw Error('No current verified ownership scan');
  return fn({...adapter,inventory:async()=>observed});
}
async function makeFleet({paths,store,adapter,devices,port,connectionConfig,onError,launchOps=createLaunchOps,authorizeTopology,...options}){
  const routes=new Map();
  const supervisors=new Map(), opsByName=new Map(), gates=new Map(), receipts=new Map(), pending=new Map();
  const snapshot=store.snapshot, row=key=>key===DREAMING_PROFILE?snapshot().worker:snapshot().instances[key];
  const scans=fleetAdvisoryScan({ownedRows:()=>managedRows(snapshot()),inventory:()=>adapter.inventory('advisory'),hasHandle:(key,r)=>{
    try{return opsByName.get(key)?.handle(r)?.active()===true;}catch{return false;}
  }});
  const hasGate=key=>options.door?options.door.has(row(key)?.publicPort):gates.has(key);
  const gateConflict=key=>options.door?options.door.portConflict(row(key)?.publicPort):!hasGate(key);
  async function waitGate(key){
    if(!options.door||hasGate(key))return hasGate(key);
    const until=Date.now()+10000;
    do{
      await options.door.sync(snapshot());
      if(hasGate(key))return true;
      await delay(200);
    }while(!closed&&Date.now()<until);
    return false;
  }
  const recovery=key=>snapshot().escapeProfile===key&&snapshot().profiles[key]?.bootstrapRecovery===true;
  const keptWeb=key=>key===PROFILE&&snapshot().profile===key&&snapshot().topology.phase==='fresh'&&snapshot().profiles[key]?.bootstrapKeptWeb===true;
  const copy=key=>keptWebCopy(snapshot(),key);
  const needsBinding=key=>snapshot().profiles[key]?.awaitingIsolation===true&&!copy(key);
  const bootstrapRoot=key=>recovery(key)||copy(key)?join(paths.home,'profiles',key,'storages'):keptWeb(key)?join(paths.home,'storages'):null;
  const copyProfile=key=>copy(key)?{name:key,role:'interactive',inline:true,armSchedules:true,storageRoot:bootstrapRoot(key)}:null;
  const copyPatchIssues=new Map();
  async function ensureCopyPatch(key){
    if(!copy(key))return;
    const check=JSON.parse(await profileRunner(['profiles','copy-patch',key,'check']));
    if(!check.ready){
      const writable=()=>copy(key)&&!row(key).launch&&!row(key).process&&!row(key).operation;
      if(!writable())throw failure('COPY_STORAGE_REPAIR_STOP_REQUIRED');
      const before=await copyBinding(key);
      if(!await inventoryOffline(key)||!writable())throw failure('COPY_STORAGE_REPAIR_STOP_REQUIRED');
      if((await copyBinding(key)).activationDigest!==before.activationDigest)throw failure('COPY_STORAGE_UNVERIFIED');
      await profileRunner(['profiles','copy-patch',key,'repair',check.stamp]);
    }
    copyPatchIssues.delete(key);
  }
  async function copyBinding(key){
    const p=copyProfile(key);if(!p)throw failure('PARTITION_UNVERIFIED');
    let dir,birth;
    try{dir=await vetPartitionPath(paths.home,p.storageRoot,{required:true});birth=await lstat(dir,{bigint:true});}
    catch(e){throw Object.assign(failure('PARTITION_UNVERIFIED'),{cause:e});}
    if(!birth.isDirectory()||birth.isSymbolicLink())throw failure('PARTITION_UNVERIFIED');
    return {storageRoot:dir,activationDigest:createHash('sha256').update(JSON.stringify([workspaceAuthority(snapshot()),key,dir,String(birth.dev),String(birth.ino)])).digest('hex')};
  }
  async function physicalRoot(dir){
    try{return await physicalWriteRoot(dir,adapter.platform==='linux'||adapter.platform==='darwin'?adapter.platform:'win32');}
    catch(e){throw Object.assign(failure('PARTITION_UNVERIFIED'),{cause:e});}
  }
  async function assertBootstrapWriter(key){
    const target=await physicalRoot(bootstrapRoot(key));
    for(const [other,r] of launched()){
      if(other===key)continue;
      const candidate=await physicalRoot(r.launch.storageRoot??bootstrapRoot(other));
      if(!candidate||sameWriteRoot(candidate,target))throw failure('SHARED_STORAGE_BUSY');
    }
  }
  let closed=false,timer,routeTimer,handleTimer,unmanaged=null,tail=Promise.resolve(),workerSupervisor,workerControl,profileEscrow,workspaceMoves,recoveryCatalogHold=false;
  const recoveryManual='/api/v1/cutover/manual', catalogReason='Work profiles are held because a recovery receipt could not be verified.';
  const recoveryUnavailable=()=>[503,{code:'RECOVERY_CATALOG_UNVERIFIED',message:catalogReason,manualUrl:recoveryManual}];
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
  const publicPortIssues=new Map();
  const excludedPorts=(key)=>[port,declared().config.browserPort,options.door?.controlPort,...ports(key)];
  const reserveInstancePort=key=>selectPublicPort('auto',excludedPorts(key),options.portPolicy,options.door?browserBinding(declared().config,port).host:undefined);
  const ports=(except)=>[row(DREAMING_PROFILE)?.backendPort,...Object.entries(snapshot().instances).flatMap(([key,r])=>[r.backendPort,...(key===except?[]:[r.publicPort])])];
  const profileRunner=options.profileRunner??nativeProfileRunner({home:paths.home,entry:options.entry,dshNode:options.dshNode,env:options.env});
  async function verifyDerivative(key){
    const base=proof?.profiles.find(x=>x.name===snapshot().defaultWorkProfile);
    if(!base)throw failure('PARTITION_UNVERIFIED');
    const p=JSON.parse(await profileRunner(['profiles','derivative-root',key,base.name]));
    if(p.storageRoot!==join(paths.home,'profiles',key,'storages')||p.profileDir!==join(paths.home,'profiles',key))throw failure('PARTITION_UNVERIFIED');
    return {...p,name:key,role:'interactive',armSchedules:true,...(base.inline?{inline:true}:{})};
  }
  const authorized=async(key,{start=false}={})=>{
    if(profileEscrow?.holds(key))throw failure('PROFILE_ESCROW_REPAIR_REQUIRED');
    if(workspaceMoves?.held(key)||start&&key===residentProfile(snapshot())&&workspaceMoves?.repairs().length)throw failure('WORKSPACE_MOVE_REPAIR_REQUIRED');
    const current=snapshot(), role=key===current.escapeProfile?'escape':key===DREAMING_PROFILE?'dreaming':'work';
    if(start&&role==='work'&&recoveryCatalogHold)throw Object.assign(failure('RECOVERY_CATALOG_UNVERIFIED',503),{message:catalogReason});
    if(current.profiles[key]?.unverified)throw failure('PROFILE_READBACK_FAILED');
    if(needsBinding(key))throw failure('PROFILE_ISOLATION_REQUIRED');
    if(authorizeTopology)return await authorizeTopology({paths,state:current,profile:key,role});
    const fence=await partition.partitionFence({home:paths.home});
    if(current.topology.phase==='fresh'){
      if(!['clear','rolled-back'].includes(fence.phase)||(!copy(key)&&!keptWeb(key)&&(role!=='escape'||key!==PROFILE&&!recovery(key))))throw failure('PARTITION_UNVERIFIED');
      if(start&&bootstrapRoot(key))await assertBootstrapWriter(key);
      if(recovery(key)&&start)await profileRunner(['profiles','bootstrap-recovery',key]);
      if(!copy(key))return null;
      if(start)await ensureCopyPatch(key);
      const binding=await copyBinding(key), live=row(key)?.launch;
      if(live&&(live.activationDigest!==binding.activationDigest||live.storageRoot!==binding.storageRoot))throw failure('PARTITION_UNVERIFIED');
      return binding;
    }
    if(fence.phase!=='armed'||fence.activationId!==topology().activationId||!proof)throw failure('PARTITION_UNVERIFIED');
    if(start)proof=await partition.openPartitionV2({home:paths.home,activationId:topology().activationId});
    if(!partitionRow(key)||start&&derivatives.has(key)){
      const meta=current.profiles[key];
      if(meta?.createdByHub!==true||meta.derivedFrom!==current.defaultWorkProfile)throw failure('PARTITION_UNVERIFIED');
      derivatives.set(key,await verifyDerivative(key));
    }
    const binding=bindingFor(key), live=row(key)?.launch;
    if(live&&(live.activationDigest!==binding.activationDigest||live.storageRoot!==binding.storageRoot))throw failure('PARTITION_UNVERIFIED');
    return binding;
  };
  async function assertConcurrency(key){
    const peers=launched().filter(([name])=>name!==key).map(([name])=>name);
    if(!peers.length)return;
    if(!copy(key)&&bootstrapRoot(key)&&peers.every(p=>!copy(p)&&bootstrapRoot(p)))return; // kept Web and stock recovery only
    for(const p of [...peers,key]){
      // Only the stock validator may admit the exact, non-writing admin
      // bundle. A similarly named bundle in a work profile is not exempt.
      if(p===snapshot().escapeProfile){await profileRunner(['profiles',recovery(p)?'bootstrap-recovery':'stock',p]);continue;}
      let items;
      try{items=JSON.parse(await profileRunner(['profiles','capabilities',p]));}catch{throw Object.assign(failure('SHARED_HOME_UNVERIFIED'),{message:`Cannot verify installed BBFF capabilities for ${p}.`});}
      if(!Array.isArray(items)||items.some(x=>typeof x?.id!=='string'||typeof x.sharedHome!=='boolean'))throw failure('SHARED_HOME_UNVERIFIED');
      const old=items.find(x=>x.sharedHome!==true);
      if(old)throw Object.assign(failure('SHARED_HOME_UNSAFE'),{message:`${p}: ${old.id} does not declare compatible shared-home locking.`});
    }
  }
  async function aRouting(key){
    const s=snapshot();
    if(!keptWebLayout(s))return {};
    const rules=workspaceMoves?.committedRules(s);
    if(!rules&&s.workspaceRules.length)throw failure('WORKSPACE_MOVE_ROUTING_UNVERIFIED');
    const workProfiles=[PROFILE,...Object.keys(s.instances).filter(copy)];
    if(workProfiles.length<2)return {};
    const supported=await profileRunner(['profiles','widgets-routing',key]).then(JSON.parse,()=>({}));
    const p={name:key,role:'interactive'}, foreignSessionRouting=optionalLaunchRouting(p,{profiles:[p],routingOwnership:{workProfiles,defaultProfile:PROFILE,workspaceRules:rules??[]}},{widgetsAvailable:supported.widgetsRouting===true,onWarning:onError});
    return foreignSessionRouting?{foreignSessionRouting,hubNavigation:navigationForHub(hubRoute(),port)}:{};
  }
  function residentProfile(s){
    if(keptWebLayout(s))return PROFILE;
    return proof?.inline?proof.routingOwnership.defaultProfile:proof?.profiles.some(p=>p.name===DREAMING_PROFILE)?DREAMING_PROFILE:null;
  }
  const confirmedWorkKeys=s=>Object.keys(s.instances).filter(k=>k!==s.escapeProfile&&(keptWebLayout(s)?keptWeb(k)||copy(k):!needsBinding(k)&&!s.profiles[k]?.unverified));
  async function dreamingArchiveFor(key){
    const s=snapshot();
    if(key!==residentProfile(s)||!workspaceAuthority(s)||!await probeDreamingArchiveCapability(profileRunner,key,onError))return null;
    if(recoveryCatalogHold||!workspaceMoves||workspaceMoves.repairs().length)throw failure('WORKSPACE_MOVE_REPAIR_REQUIRED');
    const inlineWeb=keptWebLayout(s), policy=inlineWeb?{defaultProfile:PROFILE,workspaceRules:[]}:proof.routingOwnership;
    const rules=workspaceMoves.committedRules(s)??policy.workspaceRules;
    const workProfiles=[];
    for(const name of confirmedWorkKeys(s)){
      const r=inlineWeb?{storageRoot:bootstrapRoot(name)}:(partitionRow(name)??(await authorized(name),partitionRow(name)));
      if(!r?.storageRoot)throw failure('WORKSPACE_MOVE_ROUTING_UNVERIFIED');
      const mayBeAbsent=inlineWeb&&name===PROFILE&&await lstat(r.storageRoot).then(()=>false,e=>{if(e.code==='ENOENT')return true;throw e;});
      workProfiles.push({name,storageRoot:r.storageRoot,mayBeAbsent});
    }
    if(snapshot().revision!==s.revision)throw failure('WORKSPACE_MOVE_ROUTING_UNVERIFIED');
    return archivePolicyFor(paths.home,{defaultProfile:policy.defaultProfile,workspaceRules:rules,...(policy.dreamingCwd?{privateWorkspace:{path:policy.dreamingCwd,profile:DREAMING_PROFILE}}:{})},workProfiles);
  }
  async function inlineArchive(key,policy){
    if(!policy)return '';
    return inlineArchiveOverlay(await profileRunner(['profiles','dreaming-archive-base',key,...options.overlayFiles??[]]),policy);
  }
  async function launchBinding(key,{preview=false}={}){
    const binding=await authorized(key,{start:!preview});
    if(keptWeb(key)){
      const {foreignSessionRouting:policy,hubNavigation}=await aRouting(key), archives=await dreamingArchiveFor(key), archive=await inlineArchive(key,archives);
      return {overlay:((policy?routingOverlay(policy,hubNavigation):'')+archive)||'[]\n',assertComposition:dump=>{
        const found=dump.split(/^(?=- id: )/m).find(section=>/^- id: storage-json\s*$/m.test(section));
        if(!found||/^  disabled: true/m.test(found))throw failure('PARTITION_UNVERIFIED');
        if(!found.split(/\r?\n/).includes("    root: !!js dshHomePath('storages')"))throw failure('KEEP_WEB_CUSTOM_STORAGE');
        if(policy&&!assertForeignRouting(dump,policy,hubNavigation))throw failure('WORKSPACE_MOVE_ROUTING_UNVERIFIED');
        if(archive)assertArchiveOverlay(dump,'oh-my-bbff-memory',archives);
      }};
    }
    if(copy(key)){
      const composition=JSON.parse(await profileRunner(['profiles','composition-facts',key]));
      const p=copyProfile(key), memory=Object.hasOwn(composition.versions??{},'oh-my-bbff-memory');
      const role=memory?partition.verifyMemoryRole({...p,inline:false},await profileRunner(['profiles','memory-role',key]).then(JSON.parse,()=>null)):p;
      const opts={armSchedules:true,...await aRouting(key)};
      return {...binding,overlay:partition.overlayFor(role,opts),assertComposition:dump=>{
        partition.assertComposition(dump,role,opts);
        for(const row of dump.split(/^(?=- id: )/m)){
          if(/^  disabled: true\s*$/m.test(row)||!/^  name: ['"]?oh-my-bbff-memory(?:\/(?:legacy|dreaming))?['"]?\s*$/m.test(row))continue;
          if(/^- id: bbff-memory-ui\s*$/m.test(row)&&/^  name: ['"]?oh-my-bbff-memory['"]?\s*$/m.test(row)&&/^    clientOnly: true\s*$/m.test(row))continue;
          throw failure('MEMORY_ROLE_INCOMPATIBLE');
        }
        if(opts.foreignSessionRouting&&!assertForeignRouting(dump,opts.foreignSessionRouting,opts.hubNavigation))throw failure('WORKSPACE_MOVE_ROUTING_UNVERIFIED');
      }};
    }
    if(!binding||key===snapshot().escapeProfile)return binding;
    // Policy comes from the verified partition receipt, not the profile name
    // or the request. The original work profile preserves its inline plugins.
    const established=partitionRow(key);
    let installed;
    if(established?.inline){
      installed=await profileRunner(['profiles','widgets-routing',key]).then(JSON.parse,()=>({widgetsRouting:false}));
    }else{
      try{installed=JSON.parse(await profileRunner(['profiles','memory-role',key]));}
      catch{throw partition.memoryRoleFailure(`Cannot start ${key}: install Oh-My-BBFF Memory with the required split role in this profile.`);}
    }
    const p=established?.inline?established:partition.verifyMemoryRole(established,installed);
    const rules=workspaceMoves?.committedRules(snapshot());
    let routingProof=proof;
    if(rules){
      const routeProfiles=new Set(proof.routingOwnership.workProfiles), extra=[];
      for(const {profile:name} of rules){
        if(routeProfiles.has(name))continue;
        await authorized(name);const r=partitionRow(name);
        if(r?.role!=='interactive')throw failure('WORKSPACE_MOVE_ROUTING_UNVERIFIED');
        routeProfiles.add(name);extra.push(r);
      }
      routingProof={...proof,profiles:[...proof.profiles,...extra],routingOwnership:{...proof.routingOwnership,workProfiles:[...routeProfiles],workspaceRules:rules}};
    }
    const foreignSessionRouting=optionalLaunchRouting(p,routingProof,{widgetsAvailable:installed.widgetsRouting===true,onWarning:onError});
    const hubNavigation=foreignSessionRouting?navigationForHub(hubRoute(),port):undefined;
    const archives=await dreamingArchiveFor(key), archive=p.inline?await inlineArchive(key,archives):'';
    const overlayOptions={armSchedules:true,foreignSessionRouting,hubNavigation,...(key===DREAMING_PROFILE&&archives?{dreamingArchivePolicy:archives}:{})};
    return {...binding,overlay:partition.overlayFor(p,overlayOptions)+archive,assertComposition:stdout=>{
      try{
        partition.assertComposition(stdout,p,overlayOptions);
        if(archive)assertArchiveOverlay(stdout,'oh-my-bbff-memory',archives);
      }
      catch{throw partition.memoryRoleFailure(`Cannot start ${key}: live composition does not match the verified storage, Memory, or Widgets overlay.`);}
    }};
  }
  const exactReady=key=>routes.get(key)?.current()??null;
  const modelCatalogue=makeModelCatalogue(exactReady,(key,row)=>opsByName.get(key)?.handshake(row,{skipHealth:true,timeoutMs:850}));
  const models=modelObservations(paths.home,()=>Promise.all([...supervisors.keys()].map(modelCatalogue)),observeWorkerModel,{
    hints:(home,read)=>sharedTeamModelHints(home,async()=> (await read()).filter(x=>x.profile!==snapshot().escapeProfile)),current:currentModelFinding
  });
  async function observeWorkerModel(){
    const r=exactReady(DREAMING_PROFILE), generation=r?.launch?.generation;if(!generation||!workerControl?.manage)return null;
    try{
      const [status,body]=await workerControl.manage({version:1,command:'view'});const route=body?.result?.effective?.modelRoute??body?.result?.settings?.modelRoute;
      if(status!==200||!route?.provider||!route?.model)return null;
      const [p,m]=await Promise.all([workerControl.manage({version:1,command:'models'}),workerControl.manage({version:1,command:'models',provider:route.provider})]);
      if(exactReady(DREAMING_PROFILE)?.launch?.generation!==generation||p[0]!==200||!Array.isArray(p[1]?.result?.providers))return null;
      const providers=new Set(p[1].result.providers.map(x=>x.id)), list=m[0]===200?m[1]?.result?.models:null;
      const groups=new Map(Array.isArray(list)&&list.length?[[route.provider,new Set(list.map(x=>x.id))]]:[]);
      return {profile:DREAMING_PROFILE,finding:currentModelFinding(route,{providers,groups})};
    }catch{return null;}
  }
  const writerStatus=()=>scans.status().stale?null:unmanaged;
  async function peer(key,id){
    if(await options.peer?.(id))return true;
    const targetRoot=bindingFor(key)?.storageRoot??bootstrapRoot(key);
    for(const [other,ops] of opsByName){
      if(other===key)continue;
      if(!sameIdentity(row(other)?.process,id))continue;
      const binding=copy(other)?await copyBinding(other).catch(()=>null):bindingFor(other);
      if(copy(other)&&!binding)continue;
      const peerRoot=binding?.storageRoot??bootstrapRoot(other);
      const distinct=targetRoot&&peerRoot&&(['linux','darwin'].includes(adapter.platform)?!sameWriteRoot(await physicalRoot(targetRoot),await physicalRoot(peerRoot)):lexicalPathKey(targetRoot,'win32')!==lexicalPathKey(peerRoot,'win32'));
      if((distinct||authorizeTopology)&&await ops.attestPeer?.(row(other),id,binding,{requireListener:false}))return true;
    }
    return false;
  }
  async function bindInstanceGate(key,base,verify){
    if(closed||needsBinding(key))return;
    if(options.door){
      if(row(key).publicPort===null)try{const {port:assigned}=await reserveInstancePort(key);await store.update(r=>{r.publicPort=assigned;},key);publicPortIssues.delete(key);}
      catch(e){if(!e.code?.startsWith('PUBLIC_PORT_'))throw e;publicPortIssues.set(key,e.message);}
      return;
    }
    if(hasGate(key))return;
    const gate=createGate({devices,onError,onConnectError:verify.connectionError,endpoint:req=>directLoopback(req,row(key)?.publicPort)?{authority:req.headers.host,scheme:'http',local:true,entryUrl:localEntry,profile:key}:externalGate(key,req.headers.host),target:verify.target,exchange:(up,authority)=>{const r=verify.current();return r?.launch.generation===up.generation?base.exchangeAt(r,authority,()=>verify.current()?.launch.generation===up.generation):null;}});
    try{
      const {port:actual}=await bindPublicListener(gate.server,row(key).publicPort??'auto',excludedPorts(key),options.portPolicy);
      publicPortIssues.delete(key);
      if(row(key).publicPort===null)await store.update(r=>{r.publicPort=actual;},key);
      if(closed)await gate.close();else gates.set(key,gate);
    }catch(e){await gate.close();if(e.code?.startsWith('PUBLIC_PORT_'))publicPortIssues.set(key,e.message);else if(!['EADDRINUSE','EACCES'].includes(e.code))throw e;}
  }
  const modelBlockerRows=new Map();
  function modelNotice(key){return modelBlockerRows.get(key)??[];}
  async function modelContext(key){
    let residentProvider;
    if(key===DREAMING_PROFILE&&row(key)?.launch&&workerControl?.manage)try{
      const [status,body]=await workerControl.manage({version:1,command:'view'});
      if(status===200)residentProvider=body.result?.effective?.modelRoute?.provider;
    }catch{/* Fixed launch settings remain independently checked. */}
    return {residentProvider};
  }
  async function checkNextModel(key,{advisory=false}={}){
    const ops=opsByName.get(key);if(!ops?.verifyNextLaunch)return;
    const generation=row(key)?.launch?.generation;
    try{
      await ops.verifyNextLaunch(row(key));
      if(!advisory||row(key)?.launch?.generation===generation)modelBlockerRows.set(key,[]);
    }catch(error){
      if(error?.code?.startsWith('MODEL_')&&error.status===409&&(!advisory||row(key)?.launch?.generation===generation))modelBlockerRows.set(key,modelBlockers(error));
      if(!advisory)throw error;
    }
  }
  async function checkAdoptedModels(){
    // A single bounded pass is independent of regular process health polling.
    // Existing generations continue running while we examine their next launch.
    for(const key of [...supervisors.keys(),DREAMING_PROFILE]){
      if(closed)return;
      if(row(key)?.launch&&!pending.has(key))await checkNextModel(key,{advisory:true});
    }
  }
  const startupMs=adapter.platform==='darwin'?Math.max(DSH_STARTUP_MS,(options.registration?.config.setupTimeoutSeconds??90)*1000):DSH_STARTUP_MS;
  const startupBudget={startupMs};
  async function attach(key){
    if(supervisors.has(key))return;
    if(proof&&!partitionRow(key)&&snapshot().profiles[key]?.createdByHub===true&&!needsBinding(key))try{await authorized(key);}catch(e){onError(e);}
    if(copy(key)&&!options.runtimeRebind)try{await ensureCopyPatch(key);}catch(e){copyPatchIssues.set(key,actionReasons[e.code]??actionReasons.COPY_STORAGE_UNVERIFIED);onError(e);}
    const p=hubPaths(paths.home,key), isEscape=key===snapshot().escapeProfile;
    await mkdir(p.cwd,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    const st=await lstat(p.cwd);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe Hub runtime directory');
    const base=launchOps({...options,paths:p,hubPort:port,adapter,retainHandles:true,stablePort:true,stock:isEscape,excludePorts:()=>ports(key),partitionSpec:o=>launchBinding(key,o),modelContext:()=>modelContext(key),onModelBlockers:e=>modelBlockerRows.set(key,modelBlockers(e)),peer:id=>peer(key,id),authorities:()=>declared().routes.authorities(key),...(isEscape?{overlayFiles:[],heapMiB:undefined,stockOverlay:()=>adminPortOverride({paths,profile:key,kind:recovery(key)?'bootstrap-recovery':'stock',run:profileRunner,port})}:{})});
    const verify=nativeRoute({candidate:()=>row(key),active:r=>base.handle(r)?.active(),handshake:base.handshake,onRetire:()=>gates.get(key)?.dropOld(null)});
    routes.set(key,verify);
    await bindInstanceGate(key,base,verify);
    const ops={...base,async preflight(r){
      if(!hasGate(key))throw Error('The assigned public port is not available');
      if(pending.has(key)&&!['lifecycle','workspace-move','workspace-add'].includes(pending.get(key)))throw failure('ACTION_PENDING');
      await authorized(key,{start:true});
      await assertConcurrency(key);
      if(isEscape&&!authorizeTopology)await profileRunner(['profiles',recovery(key)?'bootstrap-recovery':'stock',key]);
      return await base.preflight(r);
    },async probe(r,identity){
      await authorized(key);
      return base.probe(r,identity);
    }};
    opsByName.set(key,ops);
    supervisors.set(key,makeSupervisor({store,ops:{...ops,verifyNextLaunch:()=>checkNextModel(key)},profile:key,exclusive,memoryLimit:options.memoryLimit,...startupBudget}));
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
    const verify=nativeRoute({candidate:()=>row(DREAMING_PROFILE),active:r=>base.handle(r)?.active(),handshake:async()=>({state:workerReady()?'verified':'retry'})});
    routes.set(DREAMING_PROFILE,verify);
    const base=launchOps({...options,paths:p,hubPort:port,adapter,retainHandles:true,stablePort:true,excludePorts:()=>ports(),peer:id=>peer(DREAMING_PROFILE,id),partitionSpec:o=>launchBinding(DREAMING_PROFILE,o),modelContext:()=>modelContext(DREAMING_PROFILE),onModelBlockers:e=>modelBlockerRows.set(DREAMING_PROFILE,modelBlockers(e)),
      spawnEnv:async spec=>({[partition.CONTROL_ENV]:await partition.workerGenerationSecret(p,spec.generation,{initialize:true})}),
      retireGeneration:gen=>partition.retireWorkerSecret(p,gen),authorities:[],privateProbe:async(origin,r,identity)=>{
        try{const binding=bindingFor(DREAMING_PROFILE);if(!binding||!base.handle(r)?.active())return false;
          await control(()=>origin,()=>secretFor(r)).status();return true;
        }catch{return false;}
      }});
    opsByName.set(DREAMING_PROFILE,base);
    const endpoint=r=>r?`http://127.0.0.1:${r.backendPort}`:null;
    workerControl={status:()=>{
      const r=verify.current();return control(()=>endpoint(r),()=>secretFor(r)).status();
    },change:input=>{
      const r=verify.current(), binding=bindingFor(DREAMING_PROFILE);
      return control(()=>r&&binding&&base.handle(r)?.active()?endpoint(r):null,()=>secretFor(r)).change(input);
    },async manage(input){
      const r=verify.current(), binding=bindingFor(DREAMING_PROFILE), generation=r?.launch?.generation;
      const active=()=>!!(generation&&binding&&workerReady()?.launch?.generation===generation&&verify.current()?.launch?.generation===generation&&base.handle(r)?.active());
      if(!active())throw failure('DREAMING_UNAVAILABLE',503);
      const result=await control(()=>active()?endpoint(r):null,()=>secretFor(r)).manage(input);
      if(!active())throw failure(writesDreaming(input.command)?'DREAMING_OUTCOME_UNKNOWN':'DREAMING_UNAVAILABLE',503);
      return result;
    }};
    const ops={...base,verifyNextLaunch:()=>checkNextModel(DREAMING_PROFILE),preflight:async r=>{await authorized(DREAMING_PROFILE,{start:true});await assertConcurrency(DREAMING_PROFILE);return base.preflight(r);}};
    workerSupervisor=makeSupervisor({store:workerStore,ops,profile:DREAMING_PROFILE,exclusive,memoryLimit:options.memoryLimit,...startupBudget});
  }
  async function dreaming(viewer){
    const runtime=workerSupervisor?.view(), status=runtime?.status??(workerControl?'READY':'STOPPED');
    const processStatus=['STOPPING','BACKOFF'].includes(status)?status==='STOPPING'?'STOPPED':'FAILED':status;
    const modelNoticeFields=modelNotice(DREAMING_PROFILE).length?{modelBlockers:visibleModelBlockers(modelNotice(DREAMING_PROFILE),viewer.local)}:{};
    const off=health=>({...modelNoticeFields,revision:`${snapshot().topology.phase}:${processStatus}`,processStatus,schedule:{state:'unavailable',nextDueAt:null},commissioning:proof?{armed:false}:null,health,can:{pause:false,resume:false}});
    if(!workerControl||runtime?.verificationPending||processStatus!=='READY')return off(runtime?.lastError?{code:'worker-unavailable',...(viewer.local?{message:runtime.lastError}:{})}:null);
    try{const {manageVersion,...v}=await workerControl.status();return {...v,...modelNoticeFields,processStatus,currentModelFinding:models.read().current.get(DREAMING_PROFILE)??null,can:{pause:viewer.local&&!pending.has('dreaming')&&v.can.pause,resume:viewer.local&&!pending.has('dreaming')&&v.can.resume,manage:viewer.browserOwner===true&&manageVersion===1}};}
    catch(e){return off({code:e.code==='DREAMING_WRITER_HELD'?'writer-held':e.code==='PARTITION_RECOVERY_REQUIRED'?'commissioning-recovery-required':'worker-unavailable'});}
  }
  const localEntry=`http://127.0.0.1:${port}/`;
  let remoteCache;
  const declared=()=>{
    const s=snapshot();if(remoteCache?.revision===s.revision)return remoteCache;
    const config=effectiveConnections(connectionConfig,s), routes=connectionRoutes(config,s.instances);
    return remoteCache={revision:s.revision,config,routes};
  };
  const hubRoute=()=>declared().routes.primary;
  async function awaitDoorRoutes(expected,state=snapshot()){
    const end=Date.now()+12000;
    do{
      const wanted=await options.door.sync(state), current=options.door.status();
      if(wanted!==null&&current.routeRevision===wanted&&expected.filter(isPort).every(p=>options.door.has(p)))return;
      await delay(200);
    }while(!closed&&Date.now()<end);
    throw Object.assign(failure('CONNECTION_UNVERIFIED'),{message:'The Door did not verify the new listening configuration.'});
  }
  const netSettings=options.door&&options.stageBrowser&&connectionSettings({snapshot,config:connectionConfig,doorVersion:options.door.version,controlPort:port,portPolicy:options.portPolicy,
    prepareBrowser:options.stageBrowser,
    async portAvailable(p,host){
      if(p===options.door.controlPort)return false;
      return probePublicPort(p,host);
    },
    async commit(next,expected,stamp){
      await store.mutate(s=>{
        if(expected&&stamp(s)!==expected)throw failure('STALE_PLAN');
        s.connections=next.settings;
        if(next.ports[s.escapeProfile]===3080)delete s.escapePort;else s.escapePort=next.ports[s.escapeProfile];
        for(const [profile,p] of Object.entries(next.ports)){if(!s.instances[profile])throw failure('STALE_PLAN');s.instances[profile].publicPort=p;}
      });
    },
    async waitForRoutes(next,{recycleDoor,previous}){
      const state=snapshot();
      if(recycleDoor){
        const old={...state,connections:previous.settings,instances:Object.fromEntries(Object.entries(state.instances).map(([key,r])=>[key,{...r,publicPort:previous.ports[key]}]))};
        await options.activateOptInDoor(state,old);
      }
      await awaitDoorRoutes(Object.values(next.ports),state);
    }});
  async function publishInstance(key,input){
    if(!options.door||commissioningHold||recoveryCatalogHold)throw Object.assign(failure('CONNECTION_UNAVAILABLE'),{message:'A verified managed Door is required to publish an instance.'});
    if(pending.has(key)||pending.has('connection-settings'))throw failure('ACTION_PENDING');
    pending.set(key,'publish');pending.set('connection-settings','publish');
    try{return await exclusive(async()=>{
      const prior=snapshot(), row=prior.instances[key];
      if(!row||row.settingsRevision!==input.expectedRevision)throw failure('STALE_REVISION');
      const next=await planInstancePublish({state:prior,config:connectionConfig,profile:key,enabled:input.enabled,
        policy:options.portPolicy,doorPort:options.door.controlPort,probe:port=>probePublicPort(port)});
      if(JSON.stringify(next.publish)===JSON.stringify(row.publish)&&JSON.stringify(next.connections)===JSON.stringify(effectiveConnections(connectionConfig,prior)))return;
      const revision=randomUUID();
      await store.mutate(s=>{
        if(s.revision!==prior.revision||s.instances[key]?.settingsRevision!==input.expectedRevision)throw failure('STALE_REVISION');
        const target=s.instances[key];
        const sameHost=next.connections.public.filter(r=>r.role==='instance'&&r.profile===key).every(r=>
          effectiveConnections(connectionConfig,prior).public.some(p=>p.role==='instance'&&p.profile===key&&new URL(p.origin).hostname===new URL(r.origin).hostname));
        const restartGeneration=input.enabled&&target.launch&&(!sameHost||row.publish.restartGeneration===target.launch.generation)?target.launch.generation:null;
        s.connections=next.connections;target.publish={...next.publish,...(restartGeneration?{restartGeneration}:{})};target.settingsRevision=revision;
      });
      try{await awaitDoorRoutes(input.enabled?[row.publicPort]:[]);}
      catch(e){
        try{
          await store.mutate(s=>{
            if(s.instances[key]?.settingsRevision!==revision)throw failure('STALE_REVISION');
            if(prior.connections===undefined)delete s.connections;else s.connections=prior.connections;
            s.instances[key].publish=row.publish;s.instances[key].settingsRevision=row.settingsRevision;
          });
          await awaitDoorRoutes([]);
        }catch{throw Object.assign(failure('CONNECTION_RECOVERY_REQUIRED'),{message:'Could not verify restoration of the previous paired-device routes. Check Connections locally.'});}
        throw e;
      }
    });}finally{pending.delete('connection-settings');pending.delete(key);}
  }
  const remote=()=>{
    const {config,routes,revision}=declared(), pairingUrls=routes.publicRows.filter(r=>r.role==='hub').map(r=>r.origin+pairPath);
    return {pairingUrl:pairingUrls[0]??null,pairingUrls,connections:{...(netSettings?.view()??{...config,revision:String(revision),ports:{hub:browserBinding(config,port).port,instances:Object.entries(snapshot().instances).map(([profile,r])=>({profile,port:r.publicPort}))}}),canChange:!!netSettings,escapeProfile:snapshot().escapeProfile}};
  };
  const externalGate=(key,host)=>commissioningHold?null:declared().routes.endpoint(key,host);
  const restartForPublish=key=>{const r=row(key);return !!r?.launch&&r.publish.restartGeneration===r.launch.generation;};
  const publishView=key=>{
    const route=declared().routes.instance(key), httpsPort=row(key)?.publish?.httpsPort??(route?.scheme==='https'?Number(new URL(route.origin).port||443):null);
    return route&&!commissioningHold?{state:'on',url:route.origin+'/',lastError:null,httpsPort,...(restartForPublish(key)?{restartRequired:true}:{})}:{state:'off',url:null,lastError:null,httpsPort};
  };
  function view(key,local,unmanaged=writerStatus(),publishOwner=false){
    const r=row(key), v=supervisors.get(key)?.view();if(!r||!v)return null;
    const isEscape=key===snapshot().escapeProfile, p=publishView(key), gate=hasGate(key), busy=pending.has(key)||!!v.operation;
    const routePending=v.status==='READY'&&!doorOpenable(options.door,key,r);
    const isReady=gate&&!routePending&&!!exactReady(key)&&v.status==='READY'&&!v.verificationPending&&!busy, open=isReady&&(local||p.state==='on'&&!p.restartRequired);
    const escrowHeld=profileEscrow?.holds(key), moveHeld=workspaceMoves?.held(key), isolation=needsBinding(key), needsIsolation=isolation||escrowHeld||moveHeld;
    const catalogHeld=recoveryCatalogHold&&!isEscape, portConflict=!gate&&gateConflict(key);
    const status=catalogHeld?'BLOCKED':needsIsolation?'STOPPED':(portConflict||!gate&&publicPortIssues.has(key))&&v.status==='STOPPED'?'CONFLICT':routePending?'STARTING':v.status;
    const unavailable=open?null:routePending?'DOOR_ROUTING_PENDING':!gate?'UNAVAILABLE':isReady?(p.restartRequired?'PUBLISH_RESTART_REQUIRED':'NOT_PUBLISHED'):status==='STOPPED'?'STOPPED':status==='STARTING'?'STARTING':'UNAVAILABLE';
    const {backendPort,competingPids,startIssue,...safe}=v;
    const direct=local?directState(!busy&&exactReady(key),opsByName.get(key)):null;
    const expected=sameIdentity(r.process,scans?.value()?.processes.find(x=>x.pid===r.process?.pid));
    const competing=expected&&writersDetected(unmanaged)?'WARNING: '+competingWritersMessage(unmanaged.rows,unmanaged.pids):null;
    return {...safe,...(startIssue&&(local||!startIssue.code.startsWith('MODEL_'))?{startIssue}:{}),label:typeof snapshot().profiles[key]?.label==='string'?snapshot().profiles[key].label:null,status,lastError:catalogHeld?(local?catalogReason:'Instance needs local attention'):escrowHeld?'This profile is held for escrow recovery.':moveHeld?'This profile is held for workspace move recovery.':isolation?isolationHelp:local&&copyPatchIssues.has(key)?copyPatchIssues.get(key):portConflict?'Assigned public port is unavailable':!gate&&local&&publicPortIssues.has(key)?publicPortIssues.get(key):routePending?'DSH is ready, but the Door is not routing to it yet.':!gate?'Waiting for the Door to verify this listening port.':local?v.lastError??competing:v.lastError||competing?'Instance needs local attention':null,
      role:isEscape?'escape':'work',autoStart:r.autoStart,settingsRevision:r.settingsRevision,models:isEscape?'native-default':'hub-managed',publish:p,...(routePending?{doorRoutingPending:true}:{}),...(copy(key)?{dreamingOwner:PROFILE}:{}),...(isolation?{isolationRequired:true}:{}),
      ...(local&&catalogHeld?{manualUrl:recoveryManual}:{}),...(modelNotice(key).length?{modelBlockers:visibleModelBlockers(modelNotice(key),local)}:{}),...(status==='READY'?{currentModelFinding:models.read().current.get(key)??null,modelCatalogueStatus:models.read().availability.get(key)??null}:{}),sessionRisk:isEscape?{sharesSessionList:true,mayHoldOtherWriterLocks:true}:null,
      can:{open,...(direct?{openDirect:direct.openDirect}:{}),start:!busy&&!needsIsolation&&!catalogHeld&&gate&&['STOPPED','FAILED','BACKOFF','CONFLICT','BLOCKED'].includes(status),stop:!busy&&!stopped(key),restart:!busy&&!catalogHeld&&gate&&['READY','UNHEALTHY','BACKOFF','FAILED'].includes(status),autoStart:local&&!busy,publish:local&&publishOwner&&!!options.door&&!commissioningHold&&!catalogHeld&&!pending.has('connection-settings')&&!busy&&(p.state==='on'||isPort(r.publicPort)&&declared().config.public.some(x=>x.role==='hub'&&x.origin.startsWith('https:')))},openUnavailableReason:unavailable,...(direct?{directOpenUnavailableReason:direct.reason}: {})};
  }
  function queue(kind,target,viewer,fn,{resource=target,className=kind,also=[]}={}){
    const resources=[...new Set([resource,...also])];
    if(closed||resources.some(key=>pending.has(key)))throw failure('ACTION_PENDING');
    for(const [id,r] of receipts)if(r.state!=='pending'&&Date.now()-r.finished>600_000)receipts.delete(id);
    if(receipts.size>=256)throw failure('ACTION_PENDING');
    const operationId=randomUUID(), value={operationId,kind,target,state:'pending',error:null,viewer:hubActor(viewer)};
    for(const key of resources)pending.set(key,className);receipts.set(operationId,value);
    value.work=Promise.resolve().then(fn).then(result=>{
      value.state='succeeded';if(['bundles','base-sync'].includes(kind)&&result?.application)value.bundleResult=result;
    },e=>{
      value.state='failed';value.error={code:e.status?e.code:'OPERATION_FAILED',message:actionReason(e,kind,viewer.local),...(viewer.local&&e.startIssue?{startIssue:e.startIssue}:{})};onError(e);
    }).finally(()=>{value.finished=Date.now();for(const key of resources)pending.delete(key);});
    return [202,{operationId}];
  }
  function operation(id,viewer){
    const r=receipts.get(id), who=hubActor(viewer);
    if(!r||r.viewer!==who)return [404,{code:'NOT_FOUND'}];
    const {operationId,kind,target,state,error,bundleResult:b}=r;
    return [200,{operationId,kind,target,state,error,...(b?{bundle:{application:b.application,name:b.bundle,version:b.version}}:{})}];
  }
  const tick=async key=>{
    const ctl=supervisors.get(key);if(!ctl||pending.has(key)&&pending.get(key)!=='lifecycle')return;
    await ctl.tick();await routes.get(key)?.verify();gates.get(key)?.dropOld(row(key).launch?.generation??null);
    const marker=snapshot().profiles[key]?.pendingActivation, generation=row(key)?.launch?.generation;
    if(marker&&generation&&generation!==marker.generation)await profiles.clearActivation(key,marker.generation);
  };
  const offlineWriters=async key=>{
    try{
      const found=await adapter.inventory();
      if(found.uninspectablePids?.length)return {pid:found.uninspectablePids[0],profile:null,started:null};
      for(const candidate of found.processes){
        if(candidate.ownerId&&candidate.ownerId!==found.ownerId||await options.peer?.(candidate))continue;
        let verified=false;
        if(copy(key))verified=await peer(key,candidate);
        else for(const [name,ops] of opsByName)if(name!==key&&await ops.attestPeer?.(row(name),candidate)){verified=true;break;}
        if(!verified)return writerHint(candidate);
      }
      return null;
    }catch{return {pid:null,profile:null,started:null};}
  };
  const inventoryOffline=async key=>!(await offlineWriters(key));
  const escrowOffline=async key=>{
    const writer=await offlineWriters(key);if(!writer)return true;
    const details=[Number.isInteger(writer.pid)?`PID ${writer.pid}`:null,writer.profile?`profile ${writer.profile}`:null,writer.started?`started ${writer.started}`:null].filter(Boolean);
    const message=details.length?`Hub cannot confirm that another DSH process (${details.join(', ')}) is separate from this profile; try again when it ends.`:'Hub cannot verify which processes can write to this profile; try again after checking active DSH instances.';
    throw Object.assign(failure('PROFILE_WRITER_UNVERIFIED'),{message});
  };
  function liveGeneration(key){
    const r=exactReady(key), ctl=supervisors.get(key), ops=opsByName.get(key);
    try{return !closed&&r?.launch&&ctl?.view().status==='READY'&&!ctl.isActionPending()&&ops?.handle(r)?.active()?r.launch.generation:null;}catch{return null;}
  }
  async function liveManager(key,generation){
    const r=exactReady(key), ops=opsByName.get(key), current=()=>liveGeneration(key)===generation&&exactReady(key)?.backendPort===r?.backendPort;
    if(!current())throw failure('NATIVE_PROFILE_CHANGED');
    const auth=await ops.handshake(r);
    if(auth.state!=='verified'||!current())throw failure('NATIVE_PLUGIN_UNAVAILABLE');
    return nativePluginManager({port:r.backendPort,cookie:auth.cookie,current});
  }
  const profiles=profileManager({store,run:profileRunner,stopped,verifyOffline:inventoryOffline,attach,exclusive,reservePort:reserveInstancePort,workerStatus:()=>workerSupervisor?.view()??null,
    liveGeneration,editLive:async(key,{spec,remove,onSaved},generation)=>{
      await authorized(key);await assertConcurrency(key);
      const client=await liveManager(key,generation);
      if(remove)return removeLiveBundle(client,remove);
      return installLiveBundle(client,spec,{onSaved,sharedHome:launched().length>1,memoryRole:partitionRow(key)?.role==='interactive'&&!partitionRow(key).inline?key:null});
    },
    busy:key=>pending.has(key)||key===DREAMING_PROFILE&&(pending.has('dreaming')||!!workerSupervisor?.isActionPending())||!!supervisors.get(key)?.isActionPending()});
  try{profileEscrow=await openProfileEscrow({paths,store,inspect:key=>profiles.inspect(key),
    template:()=>options.templateProfile?.(),pinned:key=>topology().phase==='partitioned'&&!topology().kept&&(!proof||proof.profiles.some(p=>p.name===key)),
    busy:key=>pending.has(key)&&pending.get(key)!=='profile-escrow'||!!supervisors.get(key)?.isActionPending(),verifyOffline:escrowOffline,attach,
    async detach(key){
      const owned=[supervisors.get(key),routes.get(key),gates.get(key),opsByName.get(key)];
      supervisors.delete(key);routes.delete(key);gates.delete(key);opsByName.delete(key);derivatives.delete(key);
      await Promise.allSettled(owned.map(x=>x?.close?.()));await options.door?.sync(snapshot());
    }});}catch(e){recoveryCatalogHold=true;onError(e);}
  const impact=upgradeImpact({profile:k=>profiles.inspect(k),profiles:()=>profiles.list(),resolveLocalBundle:profiles.resolveLocalBundle,generation:k=>row(k)?.launch?.generation??null,
    resolve:options.impactResolver??targetResolver({registry:options.env?.npm_config_registry??process.env.npm_config_registry}),
    describeBundle:async(p,t,generation)=>{
      try{
        const compat=JSON.parse(await profileRunner(['profiles','upgrade-compatibility',p.profile,JSON.stringify(t.manifest),'']));
        if(compat.incompatible.length)return {application:'unknown',blocked:true,reason:'The installed DSH version does not meet this bundle’s native requirements.'};
      }catch{return {application:'unknown',blocked:true,reason:'The target bundle’s native compatibility could not be verified.'};}
      if(p.bundles?.find(b=>b.id===t.name)?.version===t.version)return {application:'applied',reason:'This exact version is already installed.'};
      if(!generation&&stopped(p.profile))return {application:'offline',reason:'Only this profile changes. The bundle loads on its next start.'};
      if(!p.can.editBundles)return {application:'unknown',blocked:true,reason:'This instance is not ready for plugin changes.'};
      try{
        const client=await liveManager(p.profile,generation), graph=await client.call('listPlugins');
        if(!Array.isArray(graph))throw Error('Unverified plugin graph');
        if(t.spec.startsWith('file:')&&p.bundles?.some(b=>b.id===t.name))return {application:'restart-required',reason:'Restart this instance to apply the replacement archive.'};
        const hmr=graph.some(r=>r.moduleName==='@deepseek-ai/dsh-hmr'&&r.enabled&&r.fiberPhase==='active');
        if(!hmr)return {application:'restart-required',reason:'Native Host HMR is not active in this instance.'};
        return {application:'applied',reason:'Native Host HMR is active. The package change may still require a restart after DSH compares the modules.'};
      }catch{return {application:'unknown',blocked:true,reason:'The running instance’s plugin graph did not verify.'};}
    },
    describeDsh:async(t,list)=>Promise.all(list.profiles.filter(p=>row(p.profile)).map(async p=>{
      const k=p.profile, application=row(k).launch?'restart-required':'offline';
      try{
        const c=JSON.parse(await profileRunner(['profiles','upgrade-compatibility',k,'',t.version]));
        return {profile:k,application,reason:c.incompatible.length?`Incompatible: ${c.incompatible.slice(0,6).join(', ')}.`:application==='offline'?'Uses the new DSH on its next start.':'The running DSH process does not change until restarted.'};
      }catch{return {profile:k,application:'unknown',reason:'Installed bundle compatibility could not be verified.'};}
    }))});
  async function rejectStart(ctl,code='START_ENDPOINT_UNVERIFIED',phase='endpoint'){
    const previous=code==='START_PROCESS_EXITED'?null:ctl.view().startIssue;
    const reason=previous??await ctl.recordStartIssue(code,phase);
    throw Object.assign(failure(reason.code),{message:reason.message,startIssue:reason});
  }
  const startDeferred=v=>!!v.startIssue?.retryAtUtc&&['BLOCKED','CONFLICT'].includes(v.status);
  async function checkStartFailure(ctl,v){
    if(v.status==='BACKOFF'&&v.lastExit)await rejectStart(ctl,'START_PROCESS_EXITED','reconcile');
    if(['CONFLICT','FAILED','UNHEALTHY','BLOCKED'].includes(v.status)&&!startDeferred(v))await rejectStart(ctl);
  }
  async function workspaces(){
    const s=snapshot(), rules=s.workspaceRules.slice().sort((a,b)=>b.path.length-a.path.length), items=[], seen=new Set();
    for(const key of Object.keys(s.instances)){
      if(key===s.escapeProfile||workspaceMoves?.held(key))continue;
      const root=partitionRow(key)?.storageRoot??(copy(key)||keptWebLayout(s)&&keptWeb(key)?bootstrapRoot(key):null);
      let native;
      try{
        if(options.workspaceReader)native=await options.workspaceReader(key);
        else if(root){
          const file=join(root,'workspace.json');await vetPartitionPath(paths.home,file,{file:true});
          const st=await lstat(file);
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
        const explicit=rules.find(x=>containsPath(x.path,r.path));
        items.push({workspaceId:id,name:typeof r.title==='string'?r.title:typeof r.name==='string'?r.name:r.path,path:r.path,profile:key,source:explicit?.profile===key?'explicit':'default'});
      }
    }
    const defaultProfile=keptWebLayout(s)?PROFILE:s.defaultWorkProfile;
    return {revision:createHash('sha256').update(JSON.stringify([defaultProfile,items])).digest('hex'),defaultProfile,items};
  }
  const aWorkKeys=()=>Object.keys(snapshot().instances).filter(key=>copy(key)||keptWeb(key));
  const aFolderRoutingQuiet=target=>aWorkKeys().filter(key=>key!==target&&key!==PROFILE).every(stopped);
  const supportedMoveRoot=key=>topology().kept||!!proof?.profiles.some(p=>p.name===key&&p.role==='interactive');
  const canRegisterFolder=key=>!recoveryCatalogHold&&(copy(key)||topology().phase==='partitioned'&&!!proof&&key!==snapshot().escapeProfile&&!!row(key)&&!needsBinding(key)&&!snapshot().profiles[key]?.unverified);
  async function readArchiveCwds(ids){
    const {readWorkspaceMoveSessionCwds,literalNativeSessionId}=await import('./cutover-native.mjs');
    const literal=[...new Set(ids)].filter(literalNativeSessionId), result=Object.create(null);
    for(let offset=0;offset<literal.length;offset+=4096)Object.assign(result,await readWorkspaceMoveSessionCwds(paths.home,literal.slice(offset,offset+4096)));
    return result;
  }
  async function verifyArchiveWidgets(){
    const s=snapshot(), workKeys=Object.keys(s.instances).filter(k=>k!==s.escapeProfile);
    await Promise.all(workKeys.map(key=>requireWorkspaceArchiveCapability(key,{
      running:!stopped(key),installed:async()=>JSON.parse(await profileRunner(['profiles','widgets-routing',key])),
      async live(){
        const generation=liveGeneration(key);if(!generation)throw failure('NATIVE_PROFILE_CHANGED');
        const r=exactReady(key), client=await liveManager(key,generation), auth=await opsByName.get(key).handshake(r), origin=`http://127.0.0.1:${r.backendPort}`;
        if(auth.state!=='verified'||liveGeneration(key)!==generation)throw failure('NATIVE_PROFILE_CHANGED');
        const res=await fetch(origin+'/oh-my-bbff-widgets/v6/api',{method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),headers:{Origin:origin,Cookie:auth.cookie,'Content-Type':'application/json'},body:JSON.stringify({action:'family'})});
        let family=null,graph;
        if(res.ok)family=await res.json();
        else{await res.body?.cancel();if(res.status!==404)throw failure('NATIVE_PROFILE_CHANGED');graph=await client.call('listPlugins',{},3000);}
        if(liveGeneration(key)!==generation)throw failure('NATIVE_PROFILE_CHANGED');
        return {family,graph};
      }
    })));
  }
  try{workspaceMoves=await openWorkspaceMoves({paths,store,catalog:workspaces,
    // Only the safe roots already sealed in the active partition can move
    // native workspace storage. This action never creates a storage binding.
    binding:key=>copyProfile(key)??partitionRow(key),verifyOffline:inventoryOffline,writeNative:options.writeWorkspaceStorage,readArchiveCwds,guardWidgets:verifyArchiveWidgets,
    extraParticipants:s=>{const key=residentProfile(s);return key&&row(key)?[key]:[];},
    busy:key=>pending.has(key)||!!(key===DREAMING_PROFILE?workerSupervisor:supervisors.get(key))?.isActionPending(),
    async readSessionCwds(_path,source,target){
      const a=readStorages(source), b=readStorages(target), sessionCwds=Object.create(null), missing=new Set();
      for(const ws of [...Object.values(a.ws),...Object.values(b.ws)])for(const id of ws.sessionIds){
        if(Object.hasOwn(sessionCwds,id)&&sessionCwds[id]!==ws.path)throw failure('WORKSPACE_TASK_OWNER_UNKNOWN');sessionCwds[id]=ws.path;
      }
      for(const t of Object.values(a.ts))for(const id of [t.target?.sessionId??t.sessionId,t.pendingDelivery?.targetSessionId])if(typeof id==='string'&&!Object.hasOwn(sessionCwds,id))missing.add(id);
       // An archive-only session needs its actual v4 cwd; workspace membership
       // cannot describe nested, subagent or unregistered session directories.
       Object.assign(sessionCwds,await readArchiveCwds([...missing,...a.archives,...b.archives]));
      return {sessionCwds,...(proof?.routingOwnership?.dreamingCwd?{privateWorkspace:{path:proof.routingOwnership.dreamingCwd,profile:DREAMING_PROFILE}}:{})};
    },
    async stop(key){
      const ctl=key===DREAMING_PROFILE?workerSupervisor:supervisors.get(key);if(!ctl)throw failure('WORKSPACE_WRITER_UNVERIFIED');
      if(!stopped(key)&&await ctl.action('stop')===false)throw failure('WORKSPACE_WRITER_UNVERIFIED');
      if(!stopped(key))throw failure('WORKSPACE_WRITER_UNVERIFIED');
    },
    async start(key){
      const ctl=key===DREAMING_PROFILE?workerSupervisor:supervisors.get(key);if(!ctl||key!==DREAMING_PROFILE&&!hasGate(key))throw failure('PORT_CONFLICT');
      await launchBinding(key);await assertConcurrency(key);
      if(await ctl.action('start')===false)throw failure('LIFECYCLE_UNVERIFIED');
      const deadline=Date.now()+startupMs;
      while(!closed){
        await ctl.tick();await routes.get(key)?.verify();
        if(ctl.view().status==='READY'&&exactReady(key))return;
        if(['FAILED','BLOCKED','CONFLICT','BACKOFF','UNHEALTHY'].includes(ctl.view().status)||Date.now()>=deadline)break;
        await delay(500);
      }
      throw failure('LIFECYCLE_UNVERIFIED');
    }});}catch(e){recoveryCatalogHold=true;onError(e);}
  const recoveryRows=()=>[
    ...(recoveryCatalogHold?[{kind:'catalog',reason:catalogReason,manualUrl:recoveryManual}]:[]),
    ...(workspaceMoves?.repairs()??[]).map(r=>({...r,kind:'workspace-move'})),
    ...(profileEscrow?.repairs()??[]).map(r=>({...r,kind:'profile-escrow'}))
  ];
  async function call({method,path,u,viewer,body}){
    try{
      if(method==='POST'&&['/api/v1/connections','/api/v1/connections/preview'].includes(path)){
        if(!viewer.browserOwner||viewer.managementGrant)throw failure('LOCAL_ONLY',403);
        if(!netSettings)return [503,{code:'CONNECTION_UNAVAILABLE',message:'A managed Door is required for live listener changes.'}];
        if(pending.size||[...supervisors.values()].some(ctl=>ctl.isActionPending()))throw failure('ACTION_PENDING');
        const input=await body();if(!input)throw failure('BAD_REQUEST',400);
        if(path.endsWith('/preview'))try{return [200,await netSettings.preview(input,viewer.session)];}catch(e){if(e.status)return [e.status,{code:e.code,message:e.message}];throw e;}
        if(!keys(input,'planId','confirm')&&!keys(input,'planId','confirm','confirmUnencrypted')||Object.hasOwn(input,'confirmUnencrypted')&&input.confirmUnencrypted!==true)throw failure('BAD_REQUEST',400);
        const job=netSettings.take(input,viewer.session);
        return queue('connections','hub',viewer,()=>exclusive(job),{resource:'connection-settings',also:[...supervisors.keys()]});
      }
      const recoveryRoute=path.match(/^\/api\/v1\/offline-recovery\/(workspace-move|profile-escrow)\/([a-f0-9-]{36})$/);
      if(recoveryRoute){
        if(!viewer.local||!viewer.browserOwner||viewer.managementGrant)throw failure('LOCAL_ONLY',403);
        if(recoveryCatalogHold)return recoveryUnavailable();
        const [_,kind,id]=recoveryRoute, r=recoveryRows().find(x=>x.id===id&&x.kind===kind);
        if(!r)throw failure('NOT_FOUND',404);
        const driver=kind==='workspace-move'?workspaceMoves:profileEscrow;
        if(method==='GET')return [200,await driver.check(id)];
        if(method==='POST'){
          const x=await body();if(!keys(x,'confirm')||x.confirm!==true)throw failure('CONFIRMATION_REQUIRED',400);
          const profiles=r.profile?[r.profile]:[r.from,r.to,...r.related??[]];
          if(profiles.some(key=>supervisors.get(key)?.isActionPending()))throw failure('ACTION_PENDING');
          return queue('offline-recovery',kind,viewer,()=>exclusive(()=>driver.resolve(id)),{resource:'offline-recovery',also:profiles});
        }
        return null;
      }
      const escrowRoute=path.match(/^\/api\/v1\/profile-escrow(?:\/([a-f0-9-]{36})\/restore)?$/);
      if(escrowRoute){
        if(!viewer.local||viewer.managementGrant)throw failure('LOCAL_ONLY',403);
        if(recoveryCatalogHold||!profileEscrow)return recoveryUnavailable();
        if(method==='GET'&&!escrowRoute[1])return [200,await profileEscrow.list()];
        if(method==='POST'&&escrowRoute[1]){
          const input=await body();if(!keys(input,'confirm')||input.confirm!==true)throw failure('CONFIRMATION_REQUIRED',400);
          return queue('profile-restore',escrowRoute[1],viewer,()=>exclusive(()=>profileEscrow.restore({id:escrowRoute[1],confirm:true})),{resource:'profile-escrow-catalog'});
        }
        return null;
      }
      if(method==='POST'&&path==='/api/v1/upgrade-impact/preview'){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        return [200,await impact.preview(await body(),viewer.session)];
      }
      if(method==='POST'&&['/api/v1/workspaces/add','/api/v1/workspaces/add/preview'].includes(path)){
        if(!viewer.local||!viewer.browserOwner||viewer.managementGrant)throw failure('LOCAL_ONLY',403);
        if(recoveryCatalogHold||!workspaceMoves)return recoveryUnavailable();
        const input=await body();
        if(path.endsWith('/preview')){
          if(!keys(input,'profile','path','expectedRevision')||!isInstanceProfile(input.profile))throw failure('BAD_REQUEST',400);
          if(!canRegisterFolder(input.profile))throw failure('PARTITION_UNVERIFIED');
          if(!copy(input.profile)&&!supportedMoveRoot(input.profile))throw failure('WORKSPACE_KEEP_REQUIRED');
          if(copy(input.profile)&&!aFolderRoutingQuiet(input.profile))throw failure('PROFILE_ROUTING_STOP_REQUIRED');
          await authorized(input.profile);
          return [200,await workspaceMoves.previewAdd(input,viewer.session)];
        }
        if(!keys(input,'planId','confirm'))throw failure('BAD_REQUEST',400);
        const job=workspaceMoves.prepareAdd(input,viewer.session);
        if(!canRegisterFolder(job.to))throw failure('PARTITION_UNVERIFIED');
        if(!copy(job.to)&&!supportedMoveRoot(job.to))throw failure('WORKSPACE_KEEP_REQUIRED');
        const peers=copy(job.to)?aWorkKeys().filter(key=>key!==job.to):[];
        if(copy(job.to)&&!aFolderRoutingQuiet(job.to))throw failure('PROFILE_ROUTING_STOP_REQUIRED');
        return queue('workspace-add',job.to,viewer,job.run,{also:['workspace-move-catalog',...peers,...job.participants,...confirmedWorkKeys(snapshot())]});
      }
      if(method==='POST'&&['/api/v1/workspaces/move','/api/v1/workspaces/move/preview'].includes(path)){
        if(!viewer.local||viewer.managementGrant)throw failure('LOCAL_ONLY',403);
        if(recoveryCatalogHold||!workspaceMoves)return recoveryUnavailable();
        const input=await body();
        if(path.endsWith('/preview')){
          if(!keys(input,'workspaceId','from','to','expectedRevision'))throw failure('BAD_REQUEST',400);
          for(const key of [input.from,input.to])if(canRegisterFolder(key)){if(!supportedMoveRoot(key))throw failure('WORKSPACE_KEEP_REQUIRED');await authorized(key);}
          return [200,await workspaceMoves.preview(input,viewer.session)];
        }
        if(!keys(input,'planId','confirm'))throw failure('BAD_REQUEST',400);
        const job=workspaceMoves.prepare(input,viewer.session);
        return queue('workspace-move',job.from,viewer,job.run,{also:[...job.participants,'workspace-move-catalog',...confirmedWorkKeys(snapshot())]});
      }
      if(method==='GET'&&path==='/api/v1/workspaces'){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        return [200,{...await workspaces(),repairs:workspaceMoves?.repairs()??[]}];
      }
      if(method==='GET'&&path==='/api/v1/dreaming')return [200,await dreaming(viewer)];
      if(method==='POST'&&path==='/api/v1/dreaming/manage'){
        if(!viewer.local||!viewer.browserOwner||viewer.managementGrant)return [403,{ok:false,code:'LOCAL_ONLY'}];
        const input=await body(), command=normalizeDreamingManage(input);
        if(!command)return [400,{ok:false,code:'invalid-manage-command'}];
        if(!workerControl?.manage)return [503,{ok:false,code:'worker-state-unavailable'}];
        const write=writesDreaming(command.command);
        if(pending.has(DREAMING_PROFILE)||workerSupervisor?.isActionPending()||pending.has('dreaming'))return [409,{ok:false,code:'worker-busy'}];
        if(write)pending.set('dreaming','owner-management');
        try{return await workerControl.manage(input);}
        catch(e){return [503,{ok:false,code:write&&(e.code==='DREAMING_OUTCOME_UNKNOWN'||!e.status)?'DREAMING_OUTCOME_UNKNOWN':'worker-state-unavailable'}];}
        finally{if(write)pending.delete('dreaming');}
      }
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
      const registry=path.match(/^\/api\/v1\/profiles(?:\/([\w.-]{1,64})(?:\/(bundles|base-sync|actions|delete|label|local-bundles)(\/preview)?)?)?$/);
      if(registry){
        if(!viewer.local)throw failure('LOCAL_ONLY',403);
        const [,key,command,preview]=registry;
        const privateWorker=key===DREAMING_PROFILE;
        if(key&&!isInstanceProfile(key)&&!(privateWorker&&workerSupervisor))throw failure('NOT_FOUND',404);
        if(privateWorker&&command==='base-sync')throw failure('PROTECTED_PROFILE');
        if(method==='GET'&&!command){
          if(!key)return [200,await profiles.list()];
          const detail=await profiles.inspect(key);
          return [200,{...detail,...(privateWorker&&modelNotice(key).length?{modelBlockers:modelNotice(key)}:{}),can:{...detail.can,addWorkspace:!!viewer.browserOwner&&canRegisterFolder(key)}}];
        }
        if(method==='GET'&&command==='local-bundles'&&!preview){if(!viewer.browserOwner||viewer.managementGrant)throw failure('LOCAL_ONLY',403);return [200,await profiles.localBundles(key)];}
        if(method!=='POST')return null;
        if(key&&pending.has(key))throw failure('ACTION_PENDING');
        const input=await body();
        if(!key){
          if(!keys(input,'profile','fromBase','expectedRevision')||typeof input.fromBase!=='string'||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
          const create=await profiles.prepareCreate(input);
          return queue('create-profile',input.profile,viewer,create,{resource:'profiles'});
        }
        if(command==='label'&&!preview){
          if(!viewer.browserOwner||viewer.managementGrant||privateWorker)throw failure('LOCAL_ONLY',403);
          if(!keys(input,'label','expectedRevision')||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
          return [200,await profiles.setLabel(key,input)];
        }
        if(command==='delete'){
          if(viewer.managementGrant||privateWorker)throw failure('LOCAL_ONLY',403);
          if(recoveryCatalogHold||!profileEscrow)return recoveryUnavailable();
          if(preview){
            if(!keys(input,'expectedRevision')||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
            return [200,await profileEscrow.preview({profile:key,expectedRevision:input.expectedRevision},viewer.session)];
          }
          if(!keys(input,'planId','confirm')||typeof input.planId!=='string'||input.confirm!==true)throw failure('CONFIRMATION_REQUIRED',400);
          return queue('profile-delete',key,viewer,()=>exclusive(()=>profileEscrow.remove(key,input,viewer.session)),{className:'profile-escrow'});
        }
        if(privateWorker&&command==='actions'&&!preview){
          if(!keys(input,'action')||!['start','stop','restart'].includes(input.action))throw failure('BAD_REQUEST',400);
          if(pending.has('dreaming')||workerSupervisor.isActionPending())throw failure('ACTION_PENDING');
          const requested=input.action;
          return queue(requested,key,viewer,async()=>{
            if(await workerSupervisor.action(requested)===false){
              if(requested==='stop')throw failure('LIFECYCLE_UNVERIFIED');
              if(!startDeferred(workerSupervisor.view()))await rejectStart(workerSupervisor);
            }
            if(requested==='stop'){if(!stopped(key))throw failure('LIFECYCLE_UNVERIFIED');return;}
            const deadline=Date.now()+startupMs;
            while(!closed){
              await workerSupervisor.tick();await routes.get(DREAMING_PROFILE)?.verify();
              const v=workerSupervisor.view();if(v.status==='READY'&&!v.verificationPending)return;
              await checkStartFailure(workerSupervisor,v);
              if(Date.now()>=deadline)break;
              await delay(500);
            }
            await rejectStart(workerSupervisor);
          },{className:'lifecycle'});
        }
        if(command==='bundles'&&!preview){
          if(privateWorker&&pending.has('dreaming'))throw failure('ACTION_PENDING');
          if((input?.action==='add'?!keys(input,'action','spec','expectedRevision','planId')&&!keys(input,'action','sourceId','expectedRevision','planId')||typeof input.planId!=='string':input?.action==='remove'?!keys(input,'action','bundleId','expectedRevision'):true)||typeof input.expectedRevision!=='string')throw failure('BAD_REQUEST',400);
          const next=input.action==='add'?{...input,spec:await impact.consume(key,input,viewer.session)}:input;
          const edit=await profiles.prepareBundle(key,{...next,liveOnly:!!viewer.managementGrant});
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
      const m=path.match(/^\/api\/v1\/instances\/([\w.-]{1,64})\/(actions|logs|auto-start|publish)$/);
      if(!m)return null;
      const [,key,action]=m, ctl=supervisors.get(key);
      if(action==='auto-start'&&!viewer.local||action==='publish'&&(!viewer.local||!viewer.browserOwner||viewer.managementGrant))throw failure('LOCAL_ONLY',403);
      if(!isInstanceProfile(key)||!ctl)throw failure('NOT_FOUND',404);
      if(method==='GET'&&action==='logs'){
        const param=u.searchParams.get('lines')??'50', n=Number(param);
        if(!/^\d{1,3}$/.test(param)||n<1||n>200)throw failure('INVALID_LINES',400);
        return [200,viewer.local?await ctl.logs(n):{lines:[],truncated:false}];
      }
      if(method!=='POST')return null;
      if(pending.has(key)||ctl.isActionPending())throw failure('ACTION_PENDING');
      const input=await body();
      if(action==='publish'){
        if(!keys(input,'enabled','expectedRevision')||!shape(input.enabled,input.expectedRevision))throw failure('BAD_REQUEST',400);
        await publishInstance(key,input);
        return [200,{instance:view(key,true,writerStatus(),true)}];
      }
      if(action==='auto-start'){
        if(!keys(input,'enabled','expectedRevision')||!shape(input.enabled,input.expectedRevision))throw failure('BAD_REQUEST',400);
        await store.update(r=>{
          if(r.settingsRevision!==input.expectedRevision)throw failure('STALE_REVISION');
          if(r.autoStart!==input.enabled){r.autoStart=input.enabled;r.settingsRevision=randomUUID();}
        },key);
        return [200,{instance:view(key,true,writerStatus(),viewer.browserOwner===true)}];
      }
      if(action!=='actions')return null;
      const pluginRestart=input?.action==='restart'&&keys(input,'action','expectedRevision','confirm')&&typeof input.expectedRevision==='string'&&input.confirm===true;
      if(!pluginRestart&&(!keys(input,'action')||!['start','stop','restart'].includes(input.action)))throw failure('INVALID_ACTION',400);
      const requested=input.action, before=ctl.view();
      if(pluginRestart&&!viewer.local)throw failure('LOCAL_ONLY',403);
      if(requested!=='stop'&&needsBinding(key))throw failure('PROFILE_ISOLATION_REQUIRED');
      if(requested==='stop'&&stopped(key))return [200,{status:'STOPPED'}];
      if(requested==='start'&&await exactReady(key))return [200,{status:'READY'}];
      return queue(requested,key,viewer,async()=>{
        if(requested!=='stop'&&needsBinding(key))throw failure('PROFILE_ISOLATION_REQUIRED');
        if(requested!=='stop'&&!await waitGate(key))await rejectStart(ctl,gateConflict(key)?'PORT_CONFLICT':'DOOR_ROUTE_PENDING','preflight');
        if(requested==='restart')try{await launchBinding(key);await assertConcurrency(key);}catch(e){await rejectStart(ctl,e.code,'preflight');}
        let restart;
        if(pluginRestart){
          const profile=await profiles.inspect(key);restart=profile.pendingRestart;
          if(!restart||liveGeneration(key)!==restart.generation||profile.revision!==input.expectedRevision)throw failure('STALE_REVISION');
        }
        if(await ctl.action(requested)===false){
          if(requested==='stop'||requested==='restart'&&!ctl.view().startIssue)throw failure('LIFECYCLE_UNVERIFIED');
          if(!startDeferred(ctl.view()))await rejectStart(ctl);
        }
        if(requested==='stop'){if(!stopped(key))throw failure('LIFECYCLE_UNVERIFIED');return;}
        const end=Date.now()+startupMs;
        while(!closed){
          await tick(key);let v=ctl.view();
          if(v.status==='UNHEALTHY'&&!v.verificationPending&&v.pid!==null){
            // A cold runtime can begin answering just after the last throttled
            // route probe. Before failing this start, give the held generation
            // one final authenticated probe and consume its health evidence.
            if(!exactReady(key))await routes.get(key)?.verify({poll:true});
            if(exactReady(key)){await ctl.tick();v=ctl.view();}
          }
          const ready=exactReady(key);
          if(ready&&v.status==='READY'&&!v.verificationPending){
            if(requested==='restart'&&v.pid===before.pid)throw failure('LIFECYCLE_UNVERIFIED');
            if(restart)await verifyLiveBundle(await liveManager(key,ready.launch.generation),{name:restart.bundle,version:restart.version},
              {memoryRole:partitionRow(key)?.role==='interactive'&&!partitionRow(key).inline?key:null});
            return;
          }
          await checkStartFailure(ctl,v);
          if(Date.now()>=end)break;
          await delay(500);
        }
        await rejectStart(ctl);
      },{className:'lifecycle'});
    }catch(e){if(e.status)return [e.status,{code:e.code,message:actionReason(e,null,viewer.local),...e.details}];throw e;}
  }
  const refresh=async()=>{
    if(!pending.has('connection-settings'))await options.door?.sync(snapshot());
    for(const key of supervisors.keys()){
      if(closed)return;
      if(!options.door&&!hasGate(key)){
        const p=row(key).publicPort;
        let free=p===null;
        if(!free)try{free=await portIsFree(p);}catch{}
        if(free)await bindInstanceGate(key,opsByName.get(key),routes.get(key));
      }
      if(!options.door||hasGate(key)||row(key).launch)await tick(key);
    }
    if(!pending.has('connection-settings'))await options.door?.sync(snapshot());
    await workerSupervisor?.tick();await routes.get(DREAMING_PROFILE)?.verify();
    unmanaged=(await scans.read())?.writers??null;
  };
  let refreshing,modelAudit,modelRefresh;
  const kick=()=>{
    if(closed||refreshing)return;
    modelRefresh=models.refresh();
    refreshing=refresh().catch(onError).finally(()=>{refreshing=null;});
  };
  try{
    for(const k of Object.keys(snapshot().instances))await attach(k);
    await attachWorker();
    if(!options.preserveRuntime)await profiles.seedBaselines().catch(onError);
    await options.door?.sync(snapshot());

    if(!options.preserveRuntime)for(const k of supervisors.keys()){
      const r=row(k);
      if(keptWeb(k)&&snapshot().profiles[k]?.bootstrapHoldOnce)await store.mutate(s=>{delete s.profiles[k].bootstrapHoldOnce;});
      else if(!r.launch&&r.desired!==(r.autoStart?'running':'stopped'))await store.update(x=>{x.desired=x.autoStart?'running':'stopped';},k);
    }
  }catch(e){await Promise.allSettled([...gates.values()].map(g=>g.close()));throw e;}
  return {supervisors,attach,exclusive,offlineProfile:escrowOffline,reserveInstancePort,cachedRelease:modelCatalogue.cachedRelease,async bootstrapRelease(key,generation){
      const row=exactReady(key);if(row?.launch?.generation!==generation)return null;
      const auth=await opsByName.get(key)?.handshake(row,{skipHealth:true,timeoutMs:1000});if(auth?.state!=='verified')return null;
      const version=await authenticatedDshRelease({port:row.backendPort,cookie:auth.cookie,signal:AbortSignal.timeout(1200)});
      return exactReady(key)?.launch?.generation===generation?version:null;
    },adoptionBlocker:key=>profileEscrow?.holds(key)?'PROFILE_ESCROW_REPAIR_REQUIRED':workspaceMoves?.held(key)?'WORKSPACE_MOVE_REPAIR_REQUIRED':null,verifyAdoptionBinding:async key=>{
      if(topology().phase==='partitioned'){const fence=await partition.partitionFence({home:paths.home});if(fence.phase!=='armed'||fence.activationId!==topology().activationId)throw failure('PARTITION_UNVERIFIED');await verifyDerivative(key);}
    },worker:workerSupervisor,hasPending:()=>pending.size>0,remote,published:host=>declared().routes.hub(host),call,
    observe:fn=>observeFleet(scans,adapter,fn),
    async resolveIntent(viewer,intent){
      if(!proof||viewer.managementGrant)return null;
      const s=snapshot(), originProof=proof.routingOwnership;
      const policy={...originProof,workspaceRules:workspaceMoves?.committedRules(s)??originProof.workspaceRules,
        ...(originProof.dreamingCwd?{privateWorkspace:{path:originProof.dreamingCwd,profile:DREAMING_PROFILE}}:{})};
      const destination=await resolveOpenIntent(intent,{policy,catalog:workspaces,readSessionPath:async id=>{
        const {readWorkspaceMoveSessionCwds}=await import('./cutover-native.mjs');return (await readWorkspaceMoveSessionCwds(paths.home,[id]))[id];
      }});
      if(!destination||workspaceMoves?.held(destination.profile))return null;
      const key=destination.profile, gen=liveGeneration(key);
      if(!gen||!viewer.local&&(restartForPublish(key)||!declared().routes.instance(key,viewer.authority)))return null;
      // The Host rechecks exact ownership, archive visibility and available
      // workspace through the same native authenticated API that the browser uses.
      const r=exactReady(key), ops=opsByName.get(key), auth=await ops.handshake(r);
      if(auth.state!=='verified'||liveGeneration(key)!==gen)return null;
      const origin=`http://127.0.0.1:${r.backendPort}`;
      const res=await fetch(origin+'/api/bbff/hub-navigation',{method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),
        headers:{Cookie:auth.cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(destination.intent)});
      if(!res.ok){await res.body?.cancel();return null;}
      const verdict=await res.json();
      return verdict?.ok===true&&JSON.stringify(verdict.target)===JSON.stringify(destination.intent)&&liveGeneration(key)===gen?{...destination,generation:gen}:null;
    },
    start(){
      modelAudit=checkAdoptedModels().catch(onError);
      timer=setInterval(kick,5000);timer.unref();kick();
      routeTimer=setInterval(()=>{for(const [k,proof] of routes)if(k!==DREAMING_PROFILE)void proof.verify({poll:true});},15000);routeTimer.unref();
      handleTimer=setInterval(()=>{for(const proof of routes.values())proof.pulse();},2000);handleTimer.unref();
    },
    async close(){closed=true;clearInterval(timer);clearInterval(routeTimer);clearInterval(handleTimer);await Promise.allSettled([...gates.values()].map(g=>g.close()));await Promise.allSettled([refreshing,modelAudit,modelRefresh,...[...receipts.values()].map(v=>v.work),workerSupervisor?.close(),...[...supervisors.values()].map(s=>s.close())]);},
    teamModelHints:()=>models.read().hints,
    instances:viewer=>{const writers=writerStatus(), detected=writersDetected(writers);return {schemaVersion:2,revision:String(snapshot().revision),defaultWorkProfile:snapshot().defaultWorkProfile,census:scans.status(),unmanaged:{detected,...(viewer.local&&detected?{message:competingWritersMessage(writers.rows,writers.pids)}:{})},...(options.door?{door:options.door.status()}:{}),viewer:{local:viewer.local,can:{...viewerCaps(viewer.local),...(keptWebLayout(snapshot())?{moveWorkspaces:false}:{}),addWorkspace:!!viewer.browserOwner&&!viewer.managementGrant&&viewer.local&&(keptWebLayout(snapshot())||topology().phase==='partitioned'&&!!proof)&&!recoveryCatalogHold}},...(viewer.browserOwner&&recoveryRows().length?{offlineRecovery:recoveryRows()}:{}),instances:[...supervisors.keys()].map(k=>view(k,viewer.local,writers,viewer.browserOwner===true&&!viewer.managementGrant))};},
    openDirect:key=>supervisors.has(key)?launchDirect(()=>!pending.has(key)&&exactReady(key),opsByName.get(key)):null,
    async open(viewer,key,generation,localCredential){
      if(!supervisors.has(key))return {code:'NOT_FOUND'};
      const external=viewer.local?null:declared().routes.instance(key,viewer.authority);
      if(!viewer.local&&!external)return {code:'NOT_PUBLISHED'};
      if(!viewer.local&&restartForPublish(key))return {code:'PUBLISH_RESTART_REQUIRED'};
      const r=await exactReady(key);
      if(!r||!hasGate(key)||!doorOpenable(options.door,key,r)||pending.has(key)||generation&&generation!==r.launch.generation)return {code:'NOT_READY'};
      if(!generation)return {generation:r.launch.generation};
      if(external)return {location:external.origin+'/'};
      if(!localCredential)return {code:'LOCAL_ONLY'};
      return exactReady(key)?.launch.generation===generation?{location:`http://127.0.0.1:${r.publicPort}/`,cookie:devices.cookie(localCredential)}:{code:'NOT_READY'};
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
export async function serveHub({home=resolveDshHome(),port=HUB_PORT,adapter=platformAdapter(),onError=()=>{},serviceId,publicPort,relay,connections,legacyExposure,tailscale,profile=PROFILE,...options}={}){
  if(!isPort(port)||port===3080||!isHubProfile(profile))throw Error('Invalid Hub port or profile');
  if(serviceId!==undefined&&(!adapter.supported||!validServiceId(serviceId)))throw Error('Invalid Windows service identity');
  let paths,store,auth,supervisor,ops,devices,gate,gatePort,tunnels,bindGate,fleet,cutover,rescue,legacyProof,legacyRefresh,door,profileSetup,registeredIdentity;
  const connectionConfig={connections,legacy:legacyExposure??tailscale,profile};
  const controlRoutes=new Map(), webRoutes=new Map(), relayState=new Map();
  const pairingUrls=()=>[...webRoutes.values()].map(route=>route.pairingUrl);
  function addRoutes(control,web){
    if(controlRoutes.has(control.authority)||webRoutes.has(web.authority)||controlRoutes.has(web.authority)||webRoutes.has(control.authority)||control.authority===web.authority)throw Error('Duplicate published authority');
    const route={...web,pairingUrl:`${web.scheme}://${control.authority}${pairPath}`};
    controlRoutes.set(control.authority,route);webRoutes.set(web.authority,route);
  }
  const mcp=createHubMcp({port,operations:makeMcpOperations({port:()=>port,fleet:()=>fleet,setup:()=>profileSetup,cutover:()=>cutover}),
    authenticate:async token=>{
      if(!paths||!profileSetup||!fleet)return null;
      // A bearer is useful only while the exact admin bundle is present in
      // the verified escape profile, including after manual bundle removal.
      try{
        const current=store.snapshot(), key=current.escapeProfile, kind=current.profiles?.[key]?.bootstrapRecovery?'bootstrap-recovery':'stock';
        const runner=options.profileRunner??nativeProfileRunner({home:paths.home,entry:options.entry,dshNode:options.dshNode,env:options.env});
        if(!key||!JSON.parse(await runner(['profiles',kind,key])).adminInstalled)return null;
      }catch{return null;}
      const file=join(paths.auth,ADMIN_GRANT_FILE);
      try{
        const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>2048||await realpath(file)!==file)return null;
        return authenticateAdminGrant(JSON.parse(await readFile(file,'utf8')),token);
      }catch{return null;}
    }});
  let browserServer=null,browser={host:'127.0.0.1',port,separate:false}, httpReady=false,legacyModelAudit,legacyModelBlockers=[];
  const rebind=options.runtimeRebind;
  let rebindTimer, rebindCommitted=false, rebindProbe, primeBootstrapPackages;
  const runtimeBlocked=rebind?async()=>!rebindCommitted:undefined;
  const runtimeStatus=rebind?async()=>{
    const check=()=>nativeProfileRunner({home:paths.home,entry:options.entry,dshNode:options.dshNode,env:options.env})(['profiles','runtime-identity']);
    const probe=await (rebindProbe??=check().then(JSON.parse).catch(e=>{onError(e);return null;}));
    return {id:rebind.id,pid:process.pid,version:manifest.version,pending:!rebindCommitted,probe};
  }:undefined;
  let logPairing;
  let legacyModels;
  const legacyCatalogue=makeModelCatalogue(()=>legacyProof?.current(),(_key,row)=>ops?.handshake(row,{skipHealth:true,timeoutMs:850}));
  const teamModelHints=()=>fleet?.teamModelHints()??legacyModels?.read().hints??[];
  const api=makeHttpServer({mcp,teamModelHints,onPairingNavigation:entry=>paths&&(logPairing??=pairingDiagnostics(paths))(entry),ready:()=>httpReady,port:()=>port,browserPort:()=>browser.port,profile:()=>profile,auth:()=>auth,revision:()=>store?.snapshot().revision??null,onError,serviceId,nativeStatus:options.nativeStatus,runtimeBlocked,runtimeStatus,drain:()=>close({switching:!!rebind&&!rebindCommitted}),
    devices:()=>devices,remote:()=>fleet?.remote()??({pairingUrl:pairingUrls()[0]??null,pairingUrls:pairingUrls(),connections:store?{...effectiveConnections(connectionConfig,store.snapshot()),revision:String(store.snapshot().revision),ports:{hub:port,instances:[{profile,port:gatePort??null}]}}:null}),
    multi:()=>fleet,cutover:()=>cutover,profileSetup:()=>profileSetup,
    published:host=>fleet?fleet.published(host):(()=>{const web=controlRoutes.get(host);return web&&{authority:host,scheme:web.scheme};})(),
    openDirect:()=>launchDirect(()=>legacyProof?.current(),ops),
    directAvailability:()=>directState(legacyProof?.current(),ops),
    openInstance:async (generation,authority,localCredential)=>{
      const r=legacyProof?.current();if(!r)return null;
      if(generation===undefined)return {generation:r.launch.generation};
      if(r.launch.generation!==generation)return null;
      const external=controlRoutes.get(authority);
      if(external)return {location:external.origin+'/'};
      const result=gatePort?(localCredential?{location:`http://127.0.0.1:${gatePort}/`,cookie:devices.cookie(localCredential)}:null):await ops.openNative(r,()=>legacyProof.current()?.launch.generation===generation);
      return legacyProof.current()?.launch.generation===generation?result:null;
    },
    ctl:{view:()=>{
      const v=supervisor.view(), pending=v.status==='READY'&&!doorOpenable(door,profile,legacyProof?.current());
      return {...v,...(pending?{status:'STARTING',doorRoutingPending:true,openUnavailableReason:'DOOR_ROUTING_PENDING',lastError:'DSH is ready, but the Door is not routing to it yet.'}:{}),...(legacyModelBlockers.length?{modelBlockers:legacyModelBlockers}:{}),...(v.status==='READY'?{currentModelFinding:legacyModels?.read().current.get(profile)??null,modelCatalogueStatus:legacyModels?.read().availability.get(profile)??null}:{})};
    },logs:n=>supervisor.logs(n),isBusy:()=>supervisor?.isActionPending()??true,verifyNextLaunch:()=>verifyLegacyModels(),action:n=>supervisor.action(n)}});
  api.listen({port,host:'127.0.0.1',exclusive:true});
  await once(api,'listening'); // singleton acquired before any directory write
  const portPolicy=startPublicPortPolicy(options.readPortPolicy);
  async function stageBrowser(bind){
    if(bind.port===browser.port&&bind.host===browser.host)return {activate:async()=>{},discard:async()=>{}};
    const prior=browserServer, candidate=bind.separate?httpServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192},api.listeners('request')[0]):null;
    if(candidate){const listening=once(candidate,'listening');candidate.listen({port:bind.port,host:bind.host,exclusive:true});await listening;}
    return {
      async activate(){browser=bind;browserServer=candidate;if(prior){prior.closeAllConnections();await new Promise(resolve=>prior.close(resolve));}},
      async discard(){if(candidate){candidate.closeAllConnections();await new Promise(resolve=>candidate.close(resolve));}}
    };
  }
  async function verifyLegacyModels(){
    if(!ops?.verifyNextLaunch)return;
    try{await ops.verifyNextLaunch(store.snapshot().instances[profile]);legacyModelBlockers=[];}
    catch(e){if(e.code?.startsWith('MODEL_')&&e.status===409)legacyModelBlockers=modelBlockers(e);throw e;}
  }
  let timer,startLegacy,legacyRoutes,legacyRouteTimer,legacyHandleTimer;
  let closing;
  const close=({switching=false}={})=>closing??=(async()=>{
    clearInterval(rebindTimer);clearInterval(timer);clearInterval(legacyRouteTimer);clearInterval(legacyHandleTimer);tunnels?.stop();
    const drain=fleet?.close()??supervisor?.close();void legacyProof?.close();
    await timeCutover('close.gate',()=>gate?.close());
    const httpClosed=new Promise(resolve=>api.close(resolve));
    api.closeIdleConnections();
    // The accepted reply already flushed, and cutover fences mutations.
    // A persistent or half-open HTTP read cannot hold the old action open.
    if(switching)api.closeAllConnections();
    await timeCutover('close.http',()=>httpClosed);
    await timeCutover('close.fleet',()=>Promise.allSettled([drain,legacyModelAudit]));
    if(browserServer){browserServer.closeAllConnections();await new Promise(done=>browserServer.close(done));}
    await legacyRefresh;await rescue?.close();
  })();
  try{
    const requested=hubPaths(home,profile);
    let actualHome;
    try{actualHome=await realpath(requested.home);}catch(e){if(e.code!=='ENOENT')throw e;actualHome=requested.home;}
    paths=hubPaths(actualHome,profile);
    let boot=options.cutoverBoot??await cutoverJournal(actualHome).read(), native, identity;
    const runtime=options.registration?{entry:options.entry??options.registration.entry,exe:options.dshNode??options.registration.exe}:undefined;
    if(rebind){assertRebindStopped(await readSettings(actualHome));if(cutoverFrozen(boot))throw failure('CUTOVER_IN_PROGRESS');}
    if(serviceId&&options.registration&&!relay){
      const {cutoverNative}=await import('./cutover-native.mjs');
      native=cutoverNative({home:actualHome,port,registration:options.registration,runtime,adapter,env:options.env,portPolicy});
      if(boot?.phase==='held'&&!boot.interruptedOnBoot){
        identity=await adapter.inspect(process.pid);
        if(identity){
          boot=await finishRepairedCutover({home:actualHome,check:()=>native.checkTarget({hubIdentity:identity,requireStopped:true})});
          if(boot?.phase==='applied')options.overlayFiles=boot.exact.input.overlayFiles;
        }
      }
    }
    const pendingPartition=await partition.partitionFence({home:actualHome});
    const maintenance=cutoverFrozen(boot);
    if(!options.authorizeTopology&&!maintenance&&(pendingPartition.phase==='pending'||!terminalPartitionMatches(pendingPartition,boot)))throw Error('Partition and switch receipts do not prove a committed topology; no DSH process was started');
    const handoff=join(paths.run,'adopt-only.json');
    let adoptionStamp;
    const discardHandoff=async reason=>{
      adoptionStamp=undefined;
      let detail='quarantined';
      try{await rename(handoff,join(paths.run,`adopt-only.rejected-${randomUUID()}.json`));}
      catch(e){detail=e.code==='ENOENT'?'already absent':'quarantine unavailable';}
      onError(Error(`Ignored ${reason} Hub adoption handoff (${detail}); resuming normal reconciliation`));
    };
    if(serviceId)try{
      const st=await lstat(handoff);
      if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>1024)throw Error('Unsafe Hub adoption receipt');
      const fd=await openFile(handoff,'r');
      let stamp;
      try{
        const checked=await fd.stat(), buf=Buffer.alloc(1025);
        if(checked.ino!==st.ino||checked.dev!==st.dev||!checked.isFile()||checked.nlink!==1)throw Error('Hub adoption receipt changed during read');
        const {bytesRead}=await fd.read(buf,0,buf.length,0);
        if(bytesRead>1024)throw Error('Oversized Hub adoption receipt');
        const value=JSON.parse(buf.toString('utf8',0,bytesRead));
        if(!keys(value,'stamp')||typeof value.stamp!=='string'||!/^[a-f0-9]{64}$/.test(value.stamp))throw Error('Malformed Hub adoption receipt');
        stamp=value.stamp;
      }finally{await fd.close();}
      const saved=await readSettings(actualHome);
      if(!isV2(saved)||stamp!==runtimeStamp(saved))await discardHandoff('stale');
      else adoptionStamp=stamp;
    }catch(e){if(e.code!=='ENOENT'||await lstat(handoff).then(()=>true,()=>false))await discardHandoff('unreadable or malformed');}
    const open=()=>openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p),factoryFresh:options.factoryFresh,...(adapter.platform==='darwin'&&Number.isInteger(publicPort)?{factoryEscapePort:publicPort}:{}),adoptionStamp});
    try{store=await open();}catch(e){
      if(e.code!=='STALE_ADOPTION_HANDOFF')throw e;
      await discardHandoff('stale');store=await open();
    }
    if(!isV2(store.snapshot())&&pendingPartition.phase==='armed'&&!maintenance)throw Error('Partition is committed but Hub v2 state has not been activated');
    if(!maintenance&&(connectionConfig.legacy||connectionConfig.connections)&&store.snapshot().connections===undefined)await store.mutate(next=>{next.connections=effectiveConnections(connectionConfig,next);});
    const network=effectiveConnections(connectionConfig,store.snapshot());
    await (await stageBrowser(browserBinding(network,port))).activate();
    auth=await openAuth(paths,`127.0.0.1:${port}`);
    devices=await openDevices(paths);
    const linux=adapter.platform==='linux', mac=adapter.platform==='darwin';
    const readDoor=linux?readLinuxDoor:mac?(await import('./darwin-door-control.mjs')).readDarwinDoor:readDoorRegistration;
    const installedDoor=options.registration&&serviceId?await readDoor(paths):null;
    if(installedDoor){if(relay)throw Error('The independent door does not support relay mode');door=doorLink(paths,{registration:installedDoor,connectionConfig,devices,onError});}
    const activateOptInDoor=async(state,rollbackState)=>{
      if(!door||!options.registration)throw failure('CONNECTION_UNAVAILABLE');
      const manager=linux?(await import('./linux-door-managed.mjs')).linuxDoorManagement(actualHome,adapter):mac?(await import('./darwin-door-managed.mjs')).darwinDoorManagement(actualHome,adapter):doorManagement(actualHome,adapter);
      const staged=await manager.configure(options.registration,state,{rollbackState});await staged.activate();door.use(await readDoor(paths));
    };
    if(maintenance){
      const view=()=>({profile,desired:'stopped',status:'STOPPED',pid:null,publicPort:null,lastError:'A local cutover is holding DSH offline.'});
      supervisor={view,logs:async()=>({lines:[],truncated:false}),isActionPending:()=>true,close:async()=>{}};
    }else if(isV2(store.snapshot())){
      if(relay)throw Error('Relay is not supported by the multi-profile Hub');
      fleet=await makeFleet({paths,store,adapter,devices,port,connectionConfig,onError,...options,portPolicy,door,stageBrowser,activateOptInDoor,preserveRuntime:!!adoptionStamp||!!rebind,templateProfile:()=>profileSetup?.templateProfile()});
      supervisor=fleet.supervisors.get(profile);
    } else {
    const saved=store.snapshot().instances[profile];
    if(saved.publicPort!==null&&publicPort!==undefined&&publicPort!=='auto'&&publicPort!==saved.publicPort)throw Error('Public port is already assigned for this profile');
    const requestedPublic=saved.publicPort??publicPort;
    const legacyCandidate=()=>store?.snapshot().instances[profile];
    legacyProof=nativeRoute({candidate:legacyCandidate,active:r=>ops?.handle(r)?.active(),handshake:r=>ops.handshake(r),onRetire:()=>gate?.dropOld(null)});
    bindGate=async requested=>{
      if(gatePort)return;
      gate=createGate({devices,onError,onConnectError:legacyProof.connectionError,endpoint:req=>directLoopback(req,gatePort)?{authority:req.headers.host,scheme:'http',local:true,hubUrl:`http://127.0.0.1:${port}/`}:webRoutes.get(req.headers.host),
        target:legacyProof.target,
        exchange:(up,authority)=>{const r=legacyProof.current();return r?.launch.generation===up.generation?ops.exchangeAt(r,authority,()=>legacyProof.current()?.launch.generation===up.generation):null;}});
      ({port:gatePort}=await bindPublicListener(gate.server,requested,[port,browser.port,saved.backendPort],portPolicy));
      if(saved.publicPort===null)await store.update(r=>{if(r.publicPort!==null)throw Error('Public port assigned concurrently');r.publicPort=gatePort;});
    }
    if(requestedPublic!==undefined){
      if(door){({port:gatePort}=await selectPublicPort(requestedPublic,[port,browser.port,saved.backendPort,door.controlPort],portPolicy,browser.host));if(saved.publicPort===null)await store.update(r=>{r.publicPort=gatePort;});await door.sync(store.snapshot());}
      else await bindGate(requestedPublic);
    }
    if((relay||effectiveConnections(connectionConfig,store.snapshot()).public.length)&&!gatePort)throw Error('A public port is required for remote transports');
    const registered=relay?await registerRelay(relay,['hub','web']):null;
    if(registered)addRoutes(registered.hub,registered.web);
    const declaredLegacy=connectionRoutes(effectiveConnections(connectionConfig,store.snapshot()),store.snapshot().instances);
    for(const r of declaredLegacy.publicRows.filter(r=>r.role==='hub')){
      const instance=declaredLegacy.instance(profile,r.authority);
      if(instance)addRoutes(r,{...instance,entryUrl:undefined});else controlRoutes.set(r.authority,r);
    }
    const excludes=()=>Object.values(store.snapshot().instances).flatMap(r=>[r.backendPort,r.publicPort]);
    ops=(options.launchOps??createLaunchOps)({paths,hubPort:port,adapter,retainHandles:true,...options,onModelBlockers:e=>{legacyModelBlockers=modelBlockers(e);},excludePorts:excludes,authorities:[...new Set([...(options.authorities??[]),...webRoutes.keys()])]});
    supervisor=makeSupervisor({store,ops,profile,memoryLimit:options.memoryLimit});
    startLegacy=()=>{
      if(registered)tunnels=startRelayRoutes(relay,registered,{hub:port,web:gatePort},(p,on)=>relayState.set(p,on));
      const tick=()=>{
        if(legacyRefresh)return;
        const refresh=async()=>{await door?.sync(store.snapshot());if(!door||door.has(gatePort)||store.snapshot().instances[profile].launch)await supervisor.tick();await legacyProof.verify();await door?.sync(store.snapshot());gate?.dropOld(store.snapshot().instances[profile].launch?.generation??null);};
        legacyRefresh=refresh().catch(onError).finally(()=>{legacyRefresh=null;});
      };
      legacyModels=modelObservations(paths.home,()=>Promise.all([legacyCatalogue(profile)]),async()=>null,{hints:sharedTeamModelHints,current:currentModelFinding});
      const tickModels=()=>{void legacyModels.refresh();void tick();};
      timer=setInterval(tickModels,5000);timer.unref();tickModels();
      legacyRouteTimer=setInterval(()=>void legacyProof.verify({poll:true}),15000);legacyRouteTimer.unref();
      legacyHandleTimer=setInterval(()=>legacyProof.pulse(),2000);legacyHandleTimer.unref();
    };
    legacyRoutes={relayRoutes:registered};
    }
    if(serviceId){
      const id=identity??await adapter.inspect(process.pid);
      if(!id||id.pid!==process.pid||!id.creationKey||!id.sessionId||!id.ownerId||!id.commandLine||!id.executable)throw Error('Cannot attest Hub service process');
      registeredIdentity=id;
      await writeFileAtomic(serviceReceipt(paths),JSON.stringify({serviceId,port,id})+'\n');
      if(options.registration&&!relay){
        const input=await readCutoverInput(actualHome,port).catch(e=>{onError(e);return null;});
        const {inspectCutover}=await import('./cutover-native.mjs');
        const {createRepairAssistant}=await import('./repair.mjs');
        if(boot?.phase==='held'){
          rescue=await createRepairAssistant({home:actualHome,port,registration:runtime,adapter,identity:id,env:options.env,onError});
          if(boot.repairRequested&&await consumeRepairRequest(actualHome))rescue.start();
        }
        const inspectWith=a=>inspectCutover({home:actualHome,port,snapshot:store.snapshot,adapter:a,hubIdentity:id});
        const inspect=()=>inspectWith(adapter), observeInspect=fleet?()=>fleet.observe(inspectWith):inspect;
        const recycle=async approved=>{
          await timeCutover('recycle.close',()=>close({switching:!!approved}));
          if(approved)await options.approvedRecycle?.(approved);
        }; // un-signalled drains still use the registered minute trigger
        cutover=await createCutover({home:actualHome,config:input,bootstrap:options.registration.config.profile==='web',topology:()=>cutoverTopology(store.snapshot()),switchBlocker:()=>{
           const s=store.snapshot();
           if(!keptWebLayout(s)||!Object.keys(s.instances).some(key=>keptWebCopy(s,key)))return null;
           return {code:'CUTOVER_EXISTING_COPIES',message:'This setup already has Keep Web copies. The switch cannot carry them safely. Keep this setup to retain their workspaces and storage.'};
         },inspect,observeInspect,draft:native.planDraft,repair:rescue,
          async keepSetup(record){
            if(!fleet||fleet.hasPending())throw failure('ACTION_PENDING');
            const control=async()=>{
              if(fleet.hasPending())throw failure('ACTION_PENDING');
              const s=store.snapshot(), activationId=s.topology?.activationId;
              if(s.topology?.phase!=='partitioned'||s.topology.kept||record.exact?.activationId!==activationId||managedRows(s).some(([,r])=>r.operation))throw failure('CUTOVER_PHASE');
              const moves=await openWorkspaceMoves({paths,store});if(moves.repairs().length)throw failure('WORKSPACE_MOVE_REPAIR_REQUIRED');
              await partition.openPartitionV2({home:actualHome,activationId});
              await store.mutate(next=>{
                if(fleet.hasPending()||next.topology.activationId!==activationId||next.topology.kept||managedRows(next).some(([,r])=>r.operation))throw failure('STALE_PLAN');
                next.topology={...next.topology,kept:true};
              });
            };
            return fleet.exclusive(control);
          },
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
    if(!maintenance){
      const run=options.profileRunner??nativeProfileRunner({home:actualHome,entry:options.entry,dshNode:options.dshNode,env:options.env});
      const lifecycle=bootstrapTopology({paths,store,run,adapter,allocateRecoveryPort:async excluded=>(await selectPublicPort('auto',[browser.port,door?.controlPort,...excluded],portPolicy,door?browser.host:undefined)).port,stopping:()=>!!fleet?.hasPending()||!!supervisor?.isActionPending?.(),serviceIdentity:()=>registeredIdentity});
      const packages=makeBootstrapPackageSelector({
        current:()=>{const s=store.snapshot(),key=s.defaultWorkProfile??s.profile??profile;return {key,row:s.instances[key]};},
        launch:()=>run(['profiles','runtime-release']),cachedRelease:fleet?.cachedRelease??legacyCatalogue.cachedRelease,
        async probeRelease(key,generation,row){
          if(fleet)return fleet.bootstrapRelease(key,generation);
          if(legacyProof?.current()?.launch?.generation!==generation)return null;
          const auth=await ops.handshake(row,{skipHealth:true,timeoutMs:1000});
          if(auth.state!=='verified')return null;
          const release=await authenticatedDshRelease({port:row.backendPort,cookie:auth.cookie,signal:AbortSignal.timeout(1200)});
          return legacyProof.current()?.launch?.generation===generation?release:null;
        },
      });
      // Probe once per Hub boot. Pending runtime candidates are primed only
      // after the transaction is committed.
      primeBootstrapPackages=packages.prime;
      if(!rebind)await Promise.race([primeBootstrapPackages(),delay(2000,undefined,{ref:false})]);
      profileSetup=makeProfileSetup({paths,run,snapshot:store.snapshot,selectPackages:packages.select,exclusive:fleet?.exclusive,canCopyReset:s=>!!cutover&&!isV2(s)&&s.profile==='web',
        preflightEscape:async(...args)=>!serviceId&&!options.bootstrapReload?'Profile setup requires a registered Hub service.':await lifecycle.preflightEscape(...args),
        configure:lifecycle.configure,undo:lifecycle.undo,provisionRecovery:(profile,release)=>provisionAdminEscape({paths,profile,kind:'bootstrap-recovery',run,release}),failedCreate:lifecycle.failedCreate,reload:options.bootstrapReload??(approved=>void (async()=>{
           await timeCutover('bootstrap.recycle.close',()=>close({switching:true}));
           await options.approvedBootstrapRecycle?.(approved);
         })().catch(onError)),
        reservePort:(name,source)=>{
           const state=store.snapshot();
           return state.topology?.phase==='partitioned'||keptWebLayout(state)&&source.kind==='profile'?fleet?.reserveInstancePort(name):null;
         },
         created:async(name,source,publicPort)=>{await lifecycle.created(name,source,{publicPort});await fleet?.attach(name);},
         adoptionBlocker:name=>fleet?.adoptionBlocker(name),
         adopt:async(name,source)=>{
           const before=store.snapshot(), kept=keptWebLayout(before);
           if(!fleet||before.topology.phase!=='partitioned'&&!(kept&&source?.kind==='profile'))throw failure('PARTITION_UNVERIFIED');
           if(!await fleet.offlineProfile(name))throw failure('PROFILE_WRITER_UNVERIFIED');
           const mode=kept?'isolated':'partitioned', verify=()=>run(['profiles','bootstrap-adopt',name,mode,...(source?.kind==='profile'?[source.profile]:[])]);
           const checked=await verify();await fleet.verifyAdoptionBinding(name);
           if(await verify()!==checked||!await fleet.offlineProfile(name))throw failure('STALE_PLAN');
           const hold=fleet.adoptionBlocker(name);if(hold)throw failure(hold);
           const allocation=await fleet.reserveInstancePort(name);
           await lifecycle.created(name,source??{kind:'existing'},{requireBinding:true,publicPort:allocation.port});await fleet.attach(name);return allocation;
         }});
       if(!rebind)await profileSetup.recoverInterrupted().catch(onError);
    }
    if(adoptionStamp)try{await unlink(handoff);}catch(e){if(e.code!=='ENOENT')await discardHandoff('unconsumable');}
    if(!maintenance){
      const start=()=>{if(fleet)fleet.start();else startLegacy();};
      if(!rebind)start();
      else rebindTimer=setInterval(()=>void (async()=>{
        if(closing||rebindCommitted||!await runtimeCommitObserved(rebind.file,rebind.pair)||closing||rebindCommitted)return;
        clearInterval(rebindTimer);rebindCommitted=true;void primeBootstrapPackages?.();start();
      })().catch(onError),100).unref();
    }
    httpReady=true;
    if(!fleet&&store.snapshot().instances[profile]?.launch)legacyModelAudit=verifyLegacyModels().catch(()=>{});
    return {port,paths,supervisor,close,...legacyRoutes,launchUrl:async()=>`http://127.0.0.1:${port}/?token=${await auth.mint()}`};
  }catch(e){await close();throw e;}
}
