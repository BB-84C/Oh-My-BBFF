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
import {windowsAdapter,sameIdentity} from './windows.mjs';
import {createLaunchOps,redactLog} from './launch.mjs';
import {nativeProfileRunner,recordProfileLineage} from './profiles.mjs';
import {readStorages,pathKey,ownershipSpec,splitStorages,WORKSPACE_FILE,SCHEDULE_FILE} from './storage-domains.mjs';
import {workspaceOwner} from './workspace-routing.js';
import {digest,fingerprint,checkedApproval,loadPartitionRecord,partitionPaths,planMigration,applyMigration,vetPartitionPath,snapshotStorages,requireOffline,matchesStorageApproval,storageApprovalHashes,partitionArchivePending,archiveRolledBackPartition,inspectTerminalUndoStorage} from './migrate-storages.mjs';
import {inspectProfileCustody,planProfileState,planProfileStateRollback,rollbackProfileState} from './profile-state.mjs';
import {assertComposition,inspectArmingReceipt,overlayFor} from './partition-launch.mjs';
import {repairHome,verifyRepairGeneration} from './repair.mjs';
import {readServiceReceipt,portIsFree} from './service.mjs';
import {compositionDigest,compositionEnvironment} from './composition-seal.mjs';
import {writeFileAtomic,withFileLock} from './atomic.mjs';
import {cutoverJournal,executeCutover,interruptedCutover,ownedDescendants,readCutoverInput,timeCutover} from './cutover.mjs';
const exec=promisify(execFile);
const fail=(code,message=code)=>Object.assign(Error(message),{code,status:409});
const same=(a,b)=>fingerprint(a)===fingerprint(b);
const routeShape=x=>({TCP:x.TCP??{},Web:x.Web??{},AllowFunnel:x.AllowFunnel??{}});
const nativeServe=async args=>(await exec('tailscale',args,{windowsHide:true,timeout:7000,maxBuffer:2**20})).stdout;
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
  const {processes,sessionId,ownerId,parents=[],uninspectablePids=[]}=await adapter.inventory();
  if(!sessionId||!ownerId||!Array.isArray(processes)||!sameIdentity(hubIdentity,await adapter.inspect(hubIdentity?.pid))||await portIsFree(port))throw fail('CUTOVER_IDENTITY','Hub listener ownership is not verified.');
  const prior=snapshot(), owned=new Map(),stop=[];
  for(const [profile,row] of managedRows(prior)){
    if(row.operation)throw fail('ACTION_PENDING','Wait for the current managed operation to finish.');
    if(!row.launch){if(row.desired==='running')throw fail('ACTION_PENDING','A managed child is still starting.');continue;}
    const ops=createLaunchOps({paths:hubPaths(home,profile),adapter});
    const found=await ops.reconcile(row);
    if(found.state==='gone'&&row.desired==='stopped')continue;
    if(found.state!=='owned'||!sameIdentity(found.identity,row.process)||found.identity.sessionId!==sessionId||found.identity.ownerId!==ownerId||!await ops.attestPeer(row,found.identity))throw fail('CUTOVER_IDENTITY',`Cannot verify the managed ${profile} generation.`);
    stop.push({profile,pid:found.identity.pid});owned.set(found.identity.pid,found.identity);
  }
  const ownedDescendant=ownedDescendants({parents,ownerId,sessionId},owned);
  const blockers=processes.filter(p=>!sameIdentity(p,hubIdentity)&&!sameIdentity(p,owned.get(p.pid))&&!ownedDescendant(p)).map(p=>{
    const profile=p.commandLine?.match(/(?:^|\s)--profile\s+"?([\w.-]{1,64})(?="|\s|$)/)?.[1]??null;
    return {pid:p.pid,profile,label:profile?`DSH (${profile})`:'Unmanaged DSH process'};
  });
  for(const pid of uninspectablePids)blockers.push({pid,profile:null,label:'Unable to inspect Node/DSH process'});
  return {prior,stop,blockers,stamp:runtimeStamp(prior)};
}
const SESSION=/^(?:session|worker|agent)-[a-zA-Z0-9_-]{1,172}$/;
export async function readWorkspaceMoveSessionCwds(home,ids){
  const wanted=new Set(ids);if(wanted.size>4096||[...wanted].some(id=>!SESSION.test(id)))throw fail('WORKSPACE_TASK_OWNER_UNKNOWN','Verify the native session targets before reassigning this workspace.');
  if(!wanted.size)return {};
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
  const {resident,task,previous}=await legacyResident(home);
  const ids=new Set([resident,...previous]), destinations=[];
  for(const {ws,ts,pins,archives} of docs){
    for(const id of [...pins,...archives,...Object.values(ws).flatMap(r=>r.sessionIds)])ids.add(id);
    for(const [taskId,row] of Object.entries(ts))for(const id of [row.target?row.target.sessionId:row.sessionId,row.pendingDelivery?.targetSessionId])if(typeof id==='string'){
      ids.add(id);destinations.push({taskId,id});
    }
  }
  const {headers,unreadable}=await directIds(home,ids), actual=headers[resident];
  for(const {taskId,id} of destinations)if(unreadable.has(id))throw fail('SCHEDULE_SESSION_UNREADABLE',`Schedule task ${taskId} targets unreadable native Session ${id}.`);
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
function policy(config,s){
  const target=p=>`http://127.0.0.1:${p}`;
  if(!config.tailscale)return [];
  if(!isV2(s))return [{profile:null,httpsPort:config.tailscale.hubHttpsPort,target:target(s.hubPort)},{profile:'web',httpsPort:config.tailscale.webHttpsPort,target:target(s.instances.web.publicPort)}];
  if(!s.remote?.enabled)return [];
  return [{profile:null,httpsPort:s.remote.hubHttpsPort,target:target(s.hubPort)},...Object.entries(s.instances).filter(([,r])=>r.publish.enabled).map(([profile,r])=>({profile,httpsPort:r.publish.httpsPort,target:target(r.publicPort)}))];
}
function nextPolicy(port,input){
  if(input.hubHttpsPort===null)return [];
  return [{profile:null,httpsPort:input.hubHttpsPort,target:`http://127.0.0.1:${port}`},...Object.entries(input.instances).filter(([,r])=>r.publish).map(([profile,r])=>({profile,httpsPort:r.httpsPort,target:`http://127.0.0.1:${r.publicPort}`}))];
}
async function nativeRoutes(run,hostname){
  const backend=JSON.parse(await run(['status','--json']));
  if(backend?.BackendState!=='Running'||backend?.Self?.DNSName?.replace(/\.$/,'')!==hostname)throw fail('REMOTE_CONFLICT','The local Tailscale identity does not match the registered Hub.');
  const text=await run(['serve','status','--json']);const v=text.trim()?JSON.parse(text):{};
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['TCP','Web','AllowFunnel','ETag','Foreground','Services'].includes(k))||Object.keys(v.Foreground??{}).length||Object.keys(v.Services??{}).length||['TCP','Web','AllowFunnel'].some(k=>v[k]!==undefined&&(!v[k]||typeof v[k]!=='object'||Array.isArray(v[k]))))throw fail('REMOTE_CONFLICT','Other active Tailscale Serve settings cannot be verified.');
  return routeShape(v);
}
function descriptor(hostname,raw,before,after){
  const rows=[], states=[raw];
  const set=(port,target)=>{
    const next=structuredClone(states.at(-1)),key=hostname+':'+port;
    if(target){next.TCP[port]={HTTPS:true};next.Web[key]={Handlers:{'/':{Proxy:target}}};}
    else{delete next.TCP[port];delete next.Web[key];}
    rows.push({port,target});states.push(next);
  };
  const affected=[...new Set([...before,...after].map(x=>x.httpsPort))], find=(xs,p)=>xs.find(r=>r.httpsPort===p);
  const active=[];
  for(const p of affected){
    const old=find(before,p), next=find(after,p), native=Object.entries(raw.Web).filter(([k])=>k.endsWith(':'+p)), funnel=Object.entries(raw.AllowFunnel).some(([k,v])=>k.endsWith(':'+p)&&v);
    const owned=old&&!funnel&&same(raw.TCP[p]??null,{HTTPS:true})&&native.length===1&&native[0][0]===hostname+':'+p&&same(native[0][1],{Handlers:{'/':{Proxy:old.target}}});
    if(funnel||!owned&&(raw.TCP[p]!==undefined||native.length))throw fail('REMOTE_CONFLICT',`HTTPS ${p} is not bound to a verified Hub rule.`);
    if(owned)active.push(old);
    if(owned&&old.target!==next?.target)set(p,null);
  }
  for(const p of affected){const old=find(active,p), next=find(after,p);if(next&&next.target!==old?.target)set(p,next.target);}
  return {hostname,rows,states,before:active,after};
}
async function applyServe(remote,run,inspect,mark){
  if(!remote)return;
  const read=()=>nativeRoutes(run,remote.hostname);
  const observed=await read(), index=remote.states.findIndex(x=>same(x,observed));
  if(index<0)throw fail('REMOTE_RECOVERY_REQUIRED','Tailscale rules differ from the approved plan. No unknown rule was changed.');
  for(let i=index;i<remote.rows.length;i++){
    await requireOffline(inspect);
    if(!same(await read(),remote.states[i]))throw fail('REMOTE_RECOVERY_REQUIRED','Tailscale rules changed during cutover.');
    const {port,target}=remote.rows[i];
    await mark();
    try{await run(['serve','--bg',`--https=${port}`,target??'off']);}
    catch(e){if(!same(await read(),remote.states[i+1]))throw fail('REMOTE_CHANGE_FAILED','Approved Serve write did not verify.');}
    if(!same(await read(),remote.states[i+1]))throw fail('REMOTE_RECOVERY_REQUIRED','Approved Serve write could not be read back.');
  }
}

