import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {readFile,realpath,lstat,unlink} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import manifest from '../package.json' with {type:'json'};
import {PROFILE,HUB_PORT,hubPaths,isHubProfile,resolveDshHome} from './hub-paths.js';
import {isPort} from './state.mjs';
import {windowsAdapter,sameIdentity} from './windows.mjs';
import {readServiceReceipt,lastServiceError} from './service.mjs';
import {openAuth} from './auth.mjs';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {readSettings} from './hub.mjs';
import {createLaunchOps} from './launch.mjs';
import {tailscalePlan} from './remote/transports.mjs';

const exec=promisify(execFile), script=fileURLToPath(new URL('../scripts/service.ps1',import.meta.url));
const helper=fileURLToPath(new URL('../bin/oh-my-bbff-hub.mjs',import.meta.url));
const namedTask=home=>'Oh-My-BBFF-Hub-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
const allowed=new Set(['profile','hubPort','gatePort','heapMiB','overlayFiles','tailscale','setupTimeoutSeconds']);
export const managementPath=home=>join(home,'profiles','bbff-hub','hub-registration.json');
export function validateHubConfig(raw={},home,override){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(key=>!allowed.has(key)))throw Error('Invalid Hub configuration: unknown field');
  const config={profile:override??raw.profile??PROFILE,hubPort:raw.hubPort??HUB_PORT,gatePort:raw.gatePort??3080,...(raw.heapMiB===undefined?{}:{heapMiB:raw.heapMiB}),setupTimeoutSeconds:raw.setupTimeoutSeconds??90,overlayFiles:raw.overlayFiles??[],...(raw.tailscale===undefined?{}:{tailscale:raw.tailscale})};
  if(!isHubProfile(config.profile)||!isPort(config.hubPort)||!(config.gatePort==='auto'||isPort(config.gatePort))||config.hubPort===3080||config.hubPort===config.gatePort)throw Error('Invalid Hub profile or port assignment');
  if(!Number.isInteger(config.setupTimeoutSeconds)||config.setupTimeoutSeconds<5||config.setupTimeoutSeconds>1800)throw Error('Invalid Hub setup timeout');
  if(config.heapMiB!==undefined&&(!Number.isInteger(config.heapMiB)||config.heapMiB<128))throw Error('Invalid Hub heap limit');
  if(!Array.isArray(config.overlayFiles)||config.overlayFiles.length>16||config.overlayFiles.some(p=>typeof p!=='string'||!p||/[\r\n\0]/.test(p)))throw Error('Invalid Hub overlay list');
  config.overlayFiles=config.overlayFiles.map(p=>resolve(home,p));
  if(config.tailscale){
    if(typeof config.tailscale!=='object'||Array.isArray(config.tailscale)||Object.keys(config.tailscale).some(k=>!['hostname','hubHttpsPort','webHttpsPort'].includes(k)))throw Error('Invalid Tailscale settings');
    tailscalePlan({...config.tailscale,hubPort:config.hubPort,webPort:config.gatePort==='auto'?(config.hubPort===1?2:1):config.gatePort});
  }
  return config;
}
async function json(path){
  try{const t=await lstat(path);if(!t.isFile()||t.isSymbolicLink()||t.size>65536)throw Error('Invalid Hub settings file');return JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,''));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
