import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,realpath} from 'node:fs/promises';
import {basename,isAbsolute,join} from 'node:path';
import {writeFileAtomic} from './atomic.mjs';
import {vetPartitionPath} from './migrate-storages.mjs';
import {WORKSPACE_FILE,SCHEDULE_FILE,readStorages} from './storage-domains.mjs';
import {DREAMING_PROFILE,isInstanceProfile} from './state.mjs';
import {planWorkspaceMove,replaceArchiveSlice} from './workspace-move.mjs';
import {keptWebLayout,workspaceAuthority} from './bootstrap-topology.mjs';
import {containsPath,pathKey,workspaceOwner} from './workspace-routing.js';

const names=[WORKSPACE_FILE,SCHEDULE_FILE];
const fail=(code,message=code,status=409)=>Object.assign(Error(message),{code,status});
const guid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest=b=>createHash('sha256').update(b).digest('hex');
const shape=x=>digest(JSON.stringify(x));
const ruleShape=rules=>shape(rules.map(({path,profile})=>({path:pathKey(path),profile})).sort((a,b)=>b.path.length-a.path.length||a.path.localeCompare(b.path)));
const absent=async file=>{try{await lstat(file);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}};
const isAdd=r=>r.kind==='add'&&r.from===null;
const affected=r=>[...new Set([...(isAdd(r)?[r.to]:[r.from,r.to]),...(r.related??[])])];
const applied=r=>r.phase==='committed'||r.phase==='resolved'&&r.resolution==='after';
const instance=(s,key)=>key===DREAMING_PROFILE?s.worker:s.instances[key];
const runtime=(s,keys)=>keys.map(k=>[instance(s,k)?.desired,instance(s,k)?.launch?.generation??null]);
const ended=r=>!!r&&!r.launch&&!r.process&&!r.operation&&r.desired==='stopped';
const preimageHash=b=>b===null?null:digest(b);
const hashPair=(a,b)=>[...names.map(n=>preimageHash(a[n])),...names.map(n=>preimageHash(b[n]))];
const emptyTarget=source=>{
  const {w,s}=readStorages(source);
  const serialize=v=>Buffer.from(JSON.stringify(v)+'\n');
  return {[WORKSPACE_FILE]:serialize({unit:{name:'workspace',version:w.unit.version},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}}),
    [SCHEDULE_FILE]:serialize({unit:{name:'schedule',version:s.unit.version},global:null,tables:{tasks:{}}})};
};
async function bytes(home,file,limit=16*1024*1024){
  await vetPartitionPath(home,file,{file:true,required:true});const st=await lstat(file);
  if(!st.isFile()||st.size>limit)throw fail('WORKSPACE_MOVE_UNVERIFIED');
  return readFile(file);
}
async function save(home,file,content){await vetPartitionPath(home,file,{file:true});await writeFileAtomic(file,content);}

export async function proveWorkspaceMoveChain(paths,{homeId,activationId,before,after,onRules=()=>{}}){
  const root=join(paths.run,'workspace-moves');
  if(await absent(root))return ruleShape(before)===ruleShape(after);
  await vetPartitionPath(paths.home,root,{required:true});
  const rows=[];
  for(const id of await readdir(root))if(guid.test(id)){
    const f=join(root,id,'receipt.json');if(await absent(f))continue;
    const r=JSON.parse(await bytes(paths.home,f,256*1024));
    if(r?.id!==id||r.version!==1||r.homeId!==homeId)throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED');
    if(r.activationId!==activationId)continue;
    if(r.phase==='resolved'&&r.resolution==='before')continue;
    if(!applied(r)||!Number.isSafeInteger(r.finishedRevision)||r.rulesAfter!==ruleShape(r.workspaceRules))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED');
    rows.push(r);
  }
  let current=ruleShape(before), last=-1;
  const admitted=[];
  for(const row of rows.sort((a,b)=>a.finishedRevision-b.finishedRevision)){
    if(row.rulesBefore!==current||row.finishedRevision<=last)return false;
    current=row.rulesAfter;last=row.finishedRevision;admitted.push(row.workspaceRules);
  }
  if(current!==ruleShape(after))return false;
  for(const rules of admitted)onRules(rules);return true;
}

