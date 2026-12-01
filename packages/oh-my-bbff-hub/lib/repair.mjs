import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hubPaths} from './hub-paths.js';
import {loadPartitionRecord,partitionPaths,vetPartitionPath} from './migrate-storages.mjs';
import {openState,validateState} from './state.mjs';
import {cutoverJournal,ownedDescendants} from './cutover.mjs';
import {serviceReceipt,validServiceId} from './service.mjs';
import {makeSupervisor} from './supervisor.mjs';
import {createLaunchOps} from './launch.mjs';
import {nativeProfileRunner} from './profiles.mjs';
import {sameIdentity,windowsAdapter} from './windows.mjs';
import {portIsFree} from './service.mjs';
const exec=promisify(execFile);
const conflict=(message)=>Object.assign(Error(message),{status:409,code:'REPAIR_UNAVAILABLE'});
export const repairHome=home=>join(home,'hub','repair','home');

async function verifyRepairGeneration(home,port,adapter,ownerId,sessionId){
  const partition=partitionPaths(home), nested=repairHome(home), paths=hubPaths(nested);
  for(const path of [nested,paths.profileDir,join(nested,'storages'),join(nested,'sessions')])await vetPartitionPath(home,path);
  const state=validateState(await loadPartitionRecord(partition,paths.state,{required:true})), row=state.instances?.web;
  const p=row?.process, generation=row?.launch?.generation;
  if(state.hubPort!==port||state.schemaVersion!==1||!p||!generation||row.launch.storageRoot||p.ownerId!==ownerId||p.sessionId!==sessionId||!sameIdentity(p,await adapter.inspect(p.pid)))throw Error('Repair assistant generation is not verified.');
  const files=paths.generation(generation), spec=await loadPartitionRecord(partition,files.receipt,{required:true});
  await vetPartitionPath(home,files.overlay,{required:true,file:true});
  const patch=spec.args?.indexOf('--patch')??-1;
  if(patch<0||spec.args[patch+1]!==files.overlay||spec.args.lastIndexOf('--patch')!==patch||spec.args[spec.args.indexOf('--profile')+1]!=='web'||(await lstat(files.overlay)).size>16||(await readFile(files.overlay,'utf8'))!=='[]\n'||!await createLaunchOps({paths,adapter}).attestPeer(row,p))throw Error('Repair assistant generation does not prove an isolated stock Web.');
  return p;
}

/** Internal manual-repair witness. No PID, exemption list, or path to a
 * purported receipt can be supplied by a browser, argv or environment flag. */
export function repairOfflineInspector({home,port,adapter=windowsAdapter()}){
  return async()=>{
    const run=await cutoverJournal(home).read();
    if(run?.phase!=='held'||!run.accepted||!run.mutated)throw Error('Manual repair requires the original post-write hold.');
    if(!adapter.supported)throw Error('Windows process inventory is unavailable.');
    const inv=await adapter.inventory(), {ownerId,sessionId}=inv;
    if(!ownerId||!sessionId||!Array.isArray(inv.processes)||!Array.isArray(inv.parents)||inv.uninspectablePids?.length)throw Error('Windows process inventory is incomplete.');
    const svc=await loadPartitionRecord(partitionPaths(home),serviceReceipt(hubPaths(home)),{required:true}), hub=svc.id;
    if(!validServiceId(svc.serviceId)||svc.port!==port||!hub?.creationKey||hub.ownerId!==ownerId||hub.sessionId!==sessionId||!sameIdentity(hub,await adapter.inspect(hub.pid))||!(adapter.handles?!await portIsFree(port):await adapter.listener(port)===hub.pid))throw Error('Repair Hub listener custody is not verified.');
    const repair=await verifyRepairGeneration(home,port,adapter,ownerId,sessionId), owned=new Map([[hub.pid,hub],[repair.pid,repair]]);
    const descendant=ownedDescendants(inv,owned);
    return inv.processes.filter(p=>!sameIdentity(p,owned.get(p.pid))&&(!descendant(p)||/(?:^|\s)"?(?:--port|--host|--public-url|web)(?:"|\s|$)/i.test(p.commandLine??'')));
  };
}
export {verifyRepairGeneration};

