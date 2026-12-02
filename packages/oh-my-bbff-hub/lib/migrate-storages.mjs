import {routingForVerifiedWork} from './foreign-routing.mjs';
import {workspaceOwner} from './workspace-routing.js';
import {createHash,randomUUID} from 'node:crypto';
import {mergeEscapeUndo} from './escape-undo-merge.mjs';
import {isAbsolute,relative,resolve,join,dirname,basename,sep} from 'node:path';
import {lstat,mkdir,readFile,readdir,realpath,rename,open} from 'node:fs/promises';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {containsPath,pathKey,ownershipSpec,partitionOwners,usesPrivateWorker,readStorages,mergeStorages,splitStorages,WORKER_PROFILE,WORKSPACE_FILE,SCHEDULE_FILE} from './storage-domains.mjs';
export {mergeStorages,splitStorages};

export const digest=content=>createHash('sha256').update(content).digest('hex');
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const stable=(v)=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
export const fingerprint=v=>digest(JSON.stringify(stable(v)));
const sums=files=>Object.fromEntries(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,content])=>[key,digest(content)]));
const authority=files=>Object.fromEntries(Object.entries(files).filter(([name])=>name===WORKSPACE_FILE||name===SCHEDULE_FILE));
/** The native projection cache is copied, never part of approval identity. */
export const storageApprovalHashes=files=>sums(authority(files));
const same=(a,b)=>fingerprint(a)===fingerprint(b);
export const matchesStorageApproval=(files,approved)=>!!approved&&same(storageApprovalHashes(files),authority(approved));
const stat=async p=>{try{return await lstat(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const fspath=p=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);
export function partitionPaths(home){
  pathKey(home);const base=resolve(home), meta=join(base,'hub','partition');
  return {home:base,meta,legacy:join(base,'storages'),frozen:join(base,'storages.bbff-frozen'),
    journal:join(meta,'activation.json'),arming:join(meta,'arming.json'),profileState:join(meta,'profile-state.json'),lock:join(meta,'transaction'),
    archiveProgress:join(meta,'archive-progress.json'),archives:join(meta,'archive'),escapeBackup:join(base,'storages.bbff-escape-before-rollback')};
}
/** Validate each existing component; never follow symlinks, junctions or aliases. */
export async function vetPartitionPath(home,p,{file=false,required=false}={}){
  if(!isAbsolute(p)||!containsPath(fspath(home),fspath(p)))throw Error('Migration path escapes its assigned home');
  const root=await stat(home);
  if(!root?.isDirectory()||root.isSymbolicLink()||fspath(await realpath(home))!==fspath(home))throw Error('Unsafe home alias');
  const result=resolve(p), parts=relative(home,result).split(sep).filter(Boolean);let cursor=home;
  for(const [index,part] of parts.entries()){
    cursor=join(cursor,part);const info=await stat(cursor);
    if(!info){if(required)throw Error('Required partition path is missing');break;}
    const leaf=file&&index===parts.length-1;
    if(info.isSymbolicLink()||!(leaf?info.isFile()&&info.nlink===1:info.isDirectory())||fspath(await realpath(cursor))!==fspath(cursor))throw Error('Migration path is a link, alias, or unsafe entry');
  }
  return result;
}
export async function loadPartitionRecord(paths,file,{required=false}={}){
  await vetPartitionPath(paths.home,file,{file:true});
  const info=await stat(file);
  if(!info){if(required)throw Error('Required partition record is missing');return null;}
  if(info.size>16*1024*1024)throw Error('Partition record exceeds its bound');
  return JSON.parse(await readFile(file,'utf8'));
}
const encode=value=>JSON.stringify(value,null,2)+'\n';
async function save(paths,file,value){await vetPartitionPath(paths.home,file,{file:true});await writeFileAtomic(file,encode(value));}
export async function requireOffline(inspectOffline,home){
  if(typeof inspectOffline!=='function')throw Error('Explicit offline process inspector is required');
  const observed=await inspectOffline({home});
  if(!Array.isArray(observed)||observed.length!==0)throw Error('Offline proof failed: a writer may still own this home');
}
async function normalize(config){
  const p=partitionPaths(config.home), direction=config.direction??'split';
  if(!['split','restore','merge'].includes(direction)||typeof config.inspectOffline!=='function')throw Error('Invalid migration direction or missing offline inspector');
  await vetPartitionPath(p.home,p.meta);
  for(const dir of [p.legacy,p.frozen,p.escapeBackup])await vetPartitionPath(p.home,dir);
  const ownership=ownershipSpec(config.ownership), names=partitionOwners(ownership);
  if(usesPrivateWorker(ownership.policy)&&pathKey(join(p.home,'dreaming'))!==ownership.dreamingCwd)throw Error('Resident cwd does not match this home’s private workspace');
  const roots=Object.create(null);
  for(const name of names){
    const dir=join(p.home,'profiles',name);
    await vetPartitionPath(p.home,dir,{required:true});roots[name]=await vetPartitionPath(p.home,join(dir,'storages'));
  }
  const memory=config.memory??null;
  if(memory!==null&&(!isAbsolute(memory.tarball)||!hex(memory.sha256)||!hex(memory.patchSha256?.interactive)||!hex(memory.patchSha256?.dreaming)))throw Error('Invalid pinned Memory artifact');
  if(config.profileStateId!==undefined&&!hex(config.profileStateId))throw Error('Invalid approved profile-state fingerprint');
  if(config.beforeMutation!==undefined&&typeof config.beforeMutation!=='function')throw Error('Invalid pre-mutation callback');
  let writing=false;
  const willWrite=async()=>{if(!writing){await config.beforeMutation?.();writing=true;}};
  return {...p,direction,ownership,roots,names,memory:memory&&{tarball:resolve(memory.tarball),sha256:memory.sha256,patchSha256:{interactive:memory.patchSha256.interactive,dreaming:memory.patchSha256.dreaming}},
    profileStateId:config.profileStateId??null,activationId:config.activationId,offline:()=>requireOffline(config.inspectOffline,p.home),renameDirectory:config.renameDirectory??rename,willWrite};
}
const nativeAtomicOrphan=/^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i;
export async function snapshotStorages(paths,root){
  await vetPartitionPath(paths.home,root,{required:true});
  const files=Object.create(null);let count=0,total=0;
  async function walk(dir,prefix=''){
    for(const name of (await readdir(dir)).sort()){
      const rel=prefix+name, path=join(dir,name), state=await lstat(path);
      if(state.isSymbolicLink()||fspath(await realpath(path))!==fspath(path))throw Error('Native storage tree contains a link or alias');
      if(state.isDirectory()){
        if(!['session_projcache','session_projcache/sessions'].includes(rel))throw Error(`Unknown native storage directory: ${rel}`);
        await walk(path,rel+'/');
      }else if(state.isFile()&&state.nlink===1){
        // Neither failed atomic writes nor the pre-per-session projection unit are
        // authoritative. The source directory rename keeps their bytes in escrow.
        if(rel==='session_projcache.json'||nativeAtomicOrphan.test(name))continue;
        if(++count>20000||state.size>32*1024*1024||(total+=state.size)>256*1024*1024)throw Error('Native storage exceeds migration size limit');
        if(rel!==WORKSPACE_FILE&&rel!==SCHEDULE_FILE&&!/^session_projcache\/sessions\/[a-zA-Z0-9][\w-]{0,180}\.json$/.test(rel))throw Error(`Unknown native storage input: ${rel}`);
        files[rel]=await readFile(path);
      }else throw Error('Unsupported native storage entry or external hard link');
    }
  }
  await walk(root);return files;
}
const rootHashes=async(c,dir)=>storageApprovalHashes(await snapshotStorages(c,dir));
async function prove(c,dir,expected){if(!same(await rootHashes(c,dir),authority(expected)))throw Error('Storage tree hash changed');}
async function persist(c,journal){await c.offline();await c.willWrite();await save(c,c.journal,journal);}
export function checkedApproval(value){
  if(value?.version!==2||!hex(value.id))throw Error('Invalid partition approval');
  const {id,...facts}=value;
  if(fingerprint(facts)!==id)throw Error('Partition approval fingerprint mismatch');
  return value;
}
function approve(facts){return {...facts,id:fingerprint(facts)};}
function activatedJournal(journal,id,{allowPrepared=false}={}){
  if(!journal||!hex(id)||journal.approval?.id!==id||!(['activated','rollback-prepared','rolled-back'].includes(journal.phase)||allowPrepared&&journal.phase==='prepared'))throw Error('Committed partition activation or exact prepared split required');
  const approval=checkedApproval(journal.approval);
  if(approval.direction!=='split')throw Error('Not a split activation record');
  return approval;
}
function splitFacts(c,files){
  const result=splitStorages(files,c.ownership), outputs=Object.fromEntries(Object.entries(result.partitions).map(([name,rows])=>[name,storageApprovalHashes(rows)]));
  const {sessionCwds,...policy}=c.ownership;
  const descriptor=approve({version:2,direction:'split',home:c.home,legacy:c.legacy,frozen:c.frozen,
    ownership:policy,sessionEvidence:fingerprint(sessionCwds),memory:c.memory,profileStateId:c.profileStateId,legacyHashes:storageApprovalHashes(files),destinations:{...c.roots},outputs,
    taskOwners:result.taskOwners,residentPreviousStatus:result.residentPreviousStatus});
  return {descriptor,files:result.partitions};
}
function stageRoot(destination,id){return join(dirname(destination),`.storages.bbff-stage-${id}`);}
/** No recursive deletion, copy-over, or cross-volume fallback. All destinations are absent. */
async function move(c,source,destination,{file=false}={}){
  await vetPartitionPath(c.home,source,{required:true,file});await vetPartitionPath(c.home,destination,{file});
  if(await stat(destination))throw Error('Migration rename target already exists');
  const from=await lstat(source),parent=await lstat(dirname(destination));
  if(!parent.isDirectory()||from.dev!==parent.dev)throw Error('Migration requires a same-volume directory rename');
  await c.offline();await c.willWrite();await c.renameDirectory(source,destination);
}
async function stage(c,path,files,{recoverInterrupted=false}={}){
  await vetPartitionPath(c.home,path);
  if(await stat(path)){
    const current=await rootHashes(c,path);
    if(same(current,storageApprovalHashes(files)))return;
    if(!recoverInterrupted)throw Error('Storage tree hash changed');
    // This is only the exact rollback scratch rooted in a verified prepared journal.
    // Retain incomplete bytes as evidence. Never copy-over or delete an old stage.
    await move(c,path,`${path}.interrupted-${randomUUID()}`);
  }
  await mkdir(path,{mode:0o700});
  for(const [name,content] of Object.entries(files)){
    const file=join(path,...name.split('/'));await mkdir(dirname(file),{recursive:true});
    const fd=await open(file,'wx',0o600);
    try{await fd.writeFile(content);await fd.sync();}finally{await fd.close();}
  }
  if(!same(sums(await snapshotStorages(c,path)),sums(files)))throw Error('Fresh staging copy did not match the apply-time bytes');
}
async function splitInput(c,journal){
  const legacy=await stat(c.legacy), frozen=await stat(c.frozen);
  const inline=!usesPrivateWorker(c.ownership.policy);
  if(!journal&&(!legacy||frozen)||journal?.phase==='prepared'&&(inline?!legacy&&!frozen:!legacy===!frozen)||journal&& !['prepared','activated'].includes(journal.phase))throw Error('Ambiguous or already superseded native storage freeze');
  if(journal?.phase==='activated'&&!frozen)throw Error('Committed partition has no frozen native source');
  return snapshotStorages(c,frozen?c.frozen:c.legacy);
}
function proveDerivedStockWorkspace(c,workspace,authoritative){
  // Stock initializes its empty registry from the shared Session headers. Those
  // rows have fresh WorkspaceIds and generated titles, not authoritative membership.
  const {ws,g,pins,archives}=readStorages({[WORKSPACE_FILE]:workspace,
    [SCHEDULE_FILE]:Buffer.from('{"unit":{"name":"schedule","version":2},"global":null,"tables":{"tasks":{}}}')});
  const reject=()=>{throw Error('Stock escape has user workspace state; explicit non-overwriting rollback reconciliation is required');};
  if(g.defaultWorkspaceId!==undefined||pins.length||archives.length)reject();
  const accounted=new Set(authoritative.flatMap(files=>Object.values(readStorages(files).ws).flatMap(row=>row.sessionIds)));
  const seen=new Set(), paths=new Set();
  for(const row of Object.values(ws)){
    const p=pathKey(row.path);
    if(Object.keys(row).length!==5||row.title!==basename(row.path)||!Number.isFinite(Date.parse(row.createdAt))||row.updatedAt!==row.createdAt||!row.sessionIds.length||paths.has(p))reject();
    paths.add(p);
    for(const id of row.sessionIds){if(seen.has(id)||!accounted.has(id)||c.ownership.sessionCwds[id]!==p)reject();seen.add(id);}
  }
}
async function escapeSnapshot(c,authoritative){
  if(!await stat(c.legacy))return null;
  const files=await snapshotStorages(c,c.legacy), sc=files[SCHEDULE_FILE]===undefined?null:JSON.parse(files[SCHEDULE_FILE]);
  if(sc&&(sc.unit?.name!=='schedule'||![1,2].includes(sc.unit.version)||!sc?.tables?.tasks||Object.keys(sc.tables.tasks).length))throw Error('Stock escape has task state; explicit non-overwriting rollback reconciliation is required');
  if(files[WORKSPACE_FILE])proveDerivedStockWorkspace(c,files[WORKSPACE_FILE],authoritative);
  return storageApprovalHashes(files);
}
async function commissioned(c,activation){
  const doc=await loadPartitionRecord(c,join(c.home,'memory','.dreaming','worker-commissioning.json'));
  if(!doc||doc.id!==activation.id)return false;
  if(doc.version!==1||doc.phase!=='armed'||doc.taskId!==activation.ownership.residentTaskId)throw Error('Resident commissioning recovery is required before rollback');
  return true;
}
async function rollbackFacts(c,journal){
  const restoring=c.direction==='restore', activation=activatedJournal(journal,c.activationId,{allowPrepared:restoring});
  const existing=journal.phase==='rollback-prepared'?checkedApproval(journal.rollback):null;
  const preimage=existing?.preimage??(journal.phase==='prepared'&&!await stat(c.frozen)?'already-live':'frozen');
  const {sessionCwds,residentSessionId,previousResidentSessionIds,...policy}=c.ownership;
  const {residentSessionId:prior,previousResidentSessionIds:retired,...saved}=activation.ownership;
  const {workspaceRules:currentRules,...rest}=policy, {workspaceRules:sealedRules,...restSaved}=saved;
  const routedRules=[sealedRules];
  if(!same(c.roots,activation.destinations)||!same(rest,restSaved)||residentSessionId!==prior&&(restoring||!previousResidentSessionIds.includes(prior)))throw Error('Rollback ownership differs from approved partition');
  if(!restoring){
    const state=await loadPartitionRecord(c,join(c.home,'hub','state.json'));
    if(state?.topology?.kept===true)throw Error('Undo expired when the owner kept this setup');
    const {proveWorkspaceMoveChain}=await import('./workspace-move-controller.mjs');
    if(!await proveWorkspaceMoveChain({home:c.home,run:join(c.home,'hub','run')},{homeId:state?.homeId,activationId:activation.id,before:sealedRules,after:currentRules,onRules:rules=>routedRules.push(rules)}))throw Error('Workspace ownership differs from the approved reassignment receipts');
  }else if(!same(currentRules,sealedRules))throw Error('Compensation cannot include workspace reassignments');
  if(preimage==='already-live'&&(!restoring||await stat(c.frozen)))throw Error('Prepared split has conflicting original roots');
  const original=await snapshotStorages(c,preimage==='already-live'?c.legacy:c.frozen);
  if(!same(storageApprovalHashes(original),authority(activation.legacyHashes)))throw Error('Original native store does not match approval');
  const partitions=Object.create(null), inputs=Object.create(null);
  for(const [name,root] of Object.entries(c.roots)){
    const scratch=stageRoot(root,activation.id);
    if(journal.stages?.[name]!==scratch)throw Error('Unverified staged partition path');
    await vetPartitionPath(c.home,scratch);
    if(preimage==='already-live'&&!await stat(root)){inputs[name]=null;continue;}
    if(await stat(scratch))throw Error('Ambiguous migration stage and destination');
    partitions[name]=await snapshotStorages(c,root);inputs[name]=storageApprovalHashes(partitions[name]);
  }
  const armed=await commissioned(c,activation);
  const virgin=!armed&&Object.entries(inputs).every(([name,hashes])=>hashes===null||same(hashes,authority(activation.outputs[name])));
  if(restoring&&!virgin)throw Error('Partition data changed; preview reverse merge rather than restoring stale bytes');
  const widgetPolicies=new Map();
  if(!restoring&&c.ownership.workProfiles.length>1)for(const name of c.ownership.workProfiles){
    const file=join(c.home,'profiles',name,'oh-my-bbff-widgets','foreign-session-policy.json');
    const savedPolicy=await loadPartitionRecord(c,file);
    if(savedPolicy&&routedRules.some(workspaceRules=>same(savedPolicy,routingForVerifiedWork({name,role:'interactive'},{...c.ownership,workspaceRules}))))widgetPolicies.set(name,savedPolicy);
  }
  const generatedArchive=(profile,id,owner)=>{
    const p=widgetPolicies.get(profile), cwd=c.ownership.sessionCwds[id];
    // Widgets receipts are compared against approved routing, not arbitrary
    // owner config. Native headers, current ownership and prior policy must
    // all agree the archive marker is foreign. Owner pins/archives still win.
    return !!(p&&cwd&&owner!==profile&&workspaceOwner(p,cwd)===owner);
  };
  let files=restoring?original:mergeStorages(partitions,c.ownership,{original,restoreUnarmed:!armed,generatedArchive});
  let escapeHashes=null;
  if(preimage!=='already-live'){
    if(existing){
      escapeHashes=existing.escapeHashes;
      if(escapeHashes===null){
        if(await stat(c.legacy)||await stat(c.escapeBackup))throw Error('Unexpected stock root during interrupted rollback');
      }else await prove(c,await stat(c.escapeBackup)?c.escapeBackup:c.legacy,escapeHashes);
    }else if(restoring)escapeHashes=await escapeSnapshot(c,[original,...Object.values(partitions)]);
    else if(await stat(c.legacy))escapeHashes=storageApprovalHashes(await snapshotStorages(c,c.legacy));
    if(!restoring&&escapeHashes!==null){
      const escape=await snapshotStorages(c,await stat(c.escapeBackup)?c.escapeBackup:c.legacy);
      files=mergeEscapeUndo({work:files,escape,original,ownership:c.ownership});
    }
  }
  return {descriptor:approve({version:2,direction:c.direction,activationId:activation.id,home:c.home,preimage,inputs,escapeHashes,legacy:c.legacy,output:storageApprovalHashes(files)}),files};
}
async function resumedRollback(c,journal,expectedId){
  if(journal?.phase!=='rollback-prepared')return null;
  const prior=checkedApproval(journal.rollback);
  activatedJournal(journal,c.activationId,{allowPrepared:c.direction==='restore'});
  if(prior.activationId!==c.activationId||prior.home!==c.home||prior.legacy!==c.legacy||prior.direction!==c.direction||expectedId!==undefined&&prior.id!==expectedId||journal.rollbackStage!==stageRoot(c.legacy,prior.id))throw Error('Interrupted rollback requires its exact prior approval');
  const escrow=await stat(c.escapeBackup);
  if(await stat(c.legacy)&&!await stat(journal.rollbackStage)&&(prior.escapeHashes===null?!escrow:!!escrow)){
    if(escrow)await prove(c,c.escapeBackup,prior.escapeHashes);
    await prove(c,c.legacy,prior.output);
    return prior;
  }
  return null;
}
export async function readUndoMerge(config){
  const c=await normalize({...config,direction:'merge'});await c.offline();
  if(await partitionArchivePending(c))throw Error('Storage archive is pending');
  return rollbackFacts(c,await loadPartitionRecord(c,c.journal,{required:true}));
}

/** Read-only fingerprint. Launchers must keep the complete home quiesced across apply. */
export async function planMigration(config){
  const c=await normalize(config);await c.offline();
  if(await partitionArchivePending(c))throw Error('Storage archive is pending');
  const journal=await loadPartitionRecord(c,c.journal);
  if(c.direction==='split')return splitFacts(c,await splitInput(c,journal)).descriptor;
  return await resumedRollback(c,journal)??(await rollbackFacts(c,journal)).descriptor;
}
/** Write the normal migration fence without mutating either native root. */
export async function prepareMigration(config,id){
  const c=await normalize(config);
  if(c.direction!=='split'||usesPrivateWorker(c.ownership.policy))throw Error('Early partition fence is only used for a single-owner switch');
  await mkdir(c.meta,{recursive:true,mode:0o700});await vetPartitionPath(c.home,c.meta,{required:true});
  return withFileLock(c.lock,async()=>{
    await c.offline();
    const prior=await loadPartitionRecord(c,c.journal), {descriptor}=splitFacts(c,await splitInput(c,prior));
    if(descriptor.id!==id)throw Error('Migration approval fingerprint changed');
    if(prior){if(prior.phase!=='prepared'||!same(prior.approval,descriptor))throw Error('A different partition operation is already present');return;}
    const key=c.ownership.defaultProfile, stages={[key]:stageRoot(c.roots[key],id)};
    if(await stat(c.frozen)||await stat(c.roots[key])||await stat(stages[key]))throw Error('Unjournaled inline partition path exists');
    const fence={phase:'prepared',approval:descriptor,stages};
    await persist(c,fence);
    const check=await loadPartitionRecord(c,c.journal,{required:true});
    if(!same(check,fence))throw Error('Prepared partition fence could not be read back');
  });
}

/** B uses the same partition journal, but preserves the native directory ID
 * by promoting the exact legacy directory rather than a staged filtered copy. */
async function applySingleOwner(c,descriptor,files,journal){
  const key=c.ownership.defaultProfile, target=c.roots[key], id=descriptor.id;
  const stages={[key]:stageRoot(target,id)}, original=files[key];
  if(!journal){
    if(await stat(target)||await stat(c.frozen)||await stat(stages[key]))throw Error('Unjournaled inline partition path exists');
    journal={phase:'prepared',approval:descriptor,stages};await persist(c,journal);
  }else if(!same(journal.approval,descriptor)||!same(journal.stages,stages))throw Error('Incompatible single-owner partition journal');
  if(journal.phase==='activated'){await prove(c,target,descriptor.legacyHashes);return {...journal,...descriptor,alreadyApplied:true};}
  // The frozen file bytes are the preimage, not a second writable store.
  if(!await stat(c.frozen))await stage(c,c.frozen,original);
  await prove(c,c.frozen,descriptor.legacyHashes);
  if(!await stat(target)){
    await prove(c,c.legacy,descriptor.legacyHashes);await move(c,c.legacy,target);
  }
  if(await stat(c.legacy))throw Error('Two candidate single-owner domains exist during cutover');
  await prove(c,target,descriptor.legacyHashes);
  journal={...journal,phase:'activated'};await persist(c,journal);
  return {...journal,...descriptor,alreadyApplied:false};
}

async function applySplit(c,id,journal){
  const {descriptor,files}=splitFacts(c,await splitInput(c,journal));
  if(descriptor.id!==id)throw Error('Migration approval fingerprint changed');
  if(!usesPrivateWorker(c.ownership.policy))return applySingleOwner(c,descriptor,files,journal);
  const stages=Object.fromEntries(c.names.map(name=>[name,stageRoot(c.roots[name],id)]));
  if(journal){
    if(!same(checkedApproval(journal.approval),descriptor)||!same(journal.stages,stages))throw Error('Incompatible migration journal; explicit recovery is required');
    if(journal.phase==='activated'){
      for(const name of c.names)await prove(c,c.roots[name],descriptor.outputs[name]);
      return {...journal,...descriptor,alreadyApplied:true};
    }
  }else{
    for(const name of c.names)if(await stat(c.roots[name])||await stat(stages[name]))throw Error('Migration target or unjournaled stage already exists');
    journal={phase:'prepared',approval:descriptor,stages};await persist(c,journal);
  }
  for(const name of c.names){
    const out=c.roots[name],scratch=stages[name], exists=await stat(out);
    if(exists&&await stat(scratch))throw Error('Ambiguous migration stage and destination');
    if(!exists){await stage(c,scratch,files[name]);await move(c,scratch,out);}
    await prove(c,out,descriptor.outputs[name]);
  }
  await c.offline();
  // Last directory mutation. A crash here leaves a prepared journal, not a boot permission.
  if(await stat(c.frozen)){
    if(await stat(c.legacy))throw Error('Native default root reappeared during an interrupted freeze');
    await prove(c,c.frozen,descriptor.legacyHashes);
  }else{
    await prove(c,c.legacy,descriptor.legacyHashes);await move(c,c.legacy,c.frozen);
    await prove(c,c.frozen,descriptor.legacyHashes);
  }
  await c.offline();if(await stat(c.legacy))throw Error('Native default root unexpectedly reappeared');
  journal={...journal,phase:'activated'};await persist(c,journal);
  return {...journal,...descriptor,alreadyApplied:false};
}
async function applyRollback(c,id,journal){
  const activation=activatedJournal(journal,c.activationId,{allowPrepared:c.direction==='restore'});
  if(journal.phase==='rolled-back'){
    const previous=checkedApproval(journal.rollback);if(previous.id!==id||previous.direction!==c.direction)throw Error('Rollback is already finalized');
    await prove(c,c.legacy,previous.output);return {...journal,...previous,alreadyApplied:true};
  }
  const scratch=stageRoot(c.legacy,id);
  const resumed=await resumedRollback(c,journal,id);
  if(resumed){
    journal={...journal,phase:'rolled-back'};await persist(c,journal);
    return {...journal,...resumed,alreadyApplied:false};
  }
  const {descriptor,files}=await rollbackFacts(c,journal);
  if(descriptor.id!==id)throw Error('Rollback approval fingerprint changed');
  if(journal.phase!=='rollback-prepared'){
    if(await stat(scratch)||await stat(c.escapeBackup))throw Error('Unjournaled rollback path already exists');
    journal={...journal,phase:'rollback-prepared',rollback:descriptor,rollbackStage:scratch};await persist(c,journal);
  }
  if(descriptor.preimage==='already-live'){
    await prove(c,c.legacy,descriptor.output);
    journal={...journal,phase:'rolled-back'};await persist(c,journal);
    return {...journal,...descriptor,alreadyApplied:false};
  }
  await stage(c,scratch,files,{recoverInterrupted:true});
  if(descriptor.escapeHashes!==null){
    if(await stat(c.escapeBackup))await prove(c,c.escapeBackup,descriptor.escapeHashes);
    else{await prove(c,c.legacy,descriptor.escapeHashes);await move(c,c.legacy,c.escapeBackup);}
  }
  if(await stat(c.legacy))throw Error('A process recreated the native default root during rollback');
  await prove(c,c.frozen,activation.legacyHashes);await move(c,scratch,c.legacy);await prove(c,c.legacy,descriptor.output);
  journal={...journal,phase:'rolled-back'};await persist(c,journal);
  return {...journal,...descriptor,alreadyApplied:false};
}
const rollbackConfig=(config,mode)=>{
  if(!['merge','compensate'].includes(mode))throw Error('Explicit storage rollback mode required');
  return {...config,direction:mode==='compensate'?'restore':'merge'};
};
/** Offline read-only preview. No lock, staging, or mutation callback invocation. */
export function planStorageRollback(config,{mode}={}){return planMigration(rollbackConfig(config,mode));}
/** Compensate a virgin split (prepared or activated) or merge committed current state. */
export function applyStorageRollback(config,{mode,approval}={}){return applyMigration(rollbackConfig(config,mode),approval);}
async function readArchiveProgress(paths){
  const row=await loadPartitionRecord(paths,paths.archiveProgress);
  if(!row)return null;
  const {phase,id,...facts}=row;
  if(!['archiving','archived'].includes(phase)||facts.version!==1||facts.home!==paths.home||!hex(facts.activationId)||!/^[-a-f0-9]{36}$/.test(facts.archiveId)||facts.archiveRoot!==join(paths.archives,facts.archiveId)||!Array.isArray(facts.entries)||facts.entries.length>140||id!==fingerprint(facts))throw Error('Invalid storage archive progress');
  return row;
}
export async function partitionArchivePending(paths){return (await readArchiveProgress(paths))?.phase==='archiving';}
function archiveCandidates(paths,journal,activation){
  const approved=activatedJournal(journal,activation), rollback=checkedApproval(journal.rollback);
  if(journal.phase!=='rolled-back'||approved.home!==paths.home||approved.legacy!==paths.legacy||approved.frozen!==paths.frozen||rollback.activationId!==activation||rollback.legacy!==paths.legacy||!['restore','merge'].includes(rollback.direction))throw Error('Only an exact finalized rollback can be archived');
  const pathsByKey=new Map();
  const names=partitionOwners(approved.ownership);
  if(names.length>65||new Set(names).size!==names.length)throw Error('Invalid archive partition names');
  for(const name of names){
    if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)||['web','bbff-hub'].includes(name))throw Error('Unsafe archive partition name');
    const root=join(paths.home,'profiles',name,'storages'), stage=stageRoot(root,activation);
    if(root!==approved.destinations?.[name]||stage!==journal.stages?.[name])throw Error('Archive partition does not match rollback custody');
    pathsByKey.set('partition-'+name,root);pathsByKey.set('stage-'+name,stage);
  }
  if(journal.rollbackStage!==stageRoot(paths.legacy,rollback.id))throw Error('Unverified rollback scratch');
  pathsByKey.set('rollback-stage',journal.rollbackStage);pathsByKey.set('frozen',paths.frozen);pathsByKey.set('escape',paths.escapeBackup);
  pathsByKey.set('profile-state.json',paths.profileState);pathsByKey.set('arming.json',paths.arming);
  pathsByKey.set('worker-commissioning.json',join(paths.home,'memory','.dreaming','worker-commissioning.json'));
  pathsByKey.set('activation.json',paths.journal); // Last; the pending receipt fences the rename boundary.
  return {pathsByKey,approved,rollback};
}
async function archiveIdentity(paths,path,file){
  await vetPartitionPath(paths.home,path,{file,required:true});
  const identity=await lstat(path,{bigint:true});
  if(file&&identity.size>16777216n)throw Error('Archive journal exceeds its bound');
  return {device:String(identity.dev),inode:String(identity.ino),...(file?{sha256:digest(await readFile(path))}:{})};
}
/** Read-only admission for an ordinary re-plan after completed Undo. The
 * active legacy root can receive new native writes after restoration. */