export function cutoverNative({home,port,registration,adapter=windowsAdapter(),tailscaleRunner=nativeServe,env=process.env}){
  const {config,entry,exe}=registration, paths=partitionPaths(home), runner=nativeProfileRunner({home,entry,dshNode:exe,env});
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
    await inspectProfileCustody({home,entry,sourceProfile:'web',targetProfile:b.input.defaultProfile},{id:b.custodyId,rollbackId:b.custodyRollbackId,exact:false,journalPath:archive.profileState});
    return archive;
  }
  async function planDraft(direction,observed,record){
    if(direction==='apply'&&record?.phase==='rolled-back')await terminalUndo(record);
    const input=direction==='apply'?await readCutoverInput(home,port):record?.exact?.input;
    if(!input)throw Error('No cutover input is available for this direction.');
    if(config.profile!=='web'||!!config.tailscale!==(input.hubHttpsPort!==null))throw Error('Cutover requires the registered legacy Web and matching Tailscale policy.');
    let resident=null;
    if(direction==='apply'){
      const saved=await legacyResident(home), h=(await directIds(home,new Set([saved.resident]))).headers[saved.resident];
      if(h?.preset!=='oh-my-bbff-memory-dreaming'||!h.cwd||pathKey(h.cwd)!==pathKey(join(home,'dreaming')))throw fail('RESIDENT_UNVERIFIED','Cannot prove private Resident preset and workspace from the native log.');
      const schedule=await loadPartitionRecord(paths,join(paths.legacy,'schedule.json'),{required:true}), task=schedule?.tables?.tasks?.[saved.task];
      if(schedule?.unit?.name!=='schedule'||task?.record?.id!==saved.task||(task.target?.sessionId??task.sessionId)!==saved.resident)throw fail('RESIDENT_UNVERIFIED','The active legacy native schedule does not match the saved Resident.');
      resident={sessionId:saved.resident,taskId:saved.task};
    }
    const prior=observed.prior, overlays=direction==='apply'?await overlayRead(input):record.exact.overlays;
    let remote=null;
    if(config.tailscale){
      const before=policy(config,prior), after=direction==='apply'?nextPolicy(port,input):record?.exact?.remote?.before;
      if(!after)throw Error('No approved legacy Tailscale policy to restore.');
      const host=config.tailscale.hostname;
      remote=descriptor(host,await timeCutover(`draft.${direction}.serve-read`,()=>nativeRoutes(tailscaleRunner,host)),before,after);
    }
    const applying=direction==='apply', instances=applying?Object.entries(input.instances).map(([profile,r])=>({profile,...r})):Object.entries(record?.exact?.restore?.instances??{}).map(([profile,r])=>({profile,autoStart:r.desired==='running',publicPort:r.publicPort,httpsPort:remote?.after.find(x=>x.profile===profile)?.httpsPort??null,publish:!!remote?.after.some(x=>x.profile===profile)}));
    return {input,overlays,teams:{scope:'shared-home',defaultProfile:applying?input.defaultProfile:'web'},workspaces:applying?input.workspaceRules:input.workspaceRules.map(r=>({...r,profile:'web'})),schedule:[],resident,
      profileState:{source:applying?'web':input.defaultProfile,target:applying?input.defaultProfile:'web',stockReset:applying,inboxCount:null,uiRows:[]},
      instances,serve:{before:remote?.before??[],after:remote?.after??[]}};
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
    const rows=await Promise.all([...input.workProfiles,DREAMING_PROFILE].map(async name=>{
      const facts=JSON.parse(await runner(['profiles','composition-facts',name]));
      const worker=name===DREAMING_PROFILE, role=worker?'dreaming':'interactive';
      const rolePatch=await readFile(join(home,'profiles',name,'node_modules','oh-my-bbff-memory',role+'.patch.yml'),'utf8');
      const profile={name,role,rolePatch,commissioningId:activationId,commissioningResume:residentPreviousStatus==='active'};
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
    const view=await planDraft(direction,{prior:record.prior},record.previous), {input,overlays}=view;
    if(direction==='apply'&&record.previous?.phase==='rolled-back'){
      const {archiveRoot}=await archiveRolledBackPartition({home,activationId:record.previous.exact.activationId,inspectOffline});
      const receipt=join(archiveRoot,'hub-cutover.json'), prior=await loadPartitionRecord(paths,receipt);
      if(prior&&!same(prior,record.previous))throw fail('UNDO_CUSTODY_UNVERIFIED','Archived Hub Undo record differs from the exact terminal receipt.');
      if(!prior){await requireOffline(inspectOffline,home);await vetPartitionPath(home,receipt,{file:true});await writeFile(receipt,JSON.stringify(record.previous)+'\n',{flag:'wx',mode:0o600});}
    }
    const installed=direction==='apply'?await profileFacts(input):null;
    const relocation={home,entry,sourceProfile:'web',targetProfile:input.defaultProfile,inspectOffline};
    const custody=direction==='apply'?await planProfileState(relocation):await loadPartitionRecord(paths,paths.profileState,{required:true}).then(x=>x.approval);
    const custodyRollback=direction==='rollback'?await timeCutover('exact.rollback.profile-state',()=>planProfileStateRollback(relocation,custody.id)):null;
    const roots=direction==='apply'?{legacy:paths.legacy}:Object.fromEntries([...input.workProfiles,DREAMING_PROFILE].map(p=>[p,join(home,'profiles',p,'storages')]));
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
    const remote=config.tailscale?descriptor(config.tailscale.hostname,await nativeRoutes(tailscaleRunner,config.tailscale.hostname),policy(config,record.prior),view.serve.after):null;
    if(remote&&!same(remote.before,view.serve.before))throw fail('STALE_PLAN','Tailscale rules changed during preview.');
    await requireOffline(inspectOffline,home);
    return {public:{...view,workspaces,schedule,resident:{sessionId:own.residentSessionId,taskId:own.residentTaskId},profileState:{...view.profileState,inboxCount:custody.inboxes.length,uiRows:custody.uiAdded}},
      binding:{direction,input,overlays,installed,compositions,custodySeal,own,migrationId:migration.id,custodyId:custody.id,custodyRollbackId:custodyRollback?.id??null,residentPreviousStatus:migration.residentPreviousStatus??null,activationId:activationId??migration.id,remote,restore:direction==='apply'?record.prior:record.previous.exact.restore}};
  }
  async function boot(record,step,mark){
    const {cutoverInspector,applyHubCutover}=await import('./managed.mjs'), inspectOffline=cutoverInspector(adapter,{hubPort:port});
    const b=record.exact, {input,own,overlays}=b, relocation={home,entry,sourceProfile:'web',targetProfile:input.defaultProfile,inspectOffline,beforeMutation:mark};
    const storage={home,ownership:own,memory:input.memory,profileStateId:b.custodyId,inspectOffline,beforeMutation:mark};
    const approved=(actual,expected,label)=>{if(actual!==expected)throw fail('STALE_PLAN',`${label} changed after confirmation.`);};
    await step('verify');await requireOffline(inspectOffline,home);
    if(b.remote){
      const sample=await nativeRoutes(tailscaleRunner,b.remote.hostname);
      if(!(record.mutated?b.remote.states.some(s=>same(s,sample)):same(b.remote.states[0],sample)))throw fail('REMOTE_CONFLICT','Serve no longer matches the approved state.');
    }
    const [profileJournal,migrationJournal]=await Promise.all([loadPartitionRecord(paths,paths.profileState),loadPartitionRecord(paths,paths.journal)]);
    if(b.direction==='apply'){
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
        remote:input.hubHttpsPort===null?undefined:{hubHttpsPort:input.hubHttpsPort,enabled:true},native:{entry},onStep:step,beforeMutation:mark,
        async inspectComposition({profile,overlay}){const result=await seal(input,profile,overlay,{custody:b.custodySeal,after:true});approved(result.digest,b.compositions[profile.name][profile.armSchedules?1:0],'Effective native composition');return result.text;}},adapter);
      await step('serve');await applyServe(b.remote,tailscaleRunner,inspectOffline,mark);
    }else{
      const reverse={...storage,activationId:b.activationId,direction:'merge'};
      if(b.custodyId)approved((await planProfileStateRollback(relocation,b.custodyId)).id,b.custodyRollbackId,'Profile rollback');
      if(migrationJournal?.phase!=='rolled-back')approved((await planMigration(reverse)).id,b.migrationId,'Native rollback');
      await step('profile-state');await rollbackProfileState(relocation,b.custodyId,b.custodyRollbackId);
      await step('storage');await applyMigration(reverse,b.migrationId);
      await step('serve');await applyServe(b.remote,tailscaleRunner,inspectOffline,mark);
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
    const names=[...b.own.workProfiles,DREAMING_PROFILE], roots=Object.fromEntries(names.map(p=>[p,join(home,'profiles',p,'storages')]));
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
        if(exact)must(same(Object.keys(state.instances).sort(),Object.keys(input.instances).sort())&&Object.entries(input.instances).every(([p,v])=>{const r=state.instances[p];return r.publicPort===v.publicPort&&r.autoStart===v.autoStart&&r.publish.enabled===v.publish&&r.publish.httpsPort===v.httpsPort;})&&same(state.remote??null,input.hubHttpsPort===null?null:{enabled:true,hubHttpsPort:input.hubHttpsPort}),'Hub instance policy differs from the approved target.');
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
      const policy={...routed,...(forward&&!exact&&isV2(state)?{workspaceRules:[...state.workspaceRules].sort((a,b)=>b.path.length-a.path.length)}:{}),privateWorkspace:{path:routed.dreamingCwd,profile:DREAMING_PROFILE}};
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
    await check('profile-custody','Original Web, raw inbox files and the allowlisted UI rows are in verified custody.',()=>inspectProfileCustody({home,entry,sourceProfile:'web',targetProfile:input.defaultProfile},{id:b.custodyId,rollbackId:forward?null:b.custodyRollbackId,exact,journalPath:archived?.profileState}));
    await check('resident',forward?'Only the private worker owns the Resident and its commissioning state.':'The restored native Schedule owns the Resident and its latest receipt.',async()=>{
      const rows=allRows().find(r=>r.name===(forward?DREAMING_PROFILE:'web')).doc.ts, id=b.own.residentTaskId, row=rows[id];
      must(row&&(row.target?.sessionId??row.sessionId)===b.own.residentSessionId,'The Resident task is missing or points to another Session.');
      if(forward){
        const receipt=await loadPartitionRecord(paths,join(home,'memory','.dreaming','worker-commissioning.json'));
        must(Object.keys(rows).length===1,'Private worker has an ordinary Schedule task.');
        must(receipt?receipt.version===1&&receipt.id===b.activationId&&receipt.taskId===id&&receipt.phase==='armed':row.status==='paused','Resident is not safely paused or armed.');
      }
    });
    await check('serve',b.remote?'Tailscale Serve matches the approved final routes, including unrelated settings.':'No Tailscale Serve change is part of the target.',async()=>{
      if(b.remote)must(same(await nativeRoutes(tailscaleRunner,b.remote.hostname),b.remote.states.at(-1)),'Tailscale Serve differs from the approved final snapshot.');
      else must(!config.tailscale,'The confirmed target is missing a registered Tailscale snapshot.');
    });
    await check('shared-home',forward?(exact?'Installed BBFF packages support shared-home locking and pinned overlays match.':'The approved cutover composition is retained as history; starts verify the selected profile.'):'Only the restored legacy Web may own the shared home.',async()=>{
      if(!forward)return;
      must(same(await overlayRead(input),b.overlays),'Common overlay contents differ from the exact approval.');
      if(!exact)return;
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
    return finish();
  }
  return {planDraft,planExact,boot,checkTarget,terminalUndo};
}

/** Spawned only by the scheduler-owned Hub bootstrap; no request payload or
 * command-line can bypass the immutable on-disk cutover approval. */
export async function runCutoverWorker({home,port,registration,serviceId}){
  const j=cutoverJournal(home), adapter=windowsAdapter();
  const record=await j.exclusive(async()=>{
    const r=await j.read();if(!['applying','rolling-back'].includes(r?.phase))return r;
    if(r.worker){
      if(sameIdentity(await adapter.inspect(r.worker.pid),r.worker))throw Error('The verified cutover worker is already running');
      const stopped=interruptedCutover(r,fail('CUTOVER_INTERRUPTED','Cutover worker exited. No action was retried.'));
      await j.save(stopped);return stopped;
    }
    const own=await adapter.inspect(process.pid);
    if(!own?.creationKey||!own.ownerId||!own.sessionId||!own.executable||!own.commandLine?.includes(`--service-id ${serviceId}`)||!own.commandLine.includes(home))throw Error('Unable to attest the registered cutover worker');
    const next={...r,worker:own};await j.save(next);return next;
  });
  if(!['applying','rolling-back'].includes(record?.phase))return record;
  try{
    const w=new Worker(new URL(import.meta.url),{workerData:{home,port,registration,serviceId,approval:record.plan.id,operation:record.operation.id}});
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
    const {home,port,registration,serviceId,approval,operation}=workerData, record=await cutoverJournal(home).read();
    const {readManagement,nativeService}=await import('./managed.mjs');
    const saved=await readManagement(home), adapter=windowsAdapter(), own=await adapter.inspect(process.pid);
    const parent=own?.parentPid?await adapter.inspect(own.parentPid):null;
    const parentArg=parent?.commandLine?.toLowerCase()??'';
    if(!cutoverParentPredatesWorker(parent,own)||!saved||saved.home!==registration.home||saved.config.hubPort!==port||saved.taskName!==registration.taskName||!own?.commandLine?.includes(`--service-id ${serviceId}`)||!own.commandLine.includes('--managed-config')||!own.commandLine.includes(home)||!own.sessionId||!own.ownerId||!sameIdentity(own,record?.worker)||record?.plan.id!==approval||record?.operation.id!==operation||!record.accepted||
      parent?.ownerId!==own.ownerId||parent.sessionId!==own.sessionId||!/[\\/]wscript\.exe$/i.test(parent.executable??'')||!parentArg.includes(home.toLowerCase())||!parentArg.includes('run-hidden.vbs')||!parentArg.includes(serviceId))throw Error('Invalid offline cutover handoff.');
    const task=await nativeService(saved)('status');
    if(task.installed!==true||task.enabled!==true||task.runtime?.running!==false)throw Error('The running cutover worker is not associated with the owned scheduled service.');
    const native=cutoverNative({home,port,registration:saved,adapter});
    await executeCutover({home,apply:native.boot,rollback:native.boot,onError:e=>console.error(redactLog(e.message))});
    parentPort.postMessage(true);
  }catch(e){console.error(redactLog(e.message));parentPort.postMessage(false);}
}
