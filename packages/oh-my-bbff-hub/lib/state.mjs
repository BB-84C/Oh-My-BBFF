import {randomUUID} from 'node:crypto';
import {lstat, mkdir, readFile} from 'node:fs/promises';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {BACKEND_RESERVED_PORTS,PROFILE} from './hub-paths.js';

export const isPort = n=>Number.isInteger(n)&&n>0&&n<65536;
const stamp = v => typeof v==='string' && Number.isFinite(Date.parse(v));
const integer = v => Number.isSafeInteger(v) && v>=0;
const nonempty = v => typeof v === 'string' && v.length>0;
const uuid = v => typeof v==='string'&&/^[0-9a-f-]{36}$/.test(v);
export const zeroRetry = () => ({consecutiveFailures:0,nextAttemptAtUtc:null,latched:false});
export function validateState(s) {
  const r=s?.instances?.web;
  const bad=()=>{throw Error('Invalid Hub state (schema, identity, revision or port); preserved without changes');};
  if(s?.schemaVersion!==1||!integer(s.revision)||!uuid(s.homeId)||!isPort(s.hubPort)||!r||Object.keys(s.instances).some(k=>k!==PROFILE))bad();
  if(!['stopped','running'].includes(r.desired)||!stamp(r.lastTransitionUtc)||!(r.lastFailure===null||nonempty(r.lastFailure))||!r.retry||!integer(r.retry.consecutiveFailures)||typeof r.retry.latched!=='boolean'||!(r.retry.nextAttemptAtUtc===null||stamp(r.retry.nextAttemptAtUtc)))bad();
  const portValid=n=>n===null||(isPort(n)&&n!==s.hubPort&&!BACKEND_RESERVED_PORTS.includes(n));
  if(!portValid(r.backendPort)||!portValid(r.publicPort)||(r.publicPort!==null&&r.publicPort===r.backendPort))bad();
  if(r.launch!==null&&(!uuid(r.launch?.generation)||!stamp(r.launch?.preparedAtUtc)||!/^[0-9a-f]{64}$/.test(r.launch?.specDigest??'')||r.backendPort===null))bad();
  if(r.process!==null&&(!r.launch||!integer(r.process?.pid)||!r.process.pid||!integer(r.process.sessionId)||r.process.sessionId===0||![r.process.creationKey,r.process.commandLine,r.process.executable,r.process.ownerId].every(nonempty)))bad();
  if(r.operation!==null&&(!r.launch||!uuid(r.operation?.id)||r.operation.targetGeneration!==r.launch.generation||!['stop','restart'].includes(r.operation.kind)||r.operation.phase!=='stopping'||r.desired!=='stopped'))bad();
  return s;
}
async function ensureDir(path,recursive=false){
  try{await mkdir(path,{mode:0o700,recursive});}catch(e){if(e.code!=='EEXIST')throw e;}
  const info=await lstat(path);
  if(!info.isDirectory()||info.isSymbolicLink())throw Error(`Unsafe Hub directory: ${path}`);
}
export async function openState(paths,port,{ now=Date.now, preparePrivate }={}) {
  if(!isPort(port))throw Error('Invalid Hub port');
  await ensureDir(paths.home,true);
  await ensureDir(paths.root);
  await preparePrivate?.(paths.root);
  for(const dir of paths.directories.slice(1))await ensureDir(dir);
  const initial=()=>({schemaVersion:1,revision:0,homeId:randomUUID(),hubPort:port,instances:{web:{desired:'stopped',backendPort:null,publicPort:null,launch:null,process:null,operation:null,retry:zeroRetry(),lastFailure:null,lastTransitionUtc:new Date(now()).toISOString()}}});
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
    const old=await read();if(old)return old;
    const s=initial();await commit(s);return s;
  });
  return Object.freeze({
    snapshot:()=>structuredClone(current),
    async update(mutator){return withFileLock(paths.state,async()=>{
      const prior=await read();if(!prior)throw Error('Missing initialized Hub state');
      const next=structuredClone(prior), row=next.instances.web;
      const result=mutator(row);if(result&&typeof result.then==='function')throw Error('State mutator must be synchronous');
      next.revision++;row.lastTransitionUtc=new Date(now()).toISOString();
      await commit(next);current=next;return structuredClone(row);
    });}
  });
}
