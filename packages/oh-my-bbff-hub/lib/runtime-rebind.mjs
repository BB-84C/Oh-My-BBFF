import {execFile} from 'node:child_process';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {supportsDsh03Node} from './launch.mjs';
import {dshReleaseFamily} from './model-catalogue.mjs';
import {managedRows} from './state.mjs';
import {writeFileAtomic} from './atomic.mjs';
const exec=promisify(execFile);
const err=(code,message)=>Object.assign(Error(message),{code,status:409});
const invalid=()=>err('RUNTIME_PAIR_UNVERIFIED','The selected Node and native DSH launcher could not be verified.');
const busy=()=>err('RUNTIME_REBIND_BUSY','Stop every profile and Dreaming worker, disable auto-start, and finish pending operations before rebinding.');
export const runtimePairFile=paths=>join(paths.root,'runtime-pair.json');
const shape=p=>p&&Object.keys(p).length===3&&[p.exe,p.entry].every(x=>typeof x==='string'&&isAbsolute(x))&&dshReleaseFamily(p.release);
async function physical(file){
  if(typeof file!=='string'||!isAbsolute(file))throw invalid();
  const p=await realpath(file), st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||p!==resolve(file))throw invalid();return p;
}
export function assertRebindStopped(state){
  if(!state?.instances||[...managedRows(state),...(state.schemaVersion!==2&&state.worker?[['worker',state.worker]]:[])].some(([,r])=>!r||r.autoStart===true||r.desired!=='stopped'||r.launch||r.process||r.operation))throw busy();
}
/** The package anchor must actually own the selected bin, not merely be a path labelled dsh. */
export async function validateRuntimePair(target,{run=async(exe,argv)=>(await exec(exe,argv,{windowsHide:true,timeout:8000,maxBuffer:8192})).stdout}={}){
  try{
    const exe=await physical(target?.exe), entry=await physical(target?.entry);
    let dir=dirname(entry), pkg;
    for(let i=0;i<6;i++){
      const file=join(dir,'package.json');
      try{await physical(file);const st=await lstat(file);if(st.size>1024*1024)throw invalid();pkg=JSON.parse(await readFile(file,'utf8'));break;}
      catch(e){if(e.code!=='ENOENT')throw e;}
      if(dirname(dir)===dir)break;dir=dirname(dir);
    }
    const family=dshReleaseFamily(pkg?.version);
    if(pkg?.name!=='@deepseek-ai/dsh'||!family||typeof pkg.bin?.dsh!=='string'||resolve(dir,pkg.bin.dsh)!==entry)throw invalid();
    const node=(await run(exe,['--version'])).trim();
    if(!/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(node))throw invalid();
    if(family==='0.3'&&!supportsDsh03Node(node))throw err('START_NODE_UNSUPPORTED',`The selected launcher uses Node ${node}. DSH 0.3 requires ^24.22.3 || >=26.13.1.`);
    const release=(await run(exe,[entry,'--version'])).trim();
    if(release!==pkg.version)throw invalid();
    return {exe,entry,release};
  }catch(e){if(e.code==='START_NODE_UNSUPPORTED')throw e;throw invalid();}
}
const fields=(value,...keys)=>value&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const validBinding=({active,pending}={})=>(active===null||shape(active))&&(pending===null||fields(pending,'id','pair')&&/^[a-f0-9-]{36}$/.test(pending.id)&&shape(pending.pair));
export const sameRuntimePair=(a,b)=>!!a&&!!b&&a.exe===b.exe&&a.entry===b.entry&&a.release===b.release;
export async function readRuntimeBinding(file){
  const st=await lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(!st)return {active:null,pending:null};
  try{
    await physical(file);if(st.nlink!==1||st.size>8192)throw invalid();
    const {version,active,pending,...extra}=JSON.parse(await readFile(file,'utf8'));
    if(version!==1||Object.keys(extra).length||!validBinding({active,pending}))throw invalid();
    return {active,pending};
  }catch{throw invalid();}
}
export async function writeRuntimeBinding(file,binding){
  if(!validBinding(binding))throw invalid();
  const {active,pending}=binding;
  await writeFileAtomic(file,JSON.stringify({version:1,active,pending})+'\n');
}
export async function runtimeCommitObserved(file,pair){
  const {active,pending}=await readRuntimeBinding(file);
  return pending===null&&sameRuntimePair(active,pair);
}
// Keep the former pair authoritative while the candidate is fenced and
// starting; only the atomic commit makes it eligible for managed starts.
export async function applyRuntimeRebind({old,next,check,stop,stage,start,verify,commit,restore}){
  await check();await stop();
  let attempted=false;
  try{
    await check();await stage({active:old,pending:next});
    attempted=true;await start();const result=await verify();
    await check();await commit(next);return result;
  }catch(failure){
    try{if(attempted)await stop();await restore(old);}
    catch(recovery){throw Object.assign(Error('Runtime rebind could not verify recovery. Keep all managed processes stopped.'),{code:'RUNTIME_REBIND_RECOVERY_REQUIRED',cause:recovery});}
    throw failure;
  }
}
export const runtimeRebindError=(code,message)=>err(code,message);
