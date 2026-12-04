import {isAbsolute,join} from 'node:path';
import {isPort} from './door-contract.mjs';
import {darwinBirthPattern,darwinNative} from './darwin-native.mjs';
import {openPosixRoutes} from './linux-door-routes.mjs';
import {runPosixDoor} from './linux-door-control.mjs';
import {macRefusal,privateDarwinFile} from './darwin-service-exit.mjs';
import {darwinServiceId} from './darwin-binding.mjs';

const digest=/^[a-f0-9]{64}$/;
export const darwinDoorRegistration=paths=>join(paths.run,'darwin-door-registration.json');
const statusFile=paths=>join(paths.run,'darwin-door-status.json');
export async function readDarwinDoor(paths){
  const bytes=await privateDarwinFile(darwinDoorRegistration(paths),65536);if(bytes===null)return null;
  const r=JSON.parse(bytes);
  if(r?.schema!==1||r.platform!=='darwin'||r.home!==paths.home||r.runtime!==2||!isPort(r.port)||!digest.test(r.digest??'')||!/^[\w-]{43}$/.test(r.token??'')||typeof r.exe!=='string'||!isAbsolute(r.exe)||typeof r.path!=='string')throw macRefusal();
  return r;
}
export async function readDarwinDoorStatus(paths){
  const bytes=await privateDarwinFile(statusFile(paths),65536);if(bytes===null)return null;
  const r=JSON.parse(bytes);
  if(r?.schema!==1||r.serviceId!==darwinServiceId('door',paths.home)||!digest.test(r.digest??'')||!isPort(r.port)||!Number.isSafeInteger(r.pid)||r.pid<1||!darwinBirthPattern.test(r.birth??'')||!Number.isSafeInteger(r.at)||!Array.isArray(r.ports)||!r.ports.every(isPort)||r.ports.length>128)throw macRefusal();
  return r;
}
export async function runDarwinDoor({paths,registration,serviceId}){
  if(serviceId!==darwinServiceId('door',paths.home))throw macRefusal();
  const native=darwinNative(), birth=native.brief(process.pid)?.creationKey;
  if(!darwinBirthPattern.test(birth??''))throw macRefusal();
  return runPosixDoor({paths,registration,serviceId,birth,statusFile:statusFile(paths),routeOptions:{
    openRoutes:(paths,accept)=>openPosixRoutes(paths,accept,'darwin'),
    isLive:(pid,key)=>{try{return native.active(pid,key);}catch{return false;}}
  }});
}
