import {lstat,mkdir,readFile,readdir,realpath,rename,rm,unlink,writeFile} from 'node:fs/promises';
import {dirname,join,relative,sep,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {linuxManagedRefusal,linuxPath,linuxPrivateDirectory,linuxUnitName,renderService} from './linux-platform.mjs';
import {processCgroup,sameLinuxIdentity} from './linux-process.mjs';
import {linuxManagedRefusalExit,linuxServiceRefusalMessage} from './linux-service-exit.mjs';
import {hubPaths} from './hub-paths.js';
import {portIsFree,readServiceReceipt} from './service.mjs';
import {openAuth} from './auth.mjs';
import {writeFileAtomic} from './atomic.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const sources=['lib','bin','web','bridge','docs','admin-dist','package.json','cordis.patch.yml'];
const root=fileURLToPath(new URL('../',import.meta.url)), require=createRequire(import.meta.url);
const missing=e=>e.code==='ENOENT';
const exitScope=['MainPID','ExecMainCode','ExecMainStatus'];
const scope=['LoadState','ActiveState','SubState','Result','InvocationID','ControlGroup','UnitFileState','FragmentPath','ExecStart','DropInPaths',...exitScope];
const isRefusal=now=>now.MainPID==='0'&&now.ExecMainCode==='1'&&now.ExecMainStatus===String(linuxManagedRefusalExit);
// Read-only diagnostic. A failed runner may not have a readable registration.
export async function linuxServiceStartupError(manager,role,home){
  const now=await manager.info(linuxUnitName(role,home),exitScope);
  return isRefusal(now)?linuxServiceRefusalMessage:null;
}
// systemctl appends invocation timestamps, PID and exit status to ExecStart.
const stableExec=value=>{const at=value?.lastIndexOf(' ; start_time=');return at>0?value.slice(0,at):'';};
export const linuxServiceId=(role,home)=>sha(`${role}\0${home}`).slice(0,32);
async function entries(rootDir,at=rootDir){
  const rows=[];for(const item of await readdir(at,{withFileTypes:true})){
    const file=join(at,item.name);
    if(item.isDirectory())rows.push(...await entries(rootDir,file));
    else if(item.isFile()&&!item.isSymbolicLink())rows.push([relative(rootDir,file).split(sep).join('/'),file]);
    else throw Error('A staged service contains an unsafe entry');
  }return rows;
}
async function digestRows(rows){
  const h=createHash('sha256');let sum=0;
  for(const [name,file] of rows.sort(([a],[b])=>a<b?-1:a>b?1:0)){
    const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||(sum+=s.size)>96*2**20)throw Error('Unsafe staged service file');
    const b=await readFile(file);h.update(JSON.stringify([name,b.length])+'\n');h.update(b);
  }return h.digest('hex');
}
/** Run a Hub from immutable files, not the package directory npm is replacing. */
export async function stageLinuxHub(paths){
  const dest=join(paths.root,'linux-hub-releases');await mkdir(dest,{mode:0o700,recursive:true});await linuxPrivateDirectory(dest);
  const yaml=dirname(await realpath(require.resolve('yaml/package.json'))), rows=[];
  for(const name of sources){const p=join(root,name), st=await lstat(p);if(st.isDirectory()&&!st.isSymbolicLink())rows.push(...(await entries(root,p)));else rows.push([name,p]);}
  rows.push(...(await entries(yaml)).map(([n,p])=>['node_modules/yaml/'+n,p]));
  return stageLinuxFiles(dest,rows,'bin/oh-my-bbff-hub.mjs');
}
export async function stageLinuxFiles(dest,rows,entry){
  await mkdir(dest,{mode:0o700,recursive:true});await linuxPrivateDirectory(dest);
  const digest=await digestRows(rows), path=join(dest,digest);
  const verify=async()=>{await linuxPrivateDirectory(path);if(await digestRows(await entries(path))!==digest)throw Error('Linux staged runtime digest disagrees');return {digest,entry:join(path,entry)};};
  try{return await verify();}catch(e){if(!missing(e))throw e;}
  const work=join(dest,'.incoming-'+randomUUID());await mkdir(work,{mode:0o700});
  for(const [name,file] of rows){
    if(isAbsolute(name)||name.split('/').some(x=>x==='..'||!x))throw Error('Unsafe staged entry name');
    const p=join(work,name);await mkdir(dirname(p),{recursive:true,mode:0o700});await writeFile(p,await readFile(file),{flag:'wx',mode:0o600});
  }
  if(await digestRows(await entries(work))!==digest)throw Error('Linux staged runtime changed while preparing');
  await rename(work,path);return verify();
}
export const linuxStageInputs=async(names,withYaml=true)=>{
  const rows=names.map(n=>[n,join(root,n)]);
  if(withYaml){const yaml=dirname(await realpath(require.resolve('yaml/package.json')));rows.push(...(await entries(yaml)).map(([n,p])=>['node_modules/yaml/'+n,p]));}
  return rows;
};
const unitFile=(mgr,unit)=>join(mgr.userHome,'.config','systemd','user',unit);
const proofFile=(paths,role)=>join(paths.run,`linux-${role}-unit.json`);
async function readPrivate(path){
  try{const st=await lstat(path);if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)!==0||st.size>1024*1024)throw Error('Unverified Linux service file');return await readFile(path,'utf8');}
  catch(e){if(missing(e))return null;throw e;}
}
async function waitFor(fn,ms=60000){const end=performance.now()+ms;while(performance.now()<end){const v=await fn();if(v)return v;await delay(200);}throw Error('Linux service did not become verified before its deadline');}
const releaseId=/^[a-f0-9]{64}$/;
/** Delete only a digest-verified, previously installed release owned by this service. */
async function pruneRelease(root,retired,keep){
  if(!releaseId.test(retired??'')||keep.includes(retired))return;
  const path=join(root,retired);
  try{await linuxPrivateDirectory(path);}catch(e){if(missing(e))return;throw e;}
  const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n').map(line=>line.split(' ')[4]?.replace(/\\([0-7]{3})/g,(_,n)=>String.fromCharCode(parseInt(n,8))));
  if(mounts.some(point=>point===path||point?.startsWith(path+sep)))throw Error('Refused to prune a mounted Hub release');
  if(await digestRows(await entries(path))!==retired)throw Error('Refused to prune an unverified Hub release');
  await rm(path,{recursive:true});
}
export function linuxService({role,home,port,exe,entry,adapter,path,stage,args,ready,history}){
  const manager=adapter.manager, paths=hubPaths(home), unit=linuxUnitName(role,home), id=linuxServiceId(role,home), file=unitFile(manager,unit), seal=proofFile(paths,role);let planned;
  async function observe(reportRefusal=false){
    const now=await manager.info(unit,scope), enabled=now.UnitFileState==='enabled';
    if(reportRefusal&&isRefusal(now)){
      return {installed:now.LoadState==='loaded',enabled,runtime:{running:false,port,state:now.SubState,result:now.Result,lastStartupError:linuxServiceRefusalMessage}};
    }
    const proofText=await readPrivate(seal), text=await readPrivate(file);
    if(!text&&!proofText&&now.LoadState==='not-found')return {installed:false,enabled:false,runtime:{running:false,port}};
    const proof=JSON.parse(proofText??'null');
    if(!proof||proof.unit!==unit||proof.role!==role||proof.home!==home||proof.port!==port||!text||sha(text)!==proof.textSha||now.LoadState!=='loaded'||now.FragmentPath!==file||now.DropInPaths||!proof.execSha||sha(stableExec(now.ExecStart))!==proof.execSha)throw linuxManagedRefusal('Linux user service ownership cannot be verified');
    let identity=null;
    if(Number(now.MainPID)){
      identity=await adapter.inspect(Number(now.MainPID));
      if(!identity||identity.ownerId!==`uid:${manager.uid}`||identity.executable!==proof.exe||identity.argv.length!==proof.argv.length+1||!proof.argv.every((x,i)=>x===identity.argv[i+1])||processCgroup(identity.pid)!==now.ControlGroup||!now.ControlGroup?.endsWith('/'+unit)||!/^[a-f\d]{32}$/.test(now.InvocationID??''))throw linuxManagedRefusal('Linux user service main process is not verified');
    }
    let runtime={running:false,port,state:now.SubState,result:now.Result};
    if(identity){
      runtime={...runtime,pid:identity.pid,creationKey:identity.creationKey,listenerMissing:true};
      if(ready){const witness=await ready({identity,proof,info:now,id});if(witness)runtime={...runtime,...witness,listenerMissing:false,running:true};}
    }
    return {installed:true,enabled:now.UnitFileState==='enabled',serviceId:id,runtime,identity,proof,info:now};
  }
  async function install(newRelease,prior){
    const previousRelease=prior?.release===newRelease.digest?prior?.previousRelease:prior?.release;
    const retiredRelease=prior?.release===newRelease.digest?prior?.retiredRelease:prior?.previousRelease;
    const argv=args(newRelease,id), bytes=renderService({exe,args:argv,home,cwd:paths.run,path:path??linuxPath(exe),log:join(paths.logs,`linux-${role}.log`),role});
    await mkdir(dirname(file),{recursive:true,mode:0o700});
    if(await realpath(dirname(file))!==dirname(file))throw Error('Linked user unit directory refused');
    await writeFileAtomic(file,bytes);await manager.ctl(['daemon-reload']);
    const now=await manager.info(unit,scope);
    if(now.LoadState!=='loaded'||now.FragmentPath!==file||now.DropInPaths||!`${now.ExecStart??''}`.includes(newRelease.entry))throw Error('Linux unit did not load its approved fragment');
    const proof={role,home,port,unit,exe,argv,textSha:sha(bytes),execSha:sha(stableExec(now.ExecStart)),release:newRelease.digest,...(releaseId.test(previousRelease??'')?{previousRelease}:{}),...(releaseId.test(retiredRelease??'')?{retiredRelease}:{})};
    await writeFileAtomic(seal,JSON.stringify(proof)+'\n');
  }
  return async function control(action){
    const current=await observe(action==='status');
    if(action==='status'||action==='check-empty')return current;
    if(action==='install'){
      if(current.installed)return current;
      planned=await stage();await install(planned,history);return observe();
    }
    if(action==='start'){
      if(!current.installed)throw Error('Install this Linux user service before starting it');
      if(current.runtime.running)return current.runtime;
      const next=planned??await stage();
      if(next.digest!==current.proof.release){if(current.identity||!await portIsFree(port))throw Error('Old Linux service must be verified stopped before updating it');await install(next,current.proof);}
      await manager.ctl(['enable','--now','--',unit],{timeout:15000});
      const running=await waitFor(async()=>{const here=await observe();return here.runtime.running?here:null;});
      const {release,previousRelease,retiredRelease}=running.proof;
      if(retiredRelease)try{
        await pruneRelease(join(paths.root,`linux-${role}-releases`),retiredRelease,[release,previousRelease]);
      }catch(error){process.emitWarning(error.message,{code:'LINUX_RELEASE_PRUNE_UNVERIFIED'});}
      return running.runtime;
    }
    if(action==='stop'||action==='disable'||action==='uninstall'){
      if(!current.installed)return {installed:false,enabled:false,running:false};
      if(current.enabled)await manager.ctl(['disable','--',unit]);
      if(action==='disable')return {installed:true,enabled:false};
      await manager.ctl(['stop','--',unit],{timeout:20000});
      if(!await portIsFree(port))throw Error('A listener survived the exact Linux unit stop');
      if(action==='uninstall'){await unlink(file);await manager.ctl(['daemon-reload']);await unlink(seal);return {installed:false,enabled:false,running:false};}
      return {installed:true,enabled:false,running:false};
    }
    throw Error('Unknown Linux service action');
  };
}
export function linuxHubService(reg,adapter){
  const home=reg.home, paths=hubPaths(home), port=reg.config.hubPort;
  return linuxService({role:'hub',home,port,exe:reg.exe,entry:reg.entry,adapter,path:reg.path,stage:()=>stageLinuxHub(paths),
    args:(r,id)=>[r.entry,'serve','--port',String(port),'--dsh-entry',reg.entry,'--managed-config',adapter.hubRegistrationPath(home),'--service-id',id],
    ready:async({identity,id})=>{
      try{const r=await readServiceReceipt(home);if(r?.port!==port||r.serviceId!==id||!sameLinuxIdentity(r.id,identity))return null;
        const origin=`http://127.0.0.1:${port}`, auth=await openAuth(paths,origin.slice(7),{initialize:false});
        const reply=await fetch(origin+'/api/v1/instances',{redirect:'manual',headers:{Origin:origin,Cookie:await auth.serviceCookie()},signal:AbortSignal.timeout(1200)});
        const ok=reply.ok&&Array.isArray((await reply.json()).instances);return ok&&adapter.active(identity.pid,identity.creationKey)?{}:null;
      }catch{return null;}
    }});
}
export async function verifyLinuxHubInstance(reg,adapter,{port,serviceId,pid=process.pid,env=process.env}={}){
  const snapshot=await linuxHubService(reg,adapter)('status');
  if(!snapshot.installed||!snapshot.enabled||snapshot.serviceId!==serviceId||port!==reg.config.hubPort||snapshot.identity?.pid!==pid||snapshot.info.InvocationID!==env.INVOCATION_ID)throw linuxManagedRefusal();
  if(!await portIsFree(port))throw Object.assign(Error('The registered Hub port is busy'),{code:'EADDRINUSE',port});
  return snapshot.identity;
}
