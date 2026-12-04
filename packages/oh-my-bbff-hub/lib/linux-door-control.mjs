import {createHash,timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {directLoopback,isPort} from './door-contract.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {bootIdentity,parseProcStat} from './linux-birth.mjs';
import {openLinuxDoor} from './linux-door-runtime.mjs';
import {linuxManagedRefusal} from './linux-service-exit.mjs';
const digest=/^[a-f0-9]{64}$/, service=/^[a-f0-9]{32}$/;
export const linuxDoorRegistration=paths=>join(paths.run,'linux-door-registration.json');
export const linuxDoorStatus=paths=>join(paths.run,'linux-door-status.json');
async function readPrivate(path){
  try{const st=await lstat(path);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.mode&0o077||st.size>65536||await realpath(path)!==path)throw Error('Unverified Linux Door file');return JSON.parse(await readFile(path,'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function readLinuxDoor(paths){
  const r=await readPrivate(linuxDoorRegistration(paths));if(!r)return null;
  if(r?.schema!==1||r.platform!=='linux'||r.home!==paths.home||![1,2].includes(r.runtime)||!isPort(r.port)||!digest.test(r.digest??'')||!/^[\w-]{43}$/.test(r.token??'')||typeof r.exe!=='string'||!isAbsolute(r.exe)||typeof r.path!=='string')throw Error('Invalid Linux Door registration');return r;
}
export async function readLinuxDoorStatus(paths){
  const r=await readPrivate(linuxDoorStatus(paths));if(!r)return null;
  if(r?.schema!==1||!service.test(r.serviceId??'')||!digest.test(r.digest??'')||!isPort(r.port)||!Number.isSafeInteger(r.pid)||r.pid<1||!/^linux:[a-f0-9-]{36}:\d+$/.test(r.birth??'')||!Number.isSafeInteger(r.at)||!Array.isArray(r.ports)||!r.ports.every(isPort)||r.ports.length>128)throw Error('Invalid Linux Door status');return r;
}
export const linuxDoorServiceId=home=>createHash('sha256').update(`door\0${home}`).digest('hex').slice(0,32);
export async function runLinuxDoor({paths,registration:r,serviceId}){
  if(serviceId!==linuxDoorServiceId(paths.home))throw linuxManagedRefusal('Invalid Linux Door service identity');
  const birth=`linux:${bootIdentity()}:${parseProcStat(await readFile('/proc/self/stat','utf8')).start}`;
  return runPosixDoor({paths,registration:r,serviceId,birth,statusFile:linuxDoorStatus(paths)});
}
export async function runPosixDoor({paths,registration:r,serviceId,birth,statusFile,routeOptions={}}){
  let door,timer,saving,closing,previous=null,time=0;
  const facts=()=>({schema:1,digest:r.digest,serviceId,port:r.port,pid:process.pid,birth,...door.status()});
  const output=Buffer.from('Bearer '+r.token);
  const server=createServer({requestTimeout:2500,headersTimeout:2500,maxHeaderSize:4096},(req,res)=>{
    const v=Buffer.from(req.headers.authorization??'');
    if(!directLoopback(req,r.port)||Object.hasOwn(req.headers,'origin')||v.length!==output.length||!timingSafeEqual(v,output)){res.writeHead(403).end();return;}
    if(req.url==='/status'&&req.method==='GET'&&door){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(facts()));return;}
    res.writeHead(503).end();
  });
  function save(){
    if(!door||saving||closing)return;
    const at=Date.now(), value=facts(), body=JSON.stringify(value);
    if(body===previous&&at-time<5000)return;
    saving=writeFileAtomic(statusFile,JSON.stringify({...value,at})+'\n').then(()=>{previous=body;time=at;}).catch(()=>{}).finally(()=>saving=null);
  }
  function close(){return closing??=(async()=>{clearInterval(timer);await door?.close();await saving;server.closeAllConnections();if(server.listening)await new Promise(done=>server.close(done));})();}
  const listening=once(server,'listening');server.listen({port:r.port,host:'127.0.0.1',exclusive:true});await listening;
  try{door=await openLinuxDoor({paths,controlPort:r.port,...routeOptions,onError:e=>console.error(e.code==='EADDRINUSE'?'Door port is busy':'Door route unavailable')});save();timer=setInterval(save,500);timer.unref();return {close};}
  catch(e){await close();throw e;}
}
