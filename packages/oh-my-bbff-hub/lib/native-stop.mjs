import {randomBytes} from 'node:crypto';
import {lstat,readFile,unlink,writeFile} from 'node:fs/promises';
import {waitProcessExit} from './native-handle.mjs';
const files=(paths,generation)=>{const base=paths.generation(generation).receipt.slice(0,-5);return {key:base+'.shutdown-key',endpoint:base+'.shutdown.json'};};
async function readSmall(file){
  try{const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>1024)throw Error('Unsafe private shutdown receipt');return await readFile(file,'utf8');}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function initShutdown(paths,generation){
  const {key,endpoint}=files(paths,generation), secret=randomBytes(32).toString('base64url');
  await writeFile(key,secret,{flag:'wx',mode:0o600});
  return {BBFF_SHUTDOWN_SECRET:secret,BBFF_SHUTDOWN_ENDPOINT:endpoint};
}
export async function retireShutdown(paths,generation){
  for(const file of Object.values(files(paths,generation)))await unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
}
export async function requestDshShutdown(paths,row,{request=fetch}={}){
  const {key,endpoint}=files(paths,row.launch.generation);
  const secret=await readSmall(key);if(secret===null)return {legacy:true,ack:false};
  if(!/^[A-Za-z0-9_-]{43}$/.test(secret))throw Error('Invalid private shutdown key');
  const text=await readSmall(endpoint);if(text===null)return {legacy:false,ack:false};
  const v=JSON.parse(text);if(v.pid!==row.process.pid||!Number.isInteger(v.port)||v.port<=0||v.port>65535||v.port===row.backendPort)throw Error('Invalid private shutdown endpoint');
  try{const r=await request(`http://127.0.0.1:${v.port}/shutdown`,{method:'POST',headers:{Authorization:'Bearer '+secret},redirect:'manual',signal:AbortSignal.timeout(2000)});
    await r.body?.cancel();return {legacy:false,ack:r.status===202};
  }catch{return {legacy:false,ack:false};}
}

function descendants(handles,parent,expected){
  const table=handles.scan('stop-descendants'), owned=new Map([[parent.pid,parent]]), children=[];
  // The old parent handle pins its identity. Add only chronological child
  // edges and hold those exact objects across the shutdown wait.
  try{
    for(let changed=true;changed;){
      changed=false;
      for(const entry of table){
        const host=owned.get(entry.parentPid);if(!host||owned.has(entry.pid))continue;
        let child;
        try{
          child=handles.open(entry.pid);if(!child?.active()||BigInt(child.filetime)<BigInt(host.filetime))continue;
          const meta=child.metadata();if(meta.parentPid!==host.pid||meta.ownerId!==expected.ownerId||meta.sessionId!==expected.sessionId)continue;
          const stop=handles.open(child.pid,{filetime:child.filetime,signal:true});if(!stop)continue;
          children.push(stop);owned.set(child.pid,stop);changed=true;
        }catch{/* No verified descendant handle: leave that branch alone. */}
        finally{child?.close();}
      }
    }
    return children.reverse();
  }catch(e){for(const child of children)child.close();throw e;}
}

/** Stop only a previously attested birth, never an unverified or reused PID. */
export async function stopDshHandle({handles,row,filetime,requestGrace,wait=waitProcessExit,graceMs=8000,forceMs=5000,sweep=true}){
  const {process:expected}=row;
  const h=handles.open(expected.pid,{filetime,creationKey:expected.creationKey,signal:true});
  if(!h)return {mode:'gone'};
  let children=[];
  try{
    if(!h.active())return {mode:'gone'};
    let grace;
    try{grace=await requestGrace();}catch{/* Malformed/unreadable endpoint: never send another request. */}
    if(grace?.ack===true&&await wait(h,graceMs))return {mode:'graceful'};
    if(!h.active())return {mode:grace?.ack===true?'graceful':'gone'};
    let warning;
    if(sweep)try{children=descendants(handles,h,expected);}catch{warning='Descendant scan failed; a child process may still be running.';}
    h.terminate();if(!await wait(h,forceMs))throw Error('Verified DSH handle did not exit');
    // Give stdio children time to observe their owner's EOF before fallback.
    const results=await Promise.allSettled(children.map(async child=>{
      try{if(await wait(child,400))return;child.terminate();if(!await wait(child,forceMs))throw Error('Descendant did not exit');}
      finally{child.close();}
    }));
    children=[];
    if(results.some(r=>r.status==='rejected'))warning='Could not verify cleanup of all descendants; a child process may still be running.';
    return {mode:grace?.legacy?'legacy-forced':'forced',...(warning?{warning}:{})};
  }finally{try{for(const child of children)child.close();}finally{h.close();}}
}
