import {createHash,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {directLoopback,isPort} from './door-contract.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {hubPaths} from './door-paths.js';
import {makeHandleAdapter,waitProcessExit} from './native-handle.mjs';
import {openInstanceDoor} from './door-runtime.mjs';

const hashRx=/^[a-f0-9]{64}$/, tokenRx=/^[A-Za-z0-9_-]{43}$/, idRx=/^[a-f0-9]{32}$/;
export const doorDirectory=paths=>join(paths.root,'door');
export const doorRegistrationPath=paths=>join(paths.run,'door-registration.json');
export const doorStatusPath=paths=>join(paths.run,'door-status.json');
export const doorTaskName=home=>'Oh-My-BBFF-Door-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
export const doorReleasePaths=(paths,digest,layout='short',schedulerScript='door-service.ps1')=>{
  if(typeof digest!=='string'||!hashRx.test(digest))throw Error('Invalid door file-set hash');
  if(!['short','full'].includes(layout)||!['door-service.ps1','service.ps1'].includes(schedulerScript))throw Error('Invalid door directory layout');
  const dir=join(doorDirectory(paths),layout==='short'?digest.slice(0,16):digest);
  return {dir,entry:join(dir,'bin','bbff-door.mjs'),script:join(dir,'scripts',schedulerScript),wrapper:join(dir,'scripts','run-door-hidden.vbs')};
};
async function privateJSON(path,limit){
  try{
    const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>limit||await realpath(path)!==path)throw Error('Unsafe private door receipt');
    return JSON.parse(await readFile(path,'utf8'));
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function readDoorRegistration(paths){
  const r=await privateJSON(doorRegistrationPath(paths),16*1024);if(!r)return null;
  if(r.schema!==1||r.schedulerScript!==undefined&&r.schedulerScript!=='door-service.ps1'||r.directoryLayout!==undefined&&r.directoryLayout!=='short'||r.home!==paths.home||r.taskName!==doorTaskName(paths.home)||!hashRx.test(r.digest??'')||!isPort(r.port)||!tokenRx.test(r.token??'')||![r.exe,r.dshEntry].every(s=>typeof s==='string'&&isAbsolute(s)))throw Error('Invalid door registration');
  return r;
}
export async function readDoorStatus(paths){
  const s=await privateJSON(doorStatusPath(paths),64*1024);if(!s)return null;
  if(s.schema!==1||!hashRx.test(s.digest??'')||!idRx.test(s.serviceId??'')||!isPort(s.port)||!Number.isInteger(s.pid)||s.pid<1||typeof s.filetime!=='string'||!/^[1-9]\d{0,19}$/.test(s.filetime)||!Number.isSafeInteger(s.at)||!Array.isArray(s.ports)||s.ports.length>128||!s.ports.every(isPort))throw Error('Invalid door status');
  return s;
}
const auth=(actual,expected)=>{const a=Buffer.from(typeof actual==='string'?actual:''),b=Buffer.from('Bearer '+expected);return a.length===b.length&&timingSafeEqual(a,b);};
const address=port=>`http://127.0.0.1:${port}`;
const elapsed=()=>Date.now();
function bindPort(port){
  return new Promise((resolve,reject)=>{
    const s=createServer();s.once('error',e=>['EADDRINUSE','EACCES','EADDRNOTAVAIL'].includes(e.code)?resolve(false):reject(e));
    s.listen({port,host:'127.0.0.1',exclusive:true},()=>s.close(e=>e?reject(e):resolve(true)));
  });
}

export async function runDoor({paths,registration:r,serviceId,onError=()=>{}}){
  if(!idRx.test(serviceId))throw Error('Invalid door service identity');
  const self=makeHandleAdapter().open(process.pid);if(!self)throw Error('Cannot attest door process');
  const filetime=self.filetime;self.close();
  let door,timer,saving,closing,previous=null,time=0;
  const server=createServer({requestTimeout:2500,headersTimeout:2500,maxHeaderSize:4096},(req,res)=>{
    if(!directLoopback(req,r.port)||Object.hasOwn(req.headers,'origin')||!auth(req.headers.authorization,r.token)){res.writeHead(403).end();return;}
    if(req.url==='/status'&&req.method==='GET'&&door){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(fact()));return;}
    if(req.url==='/drain'&&req.method==='POST'&&door){res.writeHead(202,{Connection:'close'}).end(()=>void close().catch(onError));return;}
    res.writeHead(404).end();
  });
  const fact=()=>({schema:1,digest:r.digest,serviceId,port:r.port,pid:process.pid,filetime,...door.status()});
  function save(){
    if(!door||saving||closing)return;
    const view=fact(), body=JSON.stringify(view), at=Date.now();
    if(body===previous&&at-time<5000)return;
    saving=writeFileAtomic(doorStatusPath(paths),JSON.stringify({...view,at})+'\n').then(()=>{previous=body;time=at;}).catch(onError).finally(()=>saving=null);
  }
  function close(){return closing??=(async()=>{clearInterval(timer);await door?.close();await saving;server.closeAllConnections();if(server.listening)await new Promise(done=>server.close(done));})();}
  server.listen({port:r.port,host:'127.0.0.1',exclusive:true});await once(server,'listening');
  try{door=await openInstanceDoor({paths,controlPort:r.port,onError});save();timer=setInterval(save,500);timer.unref();return {close};}
  catch(e){await close();throw e;}
}

/** Scheduler control authenticates over private loopback, signals no DSH or Hub. */
export async function controlDoor(action,serviceId,port,{paths,handles=makeHandleAdapter(),request=fetch,free=bindPort,now=elapsed}={}){
  if(!['status','drain'].includes(action)||!idRx.test(serviceId)||!isPort(port))throw Error('Invalid door service control');
  const r=await readDoorRegistration(paths), saved=await readDoorStatus(paths), empty={running:false,port};
  if(!r||r.port!==port)throw Error('Door registration is missing or inconsistent');
  const h=saved?.serviceId===serviceId&&saved.port===port&&saved.digest===r.digest?handles.open(saved.pid,{filetime:saved.filetime}):null;
  try{
    if(!h?.active()){
      if(!await free(port))throw Error('Unverified process occupies the door control port');return empty;
    }
    const ask=method=>request(address(port)+(method==='GET'?'/status':'/drain'),{method,headers:{Authorization:'Bearer '+r.token},redirect:'manual',signal:AbortSignal.timeout(4000)});
    const reply=await ask('GET');
    if(reply.status!==200){await reply.body?.cancel();throw Error('Could not authenticate the staged door');}
    const current=await reply.json();
    if(current.serviceId!==serviceId||current.digest!==r.digest||current.pid!==h.pid||current.filetime!==h.filetime||!h.active())throw Error('Door status and held birth disagree');
    if(action==='status')return {running:true,port,pid:h.pid,filetime:h.filetime,ports:current.ports,routeRevision:current.routeRevision};
    const end=await ask('POST');await end.body?.cancel();
    if(end.status!==202||!await waitProcessExit(h,25_000,{now})||!await free(port))throw Error('Door did not acknowledge and finish its verified drain');
    return {...empty,stoppedPid:h.pid};
  }finally{h?.close();}
}
