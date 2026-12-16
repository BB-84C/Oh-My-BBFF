import {normalizeConnections} from './remote/connections.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {lstat, mkdir, readFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {BACKEND_RESERVED_PORTS,PROFILE,isHubProfile} from './hub-paths.js';

import {isPort} from './door-contract.mjs';
export {isPort};
const stamp = v => typeof v==='string' && Number.isFinite(Date.parse(v));
const integer = v => Number.isSafeInteger(v) && v>=0;
const nonempty = v => typeof v === 'string' && v.length>0;
const uuid = v => typeof v==='string'&&/^[0-9a-f-]{36}$/.test(v);
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v);
const validModelProviderIds=ids=>Array.isArray(ids)&&ids.length<=256&&new Set(ids).size===ids.length&&ids.every(x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(x));
export const DREAMING_PROFILE='bbff-dreaming';
// Additional protection for the profile names used as Windows path components.
export const isInstanceProfile=name=>isHubProfile(name)&&!name.endsWith('.')&&!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)&&![DREAMING_PROFILE,'hub'].includes(name.toLowerCase());
export const zeroRetry = () => ({consecutiveFailures:0,nextAttemptAtUtc:null,latched:false});
export const emptyInstance=(now=Date.now)=>({desired:'stopped',backendPort:null,publicPort:null,launch:null,process:null,operation:null,retry:zeroRetry(),lastFailure:null,lastTransitionUtc:new Date(now()).toISOString()});
export const newInstance=({autoStart=false,publicPort=null,httpsPort=null,now=Date.now}={})=>({...emptyInstance(now),autoStart,publicPort,settingsRevision:randomUUID(),publish:{enabled:false,httpsPort}});
export const isV2=s=>s?.schemaVersion===2;
export const managedRows=s=>[...Object.entries(s?.instances??{}),...(isV2(s)&&s.worker?[[DREAMING_PROFILE,s.worker]]:[])];
export const runtimeStamp=s=>createHash('sha256').update(JSON.stringify([s.homeId,...managedRows(s).map(([k,r])=>[k,r.desired,r.backendPort,r.launch?.generation,r.process?.pid,r.process?.creationKey])])).digest('hex');
export function validateState(s) {
  const primary=s?.profile??PROFILE;
  const bad=()=>{throw Error('Invalid Hub state (schema, identity, revision or port); preserved without changes');};
  if(![1,2].includes(s?.schemaVersion)||!integer(s.revision)||!uuid(s.homeId)||!isPort(s.hubPort)||!isHubProfile(primary)||!object(s.instances)||!Object.hasOwn(s.instances,primary))bad();
  const names=Object.keys(s.instances), v2=isV2(s);
  if(s.connections!==undefined)try{normalizeConnections(s.connections);}catch{bad();}
  if(!v2&&names.some(k=>k!==primary))bad();
  if(v2){
    if(!isPort(s.escapePort??3080)||!isInstanceProfile(s.escapeProfile)||!Object.hasOwn(s.instances,s.escapeProfile)||s.instances[s.escapeProfile]?.publicPort!==(s.escapePort??3080)||s.defaultWorkProfile===s.escapeProfile||s.defaultWorkProfile!==null&&!Object.hasOwn(s.instances,s.defaultWorkProfile))bad();
    if(names.some(k=>!isInstanceProfile(k))||new Set(names.map(k=>k.toLowerCase())).size!==names.length)bad();
    if(!object(s.topology)||!['fresh','partitioned'].includes(s.topology.phase)||s.topology.phase==='partitioned'&&!hex(s.topology.activationId)||s.topology.phase==='fresh'&&Object.hasOwn(s.topology,'activationId')||s.topology.kept!==undefined&&(s.topology.phase!=='partitioned'||s.topology.kept!==true))bad();
    if(!object(s.profiles)||Object.keys(s.profiles).some(k=>!isInstanceProfile(k)||!object(s.profiles[k]))||!Array.isArray(s.workspaceRules)||s.workspaceRules.some(r=>!object(r)||typeof r.path!=='string'||!isAbsolute(r.path)||r.profile===s.escapeProfile||!Object.hasOwn(s.instances,r.profile)))bad();
    if(s.remote!==undefined&&(!object(s.remote)||!isPort(s.remote.hubHttpsPort)||typeof s.remote.enabled!=='boolean'||Object.values(s.instances).some(r=>r?.publish?.httpsPort===s.remote.hubHttpsPort)))bad();
  }
  const occupied=new Set(), exposed=new Set();
  const rows=Object.entries(s.instances);
  if(v2&&s.worker!==undefined&&s.worker!==null){
    if(s.topology.phase!=='partitioned'||s.worker?.publicPort!==null)bad();
    rows.push([DREAMING_PROFILE,s.worker]);
  }
  for(const [name,r] of rows){
  if(v2&&name!==DREAMING_PROFILE){
    const p=r?.publish;
    if(typeof r?.autoStart!=='boolean'||!nonempty(r.settingsRevision)||r.settingsRevision.length>128||!object(p)||typeof p.enabled!=='boolean'||p.restartGeneration!==undefined&&(!p.enabled||!uuid(p.restartGeneration))||p.httpsPort!==null&&!isPort(p.httpsPort)||p.enabled&&(p.httpsPort===null||r.publicPort===null)||name!==s.escapeProfile&&r.publicPort===3080&&!(s.topology.phase==='fresh'&&name===primary&&s.profiles[name]?.bootstrapKeptWeb===true))bad();
    if(p.httpsPort!==null){if(exposed.has(p.httpsPort))bad();exposed.add(p.httpsPort);}
  }
  if(!r||!['stopped','running'].includes(r.desired)||!stamp(r.lastTransitionUtc)||!(r.lastFailure===null||nonempty(r.lastFailure))||!r.retry||!integer(r.retry.consecutiveFailures)||typeof r.retry.latched!=='boolean'||!(r.retry.nextAttemptAtUtc===null||stamp(r.retry.nextAttemptAtUtc)))bad();
   if(r.startIssue!==undefined){const x=r.startIssue;if(!object(x)||typeof x.code!=='string'||!/^[A-Z0-9_]{1,64}$/.test(x.code)||!['preflight','prepare','reconcile','endpoint'].includes(x.phase)||!stamp(x.atUtc)||!nonempty(x.message)||x.message.length>300||x.generation!==null&&!uuid(x.generation)||x.retryAtUtc!==undefined&&!stamp(x.retryAtUtc))bad();}
   if(r.lastExit!==undefined){const x=r.lastExit;if(!object(x)||!['PROCESS_EXITED','PROCESS_BIRTH_MISMATCH','LAUNCH_NOT_OBSERVED'].includes(x.code)||!stamp(x.atUtc)||!uuid(x.generation)||x.pid!==null&&(!integer(x.pid)||x.pid<1))bad();}
  const portValid=n=>n===null||(isPort(n)&&n!==s.hubPort&&!BACKEND_RESERVED_PORTS.includes(n));
  if(!portValid(r.backendPort)||!(r.publicPort===null||isPort(r.publicPort)&&r.publicPort!==s.hubPort)||(r.publicPort!==null&&r.publicPort===r.backendPort))bad();
  for(const port of [r.backendPort,r.publicPort])if(port!==null){if(occupied.has(port))bad();occupied.add(port);}
  if(r.launch!==null&&(!uuid(r.launch?.generation)||!stamp(r.launch?.preparedAtUtc)||!/^[0-9a-f]{64}$/.test(r.launch?.specDigest??'')||r.backendPort===null))bad();
  if(r.launch?.modelProviderIds!==undefined&&!validModelProviderIds(r.launch.modelProviderIds))bad();
  if(r.lastModelProviders!==undefined&&(!object(r.lastModelProviders)||!uuid(r.lastModelProviders.generation)||!validModelProviderIds(r.lastModelProviders.ids)))bad();
  if(r.launch&&r.launch.activationDigest!==undefined&&(!v2||!hex(r.launch.activationDigest)||typeof r.launch.storageRoot!=='string'||!isAbsolute(r.launch.storageRoot)))bad();
  if(r.process!==null&&(!r.launch||!integer(r.process?.pid)||!r.process.pid||!integer(r.process.sessionId)||r.process.sessionId===0||![r.process.creationKey,r.process.commandLine,r.process.executable,r.process.ownerId].every(nonempty)))bad();
  if(r.operation!==null&&(!r.launch||!uuid(r.operation?.id)||r.operation.targetGeneration!==r.launch.generation||!['stop','restart'].includes(r.operation.kind)||r.operation.phase!=='stopping'||r.desired!=='stopped'))bad();
  }
  return s;
}
async function ensureDir(path,recursive=false){
  try{await mkdir(path,{mode:0o700,recursive});}catch(e){if(e.code!=='EEXIST')throw e;}
  const info=await lstat(path);
  if(!info.isDirectory()||info.isSymbolicLink())throw Error(`Unsafe Hub directory: ${path}`);
}
export async function openState(paths,port,{ now=Date.now, preparePrivate, factoryFresh=false, factoryEscapePort=3080, adoptionStamp }={}) {
  if(!isPort(port))throw Error('Invalid Hub port');
  await ensureDir(paths.home,true);
  await ensureDir(paths.root);
  await preparePrivate?.(paths.root);
  for(const dir of paths.directories.slice(1))await ensureDir(dir);
  const initial=()=>factoryFresh?{schemaVersion:2,profile:PROFILE,revision:0,homeId:randomUUID(),hubPort:port,escapeProfile:PROFILE,...(factoryEscapePort===3080?{}:{escapePort:factoryEscapePort}),defaultWorkProfile:null,topology:{phase:'fresh'},workspaceRules:[],profiles:{},instances:{[PROFILE]:newInstance({autoStart:true,publicPort:factoryEscapePort,now})}}:{schemaVersion:1,profile:paths.profile,revision:0,homeId:randomUUID(),hubPort:port,instances:{[paths.profile]:emptyInstance(now)}};
  const read=async()=>{
    try{const info=await lstat(paths.state);if(!info.isFile()||info.isSymbolicLink())throw Error('Unsafe Hub state file');}
    catch(e){if(e.code==='ENOENT')return null;throw e;}
    let state;try{state=JSON.parse(await readFile(paths.state,'utf8'));}catch(e){throw Error('Cannot parse Hub state; preserved without changes',{cause:e});}
    validateState(state);
    if(state.hubPort!==port)throw Error(`This Hub home is bound to port ${state.hubPort}, not ${port}`);
    return state;
  };
  const commit=s=>writeFileAtomic(paths.state, JSON.stringify(validateState(s),null,2)+'\n');
  let current=await withFileLock(paths.state,async()=>{
    const old=await read();
    if(adoptionStamp!==undefined&&(!isV2(old)||runtimeStamp(old)!==adoptionStamp))throw Object.assign(Error('Hub adoption receipt disagrees with saved generations'),{code:'STALE_ADOPTION_HANDOFF'});
    if(old){if((old.profile??PROFILE)!==paths.profile)throw Error('Hub already manages a different profile');return old;}
    const s=initial();await commit(s);return s;
  });
  const mutate=mutator=>withFileLock(paths.state,async()=>{
    const prior=await read();if(!prior||(prior.profile??PROFILE)!==paths.profile||prior.homeId!==current.homeId||prior.schemaVersion!==current.schemaVersion)throw Error('Initialized Hub state changed outside the running Hub');
    const next=structuredClone(prior), result=mutator(next);
    if(result&&typeof result.then==='function')throw Error('State mutator must be synchronous');
    next.revision++;
    await commit(next);current=next;return structuredClone(result);
  });
  return Object.freeze({
    snapshot:()=>structuredClone(current),
    mutate,
    update(mutator,profile=paths.profile){return mutate(next=>{
      if(!Object.hasOwn(next.instances,profile))throw Error('Unknown supervisor profile');
      const row=next.instances[profile];
      const result=mutator(row);if(result&&typeof result.then==='function')throw Error('State mutator must be synchronous');
      row.lastTransitionUtc=new Date(now()).toISOString();return row;
    });}
  });
}
