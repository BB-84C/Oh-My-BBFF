import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,readFile,statfs,open,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve,relative,sep} from 'node:path';
import {promisify} from 'node:util';
import {parseDocument,isMap,isSeq,isScalar} from 'yaml';
import {bootIdentity,inspectLinux,linuxInventory,linuxEntryPath,liveProcess,sameLinuxIdentity} from './linux-process.mjs';
export {parseProcStat} from './linux-process.mjs';
const execute=promisify(execFile);
const fault=(code,msg)=>Object.assign(new Error(msg),{code});
const hash=x=>createHash('sha256').update(x).digest('hex');
// Units quote the entire token and use :ExecStart semantics (no $ expansion).
export function systemdWord(value){
  if(typeof value!=='string'||/\p{Cc}/u.test(value))throw fault('SYSTEMD_TOKEN_UNSUPPORTED','Unsupported control character in a service argument');
  return '"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%')+'"';
}
export function linuxUnitName(role,home,generation){
  if(!['hub','door','dsh'].includes(role)||!isAbsolute(home))throw Error('Invalid Linux service binding');
  if(role==='dsh'?!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generation??''):generation!==undefined)throw Error('Invalid Linux generation unit');
  return `bbff-${role}-${hash(home).slice(0,16)}${generation?'-'+generation:''}.service`;
}
export function renderService({exe,args,home,cwd,path,log}){
  if(![exe,home,cwd,log].every(isAbsolute)||!Array.isArray(args))throw Error('Invalid absolute Linux service descriptor');
  const word=systemdWord, safeLog=log.replaceAll('%','%%').replaceAll('\\','\\\\').replaceAll('"','\\"');word(log);
  return ['[Unit]','Description=Oh-My-BBFF service','StartLimitIntervalSec=0','','[Service]',
    'Type=exec','Restart=always','RestartSec=1s','RestartSteps=5','RestartMaxDelaySec=30s','TimeoutStopSec=15s','UMask=0077',
    `WorkingDirectory=${word(cwd)}`,`Environment=${word('DSH_HOME='+home)} ${word('PATH='+path)}`,
    `ExecStart=:${[exe,...args].map(word).join(' ')}`,`StandardOutput="append:${safeLog}"`,'StandardError=inherit','','[Install]','WantedBy=default.target',''].join('\n');
}
const fsTypes=new Map([['ext4',0xef53n],['xfs',0x58465342n],['btrfs',0x9123683en],['zfs',0x2fc12fc1n],['f2fs',0xf2f52010n]]);
export function linuxStorageType(magic,type){return fsTypes.has(type)&&BigInt.asUintN(32,BigInt(magic))===fsTypes.get(type);}
const unescapeMount=x=>x.replace(/\\([0-7]{3})/g,(_,n)=>String.fromCharCode(parseInt(n,8)));
const contains=(a,b)=>{const r=relative(a,b);return !isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep);};
export async function assertLinuxFilesystem(path){
  try{
    const canonical=await realpath(path), {type}=await statfs(canonical,{bigint:true});
    const mounts=(await readFile('/proc/self/mountinfo','utf8')).trim().split('\n').map(l=>{
      const [head,tail]=l.split(' - ');return {at:unescapeMount(head.split(' ')[4]??''),type:tail?.split(' ')[0]};
    }).filter(x=>isAbsolute(x.at)&&contains(x.at,canonical)).sort((a,b)=>b.at.length-a.at.length);
    if(!linuxStorageType(type,mounts[0]?.type))throw Error('Unsupported Linux filesystem');
    return mounts[0].type;
  }catch{throw fault('STORAGE_FILESYSTEM_UNSUPPORTED','Hub needs storage on a verified local Linux filesystem (ext4, XFS, Btrfs, ZFS or F2FS).');}
}
export async function linuxPrivateDirectory(path){
  const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)!==0||await realpath(path)!==path)throw fault('PRIVATE_DIRECTORY_UNVERIFIED','Hub needs an owner-only directory.');
  const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{const a=await fd.stat();if(a.dev!==st.dev||a.ino!==st.ino||a.uid!==st.uid||(a.mode&0o077)!==0)throw Error('Private directory changed');}finally{await fd.close();}
}
export function linuxPath(exe, source=process.env.PATH??''){
  const dirs=[dirname(exe),...source.split(':').filter(isAbsolute),'/usr/local/bin','/usr/bin','/bin'];
  return [...new Set(dirs.filter(x=>isAbsolute(x)&&!/[\u0000-\u001f\u007f]/.test(x)))].join(':');
}
export function referencedEnvironment(yaml){
  const doc=parseDocument(yaml,{strict:true});if(doc.errors.length)return {required:[],advisory:[]};
  const required=new Set(),advisory=new Set(), walk=(node,uncertain=false)=>{
    if(isMap(node))for(const p of node.items)walk(p.value,uncertain);
    else if(isSeq(node))for(const p of node.items)walk(p,uncertain);
    else if(isScalar(node)&&typeof node.value==='string'){
      const optional=uncertain||node.tag==='tag:yaml.org,2002:js'||node.tag==='!!js';
      for(const m of node.value.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g))(optional?advisory:required).add(m[1]);
      if(optional)for(const m of node.value.matchAll(/\b(?:process\.env\.|env\.)([A-Za-z_][A-Za-z0-9_]*)\b/g))advisory.add(m[1]);
    }
  };
  walk(doc.contents);return {required:[...required].sort(),advisory:[...advisory].filter(n=>!required.has(n)).sort()};
}
export function makeSystemd({exec=execute,env=process.env}={}){
  const uid=process.getuid?.(), runDir=typeof uid==='number'?`/run/user/${uid}`:null;
  async function call(name,args,{timeout=10000,maxBuffer=256*1024}={}){
    try{return await exec(`/usr/bin/${name}`,args,{timeout,maxBuffer,env:{...env,LC_ALL:'C',XDG_RUNTIME_DIR:runDir??'',DBUS_SESSION_BUS_ADDRESS:`unix:path=${runDir}/bus`}});}
    catch{throw fault('SYSTEMD_CONTROL_FAILED',`The Linux user manager could not complete ${name==='systemd-run'?'start generation':args[1]??args[0]??'operation'}.`);}
  }
  const ctl=(args,o)=>call('systemctl',['--user',...args],o);
  async function info(name,props){
    if(!/^bbff-[a-z0-9.-]+\.service$/.test(name))throw Error('Invalid Linux unit name');
    const {stdout}=await ctl(['show','--no-pager',...props.flatMap(p=>['-p',p]),'--',name]);
    return Object.fromEntries(stdout.trimEnd().split('\n').filter(x=>x.includes('=')).map(l=>{const at=l.indexOf('=');return [l.slice(0,at),l.slice(at+1)];}));
  }
  async function preflight(home){
    if(!Number.isSafeInteger(uid)||uid===0)throw fault('SYSTEMD_USER_REQUIRED','Run Hub setup as a non-root Linux user.');
    try{if(!(await lstat(runDir+'/bus')).isSocket())throw Error();await ctl(['show','-p','Version','--value']);}
    catch{throw fault('SYSTEMD_USER_UNAVAILABLE','Hub requires a reachable systemd user manager. Run in a login session or enable user lingering.');}
    const {stdout}=await call('loginctl',['show-user',String(uid),'-p','Linger','--value']);
    if(stdout.trim()!=='yes')throw fault('SYSTEMD_LINGER_REQUIRED','Enable lingering for this Linux user before setup (loginctl enable-linger).');
    await assertLinuxFilesystem(home);
  }
  async function checkEnvironment(text){
    const {required,advisory}=referencedEnvironment(text);if(!required.length&&!advisory.length)return;
    // Values are never returned, rendered or passed as args. Ignore lines
    // that cannot be interpreted as an assignment from systemctl.
    const {stdout}=await ctl(['show-environment'],{maxBuffer:1024*1024});
    const names=new Set([...stdout.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map(m=>m[1]));
    const missing=required.filter(x=>!names.has(x));
    if(missing.length)throw fault('SYSTEMD_ENVIRONMENT_MISSING',`The Linux user service is missing ${missing.join(', ')}. Set these variables in your user environment.d, then reload the user manager.`);
    const unknown=advisory.filter(x=>!names.has(x));
    if(unknown.length)return {code:'SYSTEMD_ENVIRONMENT_UNVERIFIED',message:`Linux user environment could not verify: ${unknown.join(', ')}`};
  }
  return {ctl,info,preflight,checkEnvironment,run:(args)=>call('systemd-run',['--user',...args]),uid,userHome:homedir()};
}
export function linuxAdapter(){
  let boot;const getBoot=()=>boot??=bootIdentity();
  const manager=makeSystemd();
  return {supported:true,platform:'linux',manager,inspect:pid=>inspectLinux(pid,getBoot()),inventory:()=>linuxInventory(process.pid,getBoot()),
    active:(pid,key)=>liveProcess(pid,key,getBoot()),identity:sameLinuxIdentity,privateDirectory:linuxPrivateDirectory,filesystem:assertLinuxFilesystem,entryPath:linuxEntryPath,
    hubTaskName:home=>linuxUnitName('hub',home),hubRegistrationPath:home=>join(home,'profiles','bbff-hub','hub-registration.json')};
}
