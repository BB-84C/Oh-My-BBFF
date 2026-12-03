import {readFileSync,readdirSync,readlinkSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {commandInvocation,inertNodeFlags} from './native-inventory.mjs';

const dead=new Set(['Z','X','x']), missing=e=>['ENOENT','ESRCH'].includes(e?.code);
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const birthRx=/^linux:([0-9a-f-]{36}):(\d{1,20})$/;
export function parseProcStat(text){
  const at=text.lastIndexOf(')'), prefix=/^(\d+) \(/.exec(text), fields=text.slice(at+1).trim().split(/\s+/);
  if(!prefix||at<3||fields.length<20||!/^\d+$/.test(fields[1])||!/^\d+$/.test(fields[3])||!/^\d{1,20}$/.test(fields[19]))throw Error('Invalid Linux process stat');
  return {pid:+prefix[1],state:fields[0],parentPid:+fields[1],sessionId:+fields[3],start:fields[19]};
}
export function bootIdentity(){
  const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  if(!uuid.test(boot))throw Error('Invalid Linux boot identity');return boot;
}
export function liveProcess(pid,key,boot=bootIdentity()){
  if(!Number.isSafeInteger(pid)||pid<1)return false;
  const wanted=birthRx.exec(key??'');if(!wanted||wanted[1]!==boot)return false;
  try{const stat=parseProcStat(readFileSync(`/proc/${pid}/stat`,'utf8'));return !dead.has(stat.state)&&stat.pid===pid&&stat.start===wanted[2];}
  catch{return false;}
}
export function sameLinuxIdentity(a,b){
  return !!a&&!!b&&a.pid===b.pid&&a.creationKey===b.creationKey&&a.ownerId===b.ownerId&&a.executable===b.executable&&a.commandLine===b.commandLine;
}
export function linuxBirthOrder(a,b){
  const x=birthRx.exec(a??''),y=birthRx.exec(b??'');return x&&y&&x[1]===y[1]?BigInt(x[2])<=BigInt(y[2]):false;
}
function statusFor(pid){
  const text=readFileSync(`/proc/${pid}/status`,'utf8');
  const u=/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(text),rss=/^VmRSS:\s+(\d+)\s+kB/m.exec(text);
  if(!u)throw Error('Linux process owner unavailable');return {uids:u.slice(1).map(Number),rss:rss?+rss[1]*1024:null};
}
export function processCgroup(pid){
  if(!Number.isSafeInteger(pid)||pid<1)throw Error('Invalid Linux process PID');
  const lines=readFileSync(`/proc/${pid}/cgroup`,'utf8').trim().split('\n');
  const match=/^0::(\/[^\x00-\x1f]*)$/.exec(lines.length===1?lines[0]:'');
  if(!match||match[1].split('/').some(s=>s==='.'||s==='..'))throw Error('Linux unified cgroup is unavailable');
  return match[1];
}
export function inspectLinux(pid,boot=bootIdentity()){
  if(!Number.isSafeInteger(pid)||pid<1)throw Error('Invalid Linux process PID');
  const root=`/proc/${pid}`;
  try{
    const from=parseProcStat(readFileSync(root+'/stat','utf8'));if(dead.has(from.state))return null;
    const {uids,rss}=statusFor(pid), exe=readlinkSync(root+'/exe'), raw=readFileSync(root+'/cmdline');
    // An original argv may contain empty arguments; preserve them, and never
    // invite a reinterpreting shell or a Windows command-line parser.
    if(!raw.length||raw.length>1024*1024||raw.at(-1)!==0||!isAbsolute(exe))throw Error('Linux executable or argv unavailable');
    const argv=new TextDecoder('utf-8',{fatal:true}).decode(raw.subarray(0,-1)).split('\0');
    const after=parseProcStat(readFileSync(root+'/stat','utf8'));
    if(dead.has(after.state)||from.start!==after.start||after.pid!==pid)return null;
    const creationKey=`linux:${boot}:${after.start}`;
    return {pid,platform:'linux',creationKey,ownerId:`uid:${uids[1]}`,sessionId:after.sessionId,parentPid:after.parentPid,executable:exe,argv,commandLine:JSON.stringify(argv),rss};
  }catch(e){if(missing(e))return null;throw e;}
}
const vFlags=new Set(['-r','--require','--loader','--experimental-loader','--import','-C','--conditions','--env-file','--env-file-if-exists','--max-old-space-size','--max_old_space_size','--icu-data-dir']);
export function npmEntryIndex(argv){
  for(let i=1;i<argv.length;i++){
    const a=argv[i];if(a==='--')return i+1;if(/^-[ep]|^--(?:eval|print)(?:=|$)/.test(a))return -1;
    if(vFlags.has(a)){i++;continue;}if(!a.startsWith('-'))return i;
  }return -1;
}
const npmNative=/\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js$/;
function nativeDsh(row){
  const i=npmEntryIndex(row.argv), word=row.argv[i];
  if(typeof word!=='string'||!/(?:^|\/)(?:dsh|bin\.js)$/.test(word))return null;
  try{const path=realpathSync(isAbsolute(word)?word:resolve(readlinkSync(`/proc/${row.pid}/cwd`),word));return npmNative.test(path)?{i,path}:null;}
  catch(e){if(missing(e)&&!liveProcess(row.pid,row.creationKey))return null;throw e;}
}
export function isLinuxSetupCarrier(row,{entry,exe}={}){
  if(row?.platform!=='linux'||row.executable!==exe||!Array.isArray(row.argv))return false;
  const i=npmEntryIndex(row.argv), script=row.argv[i];
  if(typeof script!=='string'||i<1||!inertNodeFlags(row.argv.slice(1,i)))return false;
  try{return resolve(script)===entry&&commandInvocation(row.argv.slice(i+1))==='setup'||isAbsolute(script)&&realpathSync(script)===entry&&commandInvocation(row.argv.slice(i+1))==='setup';}catch{return false;}
}
function mayServe(row){
  if(/(?:^|\/)dsh(?: \(deleted\))?$/.test(row.executable))return true;
  const n=nativeDsh(row);if(!n)return false;
  const args=row.argv.slice(n.i+1);
  if(inertNodeFlags(row.argv.slice(1,n.i))&&commandInvocation(args))return false;
  if(args.some(x=>['--help','-h','--version','-V','--dump-config','--dump-config-schema','--dump-default-config'].includes(x)))return false;
  for(let i=0;i<args.length;i++){
    const a=args[i];if(['--profile','--patch','--host','--port','--public-url','--from-default-profile','--tls-cert','--tls-key'].includes(a)){i++;continue;}
    if(a==='--trusted-host'){while(args[i+1]&&!args[i+1].startsWith('-'))i++;continue;}
    if(!a.startsWith('-'))return a!=='plugin';
  }
  return true;
}
/** Traverse same effective and real uid across login sessions; no subprocess. */
export function linuxInventory(self=process.pid,boot=bootIdentity()){
  const own=inspectLinux(self,boot);if(!own)throw Error('Cannot verify the current Linux process');
  const uid=process.getuid(), processes=[], parents=new Map(), uninspectablePids=[];
  for(const item of readdirSync('/proc',{withFileTypes:true})){
    const pid=Number(item.name);if(!item.isDirectory()||!/^\d+$/.test(item.name)||pid===self)continue;
    let info;try{info=statusFor(pid);}catch(e){if(missing(e))continue;throw e;}
    if(!info.uids.includes(uid))continue;
    let row;
    try{row=inspectLinux(pid,boot);if(!row||!mayServe(row))continue;}catch(e){
      if(missing(e))continue;
      const comm=readFileSync(`/proc/${pid}/comm`,'utf8').trim();
      if(/^(?:node(?:js)?|dsh|npm|npx)/.test(comm)||row&&/(?:dsh|node)/.test(row.executable))uninspectablePids.push(pid);
      continue;
    }
    processes.push(row);
    for(let p=row;p&&!parents.has(p.pid);){parents.set(p.pid,{pid:p.pid,parentPid:p.parentPid,creationKey:p.creationKey});try{p=p.parentPid&&inspectLinux(p.parentPid,boot);}catch{break;}}
  }
  return {ownerId:own.ownerId,sessionId:own.sessionId,processes,parents:[...parents.values()],uninspectablePids,self:own};
}
export async function linuxEntryPath(input){
  const candidates=input?[input]:(process.env.PATH??'').split(':').filter(isAbsolute).map(dir=>join(dir,'dsh'));
  for(const path of candidates){
    try{const entry=realpathSync(path), pkg=dirname(dirname(entry)), meta=JSON.parse(readFileSync(join(pkg,'package.json'),'utf8'));
      if(meta.name==='@deepseek-ai/dsh'&&typeof meta.bin?.dsh==='string'&&realpathSync(join(pkg,meta.bin.dsh))===entry)return entry;
    }catch{}
  }
  throw Error('No npm-installed DSH entry found; specify --dsh-entry');
}
