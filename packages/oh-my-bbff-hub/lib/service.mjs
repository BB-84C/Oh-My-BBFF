import {join} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {hubPaths,resolveDshHome} from './hub-paths.js';
import {sameIdentity,windowsAdapter} from './windows.mjs';
import {openAuth} from './auth.mjs';
import {isPort} from './state.mjs';
export const validServiceId=s=>typeof s==='string'&&/^[a-f0-9]{32}$/.test(s);
export const serviceReceipt=paths=>join(paths.run,'windows-service.json');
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
export async function controlService(action,serviceId,port,{home=resolveDshHome(),adapter=windowsAdapter()}={}){
  if(!validServiceId(serviceId)||!isPort(port))throw Error('Invalid service registration parameters');
  const record=await readServiceReceipt(home), listener=await adapter.listener(port);
  if(listener===null){
    if(record?.serviceId===serviceId&&sameIdentity(await adapter.inspect(record.id.pid),record.id))throw Error('Hub process lives without its expected listener; refusing blind termination');
    return {running:false,port};
  }
  if(!record||record.serviceId!==serviceId||record.port!==port||record.id?.pid!==listener||!sameIdentity(await adapter.inspect(listener),record.id))throw Error('Port is occupied by an unverified service');
  if(action==='status')return {running:true,port,pid:listener,creationKey:record.id.creationKey};
  if(action!=='drain')throw Error('Unknown service control');
  await requestVerifiedDrain(record,{adapter,sessionCookie:async()=>{
    const authority=`127.0.0.1:${port}`, auth=await openAuth(hubPaths(home),authority,{initialize:false});
    const cookie=await auth.redeem(await auth.mint());if(!cookie)throw Error('Cannot authorize local drain');return cookie.split(';')[0];
  }});
  const end=Date.now()+30000;
  while(Date.now()<end){
    if(!sameIdentity(await adapter.inspect(listener),record.id)&&await adapter.listener(port)===null)return {running:false,port,stoppedPid:listener};
    await sleep(500);
  }
  throw Error('Verified Hub has not stopped; task is disabled, DSH child was not signalled');
}
