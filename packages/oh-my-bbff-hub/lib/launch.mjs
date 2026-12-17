import {profilePackageEnv} from './profile-package-store.mjs';
import {competingWritersMessage} from './writer-diagnostics.mjs';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { get as httpGet } from 'node:http';
import { createHash } from 'node:crypto';
import { realpath, lstat, open, readFile, writeFile, stat, unlink } from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {checkModelStartup,verifyUserProviderOverlays} from './model-startup.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BACKEND_RESERVED_PORTS,isHubProfile } from './hub-paths.js';
import { platformAdapter, sameIdentity } from './platform.mjs';
import {linuxGenerations} from './linux-generation.mjs';
import {darwinGenerations} from './darwin-generation.mjs';
import {darwinParentMatches} from './darwin-native.mjs';
import {verifyDarwinStorage} from './darwin-platform.mjs';
import {samePath} from './path-identity.mjs';
import {linuxBirthOrder} from './linux-process.mjs';
import {verifyLinuxStorage} from './linux-platform.mjs';
import {generationHandles} from './generation-handle.mjs';
import {portIsFree} from './service.mjs';
import {makeNativeHealthProbe,nativeSigningKey,parseLaunchToken} from './native-handshake.mjs';
import {initShutdown,requestDshShutdown,retireShutdown,stopDshHandle} from './native-stop.mjs';
const exec=promisify(execFile);
const nodeFloor='^24.22.3 || >=26.13.1', dsh03=version=>/^0\.3\.\d+(?:[-+][\w.+-]+)?$/.test(version??'');
export function supportsDsh03Node(version){
  const m=/^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(version??'');if(!m)return false;
  const [major,minor,patch]=m.slice(1).map(Number);
  return major===24&&(minor>22||minor===22&&patch>=3)||major>26||major===26&&(minor>13||minor===13&&patch>=1);
}
async function installedDshVersion(bin){
  try{
    const root=dirname(dirname(bin)), file=resolve(root,'package.json'), st=await lstat(file);
    if(!st.isFile()||st.isSymbolicLink()||st.size>1024*1024)return null;
    const pkg=JSON.parse(await readFile(file,'utf8'));
    return pkg.name==='@deepseek-ai/dsh'&&typeof pkg.bin?.dsh==='string'&&await realpath(resolve(root,pkg.bin.dsh))===bin?pkg.version:null;
  }catch{return null;}
}
const {entryPath,launchShim:shim}=platformAdapter();
export {entryPath};
const digest=s=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
const validNativeCookie=cookie=>/^dsh-auth-[\w-]+=[\w.-]+;/i.test(cookie??'')&&/;\s*Path=\/(?:;|$)/i.test(cookie)&&/;\s*HttpOnly(?:;|$)/i.test(cookie)&&!/;\s*Domain=/i.test(cookie);
export const redactLog=text=>text.replace(/([?&]token=)[^&\s"']+/gi,'$1[redacted]').replace(/(\b(?:authorization\s*:\s*bearer|api[_ -]?key|auth[_ -]?token)\s*[:=]?\s+)[^\s"']+/gi,'$1[redacted]');
export {parseLaunchToken};
export function generationOverlay({stock,admin,partition}){
  return admin??(!stock?partition?.overlay:undefined)??'[]\n';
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
  if(record.platform==='linux')return record.executable===spec.exe&&Array.isArray(record.argv)&&record.argv.length===spec.args.length+1&&record.argv[0]===spec.exe&&spec.args.every((arg,i)=>record.argv[i+1]===arg);
  if(record.platform==='darwin')return Array.isArray(record.argv)&&record.argv.length===spec.args.length+1&&samePath(record.executable,spec.exe,'darwin')&&samePath(record.argv[0],spec.exe,'darwin')&&spec.args.every((arg,i)=>record.argv[i+1]===arg);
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
export function createLaunchOps({paths,hubPort,adapter,entry,dshNode=process.execPath,env=process.env,heapMiB,authorities=[],overlayFiles=[],peer,excludePorts=()=>[],stablePort=false,stock=false,partitionSpec,privateProbe,spawnEnv,retireGeneration,retainHandles=false,stockOverlay,modelContext=async()=>({}),onModelBlockers=()=>{}}){
  let resolved, lastLog=null, cachedToken=null, nativeHealth;
  const conflict=(reason)=>({state:'conflict',reason});
  const profile=paths.profile??'web', linux=adapter.platform==='linux', mac=adapter.platform==='darwin', posix=linux||mac;
  const preload=posix?fileURLToPath(new URL('./linux-dsh-shutdown.cjs',import.meta.url)):adapter.launchShim??shim;
  const childEnv={...env,DSH_HOME:paths.home};
  const managedActors=posix?(mac?darwinGenerations:linuxGenerations)({paths,adapter,matches:matchesSpec}):null;
  async function resolveNative({refresh=false}={}){
    if(resolved&&!refresh)return resolved;
    // Keep the last verified pair published while a refresh is in flight.
    const bin=await (adapter.entryPath??entryPath)(entry??env.DSH_BIN),exe=await realpath(resolve(dshNode));
    const options={cwd:paths.cwd,env:childEnv,windowsHide:true,timeout:8000};
    let engineChecked=false;
    async function verifyEngine(){
      let node='';try{node=(await exec(exe,['--version'],options)).stdout.trim();}catch{}
      if(!supportsDsh03Node(node)){
        const found=/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(node)?`Node ${node}`:'an unverified Node version';
        const message=`The selected launcher uses ${found}. DSH 0.3 requires Node ${nodeFloor}. Select a supported Node and retry.`;
        throw Object.assign(Error(message),{code:'START_NODE_UNSUPPORTED',status:409,startDetail:message});
      }
      engineChecked=true;
    }
    // Check the registered runtime's package first so an incompatible Node
    // need not load the 0.3 CLI at all just to state its version.
    if(dsh03(await installedDshVersion(bin)))await verifyEngine();
    const version=(await exec(exe,[bin,'--version'],options)).stdout.trim();
    if(!/\b0\.2\.[2-9]\b|\b0\.[3-9]\.\d/.test(version))throw Object.assign(Error('Unsupported DSH version for launcher overlay'),{code:'START_RUNTIME_UNSUPPORTED'});
    if(dsh03(version)&&!engineChecked)await verifyEngine();
    return resolved={entry:bin,exe};
  }
  async function checkComposition(files,partition,previous=[],{preview=false}={}){
    const context=await modelContext();
    const user=stock?[]:overlayFiles;
    await verifyUserProviderOverlays(user);
    const bin=await resolveNative(), args=['--require',preload,bin.entry,'--profile',profile,...files.flatMap(p=>['--patch',p]),'--dump-config'];
    let dump;
    try{
      const env=await profilePackageEnv(paths.profileDir,childEnv);
      dump=(await exec(bin.exe,args,{cwd:paths.cwd,env,windowsHide:true,timeout:25000,maxBuffer:4**20})).stdout;
    }catch{throw Object.assign(Error('Hub could not verify the next DSH configuration. Check the profile and its overlays.'),{code:'MODEL_COMPOSITION_UNVERIFIED',status:409});}
    partition?.assertComposition?.(dump);
    if(posix){
      await (mac?verifyDarwinStorage:verifyLinuxStorage)(dump,{home:paths.home,profileDir:paths.profileDir,expected:partition?.storageRoot});
      if(!preview){const advisory=await adapter.manager.checkEnvironment(dump,mac?{PATH:childEnv.PATH,DSH_HOME:paths.home,HOME:adapter.manager.userHome}:undefined);if(advisory)process.emitWarning(advisory.message,{code:advisory.code});}
    }
    return checkModelStartup(dump,{paths,overlayFiles:user,...context,previous});
  }
  async function verifyNextLaunch(row){
    await resolveNative({refresh:true});
    const previous=row?.lastModelProviders?.ids??[];
    const partition=await partitionSpec?.({preview:true}), admin=stock?await stockOverlay?.():null;
    const common=stock?[]:overlayFiles;
    if(stock&&!admin)return void await checkComposition(common,partition,previous,{preview:true});
    const preview=paths.generation(randomUUID()).overlay;
    await writeFile(preview,generationOverlay({stock,admin,partition}),{mode:0o600,flag:'wx'});
    try{await checkComposition(partition?[...common,preview]:[preview,...common],partition,previous,{preview:true});}
    finally{await unlink(preview).catch(()=>{});}
  }
  async function unverified(list,owned){
    const parents=new Map((list.parents??[]).map(x=>[x.pid,x]));
    const precedes=(parent,child)=>mac?darwinParentMatches(parent,child):linux?linuxBirthOrder(parent.creationKey,child.creationKey):parent.creationKey<=child.creationKey;
    function descendant(candidate){
      if(!owned||!candidate.creationKey)return false;
      let id=candidate.pid,born=candidate.creationKey;
      const visited=new Set();
      while(!visited.has(id)){
        visited.add(id);const p=parents.get(id);
        if(!p?.creationKey||p.creationKey!==born)return false;
        if(p.parentPid===owned.pid)return precedes(owned,p);
        id=p.parentPid;const parent=parents.get(id);
        if(!parent?.creationKey||!precedes(parent,p))return false;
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
  const occupied=async reason=>{
    let list;try{list=await adapter.inventory(reason);}catch(e){throw Object.assign(Error(`${linux?'Linux':mac?'macOS':'Windows'} could not verify the current DSH writers.`),{code:'START_CENSUS_UNAVAILABLE',cause:e});}
    const competing=await unverified(list);
    if(list.uninspectablePids?.length||competing.length)throw Object.assign(Error(competingWritersMessage(competing,list.uninspectablePids)),{code:'CONFLICT',startDetail:competingWritersMessage(competing.slice(0,1),list.uninspectablePids?.slice(0,1)??[])});
    return list;
  };
  async function receipt(row){
    const p=paths.generation(row.launch.generation).receipt;
    const info=await lstat(p);if(!info.isFile()||info.isSymbolicLink())throw Error('Invalid launch receipt');
    const r=JSON.parse(await readFile(p,'utf8'));
    if(r.generation!==row.launch.generation||r.home!==paths.home||r.port!==row.backendPort||digest(r)!==row.launch.specDigest||r.activationDigest!==row.launch.activationDigest||r.storageRoot!==row.launch.storageRoot||JSON.stringify(r.providerIds)!==JSON.stringify(row.launch.modelProviderIds))throw Error('Launch receipt disagrees with the saved generation');
    return r;
  }
  const validDirectToken=token=>/^[A-Za-z0-9_-]{43}$/.test(token??'');
  const probeNative=makeNativeHealthProbe();
  async function handshake(row,{diagnose=false,skipHealth=false,timeoutMs,signal}={}){
    if(privateProbe&&!skipHealth)return {state:'retry'};
    const gen=row.launch.generation;let result={state:'retry'}, reason='launch-log';
    if(!skipHealth&&nativeHealth?.gen!==gen)nativeHealth={gen,verified:false,retries:0};
    const health=skipHealth?null:nativeHealth;
    try{
      const request=diagnose?async(url,options)=>{
        try{const r=await fetch(url,signal?{...options,signal:AbortSignal.any([options.signal,signal])}:options);reason=r.status>=500?'backend-unavailable':r.status===401?'native-auth-rejected':'signed-response';return r;}
        catch(e){reason=e?.name==='TimeoutError'||options.signal?.aborted?'timeout':'transport';throw e;}
      }:undefined;
      result=await probeNative({generation:`${gen}:${row.process?.pid??''}:${row.process?.creationKey??''}`,port:row.backendPort,timeoutMs,request,
        readToken:async()=>{
          if(cachedToken?.gen!==gen||!cachedToken.token)cachedToken={gen,token:parseLaunchToken(await readHead(paths.generation(gen).log),row.backendPort)};
          return cachedToken.token;
        },readKey:()=>nativeSigningKey(paths.home)});
    }catch{/* incomplete startup/credentials remain unverified */}
    if(health){
      if(result.state==='retry')health.retries=Math.min(3,health.retries+1);
      else{health.verified=result.state==='verified';health.retries=0;}
    }
    return diagnose&&result.state!=='verified'?{...result,reason:result.reason??reason}:result;
  }
  const actors=adapter.handles&&generationHandles({paths,handles:adapter.handles,prove:handshake,retained:retainHandles});
  const lifecycle=managedActors??actors;
  return {
    handshake,handle:row=>lifecycle?.held(row),close:()=>lifecycle?.close(),
    allowRecovery:()=>managedActors?.allowRecovery(),
    async retire(row){await lifecycle?.retire(row);if(lifecycle)await retireShutdown(paths,row.launch.generation);await retireGeneration?.(row.launch.generation);},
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
    async preflight(row){
      if(!adapter.supported||!lifecycle)throw Object.assign(Error('UNSUPPORTED: child lifecycle requires Windows process handles or a Linux user manager'),{code:'UNSUPPORTED'});
      const own=await occupied(row?.retry?.consecutiveFailures?'launch-retry':'launch');
      if(!(await stat(paths.profileDir)).isDirectory())throw Object.assign(Error('An existing DSH web profile is required'),{code:'START_PROFILE_UNAVAILABLE'});
      await resolveNative({refresh:true});
      return own;
    },
    verifyNextLaunch,
    async attestPeer(row,candidate,expected,{requireListener=true}={}){
      if(expected&&(row?.launch?.activationDigest!==expected.activationDigest||row?.launch?.storageRoot!==expected.storageRoot))return false;
      // A matching PID is not enough: verify the saved birth, owner/session,
      // actual executable/argv, and immutable launch receipt for this profile.
      if(!row?.launch||!sameIdentity(row.process,candidate))return false;
      try{
        if(!matchesSpec(candidate,await receipt(row)))return false;
        const proof=posix?await managedActors.adopt(row,{...await receipt(row),digest:row.launch.specDigest}):await actors.adopt(row);if(proof.state!=='owned')return false;
        return !requireListener||paths.profile==='bbff-dreaming'||(await handshake(row)).state==='verified';
      }catch{return false;}
    },
    async prepare(generation,row){
      const port=stablePort&&row.backendPort!==null?row.backendPort:await freePort([...BACKEND_RESERVED_PORTS,hubPort,row.publicPort,...excludePorts()]);
      if(stablePort&&!await portIsFree(port))throw Object.assign(Error('Assigned backend port is not available'),{code:'PORT_CONFLICT'});
      const files=paths.generation(generation);
      const partition=await partitionSpec?.();
      const admin=stock?await stockOverlay?.():null;
      const common=stock?(admin?[files.overlay]:[]):overlayFiles;
      if(posix)await adapter.filesystem(partition?.storageRoot??paths.home);
      // A Darwin slot is useful only for the exact, never-reused generation argv.
       // Even stock escape keeps a private empty patch when it has no admin patch.
       const launchFiles=mac&&stock&&!admin?[files.overlay]:common;
       const argv=buildArgv({shim:preload,entry:resolved.entry,overlay:stock||partition?null:files.overlay,port,heapMiB,authorities:typeof authorities==='function'?authorities():authorities,profile,overlayFiles:partition&&!stock?[...launchFiles,files.overlay]:launchFiles});
      const spec={generation,home:paths.home,port,exe:resolved.exe,args:argv,...(partition?.activationDigest?{activationDigest:partition.activationDigest,storageRoot:partition.storageRoot}:{})};
      if(mac||!stock||admin)await writeFile(files.overlay,generationOverlay({stock,admin,partition}),{mode:0o600,flag:'wx'});
      const compositionFiles=stock?launchFiles:partition?[...common,files.overlay]:[files.overlay,...common];
      try{spec.providerIds=(await checkComposition(compositionFiles,partition,row.lastModelProviders?.ids??[])).providerIds;onModelBlockers(null);}
      catch(error){onModelBlockers(error);throw error;}
      await writeFile(files.receipt,JSON.stringify(spec)+'\n',{mode:0o600,flag:'wx'});
      lastLog=generation;cachedToken=null;nativeHealth=null;
      return {...spec,digest:digest(spec)};
    },
    async spawn(spec){
      const fd=await open(paths.generation(spec.generation).log,'wx',0o600);
      try{
        const env={...await profilePackageEnv(paths.profileDir,childEnv,{onUnverified:code=>process.emitWarning('Recorded pnpm store could not be verified. Starting DSH without a store override.',{code})}),...(spawnEnv?await spawnEnv(spec):{}),...await initShutdown(paths,spec.generation)};
        if(posix)return await managedActors.spawn(spec,env);
        const child=spawn(spec.exe,spec.args,{cwd:paths.cwd,env,windowsHide:true,detached:true,stdio:['ignore',fd.fd,fd.fd]});
        await once(child,'spawn');
        try{return await actors.recordSpawn(spec,child.pid,identity=>matchesSpec(identity,spec));}
        catch(error){
          // An uncaptured child is never signalled by bare PID. Leave its
          // launch intent for reconciliation until its exit is verified.
          child.once('error',()=>{});child.kill();throw error;
        }finally{child.unref();}
      }finally{await fd.close();}
    },
    async reconcile(row){
      if(!row.launch)return {state:'gone'};
      const spec=await receipt(row);lastLog=spec.generation;
      if(posix)return await managedActors.adopt(row,{...spec,digest:row.launch.specDigest});
      if(!actors)return {state:'unknown',reason:'Windows process handles are unavailable'};
      if(row.process)return await actors.adopt(row);
      // A crash after spawn may leave an intent without a PID. This recovery
      // scan must postdate the intent; an earlier advisory sample cannot clear it.
      const list=await adapter.inventory('launch-recovery');
      if(!list?.sessionId||list.uninspectablePids?.length)return {state:'unknown',reason:'Cannot verify all possible DSH processes'};
      const ours=list.processes.filter(x=>matchesSpec(x,spec));
      if(ours.length===1&&ours[0].ownerId===list.ownerId&&ours[0].sessionId===list.sessionId&&/^\d+$/.test(ours[0].creationKey??'')){
        const createdMs=Number((BigInt(ours[0].creationKey)-621355968000000000n)/10000n);
        if(createdMs>=Date.parse(row.launch.preparedAtUtc)-1000)return await actors.adopt({...row,process:ours[0]});
      }
      // A proven exited generation is cleared. Preflight still rejects foreign
      // writers before any replacement can be started.
      if(ours.length)return conflict('Unverified process still matches the saved launch');
      return {state:'gone',code:'LAUNCH_NOT_OBSERVED'};
    },
    async terminate(expected,row){
      if(!lifecycle||!sameIdentity(expected,row?.process))throw Error('DSH stop no longer matches the saved generation');
      if(posix)return managedActors.stop(row,{...await receipt(row),digest:row.launch.specDigest});
      return stopDshHandle({handles:adapter.handles,row,filetime:await actors.birth(row),requestGrace:()=>requestDshShutdown(paths,row)});
    },
    async probe(row,identity){
      const gen=row.launch.generation,origin=`http://127.0.0.1:${row.backendPort}`;
      const sample={rss:Number.isFinite(identity.rss)?identity.rss:null,healthy:false};
      if(privateProbe)return {...sample,healthy:await privateProbe(origin,row,identity)};
      const verified=nativeHealth?.gen===gen&&nativeHealth.verified;
      if(verified&&nativeHealth.retries>=3)return {...sample,outageConfirmed:true};
      return {...sample,healthy:verified};
    },
    async exchangeAt(row,authority,verified){
      const token=parseLaunchToken(await readHead(paths.generation(row.launch.generation).log),row.backendPort);
      if(!token||!(verified?verified():(await handshake(row)).state==='verified'))return null;
      return new Promise((resolve,reject)=>{
        const req=httpGet({hostname:'127.0.0.1',port:row.backendPort,path:'/?token='+token,headers:{Host:authority},signal:AbortSignal.timeout(2500)},res=>{
          res.resume();const cookies=res.headers['set-cookie']??[], cookie=cookies[0];
          resolve(res.statusCode===303&&res.headers.location==='./'&&cookies.length===1&&validNativeCookie(cookie)?cookie:null);
        });req.on('error',cause=>reject(Error('Native sign-in request failed',{cause})));
      });
    },
    async openNative(row,verified){
      const token=parseLaunchToken(await readHead(paths.generation(row.launch.generation).log),row.backendPort);
      if(!token||!(verified?verified():(await handshake(row)).state==='verified'))return null;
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