/** Resolve the current native DSH carrier using the owning package's public bin field. */
export async function dshInvocation(scriptPath=process.argv[1],exe=process.execPath){
  const entry=await realpath(scriptPath);let dir=dirname(entry);
  for(;;){
    const manifest=await json(join(dir,'package.json'));
    if(manifest?.name==='@deepseek-ai/dsh'&&typeof manifest.bin?.dsh==='string'&&await realpath(resolve(dir,manifest.bin.dsh))===entry)return {entry,exe:await realpath(exe)};
    const parent=dirname(dir);if(parent===dir)break;dir=parent;
  }
  throw Error('Run this command through the installed DSH launcher: dsh bbff-hub');
}
export function isSetupCarrier(identity,{entry,exe}){
  const argv=[...(identity?.commandLine??'').matchAll(/"([^"]*)"|([^\s"]+)/g)].map(m=>m[1]??m[2]);
  const casePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&resolve(a).toLowerCase()===resolve(b).toLowerCase();
  if(!casePath(identity?.executable,exe)||!(/^(?:node|node\.exe)$/i.test(argv[0]??'')||casePath(argv[0],exe))||!casePath(argv[1],entry))return false;
  const args=argv.slice(2), control=args[0]==='--profile'?args.splice(0,2)[1]:args.shift();
  return control==='bbff-hub'&&args.shift()==='setup'&&(args.length===0||args.length===2&&args[0]==='--profile'&&isHubProfile(args[1]));
}
export async function readManagement(home,path=managementPath(home)){
  const s=await json(path);if(!s)return null;
  if(s.home!==home||s.taskName!==namedTask(home)||!isAbsolute(s.entry??'')||!isAbsolute(s.exe??'')||!s.carrier?.creationKey||!Number.isInteger(s.carrier?.pid)||!isSetupCarrier(s.carrier,s))throw Error('Invalid Hub registration receipt');
  return {...s,config:validateHubConfig(s.config,home)};
}
export function nativeService(s){
  return async action=>{
    try{
      const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script,action,'-TaskName',s.taskName,'-DshHome',s.home,'-Port',String(s.config.hubPort),'-Node',s.exe,'-Cli',helper,'-DshEntry',s.entry,'-ManagedConfig',managementPath(s.home)],{windowsHide:true,timeout:75000,maxBuffer:65536});
      return JSON.parse(stdout.trim());
    }catch(e){const phase=e.stderr?.match(/\bBBFF_SERVICE_CHECK (TASK_[A-Z_]+) (0x[\dA-F]{8})\b/);throw Error(`Hub service ${action} failed${phase?` (${phase[1]} ${phase[2]})`:''}.`,{cause:e});}
  };
}
function client(reg,request=fetch){
 const p=reg.config, paths=hubPaths(reg.home,p.profile), authority=`127.0.0.1:${p.hubPort}`, origin='http://'+authority;
 async function cookie(){const a=await openAuth(paths,authority,{initialize:false});return (await a.redeem(await a.mint())).split(';')[0];}
 async function call(path,{method='GET',body}={}){
   return request(origin+path,{method,redirect:'manual',signal:AbortSignal.timeout(6000),headers:{Origin:origin,Cookie:await cookie(),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
 }
 return {
   async status(){const r=await call('/api/v1/instances');if(!r.ok)throw Error('Hub instance status unavailable');const data=await r.json();const row=data.instances?.find(x=>x.profile===p.profile);if(!row)throw Error('Managed profile does not match running Hub');return {...row,...(data.version?{hubVersion:data.version}:{})};},
   async action(action){const r=await call('/api/v1/instances/'+encodeURIComponent(p.profile)+'/actions',{method:'POST',body:{action}});if(![200,202].includes(r.status))throw Error(`Hub refused ${action} (${r.status})`);},
    async pair(name){const r=await call('/api/v1/devices/pairings',{method:'POST',body:{name}});if(r.status!==201)throw Error(`Hub could not issue a pair code (${r.status})`);const {code,expiresAt,pairingUrl}=await r.json();return {code,expiresAt,pairingUrl};},
   async open(){const a=await openAuth(paths,authority,{initialize:false});return `${origin}/?token=${await a.mint()}`;}
 };
}
async function wait(label,fn,ms=90000){const end=Date.now()+ms;while(Date.now()<end){const result=await fn();if(result)return result;await sleep(550);}throw Error(label);}
const waitWarning='Do not start DSH another way until `dsh bbff-hub status` shows installed:false.';
export async function waitForSetup({web,config,attest,interrupted=()=>false,now=Date.now,sleep:delay=sleep}){
 const deadline=now()+config.setupTimeoutSeconds*1000;
 for(;;){
   const v=await web.status();
   if(!v.verificationPending&&['CONFLICT','FAILED','BACKOFF'].includes(v.status))throw Error('Managed DSH did not start: '+(v.lastError??v.status));
   if(v.status==='READY'&&!v.verificationPending)return true;
   if(interrupted()||now()>=deadline){
     // An unavailable inventory cannot prove launch failure. Leave the Hub in
     // place to reconcile rather than rolling back a potentially healthy boot.
     if(v.verificationPending)return false;
     if(v.desired==='running'&&['STARTING','UNHEALTHY'].includes(v.status)){
       try{if(await attest())return false;}catch{return false;}
     }
     throw Error('Managed DSH did not become ready and no live generation could be verified');
   }
   await delay(550);
 }
}
export async function stopOfflineGeneration(ops,adapter,row){
 if(!row?.launch)return;
 const stopped={...row,desired:'stopped'};
 const found=await ops.reconcile(stopped);
 if(found.state==='gone')return;
 if(found.state==='owned'){
   await adapter.terminate(found.identity);
   if((await ops.reconcile(stopped)).state==='gone')return;
 }
 throw Error(`Saved DSH generation cannot be stopped safely${row.process?.pid?` (saved PID ${row.process.pid})`:''}. ${waitWarning}`);
}
async function currentProcesses(home,adapter,profile){
 const record=await readServiceReceipt(home).catch(()=>null), row=(await readSettings(home).catch(()=>null))?.instances?.[profile];
 const items=[];
 for(const [label,id] of [['Hub',record?.id],['DSH',row?.process]]){
   if(id&&sameIdentity(await adapter.inspect(id.pid).catch(()=>null),id))items.push(`${label} PID ${id.pid}`);
 }
 return items.length?'Still running: '+items.join(', ')+'.':'No live identity could be confirmed; check status.';
}
const isCandidate=(r,rows)=>!r.ownerId||r.ownerId===rows.ownerId;
export async function refuseForeignDsh(adapter,known){
 const rows=await adapter.inventory();
 const foreign=rows.processes.filter(r=>isCandidate(r,rows)&&!known.some(p=>sameIdentity(r,p)));
 const unseen=rows.uninspectablePids?.filter(Number.isInteger)??[];
 if(unseen.length)console.warn('Could not inspect these Node/DSH command lines: '+unseen.join(', ')+'.');
 if(foreign.length)throw Object.assign(Error(`Stop DSH first. Other possible DSH processes: ${foreign.map(p=>p.pid).filter(Number.isInteger).join(', ')||'unknown'}. Nothing was stopped.`),{code:'DSH_ALREADY_RUNNING'});
}
export async function managedCommand(command,options={},deps={}){
  const adapter=deps.adapter??windowsAdapter();if(!adapter.supported)throw Error('Hub lifecycle installation is currently supported on Windows only');
  const home=await realpath(deps.home??resolveDshHome()), path=managementPath(home), serviceFor=deps.service??nativeService;
  const useClient=s=>client(s,deps.request??fetch);
  if(!['setup','uninstall','status','open','pair','remote','restart-hub'].includes(command))throw Error('Unknown Hub command');
  if(command==='remote')return remoteCommand(await readManagement(home),options);
  if(command==='status'||command==='open'||command==='pair'){
    const saved=await readManagement(home);
    if(!saved){if(command==='status'){const lastStartupError=await lastServiceError(home);return lastStartupError?{installed:false,lastStartupError}:{installed:false};}throw Error('Run dsh bbff-hub setup first.');}
    const service=await serviceFor(saved)('status');
    if(command==='status')return {installed:service.installed,running:!!service.runtime?.running,port:saved.config.hubPort,profile:saved.config.profile,lastStartupError:await lastServiceError(home),...(service.runtime?.running?{instance:await useClient(saved).status()}: {})};
    if(!service.runtime?.running)throw Error('Hub is not running; run dsh bbff-hub setup');
    return command==='open'?useClient(saved).open():useClient(saved).pair(options.name);
  }
  return withFileLock(path,async()=>{
    let saved=await readManagement(home);
    if(command==='restart-hub'){
      if(!saved)throw Error('Run dsh bbff-hub setup first.');
      return restartHub(saved,serviceFor(saved),adapter,useClient(saved));
    }
    if(command==='uninstall'){
      if(!saved)return {installed:false};
      try{await removeManaged(saved,serviceFor(saved),adapter,useClient(saved));await unlink(path);return {installed:false};}
      catch(e){throw Error(`${e.message} ${await currentProcesses(home,adapter,saved.config.profile)} ${waitWarning}`,{cause:e});}
    }
    if(saved){
      if(options.profile&&options.profile!==saved.config.profile)throw Error('Uninstall the currently managed profile before changing it.');
      const live=await serviceFor(saved)('status');
      if(live.runtime?.running){
        const view=await useClient(saved).status();
        if(view.status==='READY')return {profile:view.profile,url:await useClient(saved).open(),alreadyInstalled:true};
      }
      throw Error('Hub is already registered but not ready. Inspect status or uninstall before retrying setup.');
    }
    const config=validateHubConfig(await json(join(home,'hub.config.json'))??{},home,options.profile), caller=await adapter.inspect(process.pid);
    if(!caller?.ownerId||!caller.sessionId||!caller.creationKey||!caller.commandLine)throw Error('Cannot verify the interactive Hub command process');
    await refuseForeignDsh(adapter,[caller]);
    for(const port of [config.hubPort,...(config.gatePort==='auto'?[]:[config.gatePort])])if(await adapter.listener(port)!==null)throw Error(`Stop DSH or free port ${port} first. Nothing was stopped.`);
    const native=await (deps.dshInvocation??dshInvocation)();
    // Verify the DSH loader accepts this profile and declared overlays before starting any service.
    try{await (deps.compose??compose)(native,home,config);}
    catch(e){throw Error('DSH profile or overlay could not be composed. No service was installed.',{cause:e});}
    await refuseForeignDsh(adapter,[caller]);
    saved={...native,home,taskName:namedTask(home),carrier:caller,config};
    await writeFileAtomic(path,JSON.stringify(saved)+'\n');
    const service=serviceFor(saved), web=useClient(saved);
    let interrupted=false;const signal=()=>{
      interrupted=true;
      const paths=hubPaths(home,config.profile), pids=[];
      // DSH's own SIGINT handler may exit the process as soon as its app tree
      // is disposed, so emit the warning synchronously before that handler.
      for(const [label,file,read] of [['Hub',join(paths.run,'windows-service.json'),x=>x.id?.pid],['DSH',paths.state,x=>x.instances?.[config.profile]?.process?.pid]]){
        try{const pid=read(JSON.parse(readFileSync(file,'utf8')));if(Number.isInteger(pid))pids.push(`${label} ${pid}`);}catch{}
      }
      console.error(`Setup interrupted. ${pids.length?'Last recorded PIDs, which may still be running: '+pids.join(', ')+'. ':'A scheduled install may still be active. '}${waitWarning}`);
    };process.prependListener('SIGINT',signal);
    try{
      const staged=await service('install');if(!staged.installed||staged.enabled!==false)throw Error('Hub task did not install disabled');
      const started=await service('start');
      const id=(await readServiceReceipt(home))?.id;
      if(!started?.running||started.pid!==id?.pid||started.creationKey!==id.creationKey||!sameIdentity(await adapter.inspect(id.pid),id))throw Error('Hub task does not own its listener');
      await refuseForeignDsh(adapter,[caller,id]);
      const inert=await web.status();if(inert.status!=='STOPPED'||inert.pid!==null||inert.desired!=='stopped')throw Error('Hub is not inert before profile Start');
      if(interrupted)return {profile:config.profile,url:await web.open(),startNotSent:true,warning:`Setup interrupted. ${await currentProcesses(home,adapter,config.profile)} ${waitWarning}`};
      await web.action('start');
      const attested=async()=>{const row=(await readSettings(home)).instances[config.profile];return (await createLaunchOps({paths:hubPaths(home,config.profile),adapter}).reconcile(row)).state==='owned';};
      const ready=await waitForSetup({web,config,attest:attested,interrupted:()=>interrupted});
      return {profile:config.profile,url:await web.open(),alreadyInstalled:false,starting:!ready,warning:ready?undefined:`${await currentProcesses(home,adapter,config.profile)} ${waitWarning}`};
    }catch(e){
      try{await removeManaged(saved,service,adapter,web);await unlink(path);}
      catch(rollback){throw Error(`${e.message} Automatic cleanup could not be verified. ${await currentProcesses(home,adapter,config.profile)} ${waitWarning}`,{cause:rollback});}
      throw e;
    }finally{process.off('SIGINT',signal);}
  });
}
async function restartHub(saved,service,adapter,web){
  const {home,config}=saved, {profile,hubPort}=config;
  const task=await service('status'); // attests the registered task and old listener; never creates or overwrites a task
  if(!task.installed)throw Error('The owned Hub task is missing. No restart was attempted.');
  const ops=createLaunchOps({paths:hubPaths(home,profile),adapter});
  const readRow=async()=>{
    const state=await readSettings(home);
    if(state.hubPort!==hubPort||(state.profile??PROFILE)!==profile)throw Error('Saved Hub binding does not match its task');
    const row=state.instances[profile];
    if(row.operation||!(row.desired==='stopped'&&!row.launch||row.desired==='running'&&row.launch&&row.process))throw Error('Managed DSH is changing state. Wait for it to settle before restarting the Hub.');
    return row;
  };
  const before=await readRow();
  const attest=async(row)=>{
    if(row.desired!==before.desired||row.launch?.generation!==before.launch?.generation||row.backendPort!==before.backendPort)throw Error('The saved DSH generation changed during the Hub restart');
    if(!before.process)return;
    const found=await ops.reconcile(row);
    if(found.state!=='owned'||!sameIdentity(found.identity,before.process)||await adapter.listener(row.backendPort)!==before.process.pid)throw Error('The saved DSH generation and its listener could not be verified by identity');
  };
  await attest(before);
  try{
    // The service action drains only Hub, not the detached child. Recheck the
    // same generation before giving the task permission to run again.
    const stopped=await service('stop');
    if(stopped.running!==false||await adapter.listener(hubPort)!==null)throw Error('The old Hub did not drain');
    await attest(await readRow());
    const started=await service('start');
    if(!started.running||!started.creationKey||started.creationKey===task.runtime?.creationKey||await adapter.listener(hubPort)!==started.pid)throw Error('The new Hub listener could not be verified');
    const result=await wait('Timed out waiting for the new Hub to adopt DSH',async()=>{
      const view=await web.status();
      if(view.hubVersion!==manifest.version)throw Error('The registered task did not start Hub '+manifest.version);
      if(view.pid!==(before.process?.pid??null)||view.desired!==before.desired)throw Error('The new Hub did not retain the saved DSH generation');
      if(!view.verificationPending&&['CONFLICT','FAILED','BACKOFF'].includes(view.status))throw Error('The new Hub could not adopt DSH: '+view.status);
      return !view.verificationPending&&view.status===(before.process?'READY':'STOPPED')?view:null;
    },config.setupTimeoutSeconds*1000);
    await attest(await readRow());
    return {profile,hubVersion:result.hubVersion,hubPid:started.pid,dshPid:result.pid};
  }catch(error){
    throw Error(`${error.message}. No DSH stop or restart was requested. Run dsh bbff-hub status before retrying restart-hub.`,{cause:error});
  }
}
async function compose(native,home,config){
  const {stdout}=await exec(native.exe,[native.entry,'--profile',config.profile,...config.overlayFiles.flatMap(p=>['--patch',p]),'--dump-config'],{env:{...process.env,DSH_HOME:home},windowsHide:true,timeout:25000,maxBuffer:4**20});
  if(!/^\- id: webserver\s*$/m.test(stdout)||!/^\- id: web-runtime\s*$/m.test(stdout))throw Error('The selected DSH profile is not a Web application');
}
async function removeManaged(saved,service,adapter,web){
  const disabled=await service('disable');
  if(disabled?.enabled!==false)throw Error('Hub task disable could not be verified');
  const paths=hubPaths(saved.home,saved.config.profile);
  const live=await service('status');
  if(live.runtime?.running){
    const v=await web.status();
    if(v.status!=='STOPPED'||v.desired!=='stopped'||v.pid!==null){await web.action('stop');await wait('Managed DSH did not stop',async()=>{const r=await web.status();if(r.status==='CONFLICT')throw Error(`Managed DSH identity conflict. ${waitWarning}`);return r.status==='STOPPED'&&r.pid===null&&r.desired==='stopped';});}
  }else{
    const old=await readSettings(saved.home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    const row=old?.instances?.[saved.config.profile];
    if(row?.launch)await stopOfflineGeneration(createLaunchOps({paths,adapter}),adapter,row);
  }
  const off=await service('uninstall');
  if(off.installed!==false||await adapter.listener(saved.config.hubPort)!==null)throw Error('Hub task or listener did not disappear');
  // An already-dispatched trigger can leave a newer child before the Hub
  // drains. Now that the task and Hub listener are gone, attest the final row.
  const state=await readSettings(saved.home).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(!state)return;
  if(state.hubPort!==saved.config.hubPort||(state.profile??PROFILE)!==saved.config.profile)throw Error('Saved Hub binding changed during uninstall; preserving the runtime state');
  const final=state.instances[saved.config.profile];
  if(final.launch)await stopOfflineGeneration(createLaunchOps({paths,adapter}),adapter,final);
  // Retire only the verified Hub binding. Keep user settings, sessions, auth and history.
  await unlink(paths.state);
}
async function remoteCommand(saved,{action='plan'}={}){
  if(!saved)throw Error('Run dsh bbff-hub setup first.');
  if(!saved.config.tailscale)throw Error('Configure tailscale in hub.config.json before setup.');
  const state=await readSettings(saved.home), webPort=state.instances[saved.config.profile].publicPort;
  const plan=tailscalePlan({...saved.config.tailscale,hubPort:saved.config.hubPort,webPort});
  if(action==='plan')return plan;
  if(action!=='status')throw Error('Use dsh bbff-hub remote plan or remote status. Apply the displayed Serve commands explicitly.');
  const {stdout}=await exec('tailscale',['serve','status','--json'],{windowsHide:true,timeout:7000,maxBuffer:65536});
  const current=JSON.parse(stdout);return Object.fromEntries(Object.entries(plan).map(([k,v])=>[k,{authority:v.authority,configured:current?.Web?.[v.authority.includes(':')?v.authority:v.authority+':443']?.Handlers?.['/']?.Proxy===v.args.at(-1)}]));
}
