import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { get as httpGet } from 'node:http';
import { createHash } from 'node:crypto';
import { realpath, lstat, open, readFile, writeFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BACKEND_RESERVED_PORTS } from './hub-paths.js';
import { sameIdentity } from './windows.mjs';
import {WORKER,CONTROL_PATH,CONTROL_ENV,assertComposition,overlayFor} from './partition-launch.mjs';
const exec=promisify(execFile), shim=fileURLToPath(new URL('./no-console-window.cjs',import.meta.url));
const digest=s=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
const mobileCutoverRows=Object.freeze({
  'mobile-gateway':true,'mobile-session-hydrate':true,'directory-picker':true,
  'directory-picker-browse':false,'directory-picker-browse-ui':false
});
const pickerNames={
  'directory-picker-browse':'@deepseek-ai/dsh-host-directory-picker-browse',
  'directory-picker-browse-ui':'@deepseek-ai/dsh-client-ui-directory-picker-browse'
};
function assertCutoverComposition(dump){
  const rows=new Map();let row;
  for(const line of dump.split(/\r?\n/)){
    const id=line.match(/^- id: ([\w-]+)\s*$/)?.[1];
    if(id){row=[];rows.set(id,row);}else row?.push(line);
  }
  for(const [id,disabled] of Object.entries(mobileCutoverRows)){
    const block=rows.get(id), flag=block?.find(line=>/^  disabled: /.test(line));
    if(!block||(disabled?flag?.trim()!=='disabled: true':flag!==undefined&&flag.trim()!=='disabled: false')||pickerNames[id]&&!block.includes(`  name: '${pickerNames[id]}'`)&&!block.includes(`  name: ${pickerNames[id]}`))throw Error(`Local cutover composition mismatch: ${id}`);
  }
}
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
export function buildArgv({shim,entry,overlay,port,heapMiB,authorities=[],profile='web'}){
  if(!Number.isInteger(port)||port<1||port>65535||BACKEND_RESERVED_PORTS.includes(port))throw Error('Invalid DSH backend port');
  if(heapMiB!==undefined&&(!Number.isInteger(heapMiB)||heapMiB<128))throw Error('Invalid DSH heap limit');
  if(!['web',WORKER].includes(profile)||profile===WORKER&&authorities.length)throw Error('Dreaming worker must remain private');
  for(const auth of authorities)if(!/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(auth))throw Error('Invalid trusted authority');
  return ['--require',shim,...(heapMiB?[`--max-old-space-size=${heapMiB}`]:[]),entry,'--profile',profile,'--patch',overlay,'--host','127.0.0.1','--port',String(port),'--no-open',...(authorities.length?['--trusted-host',...authorities]:[])];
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
async function entryPath(input){
  if(input){const p=resolve(input);return realpath(/\.m?js$/i.test(p)?p:join(dirname(p),'node_modules','@deepseek-ai','dsh','lib','bin.js'));}
  const {stdout}=await exec('where.exe',['dsh'],{windowsHide:true,timeout:4000});
  for(const p of stdout.trim().split(/\r?\n/)){try{return await entryPath(p);}catch{}}
  throw Error('No npm-installed DSH entry found; specify --dsh-entry');
}
export function createLaunchOps({paths,hubPort,adapter,entry,dshNode=process.execPath,env=process.env,heapMiB,authorities=[],partition,peer,controlToken,excludePorts=()=>[],localCutover=false}){
  let resolved, lastLog=null, cachedToken=null, canaryCookie=null;
  const conflict=(reason)=>({state:'conflict',reason});
  const profile=paths.profile??'web';
  const childEnv=Object.fromEntries(Object.entries(env).filter(([k])=>!/^DSH_MOBILE_/i.test(k)&&k.toUpperCase()!==CONTROL_ENV));
  childEnv.DSH_HOME=paths.home;
  async function unverified(list,except){
    for(const x of list.processes){
      if(x.ownerId&&x.ownerId!==list.ownerId)continue;
      if(except?.(x))continue;
      if(!await peer?.(x))return true;
    }
    return false;
  }
  const occupied=async()=>{
    const list=await adapter.inventory();
    if(await unverified(list))throw Object.assign(Error('A DSH process may already share this home; stop the competing launch before using Hub'),{code:'CONFLICT'});
    return list;
  };
  async function receipt(row){
    const p=paths.generation(row.launch.generation).receipt;
    const info=await lstat(p);if(!info.isFile()||info.isSymbolicLink())throw Error('Invalid launch receipt');
    const r=JSON.parse(await readFile(p,'utf8'));
    if(r.generation!==row.launch.generation||r.home!==paths.home||r.port!==row.backendPort||digest(r)!==row.launch.specDigest||!partition&&r.activationDigest||partition&&(r.activationDigest!==row.launch.activationDigest||r.profile!==profile||r.storageRoot!==partition.storageRoot||r.activationDigest!==partition.activationDigest||digest((await readFile(paths.generation(row.launch.generation).overlay,'utf8')))!==r.overlayDigest))throw Error('Launch receipt disagrees with the saved generation');
    return r;
  }
  return {
    async preflight(){
      if(!adapter.supported)throw Object.assign(Error('UNSUPPORTED: child lifecycle requires Windows'),{code:'UNSUPPORTED'});
      await partition?.verify();
      const own=await occupied();
      if(!(await stat(paths.profileDir)).isDirectory())throw Error('An existing DSH web profile is required');
      if(!resolved){const bin=await entryPath(entry??env.DSH_BIN),exe=await realpath(resolve(dshNode));const r=await exec(exe,[bin,'--version'],{cwd:paths.cwd,env:childEnv,windowsHide:true,timeout:8000});if(!/\b0\.2\.[2-9]\b|\b0\.[3-9]\.\d/.test(r.stdout))throw Error('Unsupported DSH version for launcher overlay');resolved={entry:bin,exe};}
      return own;
    },
    async prepare(generation,row){
      const port=await freePort([...BACKEND_RESERVED_PORTS,hubPort,row.publicPort,...excludePorts()]);
      const files=paths.generation(generation);
      const overlay=partition?overlayFor(partition):localCutover?Object.entries(mobileCutoverRows).map(([id,disabled])=>`- id: ${id}\n  disabled: ${disabled}\n`).join(''):'[]\n';
      const spec={generation,home:paths.home,port,exe:resolved.exe,args:buildArgv({shim,entry:resolved.entry,overlay:files.overlay,port,heapMiB,authorities,profile}),...(partition?{profile,storageRoot:partition.storageRoot,activationDigest:partition.activationDigest,overlayDigest:digest(overlay)}:{})};
      await writeFile(files.overlay,overlay,{mode:0o600,flag:'wx'});
      if(partition||localCutover){
        const args=spec.args.slice(0,spec.args.indexOf('--host'));
        const dump=await exec(resolved.exe,[...args,'--dump-config'],{cwd:paths.cwd,env:childEnv,windowsHide:true,timeout:12000,maxBuffer:2**20});
        if(partition)assertComposition(dump.stdout,profile);
        if(localCutover)assertCutoverComposition(dump.stdout);
      }
      await writeFile(files.receipt,JSON.stringify(spec)+'\n',{mode:0o600,flag:'wx'});
      lastLog=generation;cachedToken=null;canaryCookie=null;
      return {...spec,digest:digest(spec)};
    },
    async spawn(spec){
      await partition?.verify();
      const fd=await open(paths.generation(spec.generation).log,'wx',0o600);
      try{
        const workerEnv=profile===WORKER?{...childEnv,[CONTROL_ENV]:controlToken}:childEnv;
        const child=spawn(spec.exe,spec.args,{cwd:paths.cwd,env:workerEnv,windowsHide:true,detached:true,stdio:['ignore',fd.fd,fd.fd]});
        await once(child,'spawn');child.unref();const found=await adapter.inspect(child.pid);
        return matchesSpec(found,spec)?found:null;
      }finally{await fd.close();}
    },
    async reconcile(row){
      if(!row.launch)return {state:'gone'};
      await partition?.verify();
      const spec=await receipt(row);lastLog=spec.generation;
      const list=await adapter.inventory();
      if(partition&&await unverified(list,x=>matchesSpec(x,spec)&&x.ownerId===list.ownerId&&x.sessionId===list.sessionId))return conflict('Unverified DSH competes with the commissioned home');
      if(!list.sessionId)return conflict('Not in an interactive login session');
      if(row.process){const observed=await adapter.inspect(row.process.pid);
        if(observed){return sameIdentity(row.process,observed)&&observed.ownerId===list.ownerId&&observed.sessionId===list.sessionId&&matchesSpec(observed,spec)?{state:'owned',identity:observed}:conflict('Saved PID now belongs to a different process or login session');}}
      const ours=list.processes.filter(x=>matchesSpec(x,spec));
      if(ours.length===1&&!row.process&&ours[0].ownerId===list.ownerId&&ours[0].sessionId===list.sessionId){
        const createdMs=Number((BigInt(ours[0].creationKey)-621355968000000000n)/10000n);
        if(createdMs>=Date.parse(row.launch.preparedAtUtc)-1000)return {state:'owned',identity:ours[0]};
      }
      if(ours.length||await unverified(list))return conflict('Unverified DSH remains; no replacement started');
      return {state:'gone'};
    },
    terminate:expected=>adapter.terminate(expected),
    async probe(row,identity){
      const gen=row.launch.generation,origin=`http://127.0.0.1:${row.backendPort}`;
      const sample={rss:Number.isFinite(identity.rss)?identity.rss:null,healthy:false};
      if(profile===WORKER){
        if(typeof controlToken!=='string'||await adapter.listener(row.backendPort)!==identity.pid)return sample;
        const r=await fetch(origin+CONTROL_PATH,{headers:{Authorization:'Bearer '+controlToken},signal:AbortSignal.timeout(2500),redirect:'manual'});
        if(r.status!==200){await r.body?.cancel();return sample;}
        const status=await r.json();return {...sample,healthy:status?.ok===true&&status.schedule?.available!==true};
      }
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
    async exchangeAt(row,authority){
      const token=parseLaunchToken(await readHead(paths.generation(row.launch.generation).log),row.backendPort);
      if(!token||await adapter.listener(row.backendPort)!==row.process?.pid)return null;
      return new Promise((resolve,reject)=>{
        const req=httpGet({hostname:'127.0.0.1',port:row.backendPort,path:'/?token='+token,headers:{Host:authority},signal:AbortSignal.timeout(2500)},res=>{
          res.resume();const cookies=res.headers['set-cookie']??[], cookie=cookies[0];
          resolve(res.statusCode===303&&res.headers.location==='./'&&cookies.length===1&&validNativeCookie(cookie)?cookie:null);
        });req.on('error',()=>reject(Error('Native sign-in request failed')));
      });
    },
    async openNative(row){
      const token=parseLaunchToken(await readHead(paths.generation(row.launch.generation).log),row.backendPort);
      if(!token||await adapter.listener(row.backendPort)!==row.process?.pid)return null;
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
