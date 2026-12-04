import {createHash} from 'node:crypto';
import {stat,lstat,mkdir,readdir,realpath,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {darwinLabel,renderLaunchAgent,launchNotVerified,launchCleanupUnverified,waitDarwinDrain} from './darwin-launchd.mjs';
import {checkedDarwinRoot,darwinPath,darwinPrivateDirectory,darwinServiceId} from './darwin-platform.mjs';
import {sameDarwinIdentity} from './darwin-native.mjs';
import {darwinInvalidRegistration,darwinRefusalRecorded,macRefusal,privateDarwinFile,resetDarwinRefusal,serviceRefusalMessage} from './darwin-service-exit.mjs';
import {hubPaths} from './hub-paths.js';
import {portIsFree,readServiceReceipt} from './service.mjs';
import {openAuth} from './auth.mjs';
import {stageLinuxFiles} from './linux-service.mjs';
import {writeFileAtomic} from './atomic.mjs';

const require=createRequire(import.meta.url), root=fileURLToPath(new URL('../',import.meta.url));
const sha=x=>createHash('sha256').update(x).digest('hex');
const hash=/^[a-f0-9]{64}$/;
async function files(base,relative){
  const p=join(base,relative), st=await lstat(p);
  if(st.isDirectory()&&!st.isSymbolicLink())return (await Promise.all((await readdir(p)).map(x=>files(base,relative+'/'+x)))).flat();
  if(!st.isFile()||st.isSymbolicLink())throw Error('Unsafe source in macOS runtime stage');
  return [[relative,p]];
}
export async function stageDarwinRuntime(paths,role,sources,entry,extras=[]){
  const targets=['yaml','koffi',`@koromix/koffi-darwin-${process.arch}`];
  const dependencies=await Promise.all(targets.map(async name=>{
    let base;
    try{
      const resolver=name.startsWith('@koromix/')?createRequire(require.resolve('koffi')):require;
      base=dirname(await realpath(resolver.resolve(name==='yaml'?'yaml/package.json':name)));
    }
    catch{throw Error('A pinned macOS runtime dependency is missing. Install the shipped native build for this Node architecture.');}
    return (await Promise.all((await readdir(base)).map(x=>files(base,x)))).flat().map(([key,path])=>['node_modules/'+name+'/'+key,path]);
  }));
  const rows=(await Promise.all(sources.map(name=>files(root,name)))).flat().concat(dependencies.flat(),extras);
  return stageLinuxFiles(join(paths.root,`darwin-${role}-releases`),rows,entry,darwinPrivateDirectory);
}
const agentFile=(mgr,label)=>join(mgr.userHome,'Library','LaunchAgents',`${label}.plist`);
const proofFile=(paths,role)=>join(paths.run,`darwin-${role}-job.json`);
const missingNode='The registered Node path no longer exists — rerun setup from the current Node installation.';
async function startupError({label,paths,role,exe}){
  if(exe&&!await stat(exe).then(()=>true,e=>{if(['ENOENT','ENOTDIR'].includes(e.code))return false;throw e;}))return missingNode;
  return darwinRefusalRecorded(paths,role,label);
}
async function checkAgents(dir,uid,{create=false}={}){
  if(create){
    // Check the existing prefix before mkdir so a link cannot redirect writes.
    checkedDarwinRoot(dir,{allowMissing:true});await mkdir(dir,{recursive:true,mode:0o700});
  }
  checkedDarwinRoot(dir);
  const s=await lstat(dir);if(s.uid!==uid||(s.mode&0o022)!==0)throw Error('Unverified macOS LaunchAgents directory');
}

export function darwinService({role,home,port,exe,adapter,path,stage,args,ready,setupTimeoutSeconds=90,stopTimeoutMs=20000,free=portIsFree,pause=delay,readPrivate=privateDarwinFile}){
  const {manager}=adapter, paths=hubPaths(home), label=darwinLabel(role,home), id=darwinServiceId(role,home);
  const file=agentFile(manager,label), proofPath=proofFile(paths,role);
  const empty={installed:false,enabled:false,runtime:{running:false,port}};
  let plan;
  async function observe({diagnostic=false,selfPid,registered,timeoutMs}={}){
    let enabled,text,approval,proof;
    try{
      [enabled,text,approval]=await Promise.all([registered??manager.exists(label),readPrivate(file),readPrivate(proofPath)]);
      if(!enabled&&text===null&&approval===null)return empty;
      if(!approval||!text)throw macRefusal();
      proof=JSON.parse(approval);
    }catch(error){if(darwinInvalidRegistration(error))throw macRefusal();throw error;}
    if(proof?.label!==label||proof.role!==role||proof.home!==home||proof.port!==port||proof.exe!==exe||!Array.isArray(proof.argv)||!proof.argv.every(x=>typeof x==='string')||proof.textSha!==sha(text)||!hash.test(proof.release??''))throw macRefusal();
    const witness=enabled&&selfPid===undefined?await ready({id,timeoutMs}):null;
    const pid=enabled?(selfPid??witness?.pid):null;
    let identity=pid?await adapter.inspect(pid):null;
    if(identity&&(!Array.isArray(identity.argv)||identity.parentPid!==1||identity.ownerId!==`uid:${manager.uid}`||identity.executable!==proof.exe||identity.argv[0]!==proof.exe||identity.argv.length!==proof.argv.length+1||!proof.argv.every((x,i)=>x===identity.argv[i+1])))throw macRefusal();
    if(identity&&(witness&&identity.creationKey!==witness.creationKey||!await adapter.active(identity.pid,identity.creationKey)))identity=null;
    const running=!!(witness?.ready&&identity);
    const runtime={running,port,state:running?'running':enabled?'starting':'unloaded',...(running?{pid:identity.pid,creationKey:identity.creationKey,...(witness.ports?{ports:witness.ports,routeRevision:witness.routeRevision}:{})}: {})};
    if(diagnostic&&!running){const error=await startupError({label,paths,role,exe});if(error)runtime.lastStartupError=error;}
    return {installed:true,enabled,serviceId:id,runtime,identity,proof};
  }
  async function install(next){
    const argv=args(next,id), bytes=renderLaunchAgent({label,exe,args:argv,home,cwd:paths.run,log:join(paths.logs,`darwin-${role}.log`),env:{HOME:manager.userHome,PATH:path??darwinPath(exe),BBFF_LAUNCHD_LABEL:label}});
    await checkAgents(dirname(file),manager.uid,{create:true});
    await resetDarwinRefusal(paths,role);
    await writeFileAtomic(file,bytes);await manager.lint(file);
    await writeFileAtomic(proofPath,JSON.stringify({label,role,home,port,exe,argv,textSha:sha(bytes),release:next.digest})+'\n');
  }
  async function unload(identity){
    // Recheck private file/receipt custody before controlling the exact label.
    const state=await observe({selfPid:null});
    if(state.enabled)await manager.bootout(label);
    await waitDarwinDrain({manager,label,identity,active:adapter.active,free:()=>free(port),timeoutMs:stopTimeoutMs,pause});
  }
  return async (action,selfPid)=>{
    const state=await observe({diagnostic:action==='status',selfPid:action==='verify'?selfPid:undefined});
    if(['check-empty','status','verify'].includes(action))return state;
    if(action==='install'){
      if(state.installed)return state;
      plan=await stage();await install(plan);return observe();
    }
    if(action==='start'){
      if(!state.installed)throw Error('Install the macOS LaunchAgent before starting it');
      if(state.runtime.running)return state.runtime;
      const next=plan??await stage();
      if(next.digest!==state.proof.release){
        if(state.enabled||!await portIsFree(port))throw Error('Stop the old macOS LaunchAgent before replacing it');
        await install(next);
      }
      let lastIdentity=state.identity;
      try{
        if(!state.enabled){await resetDarwinRefusal(paths,role);await manager.bootstrap(file);}
        else if(await darwinRefusalRecorded(paths,role,label)){await resetDarwinRefusal(paths,role);await manager.kickstart(label);}
        const end=performance.now()+setupTimeoutSeconds*1000;
        do{
          const remain=Math.floor(end-performance.now());
          if(remain<1)break;
          const here=await observe({diagnostic:true,registered:true,timeoutMs:remain});
          lastIdentity=here.identity??lastIdentity;
          if(here.runtime.lastStartupError)throw Error(here.runtime.lastStartupError);
          if(here.runtime.running&&performance.now()<=end&&await manager.exists(label))return here.runtime;
          await pause(Math.min(250,Math.max(0,end-performance.now())));
        }while(performance.now()<end);
        throw launchNotVerified();
      }catch(error){
        // Once its exact process has been observed, the job owns its startup
        // lifetime. A caller's HTTP deadline is not authority to unload it.
        if(lastIdentity)throw Object.assign(launchNotVerified(),{preserveLaunchd:true,cause:error});
        try{await unload();}catch{throw launchCleanupUnverified(error);}
        throw error;
      }
    }
    if(['disable','stop','uninstall'].includes(action)){
      if(!state.installed)return {installed:false,enabled:false,running:false};
      // No owner-disabled override, PID signal, or process-group sweep.
      await unload(state.identity);
      if(action==='uninstall'){
        await checkAgents(dirname(file),manager.uid);await unlink(file);await unlink(proofPath);await resetDarwinRefusal(paths,role);
        return {installed:false,enabled:false,running:false};
      }
      return {installed:true,enabled:false,running:false};
    }
    throw Error('Unknown macOS LaunchAgent action');
  };
}
export function darwinHubService(reg,adapter){
  const {home,config:{hubPort:port},exe,entry,path}=reg, paths=hubPaths(home), cli='bin/oh-my-bbff-hub.mjs';
  return darwinService({role:'hub',home,port,exe,adapter,path,setupTimeoutSeconds:reg.config.setupTimeoutSeconds,
    stage:()=>stageDarwinRuntime(paths,'hub',['lib','bin','web','bridge','docs','admin-dist','package.json','cordis.patch.yml'],cli),
    args:(r,id)=>[r.entry,'serve','--port',String(port),'--dsh-entry',entry,'--managed-config',adapter.hubRegistrationPath(home),'--service-id',id],
    ready:async({id,timeoutMs=1200})=>{
      try{
        const r=await readServiceReceipt(home);if(r?.port!==port||r.serviceId!==id||!r.id)return null;
        const identity=await adapter.inspect(r.id.pid);if(!sameDarwinIdentity(r.id,identity))return null;
        const candidate={pid:identity.pid,creationKey:identity.creationKey,ready:false};
        try{
          const origin=`http://127.0.0.1:${port}`, auth=await openAuth(paths,origin.slice(7),{initialize:false});
          const reply=await fetch(origin+'/api/v1/hub/native-status',{redirect:'manual',headers:{Origin:origin,Cookie:await auth.serviceCookie(),'x-bbff-hub-service':id},signal:AbortSignal.timeout(Math.min(1200,timeoutMs))});
          if(!reply.ok){await reply.body?.cancel();return candidate;}
          const s=await reply.json();
          return {...candidate,ready:s.pid===identity.pid&&s.creationKey===identity.creationKey};
        }catch{return candidate;}
      }catch{return null;}
    }});
}
export async function verifyDarwinHubInstance(reg,adapter,{port,serviceId,pid=process.pid,env=process.env}={}){
  if(env.BBFF_LAUNCHD_LABEL!==darwinLabel('hub',reg.home)||reg.config.hubPort!==port)throw macRefusal();
  const job=await darwinHubService(reg,adapter)('verify',pid);
  if(!job.installed||!job.enabled||job.serviceId!==serviceId||job.identity?.pid!==pid)throw macRefusal();
  if(!await portIsFree(port))throw Object.assign(Error('The registered Hub port is busy'),{code:'EADDRINUSE',port});
  return job.identity;
}
export async function darwinStartupError(home,role,adapter){
  const {manager}=adapter, label=darwinLabel(role,home), paths=hubPaths(home);
  const [raw,text]=await Promise.all([privateDarwinFile(proofFile(paths,role)),privateDarwinFile(agentFile(manager,label))]);
  const proof=JSON.parse(raw);
  if(!text||proof?.label!==label||proof.home!==home||proof.role!==role||typeof proof.exe!=='string'||proof.textSha!==sha(text))return null;
  return startupError({label,paths,role,exe:proof.exe});
}
