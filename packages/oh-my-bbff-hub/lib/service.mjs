import {join} from 'node:path';
import {lstat,readFile,mkdir,open,realpath} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {createServer} from 'node:net';
import {waitProcessExit} from './native-handle.mjs';
import {hubPaths,resolveDshHome} from './hub-paths.js';
import {sameIdentity,windowsAdapter} from './windows.mjs';
import {openAuth} from './auth.mjs';
import {isPort} from './state.mjs';
export const validServiceId=s=>typeof s==='string'&&/^[a-f0-9]{32}$/.test(s);
export const serviceReceipt=paths=>join(paths.run,'windows-service.json');
const PORT_ERRORS=new Set(['EACCES','EADDRINUSE','EADDRNOTAVAIL','EPERM']);
export async function recordServiceError(home,error){
  const paths=hubPaths(await realpath(home));
  for(const dir of [paths.root,paths.logs]){
    try{await mkdir(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
    const stat=await lstat(dir);if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('Unsafe Hub log directory');
  }
  const path=join(paths.logs,'hub.log'), code=PORT_ERRORS.has(error?.code)?error.code:'HUB_STARTUP_FAILED';
  const line=`${new Date().toISOString()} ${code}${isPort(error?.port)?` (port ${error.port})`:''} ${PORT_ERRORS.has(code)?'could not bind a Hub or gate listener':'check the registered profile, configuration and service prerequisites'}`;
  try{const stat=await lstat(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw Error('Unsafe Hub log file');}catch(e){if(e.code!=='ENOENT')throw e;}
  const fd=await open(path,'a',0o600);try{await fd.write(line+'\n');}finally{await fd.close();}
  return line;
}
export async function lastServiceError(home){
  const path=join(hubPaths(home).logs,'hub.log');
  try{
    const stat=await lstat(path);if(!stat.isFile()||stat.isSymbolicLink())return null;
    const fd=await open(path,'r');try{const b=Buffer.alloc(Math.min(stat.size,4096));const n=await fd.read(b,0,b.length,stat.size-b.length);return b.subarray(0,n.bytesRead).toString('utf8').trim().split('\n').at(-1)||null;}finally{await fd.close();}
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function readServiceReceipt(home){
  const receipt=serviceReceipt(hubPaths(home));
  try{const file=await lstat(receipt);if(!file.isFile()||file.isSymbolicLink()||file.size>32768)throw Error('Invalid service receipt');return JSON.parse(await readFile(receipt,'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function requestVerifiedDrain(record,{adapter,sessionCookie,request=fetch}){
  if(!sameIdentity(await adapter.inspect(record.id.pid),record.id))throw Error('Hub service identity changed');
  if(await adapter.listener(record.port)!==record.id.pid)throw Error('Hub listener ownership changed');
  const origin=`http://127.0.0.1:${record.port}`;
  const res=await request(origin+'/api/v1/hub/shutdown',{method:'POST',redirect:'manual',headers:{Origin:origin,Cookie:await sessionCookie(),'X-BBFF-Hub-Service':record.serviceId},signal:AbortSignal.timeout(5000)});
  if(res.status!==202)throw Error(`Owned Hub rejected drain (${res.status})`);
}
export function portIsFree(port){
  return new Promise((resolve,reject)=>{
    const probe=createServer();probe.once('error',error=>PORT_ERRORS.has(error.code)?resolve(false):reject(error));
    probe.listen({host:'127.0.0.1',port,exclusive:true},()=>probe.close(e=>e?reject(e):resolve(true)));
  });
}
async function handleService(action,serviceId,port,{home,handles,readReceipt,request,now,delay,sessionCookie,free}){
  const record=await readReceipt();
  const old=record?.serviceId===serviceId&&record.port===port&&record.id?.creationKey?handles.open(record.id.pid,{creationKey:record.id.creationKey,filetime:record.filetime,signal:action==='drain'}):null;
  const cookie=sessionCookie??(async()=>{const a=await openAuth(hubPaths(home),`127.0.0.1:${port}`,{initialize:false});return a.serviceCookie();});
  const origin=`http://127.0.0.1:${port}`;
  const empty={running:false,port};
  try{
    if(!old?.active()){
      if(!await free(port))throw Error('Port is occupied by an unverified service');return empty;
    }
    if(action==='status'){
      if(await free(port))return {...empty,pid:old.pid,creationKey:record.id.creationKey,listenerMissing:true};
      const r=await request(origin+'/api/v1/instances',{redirect:'manual',headers:{Origin:origin,Cookie:await cookie()},signal:AbortSignal.timeout(5000)});
      if(r.status!==200){await r.body?.cancel();throw Error('Hub authenticated status unavailable');}
      const v=await r.json();if(!Array.isArray(v.instances))throw Error('Hub authenticated status unavailable');
      if(!old.active())throw Error('Verified Hub exited during status');
      return {running:true,port,pid:old.pid,creationKey:record.id.creationKey};
    }
    if(action!=='drain')throw Error('Unknown service control');
    if(await free(port))throw Error('Hub process lives without its expected listener; refusing blind termination');
    const r=await request(origin+'/api/v1/hub/shutdown',{method:'POST',redirect:'manual',headers:{Origin:origin,Cookie:await cookie(),'X-BBFF-Hub-Service':serviceId},signal:AbortSignal.timeout(5000)});
    await r.body?.cancel();if(r.status!==202)throw Error(`Owned Hub rejected drain (${r.status})`);
    const done={...empty,stoppedPid:old.pid};
    if(await waitProcessExit(old,30000,{now,delay})){
      if(!await free(port))throw Error('An unverified listener appeared during Hub drain');return done;
    }
    const latest=await readReceipt();
    if(latest?.serviceId!==serviceId||latest.port!==port||latest.filetime!==record.filetime||!sameIdentity(latest.id,record.id)||!await free(port))throw Error('Verified Hub drain did not finish; no process was signalled');
    if(!old.active())return done;
    old.terminate(); // held root handle only, never signal its child generations
    if(!await waitProcessExit(old,5000,{now,delay})||!await free(port))throw Error('Verified Hub did not exit after drain; no DSH child was signalled');
    return {...done,completedBySignal:true};
  }finally{old?.close();}
}
export async function controlService(action,serviceId,port,{home=resolveDshHome(),adapter=windowsAdapter(),readReceipt=()=>readServiceReceipt(home),request=fetch,now=Date.now,sleep:delay=sleep,sessionCookie,free=portIsFree}={}){
  if(!validServiceId(serviceId)||!isPort(port)||!['status','drain'].includes(action))throw Error('Invalid service registration parameters');
  if(adapter.handles)return handleService(action,serviceId,port,{home,handles:adapter.handles,readReceipt,request,now,delay,sessionCookie,free});
  const record=await readReceipt(), listener=await adapter.listener(port);
  if(listener===null){
    if(record?.serviceId===serviceId&&record.port===port&&sameIdentity(await adapter.inspect(record.id.pid),record.id)){
      if(action==='status')return {running:false,port,pid:record.id.pid,creationKey:record.id.creationKey,listenerMissing:true};
      throw Error('Hub process lives without its expected listener; refusing blind termination');
    }
    return {running:false,port};
  }
  if(!record||record.serviceId!==serviceId||record.port!==port||record.id?.pid!==listener||!sameIdentity(await adapter.inspect(listener),record.id))throw Error('Port is occupied by an unverified service');
  if(action==='status')return {running:true,port,pid:listener,creationKey:record.id.creationKey};
  if(action!=='drain')throw Error('Unknown service control');
  await requestVerifiedDrain(record,{adapter,request,sessionCookie:sessionCookie??(async()=>{
    const authority=`127.0.0.1:${port}`, auth=await openAuth(hubPaths(home),authority,{initialize:false});
    return auth.serviceCookie();
  })});
  const gone=async()=>{
    const socket=await adapter.listener(port), alive=sameIdentity(await adapter.inspect(listener),record.id);
    if(socket!==null&&(socket!==listener||!alive))throw Error('An unverified listener appeared during Hub drain');
    return socket===null&&!alive;
  };
  const until=async ms=>{const end=now()+ms;while(now()<end){if(await gone())return true;await delay(500);}return gone();};
  const done={running:false,port,stoppedPid:listener};
  if(await until(30000))return done;
  // Legacy Hub may close its sockets yet hold a native probe/operation open.
  // This fallback requires the authenticated drain acknowledgement above,
  // plus unchanged durable identity and an empty listener at time of signal.
  const latest=await readReceipt();
  if(latest?.serviceId!==serviceId||latest.port!==port||!sameIdentity(latest.id,record.id)||await adapter.listener(port)!==null)throw Error('Verified Hub drain did not finish; no process was signalled');
  if(await gone())return done;
  await adapter.terminateHub(record.id); // Exact root handle only; never walk detached DSH descendants.
  if(await until(5000))return {...done,completedBySignal:true};
  throw Error('Verified Hub did not exit after drain; no DSH child was signalled');
}
