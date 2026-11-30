import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, rename as renameFile, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const privateMode = 0o600;
const missingOk = async path => { try { await unlink(path); } catch (e) { if(e.code!=='ENOENT') throw e; } };
export async function writeFileAtomic(file, content, { rename = renameFile } = {}) {
  const tmp = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  await writeFile(tmp, content, {flag:'wx',mode:privateMode});
  try {
    for(let i=0;;i++) {
      try { await rename(tmp,file); return; }
      catch(e) { if(process.platform!=='win32'||i>=8||!['EACCES','EBUSY','EPERM'].includes(e.code)) throw e; }
      await sleep(Math.min(20*2**i,200));
    }
  } finally {await missingOk(tmp);}
}
async function isPresent(path) {try{await lstat(path);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function readLock(path) {try{if(!(await lstat(path)).isFile())throw Error('Unsafe storage lock');return await readFile(path,'utf8');}catch(e){if(e.code==='ENOENT')return;throw e;}}
function exited(record, kill) {
  if(!/^\d+\n$/.test(record))return false;
  const pid=Number(record);
  if(pid<=0||pid>2147483647||pid===process.pid)return false;
  try{kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}
}
async function takeOver(lock,kill) {
  const record=await readLock(lock);
  if(!record||!exited(record,kill))return false;
  const claim=`${lock}.takeover-${createHash('sha256').update(record).digest('hex').slice(0,16)}`;
  try{await writeFile(claim,`${process.pid}\n`,{flag:'wx',mode:privateMode});}
  catch(e){if(e.code==='EEXIST'||(e.code==='EPERM'&&await isPresent(claim)))return false;throw e;}
  try{if(await readLock(lock)!==record||!exited(record,kill))return false;await missingOk(lock);return true;}
  finally{await missingOk(claim);}
}
export async function withFileLock(file, fn, { kill=process.kill, waitMs=2000 } = {}) {
  const lock=file+'.lock', deadline=performance.now()+waitMs;
  let delay=20, unconfirmedPermissionRetry=false;
  for(;;){
    try{await writeFile(lock,`${process.pid}\n`,{flag:'wx',mode:privateMode});break;}
    catch(e){
      if(e.code==='EPERM'&&process.platform==='win32'&&!await isPresent(lock)&&!unconfirmedPermissionRetry){unconfirmedPermissionRetry=true;continue;}
      if(e.code!=='EEXIST'&&(e.code!=='EPERM'||!await isPresent(lock)))throw e;
    }
    if(await takeOver(lock,kill))continue;
    if(performance.now()>=deadline)throw Error(`Timed out acquiring lock: ${lock}`);
    await sleep(Math.min(delay, Math.max(1,deadline-performance.now())));delay=Math.min(delay*2,200);
  }
  try{return await fn();}finally{if(await readLock(lock)===`${process.pid}\n`)await missingOk(lock);}
}

// Immediate, nonwaiting compatibility path for Memory's synchronous transaction.
// Both adapters use the same lock filename, PID record, and takeover claim.
function recordSync(path){try{if(!lstatSync(path).isFile())throw Error('Unsafe storage lock');return readFileSync(path,'utf8');}catch(e){if(e.code==='ENOENT')return;throw e;}}
const dropSync=path=>{try{unlinkSync(path);}catch(e){if(e.code!=='ENOENT')throw e;}};
export function withFileLockSync(file,fn,{kill=process.kill}={}){
  const lock=`${file}.lock`, owner=`${process.pid}\n`, options={flag:'wx',mode:privateMode};
  const tryCreate=path=>{try{writeFileSync(path,owner,options);return true;}catch(e){if(e.code==='EEXIST'||e.code==='EPERM'&&recordSync(path)!==undefined)return false;throw e;}};
  if(!tryCreate(lock)){
    const record=recordSync(lock);
    if(record&&exited(record,kill)){
      const claim=`${lock}.takeover-${createHash('sha256').update(record).digest('hex').slice(0,16)}`;
      if(!tryCreate(claim))throw Error('Storage lock takeover busy');
      try{if(recordSync(lock)===record&&exited(record,kill))dropSync(lock);}finally{dropSync(claim);}
    }
    if(!tryCreate(lock))throw Error(`Storage lock busy: ${lock}`);
  }
  try{const result=fn();if(result&&typeof result.then==='function')throw Error('Synchronous storage callback must not return a Promise');return result;}
  finally{if(recordSync(lock)===owner)dropSync(lock);}
}
