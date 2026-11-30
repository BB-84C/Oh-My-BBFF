import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, readFile, rename as renameFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const privateMode = 0o600;
const createOptions = {flag:'wx',mode:privateMode};
const denied=error=>process.platform==='win32'&&error.code==='EPERM';
const contended=error=>error.code==='EEXIST'||denied(error);
const unreadable=Symbol('lock record temporarily unreadable');
const missingOk = async path => { try { await unlink(path); } catch (e) { if(e.code!=='ENOENT') throw e; } };
const dropSync=path=>{try{unlinkSync(path);}catch(e){if(e.code!=='ENOENT')throw e;}};
export async function writeFileAtomic(file, content, { rename = renameFile } = {}) {
  const tmp = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  await writeFile(tmp, content, createOptions);
  try {
    for(let i=0;;i++) {
      try { await rename(tmp,file); return; }
      catch(e) { if(process.platform!=='win32'||i>=8||!['EACCES','EBUSY','EPERM'].includes(e.code)) throw e; }
      await sleep(Math.min(20*2**i,200));
    }
  } finally {await missingOk(tmp);}
}

async function readLock(path) {
  try{if(!(await lstat(path)).isFile())throw Error('Unsafe storage lock');return await readFile(path,'utf8');}
  catch(e){if(e.code==='ENOENT')return undefined;if(denied(e))return unreadable;throw e;}
}
function recordSync(path){
  try{if(!lstatSync(path).isFile())throw Error('Unsafe storage lock');return readFileSync(path,'utf8');}
  catch(e){if(e.code==='ENOENT')return undefined;if(denied(e))return unreadable;throw e;}
}
function exited(record, kill) {
  if(typeof record!=='string'||!/^\d+\n$/.test(record))return false;
  const pid=Number(record);
  if(pid<=0||pid>2147483647||pid===process.pid)return false;
  try{kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}
}

// Claim slots are ordered for each exact lock record. Do not unlink another
// claimant's record. If its PID is proven gone and bytes still match, advance
// to the next exclusive slot. Dead slots are never removed by this protocol,
// so two reapers cannot unlock through different live slots. A complete claim
// is published by linking a private, already-written PID file into the slot;
// a crash before publication cannot leave an ownerless slot.
function* claims(lock,record) {
  const base=`${lock}.takeover-${createHash('sha256').update(record).digest('hex').slice(0,16)}`;
  yield base;
  for(let i=1;Number.isSafeInteger(i);i++)yield `${base}-${i}`;
}
async function publishClaim(path,owner){
  const tmp=`${path}.${randomBytes(12).toString('hex')}.tmp`;
  try{await writeFile(tmp,owner,createOptions);}
  catch(e){if(denied(e))return false;throw e;}
  try{await link(tmp,path);return true;}
  catch(e){if(contended(e))return false;throw e;}
  finally{
    // The published slot, if any, has its own name. Do not invalidate a
    // successful acquisition merely because Windows cannot remove the temp.
    try{await missingOk(tmp);}catch(e){if(!denied(e))throw e;}
  }
}
function publishClaimSync(path,owner){
  const tmp=`${path}.${randomBytes(12).toString('hex')}.tmp`;
  try{writeFileSync(tmp,owner,createOptions);}
  catch(e){if(denied(e))return false;throw e;}
  try{linkSync(tmp,path);return true;}
  catch(e){if(contended(e))return false;throw e;}
  finally{try{dropSync(tmp);}catch(e){if(!denied(e))throw e;}}
}
async function release(path,owner){
  for(let i=0;i<8;i++){
    try{
      const record=await readLock(path);
      if(record===owner)await missingOk(path);
      if(record!==unreadable)return;
    }catch(e){if(!denied(e))throw e;}
    await sleep(Math.min(20*2**i,200));
  }
  throw Error(`Timed out releasing storage lock: ${path}`);
}
function releaseSync(path,owner){
  const record=recordSync(path);
  if(record===unreadable)throw Error(`Cannot read storage lock during release: ${path}`);
  if(record===owner)dropSync(path);
}

async function takeOver(lock,kill,owner,deadline) {
  const record=await readLock(lock);
  if(!exited(record,kill))return false;
  for(const claim of claims(lock,record)){
    if(performance.now()>=deadline)return false;
    if(await publishClaim(claim,owner)){
      try{
        if(await readLock(lock)!==record||!exited(record,kill))return false;
        await missingOk(lock);return true;
      }catch(e){if(denied(e))return false;throw e;}
      finally{await release(claim,owner);}
    }
    const previous=await readLock(claim);
    if(!exited(previous,kill)||(await readLock(claim))!==previous)return false;
  }
  return false;
}

export async function withFileLock(file, fn, { kill=process.kill, waitMs=2000 } = {}) {
  const lock=file+'.lock', owner=`${process.pid}\n`, deadline=performance.now()+waitMs;
  let delay=20, last;
  for(;;){
    try{await writeFile(lock,owner,createOptions);break;}
    catch(e){if(!contended(e))throw e;last=e;}
    // An EPERM on create or observation is ambiguous on Windows. Retry under
    // the same bounded deadline every time; it is never evidence of an exit.
    if(await takeOver(lock,kill,owner,deadline))continue;
    if(performance.now()>=deadline)throw Error(`Timed out acquiring lock: ${lock}`,{cause:last});
    await sleep(Math.min(delay,Math.max(1,deadline-performance.now())));delay=Math.min(delay*2,200);
  }
  try{return await fn();}finally{await release(lock,owner);}
}

function takeOverSync(lock,kill,owner){
  const record=recordSync(lock);
  if(!exited(record,kill))return;
  for(const claim of claims(lock,record)){
    if(publishClaimSync(claim,owner)){
      try{if(recordSync(lock)===record&&exited(record,kill))dropSync(lock);}
      catch(e){if(!denied(e))throw e;}
      finally{releaseSync(claim,owner);}
      return;
    }
    const previous=recordSync(claim);
    if(!exited(previous,kill)||recordSync(claim)!==previous)return;
  }
}

// Immediate, nonwaiting compatibility path for Memory's synchronous transaction.
export function withFileLockSync(file,fn,{kill=process.kill}={}){
  const lock=`${file}.lock`, owner=`${process.pid}\n`;
  const tryCreate=()=>{try{writeFileSync(lock,owner,createOptions);return true;}catch(e){if(contended(e))return false;throw e;}};
  if(!tryCreate()){
    takeOverSync(lock,kill,owner);
    if(!tryCreate())throw Error(`Storage lock busy: ${lock}`);
  }
  try{const result=fn();if(result&&typeof result.then==='function')throw Error('Synchronous storage callback must not return a Promise');return result;}
  finally{releaseSync(lock,owner);}
}
