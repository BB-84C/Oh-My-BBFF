import {execFile,spawn} from 'node:child_process';
import {darwinLabelPattern as labels} from './darwin-binding.mjs';
export {darwinLabel} from './darwin-binding.mjs';
import {homedir} from 'node:os';
import {posix} from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {referencedEnvironment} from './linux-platform.mjs';

const err=(code,message)=>Object.assign(Error(message),{code});
const envName=/^[A-Za-z_][A-Za-z0-9_]*$/;
const nonSecret=new Set(['PATH','HOME','DSH_HOME','BBFF_SHUTDOWN_ENDPOINT','BBFF_HUB_GENERATION','BBFF_DREAMING_CONTROL_FILE','npm_config_store_dir','DSH_HUB_NAVIGATION','DSH_BOOTSTRAP_ROLE','BBFF_LAUNCHD_LABEL','BBFF_DARWIN_SPAWN_SLOT']);
let launches=0;
export const darwinLaunchctlSpawns=()=>launches;
export const launchNotVerified=()=>err('LAUNCHD_START_UNVERIFIED','The macOS LaunchAgent is not yet verified. Check dsh bbff-hub status.');
export const launchCleanupUnverified=cause=>Object.assign(Error(`${cause.message} Cleanup could not be verified. Check dsh bbff-hub status.`,{cause}),{code:'LAUNCHD_CLEANUP_UNVERIFIED'});
const startRefused=()=>err('LAUNCHD_START_REFUSED','macOS did not start the LaunchAgent. Enable it in System Settings → General → Login Items & Extensions (Allow in Background), then rerun setup.');
const esc={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'};
export function plistToken(value){
  if(typeof value!=='string'||/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(value))throw err('LAUNCHD_TOKEN_UNSUPPORTED','Unsupported character in a LaunchAgent argument.');
  return value.replace(/[&<>"']/g,c=>esc[c]);
}
const str=x=>`<string>${plistToken(x)}</string>`, field=(key,value)=>`<key>${key}</key>${value}`;
export function renderLaunchAgent({label,exe,args,home,cwd,log,env={},generation=false,background=false}){
  if(background&&!generation||!labels.test(label)||generation!==label.startsWith('com.oh-my-bbff.dsh.')||![exe,home,cwd,log].every(x=>typeof x==='string'&&posix.isAbsolute(x))||!Array.isArray(args))throw Error('Invalid macOS LaunchAgent descriptor');
  if(Object.keys(env).some(k=>!nonSecret.has(k))||!env.PATH||env.DSH_HOME!==undefined&&env.DSH_HOME!==home)throw Error('LaunchAgent environment must contain only approved non-secret settings');
  const variables={...env,DSH_HOME:home};
  return ['<?xml version="1.0" encoding="UTF-8"?>','<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">','<plist version="1.0"><dict>',
    field('Label',str(label)),field('Program',str(exe)),field('ProgramArguments',`<array>\n${[exe,...args].map(str).join('\n')}\n</array>`),
    field('RunAtLoad','<true/>'),field('KeepAlive',generation?'<false/>':'<dict><key>SuccessfulExit</key><false/></dict>'),
    ...(generation?[field('LaunchOnlyOnce','<true/>')]:[field('ThrottleInterval','<integer>30</integer>')]),
    field('ProcessType',str(background?'Standard':'Interactive')),field('AbandonProcessGroup','<true/>'),field('Umask','<integer>63</integer>'),field('ExitTimeOut',`<integer>${generation?5:15}</integer>`),
    field('WorkingDirectory',str(cwd)),field('StandardOutPath',str(log)),field('StandardErrorPath',str(log)),
    field('EnvironmentVariables',`<dict>\n${Object.entries(variables).map(([key,value])=>field(key,str(value))).join('\n')}\n</dict>`),'</dict></plist>',''].join('\n');
}

// Status/control commands have no text contract; even very large output
// must not change their result through execFile's stdout/stderr buffer limit.
const capture=promisify(execFile);
function executeCommand(file,args,options){
  if(args[0]==='getenv')return capture(file,args,options);
  return new Promise((resolve,reject)=>{
    const child=spawn(file,args,{env:options.env,stdio:'ignore'});
    const timer=setTimeout(()=>child.kill('SIGKILL'),options.timeout);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',code=>{clearTimeout(timer);if(code===0)resolve();else reject(Object.assign(Error('Native command failed'),{code}));});
  });
}

export function makeLaunchd({uid=process.getuid?.(),userHome=homedir(),execute=executeCommand}={}){
  const domain=`gui/${uid}`, opts=timeout=>({timeout,maxBuffer:4*2**20,env:{LC_ALL:'C',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
  const call=(args,timeout=8000)=>{launches++;return execute('/bin/launchctl',args,opts(timeout));};
  const target=label=>{if(!Number.isSafeInteger(uid)||uid<=0||!labels.test(label))throw Error('Invalid macOS LaunchAgent target');return `${domain}/${label}`;};
  async function preflight(){
    if(!Number.isSafeInteger(uid)||uid<=0)throw err('LAUNCHD_GUI_REQUIRED','Run Hub setup as a non-root user in a macOS GUI login session.');
    try{await call(['print',domain]);}
    catch{throw err('LAUNCHD_GUI_REQUIRED','Hub needs a reachable macOS GUI login session (launchd gui domain).');}
  }
  async function exists(label){
    const scope=target(label);
    try{await call(['print',scope]);return true;}
    catch(error){
      if(error.code===113){await preflight();return false;}
      throw err('LAUNCHD_CONTROL_FAILED','The macOS LaunchAgent registration could not be checked.');
    }
  }
  async function control(args,timeout){
    try{await call(args,timeout);}catch(error){
      if(['bootstrap','kickstart'].includes(args[0])){
        if(Number.isInteger(error.code)&&error.code!==0)throw startRefused();
        throw launchNotVerified();
      }
      throw err('LAUNCHD_CONTROL_FAILED',`The macOS user manager could not complete ${args[0]}.`);
    }
  }
  async function checkEnvironment(text,plist={}){
    const {required,advisory}=referencedEnvironment(text), absent=new Set();
    // Check names only. Never set a domain variable or copy the calling shell's
    // environment to launchd. Never surface getenv values, even in failure.
    for(const name of [...required,...advisory]){
      if(!envName.test(name))throw Error('Invalid environment reference');
      if(nonSecret.has(name)&&typeof plist[name]==='string'&&plist[name].length)continue;
      let stdout;
      try{({stdout}=await call(['getenv',name],2000));}
      catch(error){if(error.code!==1)throw err('LAUNCHD_ENVIRONMENT_UNVERIFIED','Could not verify the macOS LaunchAgent environment.');}
      if(!stdout||stdout==='\n')absent.add(name);
    }
    const missing=required.filter(x=>absent.has(x));
    if(missing.length)throw err('LAUNCHD_ENVIRONMENT_MISSING',`The macOS LaunchAgent is missing ${missing.join(', ')}. Use DSH credentials for secrets instead of shell environment variables.`);
    const unknown=advisory.filter(x=>absent.has(x));
    if(unknown.length)return {code:'LAUNCHD_ENVIRONMENT_UNVERIFIED',message:`macOS LaunchAgent environment could not verify: ${unknown.join(', ')}`};
  }
  return {uid,userHome,domain,exists,preflight,checkEnvironment,
    async lint(file){try{await execute('/usr/bin/plutil',['-lint',file],opts(8000));}catch{throw err('LAUNCHD_PLIST_INVALID','The macOS LaunchAgent plist could not be verified.');}},
    bootstrap:file=>control(['bootstrap',domain,file],12000), bootout:label=>control(['bootout',target(label)],20000),
    kickstart:label=>control(['kickstart',target(label)],8000)};
}

// bootout can return before launchd releases the registration. Only native
// process/listener evidence is polled; examine the exact label once at the end.
export async function waitDarwinDrain({manager,label,identity,active,free,timeoutMs=8000,pause=delay}){
  const end=performance.now()+timeoutMs;
  for(;;){
    if((!identity||!await active(identity.pid,identity.creationKey))&&await free()){
      for(let n=0;n<3;n++){
        if(!await manager.exists(label))return;
        if(n<2)await pause(100);
      }
      break;
    }
    const remaining=end-performance.now();if(remaining<=0)break;
    await pause(Math.min(100,remaining));
  }
  throw err('LAUNCHD_STOP_UNVERIFIED','The exact macOS LaunchAgent or listener did not stop. Check dsh bbff-hub status.');
}
