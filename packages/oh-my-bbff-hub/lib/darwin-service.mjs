import {createHash} from 'node:crypto';
import {stat,lstat,mkdir,readdir,realpath,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {darwinLabel,renderLaunchAgent} from './darwin-launchd.mjs';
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
const disabledLoginItem='The macOS Login Item is disabled — enable it in System Settings > General > Login Items (Allow in Background), then rerun setup.';
async function startupError({manager,label,paths,role,exe,info,checkDisabled=true}){
  if(exe&&!await stat(exe).then(()=>true,e=>{if(['ENOENT','ENOTDIR'].includes(e.code))return false;throw e;}))return missingNode;
  if(checkDisabled&&await manager.disabled?.(label))return disabledLoginItem;
  if(info?.exitCode===77)return serviceRefusalMessage;
  if(info?.exitCode===0)return darwinRefusalRecorded(paths,role,label);
  return null;
}
async function checkAgents(dir,uid,{create=false}={}){
  if(create){
    // Check the existing prefix before mkdir so a link cannot redirect writes.
    checkedDarwinRoot(dir,{allowMissing:true});await mkdir(dir,{recursive:true,mode:0o700});
  }
  checkedDarwinRoot(dir);
  const s=await lstat(dir);if(s.uid!==uid||(s.mode&0o022)!==0)throw Error('Unverified macOS LaunchAgents directory');
}

export function darwinService({role,home,port,exe,adapter,path,stage,args,ready}){
  const {manager}=adapter, paths=hubPaths(home), label=darwinLabel(role,home), id=darwinServiceId(role,home);
  const file=agentFile(manager,label), proofPath=proofFile(paths,role);
  const empty={installed:false,enabled:false,runtime:{running:false,port}};
  let plan;
  async function observe({diagnostic=false,verifyOnly=false,checkDisabled=true}={}){
    let info,text,approval,proof;
    try{
      [info,text,approval]=await Promise.all([manager.info(label),privateDarwinFile(file),privateDarwinFile(proofPath)]);
      if(!info&&text===null&&approval===null)return empty;
      if(!approval||!text)throw macRefusal();
      proof=JSON.parse(approval);
    }catch(error){if(darwinInvalidRegistration(error))throw macRefusal();throw error;}
    if(proof?.label!==label||proof.role!==role||proof.home!==home||proof.port!==port||proof.exe!==exe||!Array.isArray(proof.argv)||!proof.argv.every(x=>typeof x==='string')||proof.textSha!==sha(text)||!hash.test(proof.release??'')||info&&(info.path!==file||info.program!==exe))throw macRefusal();
    const identity=info?.pid?await adapter.inspect(info.pid):null;
    if(info?.pid&&(!identity||identity.ownerId!==`uid:${manager.uid}`||identity.executable!==proof.exe||identity.argv.length!==proof.argv.length+1||!proof.argv.every((x,i)=>x===identity.argv[i+1])))throw macRefusal();
    const runtime={running:false,port,state:info?.state??'unloaded'};
    if(identity){
      Object.assign(runtime,{pid:identity.pid,creationKey:identity.creationKey,listenerMissing:true});
      if(!verifyOnly){const witness=await ready({identity,id});if(witness)Object.assign(runtime,witness,{running:true,listenerMissing:false});}
    }
    if(diagnostic){const error=await startupError({manager,label,paths,role,exe,info,checkDisabled});if(error)runtime.lastStartupError=error;}
    return {installed:true,enabled:!!info,serviceId:id,runtime,identity,proof,info};
  }
  async function install(next){
    const argv=args(next,id), bytes=renderLaunchAgent({label,exe,args:argv,home,cwd:paths.run,log:join(paths.logs,`darwin-${role}.log`),env:{HOME:manager.userHome,PATH:path??darwinPath(exe),BBFF_LAUNCHD_LABEL:label}});
    await checkAgents(dirname(file),manager.uid,{create:true});
    await resetDarwinRefusal(paths,role);
    await writeFileAtomic(file,bytes);await manager.lint(file);
    await writeFileAtomic(proofPath,JSON.stringify({label,role,home,port,exe,argv,textSha:sha(bytes),release:next.digest})+'\n');
  }
  return async action=>{
    const state=await observe({diagnostic:action==='status',verifyOnly:action==='verify'});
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
      if(await manager.disabled?.(label))throw Error(disabledLoginItem);
      if(!state.enabled)await manager.bootstrap(file);
      else if(state.info?.exitCode===0&&await darwinRefusalRecorded(paths,role,label))await manager.kickstart(label);
      const end=performance.now()+60000;
      while(performance.now()<end){
        const here=await observe({diagnostic:true,checkDisabled:false});
        if(here.runtime.lastStartupError)throw Error(here.runtime.lastStartupError);
        if(here.runtime.running)return here.runtime;
        await delay(250);
      }
      throw Error('The macOS LaunchAgent listener could not be verified before its deadline');
    }
    if(['disable','stop','uninstall'].includes(action)){
      if(!state.installed)return {installed:false,enabled:false,running:false};
      // bootout removes the exact service registration. No global disabled
      // override, PID signal, or process-group sweep is needed.
      if(state.enabled)await manager.bootout(label);
      if(await manager.info(label)||!await portIsFree(port))throw Error('The exact macOS LaunchAgent or listener did not stop');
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
  return darwinService({role:'hub',home,port,exe,adapter,path,
    stage:()=>stageDarwinRuntime(paths,'hub',['lib','bin','web','bridge','docs','admin-dist','package.json','cordis.patch.yml'],cli),
    args:(r,id)=>[r.entry,'serve','--port',String(port),'--dsh-entry',entry,'--managed-config',adapter.hubRegistrationPath(home),'--service-id',id],
    ready:async({identity,id})=>{
      try{
        const r=await readServiceReceipt(home);if(r?.port!==port||r.serviceId!==id||!sameDarwinIdentity(r.id,identity))return null;
        const origin=`http://127.0.0.1:${port}`, auth=await openAuth(paths,origin.slice(7),{initialize:false});
        const reply=await fetch(origin+'/api/v1/instances',{redirect:'manual',headers:{Origin:origin,Cookie:await auth.serviceCookie()},signal:AbortSignal.timeout(1200)});
        return reply.ok&&Array.isArray((await reply.json()).instances)&&adapter.active(identity.pid,identity.creationKey)?{}:null;
      }catch{return null;}
    }});
}
export async function verifyDarwinHubInstance(reg,adapter,{port,serviceId,pid=process.pid,env=process.env}={}){
  const job=await darwinHubService(reg,adapter)('verify');
  if(!job.installed||!job.enabled||job.serviceId!==serviceId||job.identity?.pid!==pid||reg.config.hubPort!==port||env.BBFF_LAUNCHD_LABEL!==job.proof.label)throw macRefusal();
  if(!await portIsFree(port))throw Object.assign(Error('The registered Hub port is busy'),{code:'EADDRINUSE',port});
  return job.identity;
}
export async function darwinStartupError(home,role,adapter){
  const {manager}=adapter, label=darwinLabel(role,home), paths=hubPaths(home);
  const [info,raw]=await Promise.all([manager.info(label),privateDarwinFile(proofFile(paths,role))]);
  const proof=JSON.parse(raw);
  if(proof?.label!==label||proof.home!==home||proof.role!==role||typeof proof.exe!=='string'||info&&(info.path!==agentFile(manager,label)||info.program!==proof.exe))return null;
  return startupError({manager,label,paths,role,exe:proof.exe,info});
}
