import {execFile} from 'node:child_process';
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
import {nativeProfileRunner} from './profiles.mjs';
import {readStorages,pathKey,splitStorages} from './storage-domains.mjs';
import {digest,fingerprint,loadPartitionRecord,partitionPaths,planMigration,applyMigration,vetPartitionPath,snapshotStorages,requireOffline} from './migrate-storages.mjs';
import {planProfileState,planProfileStateRollback,rollbackProfileState} from './profile-state.mjs';
import {assertComposition,overlayFor} from './partition-launch.mjs';
import {writeFileAtomic,withFileLock} from './atomic.mjs';
import {cutoverJournal,executeCutover,interruptedCutover,ownedDescendants,readCutoverInput} from './cutover.mjs';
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
  if(!sessionId||!ownerId||!Array.isArray(processes)||!sameIdentity(hubIdentity,await adapter.inspect(hubIdentity?.pid))||await adapter.listener(port)!==hubIdentity.pid)throw fail('CUTOVER_IDENTITY','Hub listener ownership is not verified.');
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
const headerLimit=64*1024;
async function directIds(home,ids){
  const root=join(home,'sessions'), headers=Object.create(null), decoder=new TextDecoder('utf-8',{fatal:true});
  await vetPartitionPath(home,root,{required:true});
  for(const bucket of await readdir(root,{withFileTypes:true})){
    if(bucket.isSymbolicLink())throw Error('Session catalog contains a link');
    if(!bucket.isDirectory())continue;
    const dir=await vetPartitionPath(home,join(root,bucket.name),{required:true});
    for(const session of await readdir(dir,{withFileTypes:true})){
      if(!ids.has(session.name))continue;
      if(!session.isDirectory()||session.isSymbolicLink()||headers[session.name])throw Error('Ambiguous native Session custody');
      const p=await vetPartitionPath(home,join(dir,session.name),{required:true});
      // Only persisted current-format log headers, not decoded messages or
      // migrated/guessed projections. Old ambiguous formats fail closed.
      const names=(await readdir(p)).filter(x=>/^session\.v\d+\.jsonl(?:\.zstd)?$/.test(x));
      if(names.length!==1||!/^session\.v4\.jsonl(?:\.zstd)?$/.test(names[0]))throw Error(`Unsupported native Session log for ${session.name}`);
      const log=await vetPartitionPath(home,join(p,names[0]),{required:true,file:true}), fd=await open(log,'r');
      let data;
      try{const buffer=Buffer.alloc(headerLimit),{bytesRead}=await fd.read(buffer,0,buffer.length,0);data=buffer.subarray(0,bytesRead);}finally{await fd.close();}
      if(names[0].endsWith('.zstd')){
        if(typeof zlib.zstdDecompressSync!=='function')throw fail('RESIDENT_UNVERIFIED','The Node runtime that runs Hub cannot read native Zstandard session logs.');
        data=zlib.zstdDecompressSync(data,{finishFlush:zlib.constants.ZSTD_e_flush,maxOutputLength:4*1024*1024});
      }
      const line=data.indexOf(10); if(line<1||line>headerLimit)throw Error('Invalid native Session header');
      const h=JSON.parse(decoder.decode(data.subarray(0,line)));
      if(h.type!=='session'&&h.type!=='header'||h.version!==4||h.id!==session.name||h.cwd!==undefined&&!isAbsolute(h.cwd))throw Error('Native Session header identity/cwd mismatch');
      headers[session.name]={cwd:h.cwd??null,preset:h.agentPreset??null};
    }
  }
  return headers;
}
async function legacyResident(home){
  const root=partitionPaths(home), state=await loadPartitionRecord(root,join(home,'memory','.dreaming','state.json'),{required:true});
  const {residentSessionId:resident,scheduleTaskId:task,previousResidentSessionIds:previous=[]}=state;
  if(state.version!==1||!SESSION.test(resident??'')||typeof task!=='string'||!Array.isArray(previous)||previous.some(x=>!SESSION.test(x)))throw fail('RESIDENT_UNVERIFIED','The saved Resident state format or identity is not verified.');
  if(state.activeRun)throw fail('RESIDENT_ACTIVE','Dreaming still has an active run; let it finish before preparation.');
  return {resident,task,previous};
}
async function ownership(home,input,docs){
  const {resident,task,previous}=await legacyResident(home);
  const ids=new Set([resident,...previous]);
  for(const {ws,ts,pins,archives} of docs){
    for(const id of [...pins,...archives,...Object.values(ws).flatMap(r=>r.sessionIds),...Object.values(ts).flatMap(r=>[r.target?.sessionId,r.sessionId,r.pendingDelivery?.targetSessionId])])if(typeof id==='string')ids.add(id);
  }
  const headers=await directIds(home,ids), actual=headers[resident];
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
      facts[profile]={manifest:await fileHash(file),patch:await fileHash(patch),bundles,rolePatch:patchSha};
    }
    return facts;
  }
  async function planDraft(direction,observed,record){
    const input=direction==='apply'?await readCutoverInput(home,port):record?.exact?.input;
    if(!input)throw Error('No cutover input is available for this direction.');
    if(config.profile!=='web'||!!config.tailscale!==(input.hubHttpsPort!==null))throw Error('Cutover requires the registered legacy Web and matching Tailscale policy.');
    let resident=null;
    if(direction==='apply'){
      const saved=await legacyResident(home), h=(await directIds(home,new Set([saved.resident])))[saved.resident];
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
      remote=descriptor(host,await nativeRoutes(tailscaleRunner,host),before,after);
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
      const {stdout}=await exec(exe,[entry,'--profile',profile.name,...[...input.overlayFiles,file].flatMap(x=>['--patch',x]),'--dump-config'],{cwd:home,env:{...env,DSH_HOME:home},windowsHide:true,timeout:45000,maxBuffer:16*1024*1024});
      return stdout;
    }catch{throw fail('COMPOSITION_UNVERIFIED',`Cannot compose the staged ${profile.name} profile.`);}
    finally{await vetPartitionPath(home,file,{file:true,required:true});await unlink(file);}
  }
  // The custody approval separately binds these three UI rows, which are
  // intentionally inserted between dry-run and final composition.
  const compositionDigest=text=>digest(text.split(/(?=^- id: )/m).filter(s=>!/^\- id: (?:ui-theme|ui-settings-general|locale)\s*$/m.test(s)).join(''));
  async function dryRun(input,activationId,residentPreviousStatus,inspectOffline){
    const rows=await Promise.all([...input.workProfiles,DREAMING_PROFILE].map(async name=>{
      const worker=name===DREAMING_PROFILE, role=worker?'dreaming':'interactive';
      const rolePatch=await readFile(join(home,'profiles',name,'node_modules','oh-my-bbff-memory',role+'.patch.yml'),'utf8');
      const profile={name,role,rolePatch,commissioningId:activationId,commissioningResume:residentPreviousStatus==='active'};
      const result=[];
      for(const armSchedules of [false,true]){
        const p={...profile,armSchedules}, view=await compose(input,p,overlayFor(p));assertComposition(view,p,{armSchedules});result.push(compositionDigest(view));
      }
      return [name,result];
    }));
    await requireOffline(inspectOffline,home);
    return Object.fromEntries(rows);
  }
  async function planExact(direction,record,inspectOffline){
    await requireOffline(inspectOffline,home);
    const view=await planDraft(direction,{prior:record.prior},record.previous), {input,overlays}=view;
    const installed=direction==='apply'?await profileFacts(input):null;
    const relocation={home,entry,sourceProfile:'web',targetProfile:input.defaultProfile,inspectOffline};
    const custody=direction==='apply'?await planProfileState(relocation):await loadPartitionRecord(paths,paths.profileState,{required:true}).then(x=>x.approval);
    const custodyRollback=direction==='rollback'?await planProfileStateRollback(relocation,custody.id):null;
    const roots=direction==='apply'?{legacy:paths.legacy}:Object.fromEntries([...input.workProfiles,DREAMING_PROFILE].map(p=>[p,join(home,'profiles',p,'storages')]));
    const stores=Object.fromEntries(await Promise.all(Object.entries(roots).map(async ([name,path])=>[name,await snapshotStorages(paths,path)])));
    const docs=Object.values(stores).map(readStorages), own=await ownership(home,input,docs);
    const activationId=direction==='apply'?undefined:record.prior.topology.activationId;
    const migration=await planMigration({home,ownership:own,memory:input.memory,profileStateId:custody.id,inspectOffline,direction:direction==='apply'?'split':'merge',activationId});
    const compositions=direction==='apply'?await dryRun(input,migration.id,migration.residentPreviousStatus,inspectOffline):null;
    const native=direction==='apply'?splitStorages(stores.legacy,own).partitions:stores;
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
      binding:{direction,input,overlays,installed,compositions,own,migrationId:migration.id,custodyId:custody.id,custodyRollbackId:custodyRollback?.id??null,residentPreviousStatus:migration.residentPreviousStatus??null,activationId:activationId??migration.id,remote,restore:direction==='apply'?record.prior:record.previous.exact.restore}};
  }
  async function planRecovery(held,inspectOffline){
    await requireOffline(inspectOffline,home);
    const b=held.exact, {input,own}=b;
    const profile=await loadPartitionRecord(paths,paths.profileState), storage=await loadPartitionRecord(paths,paths.journal);
    const relocation={home,entry,sourceProfile:'web',targetProfile:input.defaultProfile,inspectOffline};
    const c=profile?await planProfileStateRollback(relocation,b.custodyId):null;
    const {planStorageRollback}=await import('./migrate-storages.mjs');
    const m=storage?await planStorageRollback({home,ownership:own,activationId:b.activationId,inspectOffline},{mode:'compensate'}):null;
    let remote=null;
    if(b.remote){
      const {hostname,states,before,after}=b.remote, raw=await nativeRoutes(tailscaleRunner,hostname);
      if(!states.some(s=>same(s,raw)))throw fail('REMOTE_CONFLICT','Serve does not match a known cutover state. No rule was changed.');
      const active=[...before,...after].filter(r=>raw.Web[hostname+':'+r.httpsPort]?.Handlers?.['/']?.Proxy===r.target);
      remote=descriptor(hostname,raw,active,before);
    }
    await requireOffline(inspectOffline,home);
    const {stop,id,exact,direction,...base}=held.plan;
    return {public:{...base,recovery:true,workspaces:base.workspaces.map(r=>({...r,profile:'web'})),schedule:base.schedule.map(r=>({...r,profile:'web'})),
      teams:{scope:'shared-home',defaultProfile:'web'},profileState:{...base.profileState,source:input.defaultProfile,target:'web',stockReset:false},
      instances:Object.entries(b.restore.instances).map(([profile,r])=>({profile,autoStart:r.desired==='running',publicPort:r.publicPort,httpsPort:remote?.after.find(x=>x.profile===profile)?.httpsPort??null,publish:!!remote?.after.some(x=>x.profile===profile)})),serve:{before:remote?.before??[],after:remote?.after??[]}},
      binding:{direction:'rollback',recovery:true,input,own,restore:b.restore,activationId:b.activationId,migrationId:m?.id??null,custodyId:c?b.custodyId:null,custodyRollbackId:c?.id??null,remote}};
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
      if(profileJournal){approved(profileJournal.approval.id,b.custodyId,'Profile custody');if(facts[input.defaultProfile].patch===profileJournal.approval.targetAfter)expected[input.defaultProfile].patch=profileJournal.approval.targetAfter;}
      else approved((await planProfileState(relocation)).id,b.custodyId,'Profile custody');
      if(!same(facts,expected))throw fail('STALE_PLAN','Staged profile or shared-home package changed after confirmation.');
      approved((await planMigration(storage)).id,b.migrationId,'Native migration');
      if(!same(await dryRun(input,b.activationId,b.residentPreviousStatus,inspectOffline),b.compositions))throw fail('STALE_PLAN','Effective native composition changed after confirmation.');
      await applyHubCutover({home,hubPort:port,escapePort:input.escapePort,activation:{id:b.migrationId,ownership:own,memory:input.memory},profileState:{id:b.custodyId},instancePolicy:input.instances,profiles:Object.fromEntries(input.workProfiles.filter(p=>p!==input.defaultProfile).map(p=>[p,{derivedFrom:input.defaultProfile}])),
        remote:input.hubHttpsPort===null?undefined:{hubHttpsPort:input.hubHttpsPort,enabled:true},native:{entry},onStep:step,beforeMutation:mark,
        async inspectComposition({profile,overlay}){const text=await compose(input,profile,overlay);approved(compositionDigest(text),b.compositions[profile.name][profile.armSchedules?1:0],'Effective native composition');return text;}},adapter);
      await step('serve');await applyServe(b.remote,tailscaleRunner,inspectOffline,mark);
    }else{
      const reverse={...storage,activationId:b.activationId,direction:'merge'};
      if(b.custodyId)approved((await planProfileStateRollback(relocation,b.custodyId)).id,b.custodyRollbackId,'Profile rollback');
      if(b.recovery){
        const {planStorageRollback,applyStorageRollback}=await import('./migrate-storages.mjs'), mode='compensate';
        if(b.migrationId&&migrationJournal?.phase!=='rolled-back')approved((await planStorageRollback(reverse,{mode})).id,b.migrationId,'Native compensation');
        if(!b.migrationId&&migrationJournal||!b.custodyId&&profileJournal)throw fail('STALE_PLAN','A newer migration stage exists. Preview restoration again.');
        await step('serve');await applyServe(b.remote,tailscaleRunner,inspectOffline,mark);
        await step('profile-state');if(b.custodyId)await rollbackProfileState(relocation,b.custodyId,b.custodyRollbackId);
        await step('storage');if(b.migrationId)await applyStorageRollback(reverse,{mode,approval:b.migrationId});
      }else{
        if(migrationJournal?.phase!=='rolled-back')approved((await planMigration(reverse)).id,b.migrationId,'Native rollback');
        await step('profile-state');await rollbackProfileState(relocation,b.custodyId,b.custodyRollbackId);
        await step('storage');await applyMigration(reverse,b.migrationId);
        await step('serve');await applyServe(b.remote,tailscaleRunner,inspectOffline,mark);
      }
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
  return {planDraft,planExact,planRecovery,boot};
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
if(!isMainThread&&workerData){
  try{
    const {home,port,registration,serviceId,approval,operation}=workerData, record=await cutoverJournal(home).read();
    const {readManagement,nativeService}=await import('./managed.mjs');
    const saved=await readManagement(home), adapter=windowsAdapter(), own=await adapter.inspect(process.pid);
    const parent=own?.parentPid?await adapter.inspect(own.parentPid):null;
    const parentArg=parent?.commandLine?.toLowerCase()??'';
    if(!saved||saved.home!==registration.home||saved.config.hubPort!==port||saved.taskName!==registration.taskName||!own?.commandLine?.includes(`--service-id ${serviceId}`)||!own.commandLine.includes('--managed-config')||!own.commandLine.includes(home)||!own.sessionId||!own.ownerId||!sameIdentity(own,record?.worker)||record?.plan.id!==approval||record?.operation.id!==operation||!record.accepted||
      parent?.ownerId!==own.ownerId||parent.sessionId!==own.sessionId||!/[\\/]wscript\.exe$/i.test(parent.executable??'')||!parentArg.includes(home.toLowerCase())||!parentArg.includes('run-hidden.vbs')||!parentArg.includes(serviceId))throw Error('Invalid offline cutover handoff.');
    const task=await nativeService(saved)('status');
    if(task.installed!==true||task.enabled!==true||task.runtime?.running!==false)throw Error('The running cutover worker is not associated with the owned scheduled service.');
    const native=cutoverNative({home,port,registration:saved,adapter});
    await executeCutover({home,apply:native.boot,rollback:native.boot,onError:e=>console.error(redactLog(e.message))});
    parentPort.postMessage(true);
  }catch(e){console.error(redactLog(e.message));parentPort.postMessage(false);}
}
