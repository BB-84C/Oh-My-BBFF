import {isV2,validateState} from './state.mjs';
import {hubPaths} from './hub-paths.js';
import {createHash,randomBytes} from 'node:crypto';
import {knownDreamingManageError,normalizeDreamingManage,projectDreamingManage,writesDreaming} from './dreaming-manage.mjs';
import {createReadStream} from 'node:fs';
import {lstat,readFile,realpath,mkdir,writeFile,unlink} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {sameIdentity} from './platform.mjs';
import {samePath} from './path-identity.mjs';
import {parseDocument} from 'yaml';
import {WORKER_PROFILE,SCHEDULE_FILE,readStorages,usesPrivateWorker,partitionOwners} from './storage-domains.mjs';
import {routingOverlay,assertForeignRouting} from './foreign-routing.mjs';
import {assertArchiveOverlay} from './dreaming-archive-policy.mjs';
import {checkedApproval,digest,fingerprint,loadPartitionRecord,matchesStorageApproval,partitionArchivePending,partitionPaths,requireOffline,snapshotStorages,vetPartitionPath} from './migrate-storages.mjs';

export const WORKER=WORKER_PROFILE;
export const CONTROL_PATH='/oh-my-bbff-memory/dreaming/control';
export const CONTROL_ENV='BBFF_DREAMING_CONTROL_TOKEN';
const STORAGE="ctx.get('profileContext').dir + '/storages'";
const hex=/^[a-f0-9]{64}$/;
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&(process.platform==='darwin'?samePath(resolve(a),resolve(b),'darwin'):process.platform==='win32'?resolve(a).toLowerCase()===resolve(b).toLowerCase():resolve(a)===resolve(b));
const disabledRows=['session-controller','job-controller','terminal-controller','workspace-files','settings-controller','workspace-controller','api-remotes','mcp-manager','cordis-host-runner','cordis-inspect-providers','web-runtime','connection','client-hmr','modules','file-upload','cordis-client-runner','ui-settings-account','ui-account-notifications','ui-theme','ui-shortcuts','ui-layout','ui-renderer','ui-session','ui-sidebar','ui-sidebar-right','ui-sidebar-documentpreview','ui-sidebar-browser','ui-sidebar-terminal','ui-sidebar-files','ui-settings','ui-settings-general','ui-settings-models','ui-plugin-manager','ui-settings-plugin-inventory','ui-conversation','ui-approval','ui-chat','ui-brand-official','ui-attachment','ui-file-drag','ui-tool','ui-cordis','ui-deliverables','ui-workspace','ui-workflow-run','ui-input-trigger','ui-commands','ui-skill','ui-agent-team','ui-subagent','ui-reference','ui-secret-mask','ui-jobs','ui-schedule','ui-goal','ui-message-feedback','ui-model-selection','ui-permission','ui-agent-preset'];
const error=(code,message=code)=>Object.assign(Error(message),{code});
async function optionalFile(path){try{await lstat(path);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function artifactDigest(file){const h=createHash('sha256');for await(const bytes of createReadStream(file))h.update(bytes);return h.digest('hex');}
async function regular(p,{allowHardlink=false,limit=1024*1024}={}){const st=await lstat(p);if(!st.isFile()||st.isSymbolicLink()||!allowHardlink&&st.nlink!==1||st.size>limit)throw Error('Invalid pinned file');return readFile(p);}

async function activation(home,activationId){
  const paths=partitionPaths(home), journal=await loadPartitionRecord(paths,paths.journal,{required:true});
  if(journal.phase!=='activated'||journal.approval?.id!==activationId||!hex.test(activationId??''))throw error('PARTITION_RECOVERY_REQUIRED','Named partition activation is not committed');
  const approved=checkedApproval(journal.approval);
  if(approved.direction!=='split'||!same(approved.home,paths.home)||!same(approved.frozen,paths.frozen)||!same(approved.legacy,paths.legacy))throw error('PARTITION_RECOVERY_REQUIRED','Partition paths disagree with activation');
  return {paths,approved,digest:fingerprint(journal)};
}
export async function partitionFence({home}){
  const paths=partitionPaths(home);
  try{
    if(await partitionArchivePending(paths))return {phase:'pending'};
    await vetPartitionPath(paths.home,paths.frozen);
    const journal=await loadPartitionRecord(paths,paths.journal), profileState=await loadPartitionRecord(paths,paths.profileState);
    if(!journal)return {phase:await optionalFile(paths.frozen)||profileState&&profileState.phase!=='rolled-back'?'pending':'clear'};
    const approved=checkedApproval(journal.approval), id=approved.id;
    const inline=usesPrivateWorker(approved.ownership.policy)?{}:{worker:'inline'};
    if(journal.phase==='rolled-back'){
      const rollback=checkedApproval(journal.rollback);
      if(rollback.activationId!==id)throw Error('Rollback activation does not match the partition');
      // A compensating restore may finish before profile custody was ever entered.
      const custodyClear=profileState?profileState.phase==='rolled-back'&&profileState.approval?.id===approved.profileStateId:!approved.profileStateId||rollback.direction==='restore';
      return {phase:custodyClear?'rolled-back':'pending',activationId:id,...inline};
    }
    const armed=await loadPartitionRecord(paths,paths.arming);
    if(journal.phase==='activated'&&armed){await proveProfileState(paths,approved);verifyArming(armed,{approved,digest:fingerprint(journal)});return {phase:'armed',activationId:id,...inline};}
    return {phase:'pending',activationId:id,...inline};
  }catch{return {phase:'pending'};}
}
async function proveProfileState(paths,approved){
  const state=await loadPartitionRecord(paths,paths.profileState);
  if(!state&&approved.profileStateId===null)return;
  if(state?.phase!=='activated'||state.version!==1||state.approval?.id!==approved.profileStateId||state.approval?.sourceProfile!=='web'||state.approval?.targetProfile!==approved.ownership.defaultProfile)throw error('PARTITION_RECOVERY_REQUIRED','Profile state transfer is missing or not committed for this activation');
}
async function inspectPinned({paths,approved,digest:activationDigest},{armSchedules=false,verifyArtifact=true,registered=null,escrowHeld=()=>false}={}){
  if(armSchedules)await proveProfileState(paths,approved);
  const {home}=paths,{memory,ownership}=approved, privateWorker=usesPrivateWorker(ownership.policy);
  if(privateWorker&&!['active','paused'].includes(approved.residentPreviousStatus))throw Error('Invalid Resident commissioning intent');
  if(verifyArtifact&&privateWorker){
    if(!memory||!isAbsolute(memory.tarball)||!hex.test(memory.sha256))throw Error('Complete partition activation proof and pinned Memory tarball required');
    const archive=await lstat(memory.tarball);
    if(!archive.isFile()||archive.isSymbolicLink()||archive.nlink!==1||archive.size>128*1024*1024||!same(await realpath(memory.tarball),memory.tarball)||await artifactDigest(memory.tarball)!==memory.sha256)throw Error('Pinned Memory archive mismatch');
  }
  await vetPartitionPath(home,paths.frozen,{required:true});
  // Escape is a sibling of the frozen source and receives no override.
  await vetPartitionPath(home,paths.legacy);
  const profiles=[];
  const activeWork=registered?ownership.workProfiles.filter(name=>Object.hasOwn(registered.instances,name)&&!escrowHeld(name)):ownership.workProfiles;
  if(!activeWork.includes(ownership.defaultProfile))throw Error('Registered work profiles lost the approved default root');
  for(const name of partitionOwners({...ownership,workProfiles:activeWork})){
    if(name!==WORKER&&(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)||['web','bbff-hub'].includes(name)))throw Error('Unsafe partition profile name');
    const worker=name===WORKER,role=worker?'dreaming':'interactive',profileDir=join(home,'profiles',name),storageRoot=join(profileDir,'storages');
    await vetPartitionPath(home,storageRoot,{required:true});
    if(!same(storageRoot,approved.destinations?.[name]))throw Error('Manifest storage root differs from the canonical profile root');
    const binding={name,role,profileDir,storageRoot,armSchedules,...(!privateWorker?{inline:true}:{}),...(worker?{commissioningId:approved.id,commissioningResume:approved.residentPreviousStatus==='active'}:{})};
    if(!verifyArtifact||!privateWorker){profiles.push(binding);continue;}
    const packagePath=await vetPartitionPath(home,join(profileDir,'package.json'),{file:true,required:true});
    const pkg=JSON.parse(await regular(packagePath)), dependency=pkg.dependencies?.['oh-my-bbff-memory'];
    if(typeof dependency!=='string'||!dependency.startsWith('file:')||!same(resolve(profileDir,dependency.slice(5)),memory.tarball))throw Error('Pinned Memory dependency is not installed in this profile');
    const bundles=pkg.dsh?.profile?.bundles;
    if(!Array.isArray(bundles)||bundles.includes('oh-my-bbff-scope')||Object.hasOwn(pkg.dependencies,'oh-my-bbff-scope'))throw Error('Disallowed profile bundles');
    if(worker&&([...bundles].sort().join('\n')!==['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','oh-my-bbff-memory'].join('\n')||Object.keys(pkg.dependencies).some(k=>k!=='oh-my-bbff-memory')))throw Error('Dreaming profile includes non-worker bundles');
    const rolePatch=await regular(join(profileDir,'node_modules','oh-my-bbff-memory',`${role}.patch.yml`),{allowHardlink:true});
    if(digest(rolePatch)!==memory.patchSha256?.[role])throw Error('Pinned Memory role overlay mismatch');
    profiles.push({...binding,rolePatch:rolePatch.toString('utf8')});
  }
  if(profiles.length!==(registered?activeWork.length+Number(privateWorker):Object.keys(approved.destinations??{}).length)||new Set(profiles.map(p=>p.name)).size!==profiles.length)throw Error('Partition roots are missing or aliased');
  return {profiles,escape:{name:'web',role:'escape',storageRoot:paths.legacy},scheduleOwner:privateWorker?WORKER:ownership.defaultProfile,armSchedules,...(!privateWorker?{inline:true}:{}),
    residentSessionId:ownership.residentSessionId,residentTaskId:ownership.residentTaskId,residentPreviousStatus:approved.residentPreviousStatus,
    // Keep `approval` as the existing ID; runtime consumers can use this
    // bounded projection of the verified cutover's ownership input.
    routingOwnership:{workProfiles:activeWork,defaultProfile:ownership.defaultProfile,workspaceRules:ownership.workspaceRules.filter(r=>activeWork.includes(r.profile)),...(privateWorker?{dreamingCwd:ownership.dreamingCwd}:{})},
    activationDigest,activationId:approved.id,approval:approved.id};
}
async function verifyEscape({paths,approved},{initial=false}={}){
  const file=join(paths.legacy,SCHEDULE_FILE);await vetPartitionPath(paths.home,file,{file:true});
  if(!await optionalFile(file))return;
  const doc=JSON.parse(await regular(file,{limit:32*1024*1024})), tasks=doc?.tables?.tasks;
  if(doc?.unit?.name!=='schedule'||![1,2].includes(doc.unit.version)||!tasks||typeof tasks!=='object'||Array.isArray(tasks))throw error('PARTITION_RECOVERY_REQUIRED','Stock escape native Schedule store is unreadable or unverified');
  const ids=Object.keys(tasks);
  if(initial&&ids.length||ids.some(id=>Object.hasOwn(approved.taskOwners,id)))throw error('PARTITION_RECOVERY_REQUIRED','The stock default root contains stale or unapproved native tasks');
}
async function inspectInitial(opened,proof){
  const {paths,approved}=opened;await verifyEscape(opened,{initial:true});
  const seen=new Set();
  for(const p of proof.profiles){
    const tree=await snapshotStorages(paths,p.storageRoot), expected=approved.outputs[p.name];
    if(!matchesStorageApproval(tree,expected))throw Error('Native storage bytes no longer match the approved partition');
    const {ts}=readStorages(tree);
    for(const id of Object.keys(ts)){
      if(seen.has(id)||approved.taskOwners[id]!==p.name)throw Error('Duplicate or misowned native schedule row');
      seen.add(id);
    }
    if(p.inline&&proof.residentTaskId&&(ts[proof.residentTaskId]?.target?.sessionId??ts[proof.residentTaskId]?.sessionId)!==proof.residentSessionId)throw Error('Inline Resident no longer matches its captured schedule');
    if(p.name===WORKER){
      const row=ts[proof.residentTaskId];
      if(Object.keys(ts).length!==1||row?.status!=='paused'||(row.target?.sessionId??row.sessionId)!==proof.residentSessionId)throw Error('Expected exactly one paused native Resident');
    }
  }
  if(seen.size!==Object.keys(approved.taskOwners).length)throw Error('Native schedule census is incomplete');
  const original=await snapshotStorages(paths,paths.frozen);
  if(!matchesStorageApproval(original,approved.legacyHashes))throw Error('Frozen default root changed');
}
/** Read-only commissioning proof; requires pristine storage. Never use after native delivery. */
export async function openPartition({home,activationId}){
  const opened=await activation(home,activationId), proof=await inspectPinned(opened);
  await inspectInitial(opened,proof);return proof;
}
function verifyArming(arming,opened){
  if(arming?.version!==1||arming.activationId!==opened.approved.id||arming.activationDigest!==opened.digest)throw error('PARTITION_NOT_ARMED','Partition native Schedule arming receipt is missing or stale');
  const {id,...facts}=arming;
  const names=Object.keys(opened.approved.destinations);
  if(id!==fingerprint(facts)||Object.keys(facts.compositions??{}).length!==names.length||names.some(name=>!hex.test(facts.compositions?.[name]??'')))throw error('PARTITION_RECOVERY_REQUIRED','Native Schedule arming receipt failed verification');
}
/** Read only: attest the native arming seal, independent of mutable storage. */
export async function inspectArmingReceipt({home,activationId}){
  const opened=await activation(home,activationId);
  const receipt=await loadPartitionRecord(opened.paths,opened.paths.arming,{required:true});
  verifyArming(receipt,opened);
  return {digest:opened.digest,receipt};
}
/** Offline seal of exact disabled and enabled compositions. No scheduler runs in this function. */
export async function armPartition({home,activationId,inspectOffline,inspectComposition}){
  if(typeof inspectComposition!=='function')throw Error('An effective native composition inspector is required');
  const paths=partitionPaths(home);await vetPartitionPath(paths.home,paths.meta,{required:true});
  return withFileLock(paths.lock,async()=>{
    await requireOffline(inspectOffline,paths.home);
    const opened=await activation(home,activationId), pending=await loadPartitionRecord(paths,paths.arming);
    await proveProfileState(paths,opened.approved);
    if(pending){verifyArming(pending,opened);return pending;}
    const proof=await inspectPinned(opened);await inspectInitial(opened,proof);
    const compositions=Object.create(null);
    for(const p of proof.profiles){
      await requireOffline(inspectOffline,paths.home);
      const before=await inspectComposition({profile:p,overlay:overlayFor(p)});
      assertComposition(before,p,{armSchedules:false});
      const armed={...p,armSchedules:true};
      const after=await inspectComposition({profile:armed,overlay:overlayFor(armed)});
      assertComposition(after,armed,{armSchedules:true});compositions[p.name]=digest(after);
    }
    await requireOffline(inspectOffline,paths.home);await inspectInitial(opened,proof);
    const facts={version:1,activationId,activationDigest:opened.digest,compositions}, result={...facts,id:fingerprint(facts)};
    await vetPartitionPath(paths.home,paths.arming,{file:true});await writeFileAtomic(paths.arming,JSON.stringify(result)+'\n');return result;
  });
}
/** Restart proof binds immutable journals and canonical roots, not legitimate mutable runtime bytes. */
export async function openPartitionV2({home,activationId,recovery=false}){
  const opened=await activation(home,activationId), {paths}=opened;
  verifyArming(await loadPartitionRecord(paths,paths.arming),opened);
  await verifyEscape(opened);
  const receipt=usesPrivateWorker(opened.approved.ownership.policy)?await loadPartitionRecord(paths,join(paths.home,'memory','.dreaming','worker-commissioning.json')):null;
  const commissioningRecovery=receipt?.id===activationId&&(receipt.phase!=='armed'||receipt.version!==1||receipt.taskId!==opened.approved.ownership.residentTaskId);
  if(commissioningRecovery&&!recovery)throw error('PARTITION_RECOVERY_REQUIRED','An interrupted Resident commissioning requires explicit recovery');
  const state=await loadPartitionRecord(paths,join(paths.home,'hub','state.json'));
  const registered=state?.topology?.kept===true?validateState(state):null;
  if(registered&&(!isV2(registered)||registered.topology.activationId!==activationId||registered.escapeProfile!=='web'||registered.defaultWorkProfile!==opened.approved.ownership.defaultProfile))throw error('PARTITION_RECOVERY_REQUIRED','Kept setup does not match the approved partition identity');
  let escrowHeld;
  if(registered){
    const {openProfileEscrow}=await import('./profile-escrow.mjs');
    const escrow=await openProfileEscrow({paths:hubPaths(home),store:{snapshot:()=>registered}});escrowHeld=escrow.holds;
  }
  return {...await inspectPinned(opened,{armSchedules:true,verifyArtifact:false,registered,escrowHeld}),commissioningRecovery:!!commissioningRecovery};
}
export const memoryRoleFailure=message=>Object.assign(error('MEMORY_ROLE_INCOMPATIBLE',message),{status:409});
/** Read the declaration, not an installed JavaScript module. Native --dump-config
 * subsequently verifies that this profile resolves the expected effective role. */
export function memoryRoleEntries(role){
  const id=role==='dreaming'?'bbff-memory-worker':'bbff-memory-interactive';
  return [id,`${id}-persistence`];
}
export function verifyMemoryRole(profile,installed){
  const {role,name}=profile, worker=role==='dreaming', [id,persistenceId]=memoryRoleEntries(role);
  const refuse=reason=>{throw memoryRoleFailure(`Cannot start ${name}: ${reason}`);};
  if(!installed?.sharedHome)refuse('install a shared-home compatible Oh-My-BBFF Memory package.');
  if(installed.abi!==undefined&&installed.abi!==1)refuse('the installed Memory role contract is not supported.');
  if(typeof installed.patch!=='string'||installed.patch.length>65536)refuse(`the installed Memory package does not expose the ${role} role.`);
  const disabled=['oh-my-bbff-memory','session-persistence-jsonl',...(worker?['session-controller']:[])];
  const legacyInject=[...(worker?[]:['workingDirectory']),'webServer','tools','sessionPersistence'];
  // Native 0.3 Dreaming uses AgentRegistry. This is an exact second worker
  // shape, not a general inject allowlist; interactive is unchanged.
  const shapes=worker?[legacyInject,[...legacyInject,'agents']]:[legacyInject];
  const root="dshHomePath('sessions')", persistence='oh-my-bbff-memory/profile-persistence';
  let inject;
  try{
    const doc=parseDocument(installed.patch,{strict:true,uniqueKeys:true,customTags:tags=>tags});
    const rows=doc.toJS({maxAliasCount:0});
    if(doc.errors.length||doc.warnings.some(w=>!w.message.includes('tag:yaml.org,2002:js'))||!Array.isArray(rows)||rows.length!==disabled.length+1)throw Error('role patch shape');
    const block=rows.find(row=>Array.isArray(row?.insert)), observed=fingerprint(block);
    inject=shapes.find(inject=>observed===fingerprint({insert:[{id,name:`oh-my-bbff-memory/${role}`,inject},{id:persistenceId,name:persistence,config:{role,root}}]}));
    if(!inject||!disabled.every(key=>rows.some(row=>fingerprint(row)===fingerprint({id:key,disabled:true}))))throw Error('role patch rows');
  }catch{refuse(`the installed Memory ${role} patch is incompatible.`);}
  // Normalize the verified shape before overlayFor adds the commissioning fields.
  return {...profile,rolePatch:disabled.map(key=>`- id: ${key}\n  disabled: true`).concat(`- insert:\n    - id: ${id}\n      name: oh-my-bbff-memory/${role}\n      inject: [${inject.join(', ')}]\n    - id: ${persistenceId}\n      name: ${persistence}\n      config:\n        role: ${role}\n        root: !!js ${root}`).join('\n')};
}
export function partitionStartup(){let tail=Promise.resolve();return fn=>{const result=tail.then(fn);tail=result.catch(()=>{});return result;};}
export function overlayFor(p,{armSchedules=p.armSchedules??false,foreignSessionRouting,hubNavigation,dreamingArchivePolicy}={}){
  if((!p?.rolePatch&&p?.inline!==true)||!['interactive','dreaming'].includes(p.role)||armSchedules&&p.armSchedules!==true)throw Error('A verified partition role and arming proof are required');
  let rolePatch=p.rolePatch?.trimEnd()??'';
  if(p.name===WORKER){
    const row='      name: oh-my-bbff-memory/dreaming';
    if(!rolePatch.includes(row)||!hex.test(p.commissioningId??'')||typeof p.commissioningResume!=='boolean')throw Error('Missing Dreaming commissioning input');
    rolePatch=rolePatch.replace(row,`${row}\n      config:\n        commissioningId: '${p.commissioningId}'\n        commissioningResume: ${p.commissioningResume}${dreamingArchivePolicy?'\n        dreamingArchivePolicy: '+JSON.stringify(dreamingArchivePolicy):''}`);
  }
  const blocks=[rolePatch,`- id: storage-json\n  config:\n    root: !!js ${STORAGE}`,`- id: schedule\n  disabled: ${!armSchedules}`];
  if(p.name===WORKER)for(const id of disabledRows)if(id!=='session-controller')blocks.push(`- id: ${id}\n  disabled: true`);
  if(foreignSessionRouting){
    if(p.role!=='interactive'||!armSchedules||!foreignSessionRouting.workProfiles.includes(p.name))throw Error('Foreign-session routing requires a verified work profile');
    // Native DSH replaces a row's config, it does not merge nested keys.
    // If Widgets gains other config keys, preserve them explicitly before
    // extending this overlay. Never inject an additional Widgets row.
    blocks.push(routingOverlay(foreignSessionRouting,hubNavigation).trimEnd());
  }
  return blocks.filter(Boolean).join('\n')+'\n';
}
export function assertComposition(dump,profile,{armSchedules=profile.armSchedules??false,foreignSessionRouting,hubNavigation,dreamingArchivePolicy}={}){
  if(typeof dump!=='string'||dump.length>16*1024*1024)throw Error('Invalid native composition readback');
  const sections=new Map();let current;
  for(const line of dump.split(/\r?\n/)){
    const entry=line.match(/^- id: ([\w.-]+)\s*$/);
    if(entry){if(sections.has(entry[1]))throw Error('Ambiguous DSH composition row');current=[];sections.set(entry[1],current);}
    else if(current)current.push(line);
  }
  const down=id=>sections.get(id)?.some(line=>/^  disabled: true\s*$/.test(line));
  const worker=profile.name===WORKER, role=worker?'worker':'interactive', other=worker?'interactive':'worker';
  const named=(id,name)=>sections.get(id)?.some(line=>line.match(/^  name: ['"]?([^'"]+)['"]?$/)?.[1]===name);
  if(!sections.get('storage-json')?.includes('    root: !!js '+STORAGE)||down('storage-json'))throw Error('Wrong effective storage root for profile');
  if(!named('schedule','@deepseek-ai/dsh-schedule')||!!down('schedule')===armSchedules)throw Error('Wrong native Schedule arming state');
  if(!profile.inline&&(!named(`bbff-memory-${role}`,`oh-my-bbff-memory/${worker?'dreaming':'interactive'}`)||down(`bbff-memory-${role}`)||!named(`bbff-memory-${role}-persistence`,'oh-my-bbff-memory/profile-persistence')||down(`bbff-memory-${role}-persistence`)||!sections.get(`bbff-memory-${role}-persistence`)?.includes(`    role: ${worker?'dreaming':'interactive'}`)||!down('session-persistence-jsonl')||!down('oh-my-bbff-memory')||sections.has(`bbff-memory-${other}`)||sections.has(`bbff-memory-${other}-persistence`)))throw Error('Wrong effective Memory composition or persistence role');
  if(profile.inline&&(worker||sections.has('bbff-memory-worker')&&!down('bbff-memory-worker')||sections.has('bbff-memory-worker-persistence')&&!down('bbff-memory-worker-persistence')))throw Error('Inline partition cannot activate private Worker rows');
  for(const id of sections.keys())if(named(id,'oh-my-bbff-scope')&&!down(id))throw Error('Scope must be inactive in the partitioned topology');
  if(foreignSessionRouting)assertForeignRouting(dump,foreignSessionRouting,hubNavigation);
  if(worker){
    if(dreamingArchivePolicy)assertArchiveOverlay(dump,'bbff-memory-worker',dreamingArchivePolicy);
    if(!down('session-controller'))throw Error('Unsafe enabled worker Session controller');
    for(const id of disabledRows)if(sections.has(id)&&!down(id))throw Error(`Unsafe enabled worker row: ${id}`);
    const cfg=sections.get('bbff-memory-worker');
    if(!cfg.some(line=>line.match(/^    commissioningId: ['"]?([a-f0-9]{64})['"]?$/)?.[1]===profile.commissioningId)||!cfg.includes(`    commissioningResume: ${profile.commissioningResume}`))throw Error('Wrong effective worker commissioning input');
  }
}
const workerKeyFile=(paths,generation)=>paths.generation(generation).receipt.replace(/\.json$/,'.control-key');
async function readWorkerSecret(file,initialize){
  if(!initialize){let value;try{value=(await regular(file)).toString('ascii');}catch(e){if(e.code==='ENOENT')return null;throw e;}
    if(!/^[\w-]{43}$/.test(value))throw Error('Invalid private Dreaming control key');return value;}
  return withFileLock(file,async()=>{
    let value;try{value=(await regular(file)).toString('ascii');}
    catch(e){if(e.code!=='ENOENT')throw e;value=randomBytes(32).toString('base64url');await writeFile(file,value,{flag:'wx',mode:0o600});}
    if(!/^[\w-]{43}$/.test(value))throw Error('Invalid private Dreaming control key');
    return value;
  });
}
export const workerSecret=(paths,{initialize=true}={})=>readWorkerSecret(join(paths.auth,'dreaming-control.key'),initialize);
export const workerGenerationSecret=(paths,generation,{initialize=false}={})=>readWorkerSecret(workerKeyFile(paths,generation),initialize);
export const retireWorkerSecret=(paths,generation)=>unlink(workerKeyFile(paths,generation)).catch(e=>{if(e.code!=='ENOENT')throw e;});
export async function privateWorkerPaths(paths,worker){
  const cwd=join(paths.home,'dreaming');await vetPartitionPath(paths.home,cwd,{required:true});
  return {...paths,profile:WORKER,cwd,profileDir:worker.profileDir};
}
export function peerOf(store,profile,proof){
  const expected=new Map([...proof.profiles,proof.escape].filter(p=>p.name!==profile).map(p=>[p.name,p.storageRoot]));
  return async item=>{
    const state=store.snapshot();
    for(const [name,root] of expected){
      const peer=name===WORKER?state.worker:state.instances?.[name];
      if(peer?.launch?.activationDigest===proof.activationDigest&&same(peer.launch.storageRoot,root)&&sameIdentity(item,peer.process))return true;
    }
    return false;
  };
}
async function boundedJson(response,limit=64*1024){
  const reader=response.body?.getReader();if(!reader)throw error('DREAMING_UNAVAILABLE');
  const chunks=[];let total=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;if((total+=value.length)>limit)throw error('DREAMING_UNAVAILABLE');chunks.push(Buffer.from(value));}}
  finally{await reader.cancel().catch(()=>{});}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw error('DREAMING_UNAVAILABLE');}
}
/** Hub must provide an identity-checked endpoint and authorize the local owner before change(). */
const runReasons=Object.freeze({
  'wake-budget-exceeded':'The review reached its model request limit.',
  uncommitted:'The review ended without committing its result.',
  'turn-aborted':'The review was cancelled.',
  'turn-blocked':'The review was blocked by a runtime restriction.',
  'turn-error':'The Resident turn failed.',
  'turn-max-tokens':'The review reached its token limit.',
  interrupted:'The worker stopped before the review completed.'
});
function lastDreamingRun(raw){
  if(raw===null)return null;
  const natural=n=>Number.isSafeInteger(n)&&n>=0;
  if(!raw||!natural(raw.startedAt)||!natural(raw.endedAt)||raw.endedAt<raw.startedAt||raw.endedAt>8.64e15||!['ok','failed'].includes(raw.outcome))return undefined;
  const {used,limit}=raw.wakeBudget??{};
  if(!natural(used)||!natural(limit)||used>limit)return undefined;
  const {startedAt,endedAt,outcome}=raw;
  const reasonCode=typeof raw.reasonCode==='string'&&Object.hasOwn(runReasons,raw.reasonCode)?raw.reasonCode:undefined;
  const reason=outcome==='failed'?(runReasons[reasonCode]??'The review did not complete.'):null;
  return {startedAt,endedAt,outcome,wakeBudget:{used,limit},...(outcome==='failed'&&reasonCode?{reasonCode}:{}),...(outcome==='failed'&&reason?{reason}:{})};
}
export function createDreamingControl({proof,getEndpoint,getSecret,fetchImpl=fetch}){
  const serial=partitionStartup();
  async function request(body,{management=false}={}){
    const endpoint=await getEndpoint(), secret=await getSecret();
    if(typeof endpoint!=='string'||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint)||Number(endpoint.split(':').at(-1))>65535||typeof secret!=='string'||!/^[\w-]{43}$/.test(secret))throw error('DREAMING_UNAVAILABLE');
    let response;
    try{response=await fetchImpl(endpoint+CONTROL_PATH,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(body?20000:5000),headers:{Authorization:'Bearer '+secret,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});}
    catch{throw error(body?'DREAMING_OUTCOME_UNKNOWN':'DREAMING_UNAVAILABLE');}
    let data;try{data=await boundedJson(response,management&&body.command==='models'?1024*1024:64*1024);}catch{throw error(body?'DREAMING_OUTCOME_UNKNOWN':'DREAMING_UNAVAILABLE');}
    if(management)return {status:response.status,data};
    if(!response.ok||data?.ok!==true){
      const code=data?.code;
      if(code==='writer-held')throw error('DREAMING_WRITER_HELD');
      if(code==='commissioning-recovery-required')throw error('PARTITION_RECOVERY_REQUIRED');
      if(response.status===409)throw error('DREAMING_REFUSED');
      throw error(body?'DREAMING_OUTCOME_UNKNOWN':'DREAMING_UNAVAILABLE');
    }
    return data;
  }
  async function current(){
    const data=await request(), {schedule,commissioning}=data;
    if(schedule?.taskId!==proof.residentTaskId||typeof commissioning?.armed!=='boolean'||typeof data.autoWake!=='boolean'||typeof data.enabled!=='boolean'||!commissioning.armed&&data.residentSessionId!==proof.residentSessionId)throw error('DREAMING_IDENTITY_UNVERIFIED');
    const state=schedule.available&&['active','paused'].includes(schedule.status)?schedule.status:'unavailable';
    const nextDueAt=state==='active'&&Number.isFinite(schedule.nextDueAt)?schedule.nextDueAt:null;
    const codes=['writer-held','state-unavailable','schedule-unavailable','commissioning-required','commissioning-recovery-required','archive-policy-unavailable'];
    const health=codes.includes(data.health?.code)?{code:data.health.code}:null;
    const recovery=proof.commissioningRecovery===true&&health?.code==='commissioning-recovery-required'&&!commissioning.armed;
    const archiveOnly=health?.code==='archive-policy-unavailable';
    const caps={pause:commissioning.armed&&state==='active'&&(health===null||archiveOnly),resume:state==='paused'&&(health===null||archiveOnly||health?.code==='commissioning-required')&&(!commissioning.armed||data.enabled)||recovery&&['paused','active'].includes(state)};
    const lastRun=lastDreamingRun(data.lastRun);
    const revision=fingerprint([proof.activationId,data.residentSessionId,state,nextDueAt,commissioning.armed,health?.code,data.autoWake,data.enabled,lastRun===undefined?'unavailable':lastRun]);
    return {view:{revision,schedule:{state,nextDueAt},commissioning:{armed:commissioning.armed},health,can:caps,...(data.manageVersion===1?{manageVersion:1}:{}),...(lastRun===undefined?{}:{lastRun})},autoWake:data.autoWake};
  }
  return {
    status:async()=>(await current()).view,
    manage:input=>serial(async()=>{
      const command=normalizeDreamingManage(input);if(!command)return [400,{ok:false,code:'invalid-manage-command'}];
      const live=(await current()).view;
      if(live.manageVersion!==1)return [409,{ok:false,code:'manage-unavailable'}];
      if(!live.commissioning.armed&&!['view','models','configure'].includes(command.command))return [409,{ok:false,code:'commissioning-required'}];
      const {status,data}=await request(command,{management:true});
      if(data?.ok===false&&knownDreamingManageError(status,data.code))return [status,{ok:false,code:data.code}];
      const pending=status===202&&['configure','retry-apply'].includes(command.command), result=data?.ok===true&&projectDreamingManage(command,data.result);
      if(!result||!(status===200||pending)||pending&&!result.pending?.length||status===200&&['configure','retry-apply'].includes(command.command)&&result.pending?.length)
        throw error(writesDreaming(command.command)?'DREAMING_OUTCOME_UNKNOWN':'DREAMING_UNAVAILABLE');
      return [status,{ok:true,result}];
    }),
    change:input=>serial(async()=>{
      const {action,expectedRevision,confirm}=input??{};
      if(!['pause','resume'].includes(action)||typeof expectedRevision!=='string'||Object.keys(input).some(k=>!['action','expectedRevision','confirm'].includes(k)))throw error('BAD_REQUEST');
      const {view}=await current();if(view.revision!==expectedRevision)throw error('STALE_REVISION');
      if(!view.can[action])throw error('DREAMING_REFUSED');
      if(!view.commissioning.armed){
        if(confirm!==true)throw error('CONFIRMATION_REQUIRED');
        const accepted=await request({action:'arm',confirm:true,commissioningId:proof.activationId,residentSessionId:proof.residentSessionId,taskId:proof.residentTaskId});
        const route=accepted.commissioning?.route;
        if(accepted.commissioning?.armed!==true||typeof route?.provider!=='string'||!route.provider||typeof route?.model!=='string'||!route.model)throw error('DREAMING_OUTCOME_UNKNOWN');
        const after=(await current()).view;
        if(!after.commissioning.armed||after.schedule.state!==proof.residentPreviousStatus)throw error('DREAMING_OUTCOME_UNKNOWN');
        return after;
      }
      const active=action==='resume';
      await request({action:'configure',confirm:true,settings:{dreamAutoWake:active}});
      const after=await current();
      if(after.autoWake!==active||after.view.schedule.state!==(active?'active':'paused'))throw error('DREAMING_OUTCOME_UNKNOWN');
      return after.view;
    }),
  };
}
