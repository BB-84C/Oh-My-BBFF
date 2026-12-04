import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,readFile,statfs,open,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,isAbsolute,join,resolve,relative,sep} from 'node:path';
import {promisify} from 'node:util';
import {parseDocument,isMap,isSeq,isScalar} from 'yaml';
import {bootIdentity,inspectLinux,linuxInventory,linuxEntryPath,liveProcess,sameLinuxIdentity} from './linux-process.mjs';
import {linuxManagedRefusalExit} from './linux-service-exit.mjs';
export {parseProcStat} from './linux-process.mjs';
export {linuxManagedRefusal,linuxManagedRefusalExit} from './linux-service-exit.mjs';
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
export function renderService({exe,args,home,cwd,path,log,role}){
  if(![exe,home,cwd,log].every(isAbsolute)||!Array.isArray(args))throw Error('Invalid absolute Linux service descriptor');
  const word=systemdWord, property=value=>{word(value);return value.replaceAll('%','%%');};
  return ['[Unit]','Description=Oh-My-BBFF service','StartLimitIntervalSec=0','','[Service]',
    'Type=exec','Restart=always','RestartSec=1s','RestartSteps=5','RestartMaxDelaySec=30s',...(role==='hub'||role==='door'?[`RestartPreventExitStatus=${linuxManagedRefusalExit}`]:[]),'TimeoutStopSec=15s','UMask=0077',
    `WorkingDirectory=${property(cwd)}`,`Environment=${word('DSH_HOME='+home)} ${word('PATH='+path)}`,
    `ExecStart=:${[exe,...args].map(word).join(' ')}`,`StandardOutput=append:${property(log)}`,'StandardError=inherit','','[Install]','WantedBy=default.target',''].join('\n');
}
const fsTypes=new Map([['ext4',0xef53n],['xfs',0x58465342n],['btrfs',0x9123683en],['zfs',0x2fc12fc1n],['f2fs',0xf2f52010n]]);
export function linuxStorageType(magic,type){return fsTypes.has(type)&&BigInt.asUintN(32,BigInt(magic))===fsTypes.get(type);}
const unescapeMount=x=>x.replace(/\\([0-7]{3})/g,(_,n)=>String.fromCharCode(parseInt(n,8)));
const contains=(a,b)=>{const r=relative(a,b);return !isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep);};
export async function assertLinuxFilesystem(path){
  try{
    if(!isAbsolute(path))throw Error('Storage path is not absolute');
    let existing=path, canonical;
    for(;;){
      try{const st=await lstat(existing);canonical=await realpath(existing);if(!st.isDirectory()||st.isSymbolicLink()||canonical!==existing)throw Error('Unverified storage directory');break;}
      catch(e){if(e.code!=='ENOENT'||dirname(existing)===existing)throw e;existing=dirname(existing);}
    }
    const {type}=await statfs(canonical,{bigint:true});
    const mounts=(await readFile('/proc/self/mountinfo','utf8')).trim().split('\n').map(l=>{
      const [head,tail]=l.split(' - ');return {at:unescapeMount(head.split(' ')[4]??''),type:tail?.split(' ')[0]};
    }).filter(x=>isAbsolute(x.at)&&contains(x.at,canonical)).sort((a,b)=>b.at.length-a.at.length);
    if(!linuxStorageType(type,mounts[0]?.type))throw Error('Unsupported Linux filesystem');
    return mounts[0].type;
  }catch{throw fault('STORAGE_FILESYSTEM_UNSUPPORTED','Hub needs storage on a verified local Linux filesystem (ext4, XFS, Btrfs, ZFS or F2FS).');}
}
export async function verifyLinuxStorage(composition,{home,profileDir,expected,filesystem=assertLinuxFilesystem,token=systemdWord,equivalent=(a,b)=>a===b}){
  const doc=parseDocument(composition,{strict:true});
  const row=isSeq(doc.contents)?doc.contents.items.filter(x=>isMap(x)&&x.get('id')==='storage-json'):[];
  const config=row[0]?.get('config',true), node=isMap(config)?config.get('root',true):null;
  const raw=isScalar(node)&&typeof node.value==='string'?node.value:null;
  const expr=node?.tag==='tag:yaml.org,2002:js'||node?.tag==='!!js';
  const path=expr?raw==="dshHomePath('storages')"?join(home,'storages'):raw==="ctx.get('profileContext').dir + '/storages'"?join(profileDir,'storages'):null:raw;
  if(doc.errors.length||row.length!==1||row[0].get('disabled')===true||!path||!isAbsolute(path)||resolve(path)!==path||expected&&!equivalent(expected,path))throw fault('STORAGE_ROOT_UNVERIFIED','Could not verify the actual DSH storage root. Use a supported absolute local storage path.');
  token(path);await filesystem(path);return path;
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
  const required=new Set(),advisory=new Set(), walk=(node,path=[])=>{
    if(isMap(node)){if(node.get('disabled')===true)return;for(const p of node.items)walk(p.value,[...path,p.key?.value]);}
    else if(isSeq(node))for(const p of node.items)walk(p,path);
    else if(isScalar(node)&&typeof node.value==='string'){
      const expression=node.tag==='tag:yaml.org,2002:js'||node.tag==='!!js';
      const bare=expression&&/^\s*process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\])\s*$/.exec(node.value);
      const credentialSlot=/^(?:api[-_]?key|secret|token|authorization|password)$/i.test(path.at(-1)??'')||path.at(-2)==='env';
      if(bare)(credentialSlot?required:advisory).add(bare[1]??bare[2]);
      if(expression&&!bare)for(const m of node.value.matchAll(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g))advisory.add(m[1]);
      for(const m of node.value.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g))(expression?advisory:required).add(m[1]);
    }
  };
  walk(doc.contents);return {required:[...required].sort(),advisory:[...advisory].filter(n=>!required.has(n)).sort()};
}
export function verifySystemdVersion(output){
  const match=/^(\d+)(?=[.\s~+-]|$)/.exec(output.trim());
  const version=match?Number(match[1]):null;
  if(!Number.isSafeInteger(version)||version<254)throw fault('SYSTEMD_VERSION_UNSUPPORTED','Hub requires a Linux systemd user manager version 254 or newer. Use DSH without Hub on older systems.');
  return version;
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
    let managerVersion;
    try{if(!(await lstat(runDir+'/bus')).isSocket())throw Error();managerVersion=(await ctl(['show','-p','Version','--value'])).stdout;}
    catch{throw fault('SYSTEMD_USER_UNAVAILABLE','Hub requires a reachable systemd user manager. Run in a login session or enable user lingering.');}
    verifySystemdVersion(managerVersion);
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
