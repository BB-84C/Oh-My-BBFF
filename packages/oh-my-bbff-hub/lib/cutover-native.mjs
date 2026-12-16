import {choosePublicPort,probePublicPort,readPublicPortPolicy} from './public-ports.mjs';
import {browserBinding,effectiveConnections} from './remote/connections.mjs';
import {readUndoMerge} from './migrate-storages.mjs';
import {execFile} from 'node:child_process';
import {readEscapeStorage} from './escape-undo-merge.mjs';
import {proveWorkspaceMoveChain} from './workspace-move-controller.mjs';
import {promisify} from 'node:util';
import {createReadStream} from 'node:fs';
import {open,lstat,readFile,readdir,writeFile,realpath,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {join,resolve,isAbsolute} from 'node:path';
import * as zlib from 'node:zlib';
import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {parseDocument,isSeq} from 'yaml';
import {hubPaths} from './hub-paths.js';
import {isV2,managedRows,runtimeStamp,validateState,zeroRetry,DREAMING_PROFILE} from './state.mjs';
import {platformAdapter,sameIdentity} from './platform.mjs';
import {createLaunchOps,redactLog} from './launch.mjs';
import {nativeProfileRunner,recordProfileLineage} from './profiles.mjs';
import {readStorages,pathKey,ownershipSpec,splitStorages,usesPrivateWorker,partitionOwners,WORKSPACE_FILE,SCHEDULE_FILE} from './storage-domains.mjs';
import {workspaceOwner} from './workspace-routing.js';
import {digest,fingerprint,checkedApproval,loadPartitionRecord,partitionPaths,planMigration,applyMigration,vetPartitionPath,snapshotStorages,requireOffline,matchesStorageApproval,storageApprovalHashes,partitionArchivePending,archiveRolledBackPartition,inspectTerminalUndoStorage} from './migrate-storages.mjs';
import {inspectProfileCustody,planProfileState,planProfileStateRollback,rollbackProfileState,verifyInlineProfileState} from './profile-state.mjs';
import {assertComposition,inspectArmingReceipt,overlayFor} from './partition-launch.mjs';
import {repairHome,verifyRepairGeneration} from './repair.mjs';
import {readServiceReceipt,portIsFree} from './service.mjs';
import {compositionDigest,compositionEnvironment} from './composition-seal.mjs';
import {writeFileAtomic,withFileLock} from './atomic.mjs';
import {cutoverJournal,executeCutover,interruptedCutover,ownedDescendants,pendingRecycleApproval,readCutoverInput,timeCutover} from './cutover.mjs';
const exec=promisify(execFile);
const fail=(code,message=code)=>Object.assign(Error(message),{code,status:409});
const same=(a,b)=>fingerprint(a)===fingerprint(b);
const maybe=async p=>{try{return await lstat(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
async function fileHash(path){
  const st=await lstat(path);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>128*1024*1024||pathKey(await realpath(path))!==pathKey(path))throw Error('Unsafe cutover input file');
  const hash=createHash('sha256');for await(const data of createReadStream(path))hash.update(data);return hash.digest('hex');
}

/** Only the current owned Hub and fully proved saved generations can be
 * omitted from the while-online inspection. The offline worker uses the
 * stricter existing inspector, which admits no listener or DSH generation. */
export async function inspectCutover({home,port,snapshot,adapter,hubIdentity}){
  const {processes,sessionId,ownerId,parents=[],uninspectablePids=[],platform}=await adapter.inventory();
  const linux=platform==='linux'||platform==='darwin';
  if(!sessionId||!ownerId||!Array.isArray(processes)||!sameIdentity(hubIdentity,await adapter.inspect(hubIdentity?.pid))||await portIsFree(port))throw fail('CUTOVER_IDENTITY','Hub listener ownership is not verified.');
  const prior=snapshot(), owned=new Map(),stop=[];
  for(const [profile,row] of managedRows(prior)){
    if(row.operation)throw fail('ACTION_PENDING','Wait for the current managed operation to finish.');
    if(!row.launch){if(row.desired==='running')throw fail('ACTION_PENDING','A managed child is still starting.');continue;}
    const ops=createLaunchOps({paths:hubPaths(home,profile),adapter});
    const found=await ops.reconcile(row);
    if(found.state==='gone'&&row.desired==='stopped')continue;
    if(found.state!=='owned'||!sameIdentity(found.identity,row.process)||!linux&&found.identity.sessionId!==sessionId||found.identity.ownerId!==ownerId||!await ops.attestPeer(row,found.identity))throw fail('CUTOVER_IDENTITY',`Cannot verify the managed ${profile} generation.`);
    stop.push({profile,pid:found.identity.pid});owned.set(found.identity.pid,found.identity);
  }
  const ownedDescendant=ownedDescendants({parents,ownerId,sessionId,platform},owned);
  const blockers=processes.filter(p=>!sameIdentity(p,hubIdentity)&&!sameIdentity(p,owned.get(p.pid))&&!ownedDescendant(p)).map(p=>{
    const profile=p.commandLine?.match(/(?:^|\s)--profile\s+"?([\w.-]{1,64})(?="|\s|$)/)?.[1]??null;
    return {pid:p.pid,profile,label:profile?`DSH (${profile})`:'Unmanaged DSH process'};
  });
  for(const pid of uninspectablePids)blockers.push({pid,profile:null,label:'Unable to inspect Node/DSH process'});
  return {prior,stop,blockers,stamp:runtimeStamp(prior)};
}
const SESSION=/^(?:session|worker|agent)-[a-zA-Z0-9_-]{1,172}$/;
// DSH brands arbitrary IDs, then encodes them for storage. Admit the literal
// native segment subset (including bare UUIDs); do not infer encoded/legacy
// identity, and directIds still insists on an exact v4 header ID and cwd.
export const literalNativeSessionId=id=>typeof id==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(id)&&!id.endsWith('.');
export async function readWorkspaceMoveSessionCwds(home,ids){
  const wanted=new Set(ids);if(wanted.size>4096||[...wanted].some(id=>!literalNativeSessionId(id)))throw fail('WORKSPACE_TASK_OWNER_UNKNOWN','Verify the native session targets before reassigning this workspace.');
  if(!wanted.size||!await maybe(join(home,'sessions')))return {};
  const {headers}=await directIds(home,wanted);return Object.fromEntries(Object.entries(headers).filter(([,h])=>typeof h.cwd==='string').map(([id,h])=>[id,h.cwd]));
}
const headerLimit=64*1024;
async function directIds(home,ids){
  const root=join(home,'sessions'), headers=Object.create(null), seen=new Set(), unreadable=new Set(), decoder=new TextDecoder('utf-8',{fatal:true});
  await vetPartitionPath(home,root,{required:true});
  for(const bucket of await readdir(root,{withFileTypes:true})){
    if(bucket.isSymbolicLink())throw Error('Session catalog contains a link');
    if(!bucket.isDirectory())continue;
    const dir=await vetPartitionPath(home,join(root,bucket.name),{required:true});
    for(const session of await readdir(dir,{withFileTypes:true})){
      if(!ids.has(session.name))continue;
      if(!session.isDirectory()||session.isSymbolicLink()||seen.has(session.name))throw Error('Ambiguous native Session custody');
      seen.add(session.name);
      const p=await vetPartitionPath(home,join(dir,session.name),{required:true});
      // Only current-format headers supply evidence. Never migrate or inspect
      // the body of an older session to infer ownership for cutover.
      const names=(await readdir(p)).filter(x=>/^session\.v4\.jsonl(?:\.zstd)?$/.test(x));
      if(names.length>1)throw Error(`Ambiguous current native Session logs for ${session.name}`);
      if(names.length===0){unreadable.add(session.name);continue;}
      const log=await vetPartitionPath(home,join(p,names[0]),{required:true,file:true}), fd=await open(log,'r');
      let data;
      try{const buffer=Buffer.alloc(headerLimit),{bytesRead}=await fd.read(buffer,0,buffer.length,0);data=buffer.subarray(0,bytesRead);}finally{await fd.close();}
      const compressed=names[0].endsWith('.zstd');
      if(compressed&&typeof zlib.zstdDecompressSync!=='function')throw fail('RESIDENT_UNVERIFIED','The Node runtime that runs Hub cannot read native Zstandard session logs.');
      try{
        if(compressed)data=zlib.zstdDecompressSync(data,{finishFlush:zlib.constants.ZSTD_e_flush,maxOutputLength:4*1024*1024});
        const line=data.indexOf(10);
        if(line<1||line>headerLimit)throw Error('Invalid native Session header');
        const h=JSON.parse(decoder.decode(data.subarray(0,line)));
        if(!h||h.type!=='session'&&h.type!=='header'||h.version!==4||h.id!==session.name||h.cwd!==undefined&&(typeof h.cwd!=='string'||!isAbsolute(h.cwd)))throw Error('Native Session header identity/cwd mismatch');
        headers[session.name]={cwd:h.cwd??null,preset:h.agentPreset??null};
      }catch{unreadable.add(session.name);}
    }
  }
  return {headers,unreadable};
}
async function legacyResident(home){
  const root=partitionPaths(home), state=await loadPartitionRecord(root,join(home,'memory','.dreaming','state.json'),{required:true});
  const {residentSessionId:resident,scheduleTaskId:task,previousResidentSessionIds:previous=[]}=state;
  if(state.version!==1||!SESSION.test(resident??'')||typeof task!=='string'||!Array.isArray(previous)||previous.some(x=>!SESSION.test(x)))throw fail('RESIDENT_UNVERIFIED','The saved Resident state format or identity is not verified.');
  if(state.activeRun)throw fail('RESIDENT_ACTIVE','Dreaming still has an active run; let it finish before preparation.');
  return {resident,task,previous};
}
export async function readCutoverOwnership(home,input,docs){
  const inline=!usesPrivateWorker(input.policy);
  let residentFact;
  if(!inline||await maybe(join(home,'memory','.dreaming','state.json')))residentFact=await legacyResident(home);
  const {resident=null,task=null,previous=[]}=residentFact??{};
  const ids=new Set([...(resident?[resident]:[]),...previous]), destinations=[];
  for(const {ws,ts,pins,archives} of docs){
    for(const id of [...pins,...archives,...Object.values(ws).flatMap(r=>r.sessionIds)])ids.add(id);
    for(const [taskId,row] of Object.entries(ts))for(const id of [row.target?row.target.sessionId:row.sessionId,row.pendingDelivery?.targetSessionId])if(typeof id==='string'){
      ids.add(id);destinations.push({taskId,id});
    }
  }
  const {headers,unreadable}=ids.size?await directIds(home,ids):{headers:{},unreadable:new Set()}, actual=headers[resident];
  for(const {taskId,id} of destinations)if(unreadable.has(id))throw fail('SCHEDULE_SESSION_UNREADABLE',`Schedule task ${taskId} targets unreadable native Session ${id}.`);
  if(inline){
    const matches=task?docs.flatMap(d=>Object.hasOwn(d.ts,task)?[d.ts[task]]:[]):[];
    if(task&&(matches.length!==1||(matches[0].target?.sessionId??matches[0].sessionId)!==resident))throw fail('RESIDENT_UNVERIFIED','The inline Resident schedule does not match the saved session.');
    return {policy:input.policy,workProfiles:input.workProfiles,defaultProfile:input.defaultProfile,workspaceRules:input.workspaceRules,residentSessionId:resident,residentTaskId:task,sessionCwds:Object.fromEntries(Object.entries(headers).map(([id,h])=>[id,h.cwd]))};
  }
  if(!actual?.cwd||pathKey(actual.cwd)!==pathKey(join(home,'dreaming'))||actual.preset!=='oh-my-bbff-memory-dreaming')throw Error('The private Resident preset and cwd could not be proved from its native header.');
  return {workProfiles:input.workProfiles,defaultProfile:input.defaultProfile,workspaceRules:input.workspaceRules,dreamingCwd:actual.cwd,residentSessionId:resident,residentTaskId:task,residentPresetId:actual.preset,previousResidentSessionIds:previous,sessionCwds:Object.fromEntries(Object.entries(headers).map(([id,h])=>[id,h.cwd]))};
}
async function overlayRead(input){
  const result=[];
  for(const path of input.overlayFiles){
    const sha=await fileHash(path);
    if((await lstat(path)).size>1024*1024)throw Error('Common overlay exceeds its bound');
    const doc=parseDocument(await readFile(path,'utf8'),{strict:true,uniqueKeys:true,customTags:tags=>tags});
    if(doc.errors.length||!isSeq(doc.contents))throw Error('Common overlay is not a native YAML sequence');
    const rows=doc.toJS({maxAliasCount:0}), def=rows.find(x=>x?.id==='agent-default-model')?.config, safe=x=>typeof x==='string'&&/^[\w./:+-]{1,144}$/.test(x);
    result.push({path,digest:sha,label:'Common work and private worker overlay',...(safe(def?.provider)&&safe(def?.model)?{model:{provider:def.provider,model:def.model}}:{})});
  }
  return result;
}
async function readSettingsConnections(home,config){
  const {readSettings}=await import('./hub.mjs');
  return effectiveConnections({legacy:config.legacyExposure,connections:config.connections,profile:config.profile},await readSettings(home));
}

export function cutoverNative({home,port,registration,runtime,adapter=platformAdapter(),env=process.env,portPolicy=readPublicPortPolicy}){
  const {config}=registration, {entry,exe}=runtime??registration, paths=partitionPaths(home), nativeProfile={home,entry,dshNode:exe,env}, runner=nativeProfileRunner(nativeProfile);
  async function profileFacts(input){
    const rows=JSON.parse(await runner(['profiles','list']));
    const facts={};
    if(await fileHash(input.memory.tarball)!==input.memory.sha256)throw Error('Pinned Memory archive does not match.');
    for(const profile of [...input.workProfiles,DREAMING_PROFILE]){
      const dir=join(home,'profiles',profile), file=await vetPartitionPath(home,join(dir,'package.json'),{required:true,file:true}), manifest=JSON.parse(await readFile(file,'utf8'));
      if(profile!==DREAMING_PROFILE&&!rows.profiles.some(x=>x.name===profile))throw Error(`Staged profile ${profile} is not a native Web profile.`);
      const bundles=JSON.parse(await runner(['profiles','capabilities',profile]));
      if(!Array.isArray(bundles)||!bundles.some(x=>x.id==='oh-my-bbff-memory'&&x.sharedHome)||bundles.some(x=>!x.sharedHome)||manifest.dsh?.profile?.bundles?.includes('oh-my-bbff-scope'))throw Error(`Staged profile ${profile} has an incompatible BBFF package: ${bundles.find(x=>!x.sharedHome)?.id??'Memory or Scope'}.`);
      const patch=await vetPartitionPath(home,join(dir,'cordis.patch.yml'),{file:true,required:true});
      const role=profile===DREAMING_PROFILE?'dreaming':'interactive', rolePatch=join(dir,'node_modules','oh-my-bbff-memory',role+'.patch.yml');
      const patchSha=digest(await readFile(rolePatch));
      if(patchSha!==input.memory.patchSha256[role]||!manifest.dependencies?.['oh-my-bbff-memory']?.startsWith('file:')||pathKey(resolve(dir,manifest.dependencies['oh-my-bbff-memory'].slice(5)))!==pathKey(input.memory.tarball))throw Error(`Staged profile ${profile} does not match the pinned Memory role.`);
      const lineage=profile===DREAMING_PROFILE||profile===input.defaultProfile?null:recordProfileLineage(rows.profiles.find(x=>x.name===input.defaultProfile),rows.profiles.find(x=>x.name===profile));
      facts[profile]={manifest:await fileHash(file),patch:await fileHash(patch),bundles,rolePatch:patchSha,...(lineage?{lineage}:{})};
    }
    return facts;
  }
  async function terminalUndo(record){
    const b=record?.exact;
    if(record?.phase!=='rolled-back'||!record.accepted||!record.mutated||b?.direction!=='rollback'||record.plan.id!==fingerprint(b))throw fail('UNDO_CUSTODY_UNVERIFIED','No fully approved terminal Undo receipt.');
    const state=validateState(await loadPartitionRecord(paths,hubPaths(home).state,{required:true}));
    if(isV2(state)||state.homeId!==b.restore.homeId||state.profile!==b.restore.profile||state.hubPort!==port)throw fail('UNDO_CUSTODY_UNVERIFIED','The legacy topology no longer matches Undo.');
    const archive=await inspectTerminalUndoStorage({home,activationId:b.activationId,migrationId:b.migrationId,custodyId:b.custodyId});
    await inspectProfileCustody({...nativeProfile,sourceProfile:'web',targetProfile:b.input.defaultProfile},{id:b.custodyId,rollbackId:b.custodyRollbackId,exact:false,journalPath:archive.profileState});
    return archive;
  }
  const inlinePolicy={worker:'inline'}, inlineTemplate='work-template';
  async function bootstrapInput(observed){
    const {prior}=observed, src=join(home,'profiles','web'), dst=join(home,'profiles',inlineTemplate);
    if(isV2(prior)||prior.profile!=='web'||Object.keys(prior.instances).length!==1)throw fail('CUTOVER_PHASE','Copy and reset requires the original managed Web setup.');
    await runner(['profiles','bootstrap-clean-host']);
    const {seal,admin=false}=JSON.parse(await runner(['profiles','switch-source','web']));
    if(await maybe(dst))throw fail('PROFILE_EXISTS',`A previously staged template exists. Keep it by renaming profiles/${inlineTemplate} to an unused sibling on the same volume before trying again.`);
    const escapePort=prior.instances.web.publicPort??config.instancePort;
    if(!Number.isInteger(escapePort))throw fail('PORT_UNVERIFIED','The current Web browser port is not yet verified.');
    const declared=await readSettingsConnections(home,config), bind=browserBinding(declared,port);
    const {port:publicPort,dynamic:dynamicPublicPort}=await choosePublicPort({policy:portPolicy,excluded:[port,bind.port,escapePort,prior.instances.web.backendPort],tryBind:p=>probePublicPort(p,bind.host)});
    const files=await snapshotStorages(paths,paths.legacy), {ws,ts}=readStorages(files);
    const workspaceRules=Object.values(ws).map(r=>({path:r.path,profile:inlineTemplate})).sort((a,b)=>a.path.localeCompare(b.path));
    const entries=(await readdir(src)).sort().map(name=>({name,action:({ 'package.json':'rebuild','node_modules':'rebuild','pnpm-lock.yaml':'rebuild','pnpm-workspace.yaml':'rebuild','cordis.yml':'rebuild','cordis.patch.yml':'move','decisions':'move'})[name]??'stays parked'}));
    const stock=declared.public.find(r=>r.role==='instance'&&r.profile==='web');
    const providerOnly=/^\s*(?:-\s+)?(?:name|id):.*(?:provider|agent-default-model)/m.test(await readFile(join(src,'cordis.patch.yml'),'utf8'));
    const instances={web:{autoStart:false,publicPort:escapePort,publish:false,httpsPort:null},[inlineTemplate]:{autoStart:true,publicPort,publish:false,httpsPort:null}};
    return {input:{policy:inlinePolicy,workProfiles:[inlineTemplate],defaultProfile:inlineTemplate,workspaceRules,overlayFiles:config.overlayFiles??[],instances,escapePort,...(admin?{adminReinstall:true}:{})},seal,dynamicPublicPort:dynamicPublicPort?publicPort:null,
      origin:{escape:stock?.origin??`http://127.0.0.1:${escapePort}`,template:`http://127.0.0.1:${publicPort}`},entries,providerOnly,docs:{ws,ts},storageSeal:storageApprovalHashes(files)};
  }
  const inlineBundleFacts=input=>Promise.all(['web',input.defaultProfile].map(async k=>JSON.parse(await runner(['profiles','composition-facts',k]))));
  async function planDraft(direction,observed,record,bootstrap){
    if(direction==='apply'&&record?.phase==='rolled-back')await terminalUndo(record);
    if(direction==='apply'&&bootstrap==='copy-reset-web'){
      const b=await bootstrapInput(observed);
      return {bootstrap,input:b.input,sourceSeal:b.seal,storageSeal:b.storageSeal,origins:b.origin,profileEntries:b.entries,providerOnly:b.providerOnly,
        ...(b.dynamicPublicPort?{dynamicPorts:[b.dynamicPublicPort]}:{}),
        workspaces:Object.entries(b.docs.ws).map(([id,w])=>({id,path:w.path,profile:b.input.defaultProfile})),
        schedule:Object.entries(b.docs.ts).map(([id,t])=>({id,title:t.record.title,profile:b.input.defaultProfile,active:t.status!=='paused',nextDueAt:t.record.scheduledAt})),
        instances:Object.entries(b.input.instances).map(([profile,r])=>({profile,...r})),overlays:await overlayRead(b.input),
        profileState:{source:'web',target:b.input.defaultProfile,stockReset:true,inboxCount:null,uiRows:[]},teams:{scope:'shared-home',defaultProfile:b.input.defaultProfile},serve:{before:[],after:[]}};
    }
    const input=direction==='apply'?await readCutoverInput(home,port):record?.exact?.input;
    if(!input)throw Error('No cutover input is available for this direction.');
    if(config.profile!=='web')throw Error('Cutover requires the registered legacy Web.');
    let resident=null;
    if(direction==='apply'){
      const saved=await legacyResident(home), h=(await directIds(home,new Set([saved.resident]))).headers[saved.resident];
      if(h?.preset!=='oh-my-bbff-memory-dreaming'||!h.cwd||pathKey(h.cwd)!==pathKey(join(home,'dreaming')))throw fail('RESIDENT_UNVERIFIED','Cannot prove private Resident preset and workspace from the native log.');
      const schedule=await loadPartitionRecord(paths,join(paths.legacy,'schedule.json'),{required:true}), task=schedule?.tables?.tasks?.[saved.task];
      if(schedule?.unit?.name!=='schedule'||task?.record?.id!==saved.task||(task.target?.sessionId??task.sessionId)!==saved.resident)throw fail('RESIDENT_UNVERIFIED','The active legacy native schedule does not match the saved Resident.');
      resident={sessionId:saved.resident,taskId:saved.task};
    }
    const overlays=direction==='apply'?await overlayRead(input):record.exact.overlays;
    const applying=direction==='apply', instances=applying?Object.entries(input.instances).map(([profile,r])=>({profile,...r})):Object.entries(record?.exact?.restore?.instances??{}).map(([profile,r])=>({profile,autoStart:r.desired==='running',publicPort:r.publicPort}));
    return {input,overlays,teams:{scope:'shared-home',defaultProfile:applying?input.defaultProfile:'web'},workspaces:applying?input.workspaceRules:input.workspaceRules.map(r=>({...r,profile:'web'})),schedule:[],resident,
      profileState:{source:applying?'web':input.defaultProfile,target:applying?input.defaultProfile:'web',stockReset:applying,inboxCount:null,uiRows:[]},
      instances,serve:{before:[],after:[]}};
  }
  async function compose(input,profile,overlay){
    const file=join(home,'hub','run',`cutover-compose-${randomUUID()}.yml`);await vetPartitionPath(home,file,{file:true});
    await writeFile(file,overlay,{flag:'wx',mode:0o600});
    try{
      const {stdout}=await exec(exe,[entry,'--profile',profile.name,...[...input.overlayFiles,file].flatMap(x=>['--patch',x]),'--dump-config'],{cwd:home,env:compositionEnvironment(home,env),windowsHide:true,timeout:45000,maxBuffer:16*1024*1024});
      return stdout;
    }catch{throw fail('COMPOSITION_UNVERIFIED',`Cannot compose the staged ${profile.name} profile.`);}
    finally{await vetPartitionPath(home,file,{file:true,required:true});await unlink(file);}
  }
  async function seal(input,p,overlay,{custody,after=false,facts}={}){
    const dir=join(home,'profiles',p.name), storageRoot=join(dir,'storages');
    await vetPartitionPath(home,storageRoot);
    const {bundles,bundleLayers,versions}=facts??JSON.parse(await runner(['profiles','composition-facts',p.name]));
    const homePatch=join(home,'cordis.patch.yml'), patch=await fileHash(join(dir,'cordis.patch.yml'));
    const transfer=p.name===input.defaultProfile?custody:null;
    if(transfer&&patch!==(after?transfer.targetAfter:transfer.targetBefore))throw fail('STALE_PLAN','Effective profile patch changed outside the approved UI transfer.');
    const layers=[...bundleLayers,transfer?{before:transfer.targetBefore,after:transfer.targetAfter}:patch,
      (await maybe(homePatch))?await fileHash(homePatch):null,...await Promise.all(input.overlayFiles.map(fileHash)),digest(overlay)];
    const text=await compose(input,p,overlay);
    assertComposition(text,p,{armSchedules:p.armSchedules});
    return {text,digest:compositionDigest(text,{profile:p.name,storageRoot,bundles,versions,layers},{custodyRows:transfer?.uiRows})};
  }
  async function dryRun(input,activationId,residentPreviousStatus,inspectOffline,custody,after=false){
    const rows=await Promise.all(partitionOwners(input).map(async name=>{
      const facts=JSON.parse(await runner(['profiles','composition-facts',name]));
      const worker=name===DREAMING_PROFILE, role=worker?'dreaming':'interactive';
      const inline=!usesPrivateWorker(input.policy), rolePatch=inline?undefined:await readFile(join(home,'profiles',name,'node_modules','oh-my-bbff-memory',role+'.patch.yml'),'utf8');
      const profile={name,role,rolePatch,...(inline?{inline:true}:{}),commissioningId:activationId,commissioningResume:residentPreviousStatus==='active'};
      const result=[];
      for(const armSchedules of [false,true]){
        const p={...profile,armSchedules};result.push((await seal(input,p,overlayFor(p),{custody,facts,after})).digest);
      }
      return [name,result];
    }));
    await requireOffline(inspectOffline,home);
    return Object.fromEntries(rows);
  }
  async function planExact(direction,record,inspectOffline){
    await requireOffline(inspectOffline,home);
    const view=await planDraft(direction,{prior:record.prior},record.previous,record.plan.bootstrap), {input,overlays}=view;
    const inline=!usesPrivateWorker(input.policy);
    if(direction==='apply'&&inline){
      if(view.sourceSeal!==record.plan.sourceSeal||!same(view.storageSeal,record.plan.storageSeal)||!same(input,record.plan.input)||!same(overlays,record.plan.overlays))throw fail('STALE_PLAN','The exact Web inputs changed; review the switch again.');
      await runner(['profiles','bootstrap-create',input.defaultProfile,'switch-copy','web',view.sourceSeal,'']);
      await requireOffline(inspectOffline,home);
    }
    if(direction==='apply'&&record.previous?.phase==='rolled-back'){
      const {archiveRoot}=await archiveRolledBackPartition({home,activationId:record.previous.exact.activationId,inspectOffline});
      const receipt=join(archiveRoot,'hub-cutover.json'), prior=await loadPartitionRecord(paths,receipt);
      if(prior&&!same(prior,record.previous))throw fail('UNDO_CUSTODY_UNVERIFIED','Archived Hub Undo record differs from the exact terminal receipt.');
      if(!prior){await requireOffline(inspectOffline,home);await vetPartitionPath(home,receipt,{file:true});await writeFile(receipt,JSON.stringify(record.previous)+'\n',{flag:'wx',mode:0o600});}
    }
    const installed=direction==='apply'?(inline?JSON.parse(await runner(['profiles','composition-facts',input.defaultProfile])):await profileFacts(input)):null;
    const relocation={...nativeProfile,sourceProfile:'web',targetProfile:input.defaultProfile,inspectOffline};
    const custody=direction==='apply'?await planProfileState(relocation):await loadPartitionRecord(paths,paths.profileState,{required:true}).then(x=>x.approval);
    if(direction==='rollback'&&inline)await verifyInlineProfileState(relocation,custody.id,await inlineBundleFacts(input));
    const custodyRollback=direction==='rollback'?await timeCutover('exact.rollback.profile-state',()=>planProfileStateRollback(relocation,custody.id)):null;
    const roots=direction==='apply'?{legacy:paths.legacy}:Object.fromEntries(partitionOwners(input).map(p=>[p,join(home,'profiles',p,'storages')]));
    const stores=Object.fromEntries(await Promise.all(Object.entries(roots).map(async ([name,path])=>[name,await snapshotStorages(paths,path)])));
    const docs=Object.values(stores).map(readStorages);
    if(direction==='rollback'&&await maybe(paths.legacy))docs.push(readEscapeStorage(await snapshotStorages(paths,paths.legacy)));
    const own=await readCutoverOwnership(home,direction==='rollback'?{...input,workspaceRules:record.prior.workspaceRules}:input,docs);
    const activationId=direction==='apply'?undefined:record.prior.topology.activationId;
    const migrationInput={home,ownership:own,memory:input.memory,profileStateId:custody.id,inspectOffline,direction:direction==='apply'?'split':'merge',activationId};
    const undo=direction==='rollback'?await timeCutover('exact.rollback.storage',()=>readUndoMerge(migrationInput)):null;
    const migration=undo?.descriptor??await timeCutover('exact.apply.storage',()=>planMigration(migrationInput));
    const custodySeal=direction==='apply'?{targetBefore:custody.targetBefore,targetAfter:custody.targetAfter,uiRows:custody.uiRows}:null;
    const compositions=direction==='apply'?await timeCutover('exact.apply.composition',()=>dryRun(input,migration.id,migration.residentPreviousStatus,inspectOffline,custodySeal)):null;
    const native=direction==='apply'?splitStorages(stores.legacy,own).partitions:{web:undo.files};
    const workspaces=[], schedule=[];
    for(const [name,files] of Object.entries(native)){
      const {ws,ts}=readStorages(files);
      for(const [id,row] of Object.entries(ws))workspaces.push({id,path:row.path,profile:direction==='apply'?name:'web'});
      for(const [id,row] of Object.entries(ts))schedule.push({id,title:row.record.title,profile:direction==='apply'?name:'web',active:(row.status??'active')==='active',nextDueAt:row.record.scheduledAt});
    }
    await requireOffline(inspectOffline,home);
    return {public:{...view,workspaces,schedule,resident:{sessionId:own.residentSessionId,taskId:own.residentTaskId},profileState:{...view.profileState,inboxCount:custody.inboxes.length,uiRows:custody.uiAdded}},
      binding:{direction,input,overlays,installed,...(inline?{sourceSeal:direction==='apply'?view.sourceSeal:record.previous?.exact?.sourceSeal}:{}),compositions,custodySeal,own,migrationId:migration.id,custodyId:custody.id,custodyRollbackId:custodyRollback?.id??null,residentPreviousStatus:migration.residentPreviousStatus??null,activationId:activationId??migration.id,remote:null,restore:direction==='apply'?record.prior:record.previous.exact.restore}};
  }
  async function boot(record,step,mark){
    const {cutoverInspector,applyHubCutover}=await import('./managed.mjs'), inspectOffline=cutoverInspector(adapter,{hubPort:port});
    const b=record.exact, {input,own,overlays}=b, relocation={...nativeProfile,sourceProfile:'web',targetProfile:input.defaultProfile,inspectOffline,beforeMutation:mark};
    const storage={home,ownership:own,memory:input.memory,profileStateId:b.custodyId,inspectOffline,beforeMutation:mark};
    const approved=(actual,expected,label)=>{if(actual!==expected)throw fail('STALE_PLAN',`${label} changed after confirmation.`);};
    await step('verify');await requireOffline(inspectOffline,home);
    if(b.remote)throw fail('LEGACY_EXTERNAL_OPERATION','This older plan includes an external network operation. It will not be replayed. Follow the recovery guide before confirming a new storage-only plan.');
    const [profileJournal,migrationJournal]=await Promise.all([loadPartitionRecord(paths,paths.profileState),loadPartitionRecord(paths,paths.journal)]);
    if(b.direction==='apply'){
      if(!usesPrivateWorker(input.policy)){
        await runner(['profiles','bootstrap-clean-host']);
        const fresh=JSON.parse(await runner(['profiles','switch-source','web']));
        if(!!fresh.admin!==!!input.adminReinstall||fresh.seal!==b.sourceSeal||!same(await overlayRead(input),overlays)||!same(JSON.parse(await runner(['profiles','composition-facts',input.defaultProfile])),b.installed)||!await portIsFree(input.instances[input.defaultProfile].publicPort))throw fail('STALE_PLAN','The source, template, or reviewed browser entry changed.');
        approved((await planProfileState(relocation)).id,b.custodyId,'Profile custody');
        approved((await planMigration(storage)).id,b.migrationId,'Native migration');
        if(!same(await dryRun(input,b.activationId,b.residentPreviousStatus,inspectOffline,b.custodySeal),b.compositions))throw fail('STALE_PLAN','Effective native composition changed after confirmation.');
        await applyHubCutover({home,hubPort:port,escapePort:input.escapePort,activation:{id:b.migrationId,ownership:own,memory:null},profileState:{id:b.custodyId},instancePolicy:input.instances,adminReinstall:input.adminReinstall===true,
          connections:await readSettingsConnections(home,config),native:{entry,exe,env},onStep:step,beforeMutation:mark,
          async inspectComposition({profile,overlay}){const result=await seal(input,profile,overlay,{custody:b.custodySeal,after:true});approved(result.digest,b.compositions[profile.name][profile.armSchedules?1:0],'Effective native composition');return result.text;}},adapter);
        await step('restart');
        return;
      }
      if(!same(await readCutoverInput(home,port),input)||!same(await overlayRead(input),overlays))throw fail('STALE_PLAN','Cutover configuration or overlay bytes changed after confirmation.');
      const facts=await profileFacts(input);
      const expected=structuredClone(b.installed);
      const custody=profileJournal?.approval??await planProfileState(relocation), {targetBefore,targetAfter,uiRows}=custody;
      approved(custody.id,b.custodyId,'Profile custody');
      if(!same({targetBefore,targetAfter,uiRows},b.custodySeal))throw fail('STALE_PLAN','The approved UI transfer changed.');
      const after=!!profileJournal&&facts[input.defaultProfile].patch===targetAfter;
      if(after)expected[input.defaultProfile].patch=targetAfter;
      if(!same(facts,expected))throw fail('STALE_PLAN','Staged profile or shared-home package changed after confirmation.');
      approved((await planMigration(storage)).id,b.migrationId,'Native migration');
      if(!same(await dryRun(input,b.activationId,b.residentPreviousStatus,inspectOffline,b.custodySeal,after),b.compositions))throw fail('STALE_PLAN','Effective native composition changed after confirmation.');
      await applyHubCutover({home,hubPort:port,escapePort:input.escapePort,activation:{id:b.migrationId,ownership:own,memory:input.memory},profileState:{id:b.custodyId},instancePolicy:input.instances,profiles:Object.fromEntries(input.workProfiles.filter(p=>p!==input.defaultProfile).map(p=>[p,facts[p].lineage])),
        connections:await readSettingsConnections(home,config),native:{entry,exe,env},onStep:step,beforeMutation:mark,
        async inspectComposition({profile,overlay}){const result=await seal(input,profile,overlay,{custody:b.custodySeal,after:true});approved(result.digest,b.compositions[profile.name][profile.armSchedules?1:0],'Effective native composition');return result.text;}},adapter);
    }else{
      const reverse={...storage,activationId:b.activationId,direction:'merge'};
      if(!usesPrivateWorker(input.policy))await verifyInlineProfileState(relocation,b.custodyId,await inlineBundleFacts(input));
      if(b.custodyId)approved((await planProfileStateRollback(relocation,b.custodyId)).id,b.custodyRollbackId,'Profile rollback');
      if(migrationJournal?.phase!=='rolled-back')approved((await planMigration(reverse)).id,b.migrationId,'Native rollback');
      await step('profile-state');await rollbackProfileState(relocation,b.custodyId,b.custodyRollbackId);
      await step('storage');await applyMigration(reverse,b.migrationId);
      const path=hubPaths(home).state;
      await withFileLock(path,async()=>{
        await requireOffline(inspectOffline,home);const old=validateState(JSON.parse(await readFile(path,'utf8')));
        if(isV2(old)&&old.topology.activationId!==b.activationId)throw Error('Rollback state belongs to a different topology.');
        const restore=validateState(structuredClone(b.restore));restore.revision=old.revision+1;
        for(const [,r] of managedRows(restore)){r.launch=null;r.process=null;r.operation=null;r.retry=zeroRetry();r.lastFailure=null;}
        await vetPartitionPath(home,path,{file:true,required:true});await mark();await writeFileAtomic(path,JSON.stringify(restore,null,2)+'\n');
      });
    }
    await step('restart');
  }
  /** A diagnostic, not a replay. The CLI, page and boot consume this same
   * report. Only a held or just-completing operation needs pretraffic bytes. */
  async function checkTarget({caller,hubIdentity,requireStopped=false}={}){
    const checks=[];
    const failLine=e=>redactLog(String(e?.message??e)).replace(/[\r\n\x00-\x1f]+/g,' ').slice(0,340);
    const check=async(id,message,fn)=>{
      try{const result=await fn();checks.push({id,state:'pass',message});return result;}
      catch(e){checks.push({id,state:'fail',message:failLine(e)});return null;}
    };
    const must=(ok,label)=>{if(!ok)throw Error(label);};
    const need=(value,label)=>{must(value,label);return value;};
    const finish=()=>({ok:checks.length>0&&checks.every(c=>c.state==='pass'),checks});
    const record=await check('approval','The exact approved direction and fingerprint match.',async()=>{
      const r=await cutoverJournal(home).read();
      must(r?.accepted&&r.mutated&&r.exact?.direction===r.direction&&r.plan.exact&&r.exact.input&&r.exact.restore&&r.exact.own,'No exact, confirmed cutover target has been written.');return r;
    });
    if(!record)return finish();
    const b=record.exact,{input}=b, forward=b.direction==='apply', exact=!['applied','rolled-back'].includes(record.phase);
    const names=partitionOwners(b.own), roots=Object.fromEntries(names.map(p=>[p,join(home,'profiles',p,'storages')]));
    const {readSettings}=await import('./hub.mjs');
    const state=await readSettings(home).catch(()=>null);
    const registered=forward&&state?.topology?.kept===true?new Set(Object.keys(state.instances).concat(DREAMING_PROFILE)):null;
    const activeRoots=registered?Object.fromEntries(Object.entries(roots).filter(([name])=>registered.has(name))):roots;
    const liveJournal=await loadPartitionRecord(paths,paths.journal).catch(()=>null);
    const archived=!forward&&!liveJournal?await inspectTerminalUndoStorage({home,activationId:b.activationId,migrationId:b.migrationId,custodyId:b.custodyId}).catch(()=>null):null;
    const journal=liveJournal??archived?.journal;
    let activated,rolledBack;
    try{
      const a=checkedApproval(journal?.approval);
      const originalOwn=forward?b.own:record.previous?.exact?.own;
      const shape=originalOwn&&ownershipSpec(originalOwn), original=shape&&(({sessionCwds,...policy})=>({sessionCwds,policy}))(shape);
      if(a.id===b.activationId&&a.home===home&&a.direction==='split'&&a.profileStateId===b.custodyId&&same(a.destinations,roots)&&(!original&&!forward||same(a.ownership,original?.policy)&&a.sessionEvidence===fingerprint(original?.sessionCwds)))activated=a;
      const r=checkedApproval(journal?.rollback);
      if(r.id===b.migrationId&&r.direction==='merge'&&r.home===home&&r.activationId===a.id&&r.legacy===paths.legacy)rolledBack=r;
    }catch{}
    await check('topology',forward?'The approved work profiles and private worker own the Hub topology.':'The approved legacy Hub topology has been restored.',async()=>{
      must(state?.hubPort===port&&state.homeId===b.restore.homeId,'Hub state is missing, unsafe or belongs to another home.');
      if(forward){
        must(isV2(state)&&state.topology.activationId===b.activationId&&state.defaultWorkProfile===input.defaultProfile&&state.escapeProfile==='web','Hub state has not switched to the approved topology.');
        const rules=ownershipSpec(b.own).workspaceRules;
        must(exact?same(state.workspaceRules,rules):await proveWorkspaceMoveChain(hubPaths(home),{homeId:state.homeId,activationId:b.activationId,before:rules,after:state.workspaceRules}),'Workspace routing does not match the verified move receipts.');
        must((registered||Object.keys(input.instances).every(p=>state.instances[p]))&&!state.instances[DREAMING_PROFILE],'A work profile is missing or the private worker is exposed.');
        if(exact)must(same(Object.keys(state.instances).sort(),Object.keys(input.instances).sort())&&Object.entries(input.instances).every(([p,v])=>{const r=state.instances[p];return r.publicPort===v.publicPort&&r.autoStart===v.autoStart&&r.publish.enabled===v.publish&&r.publish.httpsPort===v.httpsPort;}),'Hub instance policy differs from the approved target.');
      }else must(!isV2(state)&&state.profile===b.restore.profile&&state.instances.web.publicPort===b.restore.instances.web.publicPort,'Hub state has not returned to the legacy topology.');
    });
    await check('canonical-roots',forward?'Every approved profile has a direct independent native root.':'The restored native root and retained partition roots are direct.',async()=>{
      need(activated,'No exact approved root map in the native activation receipt.');
      await vetPartitionPath(home,paths.legacy,{required:!forward});
      for(const [p,dir] of Object.entries(forward?activeRoots:roots)){
        const canonical=archived?join(archived.archiveRoot,`partition-${p}`):dir;
        await vetPartitionPath(home,canonical,{required:true});
        must(!await maybe(join(home,'profiles',p,`.storages.bbff-stage-${b.activationId}`)),`${p} has an unresolved native staging directory.`);
      }
      await vetPartitionPath(home,repairHome(home));
    });
    await check('frozen-legacy','The frozen native workspace and Schedule match the original approval.',async()=>{
      const a=need(activated,'No frozen legacy preimage approval.');
      must(matchesStorageApproval(await snapshotStorages(paths,archived?.frozen??paths.frozen),a.legacyHashes),'Frozen legacy workspace or Schedule bytes differ from their approval.');
      if(!forward&&rolledBack?.escapeHashes)must(matchesStorageApproval(await snapshotStorages(paths,archived?join(archived.archiveRoot,'escape'):paths.escapeBackup),rolledBack.escapeHashes),'The prior stock root is missing or disagrees with the Undo escrow.');
    });
    const target=forward?activeRoots:{web:paths.legacy};
    const reports=await Promise.all(Object.entries(target).map(async ([name,dir])=>{
      try{const files=await snapshotStorages(paths,dir);return {name,files,doc:readStorages(files)};}
      catch(e){return {name,error:e};}
    }));
    const allRows=()=>{for(const {name,error} of reports)if(error)throw Error(`Cannot read authoritative native rows for ${name}: ${error.message}`);return reports;};
    const expected=name=>forward?activated?.outputs[name]:rolledBack?.output;
    const fieldMatches=(files,id,approval)=>storageApprovalHashes(files)[id]===approval?.[id];
    await check('workspace-ownership','Native workspace IDs, paths and memberships are under their approved owners.',()=>{
      const ids=new Set(), seenPaths=new Set(), sessions=new Set(), routed=ownershipSpec(b.own);
      const policy={...routed,...(forward&&!exact&&isV2(state)?{workspaceRules:[...state.workspaceRules].sort((a,b)=>b.path.length-a.path.length)}:{}),...(usesPrivateWorker(routed.policy)?{privateWorkspace:{path:routed.dreamingCwd,profile:DREAMING_PROFILE}}:{})};
      for(const {name,files,doc} of allRows()){
        if(exact)must(expected(name)&&fieldMatches(files,WORKSPACE_FILE,expected(name)),`${name} workspace bytes differ from the approval.`);
        for(const [id,row] of Object.entries(doc.ws)){
          const key=pathKey(row.path), owner=workspaceOwner(policy,key);
          must(!ids.has(id)&&!seenPaths.has(key)&&(!forward||owner===name),`Duplicate or misowned workspace ${id}.`);
          ids.add(id);seenPaths.add(key);
          for(const sid of row.sessionIds){must(!sessions.has(sid),`Duplicate workspace membership ${sid}.`);sessions.add(sid);}
        }
      }
    });
    await check('task-ownership','Native Schedule rows, reservations and delivery receipts belong to one approved root.',async()=>{
      const seen=new Set();
      for(const {name,files,doc} of allRows()){
        if(exact)must(expected(name)&&fieldMatches(files,SCHEDULE_FILE,expected(name)),`${name} Schedule bytes differ from the approval.`);
        for(const id of Object.keys(doc.ts)){
          must(!seen.has(id)&&(!forward||!exact||!Object.hasOwn(activated?.taskOwners??{},id)||activated.taskOwners[id]===name),`Duplicate or misowned native Schedule task ${id}.`);seen.add(id);
        }
      }
      if(forward&&await maybe(join(paths.legacy,SCHEDULE_FILE))){
        const s=await loadPartitionRecord(paths,join(paths.legacy,SCHEDULE_FILE),{required:true});
        must(s.unit?.name==='schedule'&&s.tables?.tasks&&Object.keys(s.tables.tasks).every(id=>!seen.has(id))&&(!exact||!Object.keys(s.tables.tasks).length),'Stock Web owns migrated or unapproved native tasks.');
      }
    });
    await check('team-ownership','Team bindings remain shared in the DSH home, not copied to instance profiles.',async()=>{
      const shared=join(home,'oh-my-bbff-team');await vetPartitionPath(home,shared);
      for(const id of ['bindings.json','roles.json','session-modes.json']){
        await loadPartitionRecord(paths,join(shared,id));
        for(const p of ['web',...names])must(!await maybe(join(home,'profiles',p,'oh-my-bbff-team',id)),`Unexpected profile-local Team store for ${p}.`);
      }
    });
    const seal=await check('native-receipts',forward?'Native activation and Schedule arming receipts match the approved split.':'The native reverse merge receipt matches the approved Undo.',async()=>{
      need(activated,'Native activation is not bound to this exact approval.');
      must(!await partitionArchivePending(paths),'Native partition custody archival is incomplete.');
      if(forward)return await inspectArmingReceipt({home,activationId:b.activationId});
      must(rolledBack&&journal.phase==='rolled-back'&&!await maybe(journal.rollbackStage),'Native reverse merge has not finalized the exact Undo receipt.');return {digest:null};
    });
    await check('stock-web',forward?'The escape profile uses the installed stock Web template with no inherited patch.':'Undo restores the original Web rather than booting an improvised stock profile.',async()=>{
      if(forward)await runner(['profiles','stock','web']);
      else await fileHash(join(home,'profiles','web','package.json'));
    });
    await check('profile-custody','Original Web, raw inbox files and the allowlisted UI rows are in verified custody.',()=>inspectProfileCustody({...nativeProfile,sourceProfile:'web',targetProfile:input.defaultProfile},{id:b.custodyId,rollbackId:forward?null:b.custodyRollbackId,exact,journalPath:archived?.profileState}));
    await check('resident',forward?'Only the private worker owns the Resident and its commissioning state.':'The restored native Schedule owns the Resident and its latest receipt.',async()=>{
      const privateWorker=usesPrivateWorker(input.policy), id=b.own.residentTaskId;
      if(!id&&!privateWorker)return;
      const rows=allRows().find(r=>r.name===(forward?(privateWorker?DREAMING_PROFILE:input.defaultProfile):'web')).doc.ts, row=rows[id];
      must(row&&(row.target?.sessionId??row.sessionId)===b.own.residentSessionId,'The Resident task is missing or points to another Session.');
      if(forward&&privateWorker){
        const receipt=await loadPartitionRecord(paths,join(home,'memory','.dreaming','worker-commissioning.json'));
        must(Object.keys(rows).length===1,'Private worker has an ordinary Schedule task.');
        must(receipt?receipt.version===1&&receipt.id===b.activationId&&receipt.taskId===id&&receipt.phase==='armed':row.status==='paused','Resident is not safely paused or armed.');
      }
    });
    await check('shared-home',forward?(exact?'Installed BBFF packages support shared-home locking and pinned overlays match.':'The approved cutover composition is retained as history; starts verify the selected profile.'):'Only the restored legacy Web may own the shared home.',async()=>{
      if(!forward)return;
      must(same(await overlayRead(input),b.overlays),'Common overlay contents differ from the exact approval.');
      if(!exact)return;
      if(!usesPrivateWorker(input.policy)){
        const relocation={...nativeProfile,sourceProfile:'web',targetProfile:input.defaultProfile};
        await verifyInlineProfileState(relocation,b.custodyId,await inlineBundleFacts(input));
        const facts=JSON.parse(await runner(['profiles','composition-facts',input.defaultProfile]));
        must(same(facts,b.installed),'Installed template facts do not match the exact approval.');
        return;
      }
      const facts=await profileFacts(input);
      const custody=await loadPartitionRecord(paths,paths.profileState);
      const expected=structuredClone(b.installed);
      if(custody?.approval?.id===b.custodyId&&custody.phase==='activated')expected[input.defaultProfile].patch=custody.approval.targetAfter;
      must(same(facts,expected),'Installed profile facts do not match the approved staging and custody.');
    });
    await check('single-writer','Every possible DSH writer has a unique verified canonical root.',async()=>{
      const inventory=await adapter.inventory();
      must(inventory?.ownerId&&inventory.sessionId&&Array.isArray(inventory.processes)&&Array.isArray(inventory.uninspectablePids??[])&&!inventory.uninspectablePids?.length,'Windows process inventory is incomplete.');
      const owned=new Map();
      const hub=hubIdentity??(await readServiceReceipt(home))?.id;
      if(hub&&sameIdentity(hub,await adapter.inspect(hub.pid))&&(!await portIsFree(port)))owned.set(hub.pid,hub);
      if(caller&&sameIdentity(caller,await adapter.inspect(process.pid))&&caller.ownerId===inventory.ownerId&&caller.sessionId===inventory.sessionId)owned.set(caller.pid,caller);
      const nested=repairHome(home), repairPaths=hubPaths(nested);
      const rescue=(await loadPartitionRecord(paths,repairPaths.state))?.instances?.web;
      if(rescue?.launch&&!requireStopped){
        const p=await verifyRepairGeneration(home,port,adapter,inventory.ownerId,inventory.sessionId);
        owned.set(p.pid,p);
      }
      if(!exact&&!requireStopped){
        for(const [p,row] of managedRows(state))if(row.launch&&row.process){
          const child=row.process, valid=await adapter.inspect(child.pid);
          const ops=createLaunchOps({paths:hubPaths(home,p),adapter});
          const binding=forward&&seal?{activationDigest:seal.digest,storageRoot:p==='web'?paths.legacy:roots[p]}:undefined;
          if(sameIdentity(child,valid)&&child.ownerId===inventory.ownerId&&child.sessionId===inventory.sessionId&&await ops.attestPeer(row,child,binding))owned.set(child.pid,child);
        }
      }
      const descendant=ownedDescendants(inventory,owned);
      const unknown=inventory.processes.find(p=>!sameIdentity(p,owned.get(p.pid))&&!descendant(p));
      must(!unknown,`Possible competing DSH writer: PID ${unknown?.pid??'unknown'}.`);
    });
    const report=finish();
    // Post-commit drift can close Undo without making the active topology
    // unhealthy. The strict same check remains a gate for offline recovery.
    if(report.ok&&forward&&!exact&&state.topology?.kept!==true&&!usesPrivateWorker(input.policy)){
      const relocation={...nativeProfile,sourceProfile:'web',targetProfile:input.defaultProfile};
      try{
        await verifyInlineProfileState(relocation,b.custodyId,await inlineBundleFacts(input));
        report.undoAvailability={available:true};
      }catch(e){
        const changed=e.code==='UNDO_PROFILE_CHANGED';
        const cause=changed?(/template\/|bundle composition/.test(e.message)?'template changed':'stock Web changed'):'profile custody could not be verified';
        report.undoAvailability={available:false,message:`Undo unavailable: ${cause}.`,detail:failLine(e)};
      }
    }
    return report;
  }
  return {planDraft,planExact,boot,checkTarget,terminalUndo};
}

/** Spawned only by the scheduler-owned Hub bootstrap; no request payload or
 * command-line can bypass the immutable on-disk cutover approval. */
export async function runCutoverWorker({home,port,registration,serviceId,managedIdentity,runtime}){
  const j=cutoverJournal(home), adapter=platformAdapter();
  const record=await j.exclusive(async()=>{
    const r=await j.read();if(!['applying','rolling-back'].includes(r?.phase))return r;
    const posix=adapter.platform==='linux'||adapter.platform==='darwin';
    if(posix&&!sameIdentity(managedIdentity,await adapter.inspect(process.pid)))throw Error('Unverified managed cutover worker');
    if(r.worker){
      if(sameIdentity(await adapter.inspect(r.worker.pid),r.worker))throw Error('The verified cutover worker is already running');
      const stopped=interruptedCutover(r,fail('CUTOVER_INTERRUPTED','Cutover worker exited. No action was retried.'));
      await j.save(stopped);return stopped.exact?.input?.policy?.worker==='inline'?{...stopped,interruptedOnBoot:true}:stopped;
    }
    const own=posix?managedIdentity:await adapter.inspect(process.pid);
    if(posix?!pendingRecycleApproval(r):!own?.creationKey||!own.ownerId||!own.sessionId||!own.executable||!own.commandLine?.includes(`--service-id ${serviceId}`)||!own.commandLine.includes(home))throw Error('Unable to attest the registered cutover worker');
    const next={...r,worker:own};await j.save(next);return next;
  });
  if(!['applying','rolling-back'].includes(record?.phase))return record;
  try{
    const w=new Worker(new URL(import.meta.url),{workerData:{home,port,registration,serviceId,runtime,approval:record.plan.id,operation:record.operation.id}});
    await new Promise((resolve,reject)=>{let acknowledged=false;w.once('message',m=>{acknowledged=m===true;});w.once('error',reject);w.once('exit',code=>{if(code||!acknowledged)reject(Error('The offline cutover worker did not verify its handoff.'));else resolve();});});
  }catch(e){
    await j.exclusive(async()=>{const old=await j.read();if(old?.operation.id===record.operation.id&&old.worker?.creationKey===record.worker.creationKey)await j.save(interruptedCutover(old,e));});
  }
  return j.read();
}
export function cutoverParentPredatesWorker(parent,worker){
  return /^\d+$/.test(parent?.creationKey??'')&&/^\d+$/.test(worker?.creationKey??'')&&BigInt(parent.creationKey)<=BigInt(worker.creationKey);
}

if(!isMainThread&&workerData){
  try{
    const {home,port,registration,serviceId,runtime,approval,operation}=workerData, record=await cutoverJournal(home).read();
    const {readManagement,nativeService}=await import('./managed.mjs');
    const saved=await readManagement(home), adapter=platformAdapter(), own=await adapter.inspect(process.pid);
    if(adapter.platform==='linux'||adapter.platform==='darwin'){
      if(!saved||saved.home!==registration.home||saved.taskName!==registration.taskName||!sameIdentity(own,record?.worker)||record?.plan.id!==approval||record?.operation.id!==operation||!record.accepted)throw Error('Invalid managed cutover handoff');
      const verify=adapter.platform==='darwin'?(await import('./darwin-service.mjs')).verifyDarwinHubInstance:(await import('./linux-service.mjs')).verifyLinuxHubInstance;
      await verify(saved,adapter,{port,serviceId});
      const native=cutoverNative({home,port,registration:saved,adapter,runtime});
      await executeCutover({home,apply:native.boot,rollback:native.boot,onError:e=>console.error(redactLog(e.message))});
      parentPort.postMessage(true);
    }else{
    const parent=own?.parentPid?await adapter.inspect(own.parentPid):null;
    const parentArg=parent?.commandLine?.toLowerCase()??'';
    if(!cutoverParentPredatesWorker(parent,own)||!saved||saved.home!==registration.home||saved.config.hubPort!==port||saved.taskName!==registration.taskName||!own?.commandLine?.includes(`--service-id ${serviceId}`)||!own.commandLine.includes('--managed-config')||!own.commandLine.includes(home)||!own.sessionId||!own.ownerId||!sameIdentity(own,record?.worker)||record?.plan.id!==approval||record?.operation.id!==operation||!record.accepted||
      parent?.ownerId!==own.ownerId||parent.sessionId!==own.sessionId||!/[\\/]wscript\.exe$/i.test(parent.executable??'')||!parentArg.includes(home.toLowerCase())||!parentArg.includes('run-hidden.vbs')||!parentArg.includes(serviceId))throw Error('Invalid offline cutover handoff.');
    const task=await nativeService(saved)('status');
    if(task.installed!==true||task.enabled!==true||task.runtime?.running!==false)throw Error('The running cutover worker is not associated with the owned scheduled service.');
    const native=cutoverNative({home,port,registration:saved,adapter,runtime});
    await executeCutover({home,apply:native.boot,rollback:native.boot,onError:e=>console.error(redactLog(e.message))});
    parentPort.postMessage(true);
    }
  }catch(e){console.error(redactLog(e.message));parentPort.postMessage(false);}
}