/** One confirmed move, one preserved receipt. Interrupted writes are held
 * for the recovery manual, never replayed automatically. */
export async function openWorkspaceMoves({paths,store,catalog,binding,stop,verifyOffline,start,readSessionCwds,readArchiveCwds, extraParticipants=()=>[],guardWidgets=async()=>{},busy=()=>false,writeNative=save,now=Date.now}){
  const root=join(paths.run,'workspace-moves'), plans=new Map(), receipts=new Map();
  const receiptFile=id=>join(root,id,'receipt.json');
  const writeReceipt=async record=>{await save(paths.home,receiptFile(record.id),JSON.stringify(record)+'\n');receipts.set(record.id,record);};
  if(!await absent(root)){
    await vetPartitionPath(paths.home,root,{required:true});
    for(const name of await readdir(root))if(guid.test(name)){
      const file=receiptFile(name);if(await absent(file))continue;
      const r=JSON.parse(await bytes(paths.home,file,256*1024));
      if(r?.version!==1||r.id!==name||r.homeId!==store.snapshot().homeId||r.related!==undefined&&(!Array.isArray(r.related)||r.related.some(k=>!isInstanceProfile(k)&&k!==DREAMING_PROFILE))||!(isAdd(r)||isInstanceProfile(r.from)&&r.from!==r.to)||!isInstanceProfile(r.to)||!['prepared','committed','resolved'].includes(r.phase)||r.phase==='resolved'&&!['before','after'].includes(r.resolution))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','A workspace move receipt is unreadable.');
      receipts.set(name,r);
    }
  }
  const held=key=>[...receipts.values()].some(r=>r.phase==='prepared'&&affected(r).includes(key));
  const currentParties=(p,s)=>[...new Set([...(isAdd(p)?[p.to,...(p.owner!==p.to?[p.owner]:[])]:[p.from,p.to]),...extraParticipants(s)])];
  const related=r=>r.related?.length?{related:r.related}:{};
  const readyToWrite=async(keys)=>{
    for(const key of keys)if(!ended(instance(store.snapshot(),key))||!await verifyOffline(key))throw fail('WORKSPACE_WRITER_UNVERIFIED','The affected profiles could not be verified stopped.');
  };
  function priorOwnerRoot(key,s){
    if(keptWebLayout(s)&&key===s.profile)return join(paths.home,'storages');
    return verifiedRoot(key,s);
  }
  function verifiedRoot(key,state){
    const p=binding(key);
    if(!isInstanceProfile(key)||key===state.escapeProfile||!state.instances[key]||p?.role!=='interactive'||p.storageRoot!==join(paths.home,'profiles',key,'storages'))throw fail('WORKSPACE_MOVE_UNVERIFIED','Choose two verified work storage roots.');
    return p.storageRoot;
  }
  async function readPair(from,to,state,{recoveryReceipt}={}){
    // An absence is a physical preimage, not the hash of a synthesized file.
    // Only a verified, empty, stopped Hub-created destination can start empty.
    const root=key=>recoveryReceipt&&state.instances[key]&&key!==state.escapeProfile?join(paths.home,'profiles',key,'storages'):verifiedRoot(key,state);
    const roots=[root(from),root(to)];
    if(pathKey(roots[0])===pathKey(roots[1]))throw fail('WORKSPACE_MOVE_UNVERIFIED','The profiles do not have two separate storage roots.');
    for(const [i,r] of roots.entries())try{await vetPartitionPath(paths.home,r,{required:true});}
    catch{throw fail('WORKSPACE_STORAGE_ROOT_UNVERIFIED',`Could not verify the isolated storage directory for ${i?to:from}.`);}
    const missing=(key,name)=>fail('WORKSPACE_STORAGE_MISSING',`Missing ${name} in ${key}’s native storage. Verify that profile’s storage before retrying.`);
    const readNative=async(i,n)=>{
      const file=join(roots[i],n), key=i?to:from;
      if(await absent(file))throw missing(key,n);
      try{return await bytes(paths.home,file);}catch{throw fail('WORKSPACE_STORAGE_FILE_UNVERIFIED',`Could not verify ${n} in ${key}’s native storage.`);}
    };
    const source=Object.fromEntries(await Promise.all(names.map(async n=>[n,await readNative(0,n)])));
    const entries=await readdir(roots[1]);
    const missingTarget=await Promise.all(names.map(n=>absent(join(roots[1],n))));
    const meta=state.profiles?.[to], empty=entries.length===0&&missingTarget.every(Boolean);
    const fresh=!recoveryReceipt&&empty&&meta?.createdByHub===true&&meta.unverified!==true&&ended(instance(state,to));
    const recordedEmpty=!!recoveryReceipt&&recoveryReceipt.before?.length===4&&recoveryReceipt.before[2]===null&&recoveryReceipt.before[3]===null;
    if(recordedEmpty&&missingTarget.every(Boolean)&&!empty)throw fail('WORKSPACE_STORAGE_FILE_UNVERIFIED',`Unexpected entries in ${to}’s originally empty storage directory.`);
    const target=Object.fromEntries(await Promise.all(names.map(async(n,i)=>[n,missingTarget[i]&&(fresh||recordedEmpty)?null:await readNative(1,n)])));
    const defaults=Object.values(target).includes(null)?emptyTarget(source):null;
    const targetForPlanning=defaults?Object.fromEntries(names.map(n=>[n,target[n]??defaults[n]])):target;
    return {roots,rawInputs:[source,target],inputs:[source,targetForPlanning]};
  }
  async function newFolder(path){
    if(typeof path!=='string'||path.length>1024||!isAbsolute(path)||/[\x00-\x1f\x7f]/.test(path))throw fail('WORKSPACE_DIRECTORY_UNVERIFIED','Select an existing absolute folder.',400);
    try{
      const physical=await realpath(path), st=await lstat(path);
      if(!st.isDirectory()||st.isSymbolicLink()||pathKey(physical)!==pathKey(path))throw Error();
      return {path:physical,key:pathKey(physical),birth:String(st.dev)+':'+String(st.ino)};
    }catch{throw fail('WORKSPACE_DIRECTORY_UNVERIFIED','Select an existing folder without a symbolic link or junction.');}
  }
  async function addPreimage(root,{rootMayBeAbsent=false}={}){
    await vetPartitionPath(paths.home,root,{required:!rootMayBeAbsent});
    const file=join(root,WORKSPACE_FILE);
    if(await absent(file))return null;
    return bytes(paths.home,file);
  }
  function workspaceBytes(bytes){
    const w=bytes===null?{unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}}:JSON.parse(bytes);
    const schedule=Buffer.from(JSON.stringify({unit:{name:'schedule',version:2},global:null,tables:{tasks:{}}}));
    return readStorages({[WORKSPACE_FILE]:Buffer.from(JSON.stringify(w)),[SCHEDULE_FILE]:schedule});
  }
  async function planAdd(p,s){
    const storage=verifiedRoot(p.to,s), sourceRoot=priorOwnerRoot(p.owner,s), before=await addPreimage(storage);
    const source=sourceRoot===storage?before:await addPreimage(sourceRoot,{rootMayBeAbsent:keptWebLayout(s)&&p.owner===s.profile});
    const {w,g,ws,pins,archives}=workspaceBytes(before), sourceArchives=workspaceBytes(source).archives;
    if(Object.values(ws).some(r=>pathKey(r.path)===p.folder.key))throw fail('WORKSPACE_ALREADY_ASSIGNED','This folder is already registered; move its workspace instead.');
    if(sourceRoot!==storage){
      const transferred=new Set(), old={defaultProfile:p.defaultProfile,workspaceRules:s.workspaceRules}, next={...old,workspaceRules:p.workspaceRules};
      const sessionCwds=await readArchiveCwds?.([...new Set([...sourceArchives,...archives])])??{};
      for(const [id,cwd] of Object.entries(sessionCwds))if(containsPath(p.folder.key,pathKey(cwd))&&workspaceOwner(old,cwd)===p.owner&&workspaceOwner(next,cwd)===p.to)transferred.add(id);
      if(transferred.size)g.archivedSessionIds=replaceArchiveSlice(sourceArchives,archives,transferred);
      if(pins.some(id=>g.archivedSessionIds?.includes(id)))throw fail('WORKSPACE_MOVE_COLLISION','Resolve conflicting pin and archive markers at the destination first.');
    }
    ws[p.workspaceId]={path:p.folder.path,title:basename(p.folder.path),sessionIds:[],createdAt:p.at,updatedAt:p.at};g.workspaceIds.push(p.workspaceId);
    return {storage,sourceRoot,source,before,next:Buffer.from(JSON.stringify({...w,global:g,tables:{workspaces:ws}},null,2)+'\n')};
  }
  const addHash=b=>b===null?null:digest(b);
  function guard(s,p){
    const id=isAdd(p)?workspaceAuthority(s):s.topology?.phase==='partitioned'?s.topology.activationId:null;
    if(!id||s.homeId!==p.homeId||id!==p.activationId||ruleShape(s.workspaceRules)!==p.rulesBefore)throw fail('STALE_PLAN','Workspace ownership changed. Review the move again.');
  }
  async function planFor(p,s){
    const {roots,rawInputs,inputs:[source,target]}=await readPair(p.from,p.to,s), cwd=await readSessionCwds?.(p.path,source,target)??{};
    const result=planWorkspaceMove({from:p.from,to:p.to,workspacePath:p.path,workspaceRules:s.workspaceRules,defaultProfile:s.defaultWorkProfile,source,target,...cwd});
    return {roots,rawInputs,result,before:hashPair(...rawInputs)};
  }
  async function check(id){
    const r=receipts.get(id), failed=reason=>({id,kind:'workspace-move',from:r?.from,to:r?.to,canResolve:false,reason,manualUrl:'/api/v1/cutover/manual'});
    if(r?.phase!=='prepared')return failed('This move is not held.');
    const s=store.snapshot(), keys=affected(r), stamp=ruleShape(s.workspaceRules);
    try{
      const authority=isAdd(r)?workspaceAuthority(s):s.topology?.phase==='partitioned'?s.topology.activationId:null;
      if(!authority||authority!==r.activationId||keys.some(k=>!ended(instance(s,k))))return failed('The affected profiles must be verified stopped under the original storage authority.');
      for(const k of keys)if(!await verifyOffline(k))return failed('A possible writer has not been ruled out.');
      if(isAdd(r)){
        const root=join(paths.home,'profiles',r.to,'storages'), b=await addPreimage(root), fp=addHash(b);
        const outcome=fp===r.before&&stamp===r.rulesBefore?'before':fp===r.after&&stamp===r.rulesAfter?'after':null;
        if(!outcome||outcome==='after'&&pathKey(JSON.parse(b).tables.workspaces[r.workspaceId].path)!==pathKey(r.path))return failed('The workspace storage and ownership rule do not match either saved side.');
        if(store.snapshot().revision!==s.revision)return failed('The registered state changed during this check.');
        return {id,kind:'workspace-move',to:r.to,canResolve:true,outcome,manualUrl:'/api/v1/cutover/manual'};
      }
      const {inputs,rawInputs}=await readPair(r.from,r.to,s,{recoveryReceipt:r}), current=hashPair(...rawInputs);
      const outcome=shape(current)===shape(r.before)&&stamp===r.rulesBefore?'before':shape(current)===shape(r.after)&&stamp===r.rulesAfter?'after':null;
      if(!outcome)return failed('The two native roots and the workspace rule do not match one complete saved side.');
      const target=outcome==='before'?0:1, docs=inputs.map(readStorages), ws=r.workspaceId;
      const ids=r.taskIds;
      if(typeof ws!=='string'||!Array.isArray(ids)||!Object.hasOwn(docs[target].ws,ws)||Object.hasOwn(docs[1-target].ws,ws)||pathKey(docs[target].ws[ws].path)!==pathKey(r.path)||
        docs.flatMap(d=>Object.values(d.ws)).filter(w=>pathKey(w.path)===pathKey(r.path)).length!==1||
        ids.some(id=>!Object.hasOwn(docs[target].ts,id)||Object.hasOwn(docs[1-target].ts,id)))return failed('The saved workspace or tasks do not have exactly one verified owner.');
      const now=store.snapshot();if(workspaceAuthority(now)!==r.activationId||ruleShape(now.workspaceRules)!==stamp||keys.some(k=>!ended(instance(now,k))))return failed('The registered state changed during this check.');
      return {id,kind:'workspace-move',from:r.from,to:r.to,canResolve:true,outcome,manualUrl:'/api/v1/cutover/manual'};
    }catch{return failed('Could not verify both physical storage roots and their receipt.');}
  }
  async function resolveRepair(id){
      const r=receipts.get(id), verdict=await check(id);
      if(!verdict.canResolve||r!==receipts.get(id))throw fail('REPAIR_NOT_VERIFIED',verdict.reason);
      await writeReceipt({...r,phase:'resolved',resolution:verdict.outcome,finishedRevision:store.snapshot().revision});
      return verdict;
  }
  return {
    held,check,resolve:resolveRepair,
    repairs:()=>[...receipts.values()].filter(r=>r.phase==='prepared').map(r=>({id:r.id,from:r.from,to:r.to,...related(r)})),
    committedRules(s){
      const authority=workspaceAuthority(s);
      const newest=[...receipts.values()].filter(r=>applied(r)&&r.homeId===s.homeId&&r.activationId===authority).sort((a,b)=>b.finishedRevision-a.finishedRevision)[0];
      const stamp=ruleShape(s.workspaceRules);
      // A crash after config commit but before the terminal receipt must
      // not block unaffected profiles. The two writer holds still apply.
      if([...receipts.values()].some(r=>r.phase==='prepared'&&r.activationId===authority&&r.rulesAfter===stamp))return s.workspaceRules;
      if(!newest)return null;
      if(newest.rulesAfter!==stamp)throw fail('WORKSPACE_MOVE_ROUTING_UNVERIFIED','The current workspace routing does not match the last committed move.');
      return s.workspaceRules;
    },
    async previewAdd({profile,path,expectedRevision},actor){
      if(!isInstanceProfile(profile)||typeof actor!=='string'||typeof expectedRevision!=='string')throw fail('BAD_REQUEST','Choose a profile and an existing folder.',400);
      const observed=await catalog(), s=store.snapshot();let profilesToStop=[];
      if(observed.revision!==expectedRevision)throw fail('STALE_REVISION','Workspace ownership changed; review the folder again.');
      try{
        const activationId=workspaceAuthority(s);
        if(!activationId||[...receipts.values()].some(r=>r.phase==='prepared'))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','A verified setup without pending workspace recovery is required.');
        const folder=await newFolder(path), routeConflict=s.workspaceRules.some(r=>pathKey(r.path)===folder.key||r.profile!==profile&&(containsPath(pathKey(r.path),folder.key)||containsPath(folder.key,pathKey(r.path))));
        const owner=observed.items.find(r=>pathKey(r.path)===folder.key||r.profile!==profile&&(containsPath(pathKey(r.path),folder.key)||containsPath(folder.key,pathKey(r.path))));
        if(owner||routeConflict)throw fail('WORKSPACE_ALREADY_ASSIGNED',owner?`This folder overlaps a workspace in ${owner.profile}; use Move for its existing workspace.`:'This folder overlaps an existing workspace assignment; use Move for an existing workspace.');
        const defaultProfile=keptWebLayout(s)?s.profile:s.defaultWorkProfile;
        const priorOwner=workspaceOwner({defaultProfile,workspaceRules:s.workspaceRules},folder.path);
        const rules=[...s.workspaceRules,{path:folder.path,profile}].sort((a,b)=>pathKey(b.path).length-pathKey(a.path).length||pathKey(a.path).localeCompare(pathKey(b.path)));
        const p={kind:'add',from:null,to:profile,owner:priorOwner,defaultProfile,actor,folder,workspaceId:randomUUID(),at:new Date(now()).toISOString(),homeId:s.homeId,activationId,rulesBefore:ruleShape(s.workspaceRules),rulesAfter:ruleShape(rules),workspaceRules:rules,expectedRevision,until:now()+120_000};
        const parties=currentParties(p,s);profilesToStop=parties.filter(k=>!ended(instance(s,k)));
        if(parties.some(busy))throw fail('ACTION_PENDING','Wait for the affected profiles to finish their current actions.');
        await guardWidgets();
        const {storage,sourceRoot,source,before,next}=await planAdd(p,s);
        Object.assign(p,{parties,storage,sourceRoot,sourceHash:addHash(source),before:addHash(before),after:addHash(next),priorRuntime:runtime(s,parties)});
        for(const [id,other] of plans)if(other.until<=now())plans.delete(id);
        if(plans.size>=64)throw fail('ACTION_PENDING','Wait for an earlier workspace review to expire.');
        const planId=randomUUID();plans.set(planId,p);
        return {planId,profile,path:folder.path,profilesToStop,requiresStop:!!profilesToStop.length,canApply:true,blockers:[]};
      }catch(e){return {planId:null,profile,path,profilesToStop,requiresStop:!!profilesToStop.length,canApply:false,blockers:[{code:e.status?e.code:'WORKSPACE_MOVE_UNVERIFIED',reason:e.status?e.message:'The workspace storage could not be verified.'}]};}
    },
    prepareAdd({planId,confirm},actor){
      if(confirm!==true||typeof planId!=='string')throw fail('CONFIRMATION_REQUIRED','Confirm adding this folder.');
      const p=plans.get(planId);
      if(!p||!isAdd(p)||p.actor!==actor||p.until<=now())throw fail('STALE_PLAN','Review the folder again.');
      plans.delete(planId);
      return {to:p.to,participants:p.parties,run:async()=>{
        const s=store.snapshot(), key=p.to, keys=p.parties;guard(s,p);
        if(shape(currentParties(p,s))!==shape(keys)||shape(runtime(s,keys))!==shape(p.priorRuntime)||(await catalog()).revision!==p.expectedRevision||[...receipts.values()].some(r=>r.phase==='prepared'))throw fail('STALE_PLAN','Workspace ownership or instance state changed. Review the folder again.');
        await guardWidgets();
        const resume=keys.filter(k=>instance(s,k)?.desired==='running'), stoppedHere=[];
        let record;
        try{
          for(const k of keys)if(!ended(instance(store.snapshot(),k))){await stop(k);stoppedHere.push(k);}
          const current=store.snapshot();guard(current,p);await readyToWrite(keys);
          if(shape(await newFolder(p.folder.path))!==shape(p.folder))throw fail('STALE_PLAN','The directory changed. Review the folder again.');
          const {storage,sourceRoot,source,before,next}=await planAdd(p,current);
          if(storage!==p.storage||sourceRoot!==p.sourceRoot||addHash(source)!==p.sourceHash||addHash(before)!==p.before||addHash(next)!==p.after||(await catalog()).revision!==p.expectedRevision)throw fail('STALE_PLAN','Native storage or session ownership changed while stopping. Review the folder again.');
          await vetPartitionPath(paths.home,paths.run,{required:true});await mkdir(root,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});await vetPartitionPath(paths.home,root,{required:true});
          const id=randomUUID(), slot=join(root,id);await mkdir(slot,{mode:0o700});
          if(before!==null)await save(paths.home,join(slot,'0-before-'+WORKSPACE_FILE),before);
          await save(paths.home,join(slot,'0-after-'+WORKSPACE_FILE),next);
          await readyToWrite(keys);await guardWidgets();
          if(addHash(await addPreimage(p.storage))!==p.before||addHash(await addPreimage(p.sourceRoot,{rootMayBeAbsent:keptWebLayout(s)&&p.owner===s.profile}))!==p.sourceHash)throw fail('STALE_PLAN','Archive ownership changed before writing. Review the folder again.');
          record={version:1,kind:'add',id,from:null,to:key,related:keys.filter(k=>k!==key),path:p.folder.path,workspaceId:p.workspaceId,homeId:p.homeId,activationId:p.activationId,phase:'prepared',before:p.before,after:p.after,rulesBefore:p.rulesBefore,rulesAfter:p.rulesAfter,workspaceRules:p.workspaceRules,taskIds:[]};
          await writeReceipt(record);
          await writeNative(paths.home,join(p.storage,WORKSPACE_FILE),next);
          if(addHash(await addPreimage(p.storage))!==p.after)throw fail('WORKSPACE_MOVE_UNVERIFIED');
          let revision;await store.mutate(state=>{guard(state,p);if(keys.some(k=>!ended(instance(state,k))))throw fail('WORKSPACE_WRITER_UNVERIFIED');state.workspaceRules=p.workspaceRules;revision=state.revision+1;});
          await writeReceipt({...record,phase:'committed',finishedRevision:revision});
        }catch(e){
          if(record&&receipts.get(record.id)?.phase==='prepared')throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','Workspace registration stopped after writing; use the recovery guide before starting this profile.');
          if(stoppedHere.length)await store.mutate(state=>{for(const k of stoppedHere)if(resume.includes(k)&&ended(instance(state,k)))instance(state,k).desired='running';});
          throw e;
        }
        const result=await Promise.allSettled(resume.map(start));
        if(result.some(r=>r.status==='rejected'))throw fail('WORKSPACE_MOVED_START_FAILED','The folder was added, but an affected profile did not restart. Check its status.');
      }};
    },
    async preview({workspaceId,from,to,expectedRevision},actor){
      if(typeof actor!=='string'||!isInstanceProfile(from)||!isInstanceProfile(to)||from===to||typeof workspaceId!=='string'||typeof expectedRevision!=='string')throw fail('BAD_REQUEST','Choose a workspace and a different profile.',400);
      const observed=await catalog(), s=store.snapshot(), item=observed.items.find(x=>x.workspaceId===workspaceId&&x.profile===from);
      if(observed.revision!==expectedRevision||!item)throw fail('STALE_REVISION','Workspace ownership changed. Review it again.');
      const keys=currentParties({from,to},s), profilesToStop=keys.filter(k=>!ended(instance(s,k)));
      const p={from,to,path:item.path,workspaceId,actor,parties:keys,priorRuntime:runtime(s,keys),homeId:s.homeId,activationId:s.topology?.activationId,rulesBefore:ruleShape(s.workspaceRules),until:now()+120_000};
      let plan;try{
        guard(s,p);
        if([...receipts.values()].some(r=>r.phase==='prepared'))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','Resolve the held workspace move first.');
        if(keys.some(busy))throw fail('ACTION_PENDING','Wait for the affected profiles to finish their current actions.');
        await guardWidgets();plan=await planFor(p,s);
      }catch(e){return {planId:null,from,to,path:item.path,profilesToStop,canApply:false,blockers:[{code:e.status?e.code:'WORKSPACE_MOVE_UNVERIFIED',reason:e.status?String(e.message).replace(/[\x00-\x1f\x7f]/g,' ').slice(0,220):'Could not read or validate the native workspace and schedule files. Verify both profiles’ storage and review again.'}]};}
      for(const [id,value] of plans)if(value.until<=now())plans.delete(id);
      if(plans.size>=64)throw fail('ACTION_PENDING');
      const planId=randomUUID();plans.set(planId,{...p,before:plan.before,roots:plan.roots,after:hashPair(plan.result.source,plan.result.target)});
      return {planId,from,to,path:item.path,profilesToStop,canApply:true,blockers:[]};
    },
    prepare({planId,confirm},actor){
      if(confirm!==true||typeof planId!=='string')throw fail('CONFIRMATION_REQUIRED');
      const p=plans.get(planId);
      if(!p||isAdd(p)||p.actor!==actor||p.until<=now())throw fail('STALE_PLAN','Review the move again.');
      plans.delete(planId);
      return {from:p.from,to:p.to,participants:p.parties,run:async()=>{
        const keys=p.parties, prior=store.snapshot();guard(prior,p);
        if(shape(currentParties(p,prior))!==shape(keys)||shape(runtime(prior,keys))!==shape(p.priorRuntime))throw fail('STALE_PLAN','Instance state changed. Review the move again.');
        await guardWidgets();
        const resumeKeys=keys.filter(k=>instance(prior,k)?.desired==='running');
        if([...receipts.values()].some(r=>r.phase==='prepared'))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','An earlier move still needs recovery.');
        const initial=await planFor(p,store.snapshot());
        if(shape(initial.before)!==shape(p.before)||shape(initial.roots)!==shape(p.roots))throw fail('STALE_PLAN','Workspace or schedules changed. Review the move again.');
        const stoppedHere=[];let record, touchedNative=false;
        try{
        for(const key of keys)if(!ended(instance(store.snapshot(),key))){await stop(key);stoppedHere.push(key);}
        for(const key of keys)if(!await verifyOffline(key))throw fail('WORKSPACE_WRITER_UNVERIFIED','Could not verify both profile writers stopped.');
        const s=store.snapshot();guard(s,p);
        if(keys.some(key=>!ended(instance(s,key))))throw fail('WORKSPACE_WRITER_UNVERIFIED');
        const final=await planFor(p,s);
        if(shape(final.before)!==shape(p.before)||shape(final.roots)!==shape(p.roots)||shape(hashPair(final.result.source,final.result.target))!==shape(p.after))throw fail('STALE_PLAN','Storage changed while stopping the profiles. Review the move again.');
        await vetPartitionPath(paths.home,paths.run,{required:true});await mkdir(root,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
        await vetPartitionPath(paths.home,root,{required:true});
        const id=randomUUID(), slot=join(root,id);await mkdir(slot,{mode:0o700});
        const backups=final.rawInputs, outputs=[final.result.source,final.result.target];
        for(let i=0;i<2;i++)for(const name of names){if(backups[i][name]!==null)await save(paths.home,join(slot,`${i}-before-${name}`),backups[i][name]);await save(paths.home,join(slot,`${i}-after-${name}`),outputs[i][name]);}
        await readyToWrite(keys);await guardWidgets();
        record={version:1,id,homeId:p.homeId,activationId:p.activationId,from:p.from,to:p.to,related:keys.filter(k=>k!==p.from&&k!==p.to),path:p.path,workspaceId:p.workspaceId,taskIds:final.result.taskIds,phase:'prepared',before:p.before,after:hashPair(...outputs),rulesBefore:p.rulesBefore,rulesAfter:ruleShape(final.result.workspaceRules),workspaceRules:final.result.workspaceRules};
        await writeReceipt(record);
        let revision;
          for(let i=0;i<2;i++)for(const name of names){
            const dest=join(final.roots[i],name);
            const before=backups[i][name];
             if(before===null){await vetPartitionPath(paths.home,dest,{file:true});if(!await absent(dest))throw fail('STALE_PLAN','A destination file appeared after review.');}
             else if(digest(await bytes(paths.home,dest))!==digest(before))throw fail('STALE_PLAN');
            touchedNative=true;await writeNative(paths.home,dest,outputs[i][name]);
            if(digest(await bytes(paths.home,dest))!==digest(outputs[i][name]))throw fail('WORKSPACE_MOVE_UNVERIFIED');
          }
          await store.mutate(next=>{
            guard(next,p);if(keys.some(k=>!ended(instance(next,k))))throw fail('WORKSPACE_WRITER_UNVERIFIED');
            next.workspaceRules=final.result.workspaceRules;revision=next.revision+1;
          });
          await writeReceipt({...record,phase:'committed',finishedRevision:revision});
        }catch(e){
          if(!touchedNative){
            if(record&&receipts.get(record.id)?.phase==='prepared')try{await resolveRepair(record.id);}catch{throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','The prepared move is held until the saved preimages verify.');}
            // No native bytes were issued. Restore the prior intent for only
            // those profiles successfully stopped; leave uncertain stops held.
            await store.mutate(s=>{for(const key of stoppedHere)if(ended(instance(s,key)))instance(s,key).desired=instance(prior,key).desired;});
            throw e;
          }
          throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','The move needs repair. Both original storage preimages were preserved and both profiles are held stopped.');
        }
        const results=await Promise.allSettled(resumeKeys.map(start));
        if(results.some(r=>r.status==='rejected'))throw fail('WORKSPACE_MOVED_START_FAILED','The workspace moved. One or both instances need to be started from Hub.');
        return {workspaceId:p.workspaceId,from:p.from,to:p.to};
      }};
    },
  };
}
