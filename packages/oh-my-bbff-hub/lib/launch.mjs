import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { get as httpGet } from 'node:http';
import { createHash } from 'node:crypto';
import { realpath, lstat, open, readFile, writeFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BACKEND_RESERVED_PORTS,isHubProfile } from './hub-paths.js';
import { sameIdentity } from './windows.mjs';
import {generationHandles} from './generation-handle.mjs';
import {portIsFree} from './service.mjs';
import {nativeHandshake,nativeSigningKey} from './native-handshake.mjs';
import {initShutdown,requestDshShutdown,retireShutdown,stopDshHandle} from './native-stop.mjs';
const exec=promisify(execFile), shim=fileURLToPath(new URL('./no-console-window.cjs',import.meta.url));
const digest=s=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
const validNativeCookie=cookie=>/^dsh-auth-[\w-]+=[\w.-]+;/i.test(cookie??'')&&/;\s*Path=\/(?:;|$)/i.test(cookie)&&/;\s*HttpOnly(?:;|$)/i.test(cookie)&&!/;\s*Domain=/i.test(cookie);
export const redactLog=text=>text.replace(/([?&]token=)[^&\s"']+/gi,'$1[redacted]').replace(/(\b(?:authorization\s*:\s*bearer|api[_ -]?key|auth[_ -]?token)\s*[:=]?\s+)[^\s"']+/gi,'$1[redacted]');
export function parseLaunchToken(text,port){
  for(const m of text.matchAll(/(?:^|\n)\s*dsh web:\s*(http:\/\/\S*)/g)){
    let u;try{u=new URL(m[1]);}catch{continue;}
    const token=u.searchParams.get('token');
    if(u.host===`127.0.0.1:${port}`&&u.pathname==='/'&&/^[\w-]{20,128}$/.test(token??''))return token;
  }
  return null;
}
export function buildArgv({shim,entry,overlay,overlayFiles=[],port,heapMiB,authorities=[],profile='web'}){
  if(!Number.isInteger(port)||port<1||port>65535||BACKEND_RESERVED_PORTS.includes(port))throw Error('Invalid DSH backend port');
  if(heapMiB!==undefined&&(!Number.isInteger(heapMiB)||heapMiB<128))throw Error('Invalid DSH heap limit');
  if(!isHubProfile(profile))throw Error('Invalid DSH profile');
  for(const auth of authorities)if(!/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(auth))throw Error('Invalid trusted authority');
  return ['--require',shim,...(heapMiB?[`--max-old-space-size=${heapMiB}`]:[]),entry,'--profile',profile,...(overlay?['--patch',overlay]:[]),...overlayFiles.flatMap(p=>['--patch',p]),'--host','127.0.0.1','--port',String(port),'--no-open',...(authorities.length?['--trusted-host',...authorities]:[])];
}
function argvOf(line){return [...(line??'').matchAll(/"([^"]*)"|([^\s"]+)/g)].map(x=>x[1]??x[2]);}
export function matchesSpec(record,spec){
  if(!record?.executable||!record.commandLine)return false;
  const got=argvOf(record.commandLine), expected=[spec.exe,...spec.args];
  return resolve(record.executable).toLowerCase()===resolve(spec.exe).toLowerCase()&&got.length===expected.length&&got.every((v,i)=>i===0?resolve(v).toLowerCase()===resolve(expected[i]).toLowerCase():v===expected[i]);
}
async function readHead(file,limit=65536) {
  try{const fd=await open(file,'r');try{const data=Buffer.alloc(limit),{bytesRead}=await fd.read(data,0,limit,0);return data.subarray(0,bytesRead).toString('utf8');}finally{await fd.close();}}
  catch(e){if(e.code==='ENOENT')return '';throw e;}
}
async function logTail(file,n){
  try{const fd=await open(file,'r');try{const {size}=await fd.stat(),bytes=Math.min(size,131072),data=Buffer.alloc(bytes),{bytesRead}=await fd.read(data,0,bytes,size-bytes);
    const lines=redactLog(data.subarray(0,bytesRead).toString('utf8')).trimEnd().split(/\r?\n/);if(size>bytes)lines.shift();return {lines:lines.filter(Boolean).slice(-n),truncated:size>bytes||lines.length>n};}finally{await fd.close();}}
  catch(e){if(e.code==='ENOENT')return {lines:[],truncated:false};throw e;}
}
async function freePort(exclude){
  for(let i=0;i<12;i++){
    const s=createServer();s.listen({host:'127.0.0.1',port:0,exclusive:true});await once(s,'listening');const n=s.address().port;
    await new Promise((res,rej)=>s.close(e=>e?rej(e):res()));if(!exclude.includes(n))return n;
  }throw Error('No backend port available');
}
export async function entryPath(input){
  if(input){const p=resolve(input);return realpath(/\.m?js$/i.test(p)?p:join(dirname(p),'node_modules','@deepseek-ai','dsh','lib','bin.js'));}
  const {stdout}=await exec('where.exe',['dsh'],{windowsHide:true,timeout:4000});
  for(const p of stdout.trim().split(/\r?\n/)){try{return await entryPath(p);}catch{}}
  throw Error('No npm-installed DSH entry found; specify --dsh-entry');
}
export function createLaunchOps({paths,hubPort,adapter,entry,dshNode=process.execPath,env=process.env,heapMiB,authorities=[],overlayFiles=[],peer,excludePorts=()=>[],stablePort=false,stock=false,partitionSpec,privateProbe,spawnEnv,retireGeneration,retainHandles=false}){
  let resolved, lastLog=null, cachedToken=null, canaryCookie=null, nativeHealth;
  const conflict=(reason)=>({state:'conflict',reason});
  const profile=paths.profile??'web';
  const childEnv={...env,DSH_HOME:paths.home};
  async function unverified(list,owned){
    const parents=new Map((list.parents??[]).map(x=>[x.pid,x]));
    function descendant(candidate){
      if(!owned||!candidate.creationKey)return false;
      let id=candidate.pid,born=candidate.creationKey;
      const visited=new Set();
      while(!visited.has(id)){
        visited.add(id);const p=parents.get(id);
        if(!p?.creationKey||p.creationKey!==born)return false;
        if(p.parentPid===owned.pid)return born>=owned.creationKey;
        id=p.parentPid;const parent=parents.get(id);
        if(!parent?.creationKey||parent.creationKey>born)return false;
        born=parent.creationKey;
      }
      return false;
    }
    const unknown=[];
    for(const x of list.processes){
      if(x.ownerId&&x.ownerId!==list.ownerId||sameIdentity(owned,x)||descendant(x)||await peer?.(x))continue;
      unknown.push(x);
    }
    return unknown;
  }
  const occupied=async()=>{
    const list=await adapter.inventory('launch');
    if(list.uninspectablePids?.length||(await unverified(list)).length)throw Object.assign(Error('A DSH process may already share this home; stop the competing launch before using Hub'),{code:'CONFLICT'});
    return list;
  };
  async function receipt(row){
    const p=paths.generation(row.launch.generation).receipt;
    const info=await lstat(p);if(!info.isFile()||info.isSymbolicLink())throw Error('Invalid launch receipt');
    const r=JSON.parse(await readFile(p,'utf8'));
    if(r.generation!==row.launch.generation||r.home!==paths.home||r.port!==row.backendPort||digest(r)!==row.launch.specDigest||r.activationDigest!==row.launch.activationDigest||r.storageRoot!==row.launch.storageRoot)throw Error('Launch receipt disagrees with the saved generation');
    return r;
  }
  const validDirectToken=token=>/^[A-Za-z0-9_-]{43}$/.test(token??'');
  async function handshake(row){
    if(privateProbe)return {state:'retry'};
    const gen=row.launch.generation;let result={state:'retry'};
    try{
      if(cachedToken?.gen!==gen||!cachedToken.token)cachedToken={gen,token:parseLaunchToken(await readHead(paths.generation(gen).log),row.backendPort)};
      result=await nativeHandshake({port:row.backendPort,token:cachedToken.token,secret:await nativeSigningKey(paths.home)});
    }catch{/* incomplete startup/credentials remain unverified */}
    nativeHealth={gen,healthy:result.state==='verified'};
    return result;
  }
  const actors=adapter.handles&&generationHandles({paths,handles:adapter.handles,prove:handshake,retained:retainHandles});
  let unproven;
  return {
    handshake,handle:row=>actors?.held(row),close:()=>actors?.close(),usesNativeHandles:!!actors,
    allowRecovery:()=>{unproven=null;},usesNativeHandles:!!actors,
    allowRecovery:()=>{unproven=null;},
    async retire(row){await actors?.retire(row);if(actors)await retireShutdown(paths,row.launch.generation);await retireGeneration?.(row.launch.generation);},
    hasDirectToken:row=>!!row?.launch&&cachedToken?.gen===row.launch.generation&&validDirectToken(cachedToken.token),
    async directUrl(row,verified){
      // Raw startup logs remain in the ACL-protected Hub directory. Only this
      // local-owner endpoint may return the exact native generation token.
      try{
        const path=paths.generation(row.launch.generation).log, item=await lstat(path);
        if(!item.isFile()||item.isSymbolicLink()||item.nlink!==1||await realpath(path)!==path)return null;
        if(!matchesSpec(row.process,await receipt(row)))return null;
        const token=parseLaunchToken(await readHead(path),row.backendPort);
        return validDirectToken(token)&&verified()?`http://127.0.0.1:${row.backendPort}/?token=${token}`:null;
      }catch{return null;}
    },
    async preflight(){
      if(!adapter.supported)throw Object.assign(Error('UNSUPPORTED: child lifecycle requires Windows'),{code:'UNSUPPORTED'});
      const own=await occupied();
      if(!(await stat(paths.profileDir)).isDirectory())throw Error('An existing DSH web profile is required');
      if(!resolved){const bin=await entryPath(entry??env.DSH_BIN),exe=await realpath(resolve(dshNode));const r=await exec(exe,[bin,'--version'],{cwd:paths.cwd,env:childEnv,windowsHide:true,timeout:8000});if(!/\b0\.2\.[2-9]\b|\b0\.[3-9]\.\d/.test(r.stdout))throw Error('Unsupported DSH version for launcher overlay');resolved={entry:bin,exe};}
      return own;
    },
    async attestPeer(row,candidate,expected,{requireListener=true}={}){
      if(expected&&(row?.launch?.activationDigest!==expected.activationDigest||row?.launch?.storageRoot!==expected.storageRoot))return false;
      // A matching PID is not enough: verify the saved birth, owner/session,
      // actual executable/argv, and immutable launch receipt for this profile.
      if(!row?.launch||!sameIdentity(row.process,candidate))return false;
      try{
        if(!matchesSpec(candidate,await receipt(row)))return false;
        if(actors){const proof=await actors.adopt(row);if(proof.state!=='owned')return false;
          return !requireListener||paths.profile==='bbff-dreaming'||(await handshake(row)).state==='verified';}
        return !requireListener||await adapter.listener(row.backendPort)===candidate.pid;
      }catch{return false;}
    },
    async prepare(generation,row){
      const port=stablePort&&row.backendPort!==null?row.backendPort:await freePort([...BACKEND_RESERVED_PORTS,hubPort,row.publicPort,...excludePorts()]);
      if(stablePort&&!(actors?await portIsFree(port):await adapter.listener(port)===null))throw Error('Assigned backend port is not available');
      const files=paths.generation(generation);
      const partition=await partitionSpec?.();
      const common=stock?[]:overlayFiles;
      const argv=buildArgv({shim,entry:resolved.entry,overlay:stock||partition?null:files.overlay,port,heapMiB,authorities,profile,overlayFiles:partition&&!stock?[...common,files.overlay]:common});
      const spec={generation,home:paths.home,port,exe:resolved.exe,args:argv,...(partition?.activationDigest?{activationDigest:partition.activationDigest,storageRoot:partition.storageRoot}:{})};
      if(!stock)await writeFile(files.overlay,partition?.overlay??'[]\n',{mode:0o600,flag:'wx'});
      if(partition?.assertComposition){
        const args=['--require',shim,resolved.entry,'--profile',profile,...[...common,files.overlay].flatMap(p=>['--patch',p]),'--dump-config'];
        const {stdout}=await exec(resolved.exe,args,{cwd:paths.cwd,env:childEnv,windowsHide:true,timeout:25000,maxBuffer:4**20});
        partition.assertComposition(stdout);
      }
      await writeFile(files.receipt,JSON.stringify(spec)+'\n',{mode:0o600,flag:'wx'});
      lastLog=generation;cachedToken=null;canaryCookie=null;
      return {...spec,digest:digest(spec)};
    },
    async spawn(spec){
      const fd=await open(paths.generation(spec.generation).log,'wx',0o600);
      try{
        const env={...childEnv,...(spawnEnv?await spawnEnv(spec):{}),...(actors?await initShutdown(paths,spec.generation):{})};
        const child=spawn(spec.exe,spec.args,{cwd:paths.cwd,env,windowsHide:true,detached:true,stdio:['ignore',fd.fd,fd.fd]});
        await once(child,'spawn');
        try{const found=actors?await actors.recordSpawn(spec,child.pid):await adapter.inspect(child.pid);
          return matchesSpec(found,spec)?found:null;
        }finally{child.unref();}
      }finally{await fd.close();}
    },
    async reconcile(row){
      if(!row.launch)return {state:'gone'};
      const spec=await receipt(row);lastLog=spec.generation;
      if(actors&&row.process){
        const found=await actors.adopt(row);
        if(found.state!=='owned')return found;
        return found;
      }
      if(actors&&unproven?.generation===spec.generation&&Date.now()-unproven.at<300000)return {state:'unknown',reason:'Generation is blocked pending an ownership scan'};
      if(actors)unproven={generation:spec.generation,at:Date.now()};
      const list=await adapter.inventory('adoption');
      if(!list)return {state:'unknown',reason:'Generation is blocked until the next ownership scan'};
      if(!list.sessionId)return conflict('Not in an interactive login session');
      const report=async identity=>({state:'owned',identity,competingPids:(await unverified(list,identity)).map(x=>x.pid)});
      if(row.process){const observed=await adapter.inspect(row.process.pid);
        if(observed){
          if(!/^\d+$/.test(observed.creationKey??''))return conflict('Saved process birth could not be verified');
          if(observed.creationKey===row.process.creationKey){
            if(sameIdentity(row.process,observed)&&observed.ownerId===list.ownerId&&observed.sessionId===list.sessionId&&matchesSpec(observed,spec))return report(observed);
            return conflict('Saved process has the same birth but its identity or login session changed');
          }
        }}
      const ours=list.processes.filter(x=>matchesSpec(x,spec));
      if(ours.length===1&&!row.process&&ours[0].ownerId===list.ownerId&&ours[0].sessionId===list.sessionId&&/^\d+$/.test(ours[0].creationKey??'')){
        const createdMs=Number((BigInt(ours[0].creationKey)-621355968000000000n)/10000n);
        if(createdMs>=Date.parse(row.launch.preparedAtUtc)-1000)return report(ours[0]);
      }
      // A proven exited generation is cleared. Preflight still rejects foreign
      // writers before any replacement can be started.
      if(ours.length)return conflict('Unverified process still matches the saved launch');
      return {state:'gone'};
    },
    async terminate(expected,row){
      if(!actors)return adapter.terminate(expected);
      if(!sameIdentity(expected,row?.process))throw Error('DSH stop no longer matches the saved generation');
      return stopDshHandle({handles:adapter.handles,row,filetime:await actors.birth(row),requestGrace:()=>requestDshShutdown(paths,row)});
    },
    async probe(row,identity){
      const gen=row.launch.generation,origin=`http://127.0.0.1:${row.backendPort}`;
      const sample={rss:Number.isFinite(identity.rss)?identity.rss:null,healthy:false};
      if(privateProbe)return {...sample,healthy:await privateProbe(origin,row,identity)};
      if(actors)return {...sample,healthy:nativeHealth?.gen===gen&&nativeHealth.healthy};
      if(cachedToken?.gen!==gen){cachedToken={gen,token:parseLaunchToken(await readHead(paths.generation(gen).log),row.backendPort)};canaryCookie=null;}
      if(!cachedToken.token){cachedToken=null;return sample;}
      const signal=AbortSignal.timeout(2000);
      if(!canaryCookie){const r=await fetch(origin+'/?token='+cachedToken.token,{redirect:'manual',signal}); await r.body?.cancel();
        if(r.status!==303||r.headers.get('location')!=='./')return sample;
        canaryCookie=r.headers.get('set-cookie')?.split(';')[0];if(!canaryCookie)return sample;}
      const r=await fetch(origin+'/',{redirect:'manual',headers:{Cookie:canaryCookie},signal});
      const text=r.status===200?await r.text():(await r.body?.cancel(),'');
      if(r.status===401)canaryCookie=null;
      return {...sample,healthy:r.status===200&&text.includes('DeepSeek Harness')};
    },
    async exchangeAt(row,authority,verified){
      const token=parseLaunchToken(await readHead(paths.generation(row.launch.generation).log),row.backendPort);
      if(!token||!(verified?verified():actors?(await handshake(row)).state==='verified':await adapter.listener(row.backendPort)===row.process?.pid))return null;
      return new Promise((resolve,reject)=>{
        const req=httpGet({hostname:'127.0.0.1',port:row.backendPort,path:'/?token='+token,headers:{Host:authority},signal:AbortSignal.timeout(2500)},res=>{
          res.resume();const cookies=res.headers['set-cookie']??[], cookie=cookies[0];
          resolve(res.statusCode===303&&res.headers.location==='./'&&cookies.length===1&&validNativeCookie(cookie)?cookie:null);
        });req.on('error',cause=>reject(Error('Native sign-in request failed',{cause})));
      });
    },
    async openNative(row,verified){
      const token=parseLaunchToken(await readHead(paths.generation(row.launch.generation).log),row.backendPort);
      if(!token||!(verified?verified():actors?(await handshake(row)).state==='verified':await adapter.listener(row.backendPort)===row.process?.pid))return null;
      const location=`http://127.0.0.1:${row.backendPort}/`;
      const response=await fetch(location+'?token='+token,{redirect:'manual',signal:AbortSignal.timeout(2500)});
      await response.body?.cancel();
      const cookie=response.headers.get('set-cookie');
      if(response.status!==303||response.headers.get('location')!=='./'||!/^dsh-auth-[\w-]+=[\w.-]+;/i.test(cookie??'')||!/;\s*Path=\/(?:;|$)/i.test(cookie)||!/;\s*HttpOnly(?:;|$)/i.test(cookie)||/;\s*Domain=/i.test(cookie))return null;
      // The stock cookie is host-only and authority-named. Both servers use 127.0.0.1.
      return {location,cookie};
    },
    async log(row,n){const generation=row.launch?.generation??lastLog;if(!generation)return {generation:null,lines:[],truncated:false};return {generation,...await logTail(paths.generation(generation).log,n)};}
  };
}
