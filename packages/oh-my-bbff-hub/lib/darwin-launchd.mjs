import {execFile} from 'node:child_process';
import {darwinLabelPattern as labels} from './darwin-binding.mjs';
export {darwinLabel} from './darwin-binding.mjs';
import {homedir} from 'node:os';
import {posix} from 'node:path';
import {promisify} from 'node:util';
import {referencedEnvironment} from './linux-platform.mjs';

const err=(code,message)=>Object.assign(Error(message),{code});
const envName=/^[A-Za-z_][A-Za-z0-9_]*$/;
const nonSecret=new Set(['PATH','HOME','DSH_HOME','BBFF_SHUTDOWN_ENDPOINT','BBFF_HUB_GENERATION','BBFF_DREAMING_CONTROL_FILE','npm_config_store_dir','DSH_HUB_NAVIGATION','DSH_BOOTSTRAP_ROLE','BBFF_LAUNCHD_LABEL']);
const esc={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'};
export function plistToken(value){
  if(typeof value!=='string'||/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(value))throw err('LAUNCHD_TOKEN_UNSUPPORTED','Unsupported character in a LaunchAgent argument.');
  return value.replace(/[&<>"']/g,c=>esc[c]);
}
const str=x=>`<string>${plistToken(x)}</string>`, field=(key,value)=>`<key>${key}</key>${value}`;
export function renderLaunchAgent({label,exe,args,home,cwd,log,env={},generation=false}){
  if(!labels.test(label)||generation!==label.startsWith('com.oh-my-bbff.dsh.')||![exe,home,cwd,log].every(x=>typeof x==='string'&&posix.isAbsolute(x))||!Array.isArray(args))throw Error('Invalid macOS LaunchAgent descriptor');
  if(Object.keys(env).some(k=>!nonSecret.has(k))||!env.PATH||env.DSH_HOME!==undefined&&env.DSH_HOME!==home)throw Error('LaunchAgent environment must contain only approved non-secret settings');
  const variables={...env,DSH_HOME:home};
  return ['<?xml version="1.0" encoding="UTF-8"?>','<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">','<plist version="1.0"><dict>',
    field('Label',str(label)),field('Program',str(exe)),field('ProgramArguments',`<array>\n${[exe,...args].map(str).join('\n')}\n</array>`),
    field('RunAtLoad','<true/>'),field('KeepAlive',generation?'<false/>':'<dict><key>SuccessfulExit</key><false/></dict>'),
    ...(generation?[field('LaunchOnlyOnce','<true/>')]:[field('ThrottleInterval','<integer>30</integer>')]),
    field('AbandonProcessGroup','<true/>'),field('Umask','<integer>63</integer>'),field('ExitTimeOut',`<integer>${generation?5:15}</integer>`),
    field('WorkingDirectory',str(cwd)),field('StandardOutPath',str(log)),field('StandardErrorPath',str(log)),
    field('EnvironmentVariables',`<dict>\n${Object.entries(variables).map(([key,value])=>field(key,str(value))).join('\n')}\n</dict>`),'</dict></plist>',''].join('\n');
}

// `launchctl print` is not a stable API. Accept only the selected top-level
// fields of the exact expected target. Never persist/echo its environment blocks.
const jobStates=new Set(['running','not running','spawn scheduled']);
export function parseLaunchctlJob(output,target){
  const lines=output.trim().split(/\r?\n/);
  const bad=()=>err('LAUNCHD_JOB_UNVERIFIED','The macOS LaunchAgent description is unverified.');
  if(lines[0].trimEnd()!==`${target} = {`||lines.at(-1).trim()!=='}')throw bad();
  const fields=new Map(), selected=new Set(['path','program','type','state','runs','pid','last exit code']);
  for(const line of lines){
    const m=/^\t([a-z ]+) = (.*)$/.exec(line);
    if(!m||!selected.has(m[1]))continue;
    if(fields.has(m[1]))throw err('LAUNCHD_JOB_UNVERIFIED','Ambiguous macOS LaunchAgent description.');
    fields.set(m[1],m[2]);
  }
  const decimal=(value,min)=>/^\d+$/.test(value??'')&&Number.isSafeInteger(+value)&&+value>=min?+value:null;
  const path=fields.get('path'),program=fields.get('program'),type=fields.get('type'),state=fields.get('state');
  const runs=decimal(fields.get('runs'),0),pid=decimal(fields.get('pid'),1), rawExit=fields.get('last exit code');
  const exitCode=decimal(/^([0-9]+)(?:: [A-Z_0-9]+)?$/.exec(rawExit??'')?.[1],0);
  if(type!=='LaunchAgent'||!path||!posix.isAbsolute(path)||!program||!posix.isAbsolute(program)||!jobStates.has(state)||runs===null||fields.has('pid')&&pid===null||state==='running'&&pid===null||rawExit!==undefined&&rawExit!=='(never exited)'&&exitCode===null)throw bad();
  return {target,path,program,type,state,runs,pid,exitCode};
}

export function makeLaunchd({uid=process.getuid?.(),userHome=homedir(),execute=promisify(execFile)}={}){
  const domain=`gui/${uid}`, opts=timeout=>({timeout,maxBuffer:4*2**20,env:{LC_ALL:'C',PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
  const call=(args,timeout=8000)=>execute('/bin/launchctl',args,opts(timeout));
  const target=label=>{if(!Number.isSafeInteger(uid)||uid<=0||!labels.test(label))throw Error('Invalid macOS LaunchAgent target');return `${domain}/${label}`;};
  async function preflight(){
    if(!Number.isSafeInteger(uid)||uid<=0)throw err('LAUNCHD_GUI_REQUIRED','Run Hub setup as a non-root user in a macOS GUI login session.');
    try{
      const {stdout}=await call(['print',domain]), lines=stdout.trim().split(/\r?\n/);
      if(lines[0].trimEnd()!==domain+' = {'||lines.at(-1).trim()!=='}')throw Error();
    }
    catch{throw err('LAUNCHD_GUI_REQUIRED','Hub needs a reachable macOS GUI login session (launchd gui domain).');}
  }
  async function info(label){
    const scope=target(label);let output;
    try{output=(await call(['print',scope])).stdout;}
    catch(error){
      const absence=`Could not find service "${label}" in domain for user gui: ${uid}`;
      if(error.code===113&&String(error.stderr??'').split(/\r?\n/).includes(absence)){await preflight();return null;}
      throw err('LAUNCHD_CONTROL_FAILED','The macOS LaunchAgent could not be inspected.');
    }
    return parseLaunchctlJob(output,scope);
  }
  async function disabled(label){
    target(label);
    let stdout;
    try{({stdout}=await call(['print-disabled',domain]));}
    catch{throw err('LAUNCHD_CONTROL_FAILED','The macOS disabled LaunchAgents could not be inspected.');}
    // Tahoe emits a leading blank line and indents the entire block. Match
    // the actual envelope without allowing a second block or silently treating
    // an unrecognized entry for our exact label as enabled.
    const [header,...rows]=stdout.trim().split(/\r?\n/);
    const bad=()=>err('LAUNCHD_JOB_UNVERIFIED','The macOS disabled LaunchAgents description is unverified.');
    if(header.trimEnd()!=='disabled services = {'||rows.pop()?.trim()!=='}')throw bad();
    const entries=new Map();
    for(const line of rows){
      if(!line.trim())continue;
      const value=/^[\t ]*"([^"\p{Cc}]+)"[\t ]*=>[\t ]*(disabled|enabled|true|false)[\t ]*$/u.exec(line);
      if(!value)throw bad();
      if(entries.has(value[1]))throw err('LAUNCHD_JOB_UNVERIFIED','Ambiguous disabled state for the macOS LaunchAgent.');
      entries.set(value[1],value[2]);
    }
    return ['disabled','true'].includes(entries.get(label));
  }
  async function control(args,timeout){
    try{await call(args,timeout);}catch{throw err('LAUNCHD_CONTROL_FAILED',`The macOS user manager could not complete ${args[0]}.`);}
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
      catch(error){if(error.code!==1||error.stdout||error.stderr)throw err('LAUNCHD_ENVIRONMENT_UNVERIFIED','Could not verify the macOS LaunchAgent environment.');}
      if(!stdout||stdout==='\n')absent.add(name);
    }
    const missing=required.filter(x=>absent.has(x));
    if(missing.length)throw err('LAUNCHD_ENVIRONMENT_MISSING',`The macOS LaunchAgent is missing ${missing.join(', ')}. Use DSH credentials for secrets instead of shell environment variables.`);
    const unknown=advisory.filter(x=>absent.has(x));
    if(unknown.length)return {code:'LAUNCHD_ENVIRONMENT_UNVERIFIED',message:`macOS LaunchAgent environment could not verify: ${unknown.join(', ')}`};
  }
  return {uid,userHome,domain,info,disabled,preflight,checkEnvironment,
    async lint(file){try{await execute('/usr/bin/plutil',['-lint',file],opts(8000));}catch{throw err('LAUNCHD_PLIST_INVALID','The macOS LaunchAgent plist could not be verified.');}},
    bootstrap:file=>control(['bootstrap',domain,file],12000), bootout:label=>control(['bootout',target(label)],20000),
    kickstart:label=>control(['kickstart',target(label)],8000), kill:label=>control(['kill','SIGKILL',target(label)],8000)};
}