export async function inspectTerminalUndoStorage({home,activationId,migrationId,custodyId}){
  const p=partitionPaths(home), progress=await readArchiveProgress(p);
  if(progress?.phase==='archiving')throw Error('Terminal Undo custody archive is incomplete');
  const live=await loadPartitionRecord(p,p.journal);let saved=live, profileState=p.profileState, frozen=p.frozen;
  if(!live){
    if(progress?.phase!=='archived'||progress.activationId!==activationId)throw Error('Terminal Undo receipt is missing');
    const archive=progress.archiveRoot;
    if(!same(progress,await loadPartitionRecord(p,join(archive,'receipt.json'),{required:true})))throw Error('Terminal Undo archive receipt changed');
    for(const {key,...identity} of progress.entries){
      if(!/^[a-z0-9][a-z0-9.-]*$/.test(key)||!same(await archiveIdentity(p,join(archive,key),key.endsWith('.json')),identity))throw Error('Terminal Undo archive custody changed');
    }
    saved=await loadPartitionRecord(p,join(archive,'activation.json'),{required:true});profileState=join(archive,'profile-state.json');frozen=join(archive,'frozen');
  }
  const {approved,rollback}=archiveCandidates(p,saved,activationId);
  if(rollback.direction!=='merge'||rollback.id!==migrationId||approved.profileStateId!==custodyId)throw Error('Terminal Undo approval does not match Hub custody');
  await vetPartitionPath(p.home,p.legacy,{required:true});
  if(!matchesStorageApproval(await snapshotStorages(p,frozen),approved.legacyHashes))throw Error('The frozen legacy preimage changed after Undo');
  return {profileState,frozen,journal:saved,archiveRoot:live?null:progress.archiveRoot,archived:!live};
}
/** Terminal Undo custody only. The configured legacy storage root is never moved or copied. */
export async function archiveRolledBackPartition({home,activationId,inspectOffline,beforeMutation,renamePath=rename}){
  const p=partitionPaths(home), offline=()=>requireOffline(inspectOffline,p.home);
  await offline();await vetPartitionPath(p.home,p.meta,{required:true});
  return withFileLock(p.lock,async()=>{
    await offline();await vetPartitionPath(p.home,p.legacy,{required:true});
    let progress=await readArchiveProgress(p), writing=false;
    const c={...p,offline,renameDirectory:renamePath,willWrite:async()=>{if(!writing){await beforeMutation?.();writing=true;}}};
    const live=await loadPartitionRecord(p,p.journal);
    if(progress?.phase==='archived'&&!live){
      if(progress.activationId!==activationId)throw Error('Wrong terminal storage archive');
      const archived=await loadPartitionRecord(p,join(progress.archiveRoot,'receipt.json'),{required:true});
      if(!same(archived,progress))throw Error('Terminal storage archive receipt changed');
      return {...progress,archived:progress.entries};
    }
    const journal=live??(progress?.phase==='archiving'?await loadPartitionRecord(p,join(progress.archiveRoot,'activation.json'),{required:true}):null);
    const {pathsByKey,approved,rollback}=archiveCandidates(p,journal,activationId);
    if(progress?.phase!=='archiving'){
      const custody=await loadPartitionRecord(p,p.profileState);
      if(custody?custody.version!==1||custody.phase!=='rolled-back'||custody.approval?.id!==approved.profileStateId:approved.profileStateId&&rollback.direction!=='restore')throw Error('Profile custody is not finalized');
      const commissioning=await loadPartitionRecord(p,pathsByKey.get('worker-commissioning.json'));
      if(commissioning&&(commissioning.version!==1||commissioning.id!==activationId||commissioning.phase!=='armed'||commissioning.taskId!==approved.ownership.residentTaskId||commissioning.residentSessionId!==approved.ownership.residentSessionId))throw Error('Worker commissioning custody is not finalized');
      const entries=[];
      for(const [key,path] of pathsByKey)if(await stat(path)){
        const file=key.endsWith('.json');entries.push({key,...await archiveIdentity(p,path,file)});
      }
      const archiveId=randomUUID(), archiveRoot=join(p.archives,archiveId), facts={version:1,home:p.home,activationId,archiveId,archiveRoot,entries};
      await vetPartitionPath(p.home,archiveRoot);
      if(await stat(archiveRoot))throw Error('Existing storage archive destination');
      progress={...facts,phase:'archiving',id:fingerprint(facts)};
      await c.willWrite();await save(p,p.archiveProgress,progress);
    }
    if(progress.activationId!==activationId||new Set(progress.entries.map(e=>e.key)).size!==progress.entries.length||progress.entries.at(-1)?.key!=='activation.json')throw Error('Archive attempt does not match the finalized rollback');
    await vetPartitionPath(p.home,progress.archiveRoot);await mkdir(progress.archiveRoot,{recursive:true,mode:0o700});
    for(const key of pathsByKey.keys())if(!progress.entries.some(e=>e.key===key)&&await stat(pathsByKey.get(key)))throw Error('Unapproved storage path appeared during archival');
    for(const {key,...identity} of progress.entries){
      if(!pathsByKey.has(key))throw Error('Unexpected storage archive entry');
      const from=pathsByKey.get(key), to=join(progress.archiveRoot,key), file=key.endsWith('.json');
      const [source,target]=await Promise.all([stat(from),stat(to)]);
      if(Boolean(source)===Boolean(target)||!same(await archiveIdentity(p,source?from:to,file),identity))throw Error('Archive source or parked evidence changed');
      if(source)await move(c,from,to,{file});
      if(!same(await archiveIdentity(p,to,file),identity))throw Error('Storage archive read-back failed');
    }
    await offline();const done={...progress,phase:'archived'}, receiptPath=join(done.archiveRoot,'receipt.json');
    const priorReceipt=await loadPartitionRecord(p,receiptPath);
    if(priorReceipt&&!same(priorReceipt,done))throw Error('Storage archive receipt collision');
    await c.willWrite();if(!priorReceipt)await save(p,receiptPath,done);
    await save(p,p.archiveProgress,done);
    return {...done,archived:done.entries};
  });
}
export async function applyMigration(config,approval){
  if(!hex(approval))throw Error('Exact migration approval fingerprint is required');
  const c=await normalize(config);await c.offline();await mkdir(c.meta,{recursive:true,mode:0o700});await vetPartitionPath(c.home,c.meta,{required:true});
  return withFileLock(c.lock,async()=>{
    await c.offline();if(await partitionArchivePending(c))throw Error('Storage archive is pending');
    const journal=await loadPartitionRecord(c,c.journal);
    return c.direction==='split'?applySplit(c,approval,journal):applyRollback(c,approval,journal);
  });
}