/** The rescue process uses a separate DSH_HOME, not just a replacement storage
 * row. It cannot acquire ordinary session writers or read live profile patches
 * by accident. Direct owner opens its loopback URL, never via Serve. */
export async function createRepairAssistant({home,port,registration,adapter,identity,env=process.env,onError=()=>{}}){
  const nested=repairHome(home), paths=hubPaths(nested), {entry,exe}=registration;
  const conform=async()=>{
    for(const p of [nested,join(nested,'profiles'),join(nested,'profiles','web'),join(nested,'storages'),join(nested,'sessions')])await vetPartitionPath(home,p);
  };
  let ctl,store,ops,starting=false,closed=false,error=null,timer;
  const current=()=>store?.snapshot().instances.web;
  async function init({existing=false}={}){
    if(ctl)return;
    await conform();
    const nativeEnv={...env,DSH_HOME:nested};
    if(!existing){
      await mkdir(nested,{recursive:true,mode:0o700});await conform();
      const boot=await exec(exe,[entry,'--profile','web','--dump-config'],{cwd:nested,env:nativeEnv,windowsHide:true,timeout:45000,maxBuffer:8*1024*1024});
      if(!/^- id: webserver\s*$/m.test(boot.stdout))throw conflict('Cannot verify a stock repair Web.');
    }
    const runner=nativeProfileRunner({home:nested,entry,dshNode:exe,env:nativeEnv});await runner(['profiles','stock','web']);
    store=await openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p)});
    // A generated empty overlay keeps stock semantics and gives the process
    // identity arguments a unique, immutable path inside the rescue home.
    ops=createLaunchOps({paths,hubPort:port,adapter,entry,dshNode:exe,env:nativeEnv,peer:p=>sameIdentity(p,identity)});
    ctl=makeSupervisor({store,ops,profile:'web'});
    timer=setInterval(()=>void ctl.tick().catch(onError),2000);timer.unref();
  }
  try{
    await vetPartitionPath(home,paths.state,{file:true});
    if((await lstat(paths.state)).size>1024*1024)throw Error('Repair state exceeds its bound');
    const saved=JSON.parse(await readFile(paths.state,'utf8'));
    if(saved.instances?.web?.launch)await init({existing:true});
  }catch(e){if(e.code!=='ENOENT'){error='Cannot verify the previous repair assistant.';onError(e);}}
  return {
    view(){const v=ctl?.view();return {status:error?'FAILED':starting?'STARTING':v?.status==='READY'?'READY':v?.status==='STARTING'?'STARTING':['CONFLICT','FAILED','UNHEALTHY','BACKOFF'].includes(v?.status)?'FAILED':'STOPPED',error:error??v?.lastError??null};},
    start(){
      if(closed||starting)throw conflict('Repair assistant is not ready to start.');
      if(ctl?.view().status==='READY')return false;
      starting=true;error=null;
      setImmediate(()=>void (async()=>{
        try{await init();if(!await ctl.action('start'))throw conflict('Repair assistant launch did not verify.');}
        catch(e){error=e.message;onError(e);}finally{starting=false;}
      })());return true;
    },
    async open(){
      if(!ctl||ctl.view().status!=='READY')throw conflict('Repair assistant is not ready.');
      const row=current(), result=await ops.openNative(row), url=new URL(result?.location??'http://invalid');
      if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||Number(url.port)!==row.backendPort||!result?.cookie||!await ops.attestPeer(row,await adapter.inspect(row.process?.pid)))throw conflict('Repair assistant listener could not be attested.');
      return {url:url.href,cookie:result.cookie};
    },
    async stop(){if(starting)throw conflict('Wait for the repair assistant launch to settle.');if(!ctl)return true;return await ctl.action('stop')===true;},
    async close(){closed=true;clearInterval(timer);await ctl?.close();}
  };
}
