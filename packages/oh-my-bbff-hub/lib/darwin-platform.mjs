export {darwinServiceId} from './darwin-binding.mjs';
import {constants,lstatSync,realpathSync} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {dirname,isAbsolute,join,parse,resolve,sep} from 'node:path';
import {linuxPath,verifyLinuxStorage} from './linux-platform.mjs';
import {linuxEntryPath,npmEntryIndex} from './linux-process.mjs';
import {commandInvocation,inertNodeFlags} from './native-inventory.mjs';
import {darwinLabel,makeLaunchd,plistToken} from './darwin-launchd.mjs';
import {darwinNative,darwinNativeUnsupported,darwinParentMatches,sameDarwinIdentity} from './darwin-native.mjs';

const fault=(code,msg)=>Object.assign(Error(msg),{code});
export function darwinPathKey(path){
  let root=resolve(path), tail=[];
  for(;;){
    try{const s=lstatSync(root,{bigint:true});if(s.isSymbolicLink())throw Error('Linked macOS pathname');return JSON.stringify([s.dev.toString(),s.ino.toString(),...tail]);}
    catch(e){if(e.code!=='ENOENT'||root===dirname(root))throw e;tail.unshift(parse(root).base.normalize('NFC'));root=dirname(root);}
  }
}
export function checkedDarwinRoot(path,{allowMissing=false}={}){
  if(!isAbsolute(path)||resolve(path)!==path)throw Error('Unverified absolute macOS pathname');
  const {root}=parse(path);let here=root;
  for(const word of path.slice(root.length).split(sep).filter(Boolean)){
    const next=join(here,word);
    try{const s=lstatSync(next);if(!s.isDirectory()||s.isSymbolicLink())throw Error('Linked macOS storage root');}
    catch(e){if(!allowMissing||e.code!=='ENOENT')throw e;return realpathSync.native(here);}
    here=next;
  }
  return realpathSync.native(here);
}
export async function assertDarwinFilesystem(path,{read=dir=>darwinNative().filesystem(dir)}={}){
  try{const fs=read(checkedDarwinRoot(path,{allowMissing:true}));if(fs?.local&&['apfs','hfs'].includes(fs.type))return fs.type;}
  catch(error){if(darwinNativeUnsupported(error))throw error;/* unreadable storage fails closed */}
  throw fault('STORAGE_FILESYSTEM_UNSUPPORTED','Hub needs storage on a verified local macOS filesystem (APFS or HFS+).');
}
export function verifyDarwinStorage(composition,options){
  return verifyLinuxStorage(composition,{...options,filesystem:assertDarwinFilesystem,token:plistToken,equivalent:(a,b)=>darwinPathKey(a)===darwinPathKey(b)});
}
export async function darwinPrivateDirectory(path){
  checkedDarwinRoot(path);
  const st=await lstat(path,{bigint:true});
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==BigInt(process.getuid())||(st.mode&0o077n)!==0n)throw fault('PRIVATE_DIRECTORY_UNVERIFIED','Hub needs an owner-only directory.');
  const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{
    const a=await fd.stat({bigint:true});if(a.dev!==st.dev||a.ino!==st.ino||a.uid!==st.uid||(a.mode&0o077n)!==0n)throw Error('Private directory changed');
    // A macOS ACL can grant access notwithstanding the POSIX mode.
    if(!darwinNative().aclFree(fd.fd))throw fault('PRIVATE_DIRECTORY_UNVERIFIED','Hub needs a private directory without extended ACL entries.');
  }finally{await fd.close();}
}
export const darwinPath=(exe,path=process.env.PATH??'')=>linuxPath(exe,path)+':/usr/sbin:/sbin';
const npmNative=/\/node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js$/;
const readOnly=new Set(['--help','-h','--version','-V','--dump-config','--dump-config-schema','--dump-default-config']);
export function isDarwinSetupCarrier(row,{entry,exe}={}){
  if(row?.platform!=='darwin'||!Array.isArray(row.argv))return false;
  const i=npmEntryIndex(row.argv), script=row.argv[i];
  if(i<1||typeof script!=='string'||!inertNodeFlags(row.argv.slice(1,i))||commandInvocation(row.argv.slice(i+1))!=='setup')return false;
  try{return darwinPathKey(row.executable)===darwinPathKey(exe)&&darwinPathKey(realpathSync.native(script))===darwinPathKey(entry);}catch{return false;}
}
function mayServe(row){
  if(/(?:^|\/)dsh$/.test(row.executable))return true;
  const i=npmEntryIndex(row.argv), script=row.argv[i];
  if(i<1||typeof script!=='string'||!/(?:^|\/)(?:dsh|bin\.js)$/.test(script))return false;
  if(isAbsolute(script)&&!npmNative.test(realpathSync.native(script)))return false;
  // An unresolved relative native-looking entry is conservatively included.
  const args=row.argv.slice(i+1);
  if(inertNodeFlags(row.argv.slice(1,i))&&commandInvocation(args))return false;
  if(args.some(x=>readOnly.has(x)))return false;
  for(let j=0;j<args.length;j++){
    const arg=args[j];
    if(['--profile','--patch','--host','--port','--public-url','--from-default-profile','--tls-cert','--tls-key'].includes(arg)){j++;continue;}
    if(arg==='--trusted-host'){while(args[j+1]&&!args[j+1].startsWith('-'))j++;continue;}
    if(!arg.startsWith('-'))return arg!=='plugin';
  }
  return true;
}
export function darwinInventory(native,self=process.pid,uid=process.getuid()){
  const own=native.inspect(self);if(!own)throw Error('Cannot verify the current macOS process');
  const processes=[],parents=new Map(),uninspectablePids=[],names=new Set();
  const pids=native.pids(), census={listed:pids.length,shortRead:0,shortUnreadable:0,skippedOtherUser:0,candidates:0,inspected:0,disappeared:0,uninspectable:0,sameUserDsh:0};
  for(const pid of pids){
    if(pid===self)continue;
    let info;try{info=native.short(pid);}catch(error){if(darwinNativeUnsupported(error))throw error;census.shortUnreadable++;uninspectablePids.push(pid);continue;}
    if(!info){census.disappeared++;continue;}
    census.shortRead++;
    if(info.uid!==uid&&info.ruid!==uid){census.skippedOtherUser++;continue;}
    if(info.dead||!/^(?:node|dsh|npm|npx)[a-z0-9._-]*$/i.test(info.comm))continue;
    census.candidates++;
    try{
      const row=native.inspect(pid);
      if(!row){census.disappeared++;continue;}
      census.inspected++;
      if(!mayServe(row))continue;
      processes.push(row);parents.set(pid,row);
      if(row.uid===uid||row.ruid===uid)census.sameUserDsh++;
    }catch(error){if(darwinNativeUnsupported(error))throw error;uninspectablePids.push(pid);names.add(info.comm);}
  }
  // Non-candidate ancestors need only short + unique records. An inaccessible
  // or changed link is not evidence to exempt a writer.
  const ancestor=pid=>{
    if(parents.has(pid))return parents.get(pid);
    if(pid===self)return own;
    try{
      const a=native.unique(pid), p=native.short(pid), b=native.unique(pid);
      if(p&&!p.dead&&a&&b?.creationKey===a.creationKey&&b.parentCreationKey===a.parentCreationKey)return {...p,...b};
    }catch(error){if(darwinNativeUnsupported(error))throw error;}
    return null;
  };
  for(const row of processes){
    const seen=new Set([row.pid]);let child=row;
    while(child.parentCreationKey&&child.parentPid>0&&!seen.has(child.parentPid)){
      seen.add(child.parentPid);const parent=ancestor(child.parentPid);
      if(!darwinParentMatches(parent,child))break;
      parents.set(parent.pid,parent);child=parent;
    }
  }
  Object.assign(census,{uninspectable:uninspectablePids.length,uninspectableNames:[...names].sort()});
  return {platform:'darwin',ownerId:own.ownerId,sessionId:own.sessionId,processes,parents:[...parents.values()],uninspectablePids,self:own,census};
}
export function darwinAdapter(){
  const manager=makeLaunchd();
  return {supported:true,platform:'darwin',manager,inspect:pid=>darwinNative().inspect(pid),inventory:()=>darwinInventory(darwinNative()),
    active:(pid,key)=>darwinNative().active(pid,key),watch:(pid,key)=>darwinNative().watch(pid,key),identity:sameDarwinIdentity,
    privateDirectory:darwinPrivateDirectory,filesystem:assertDarwinFilesystem,entryPath:linuxEntryPath,
    hubTaskName:home=>darwinLabel('hub',home),hubRegistrationPath:home=>join(home,'profiles','bbff-hub','hub-registration.json')};
}
