import {realpathSync} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
export function lexicalPathKey(path,platform=process.platform){
  const p=resolve(path);return platform==='win32'?p.toLowerCase():p;
}
export function samePath(a,b,platform=process.platform){
  return typeof a==='string'&&typeof b==='string'&&isAbsolute(a)&&isAbsolute(b)&&lexicalPathKey(a,platform)===lexicalPathKey(b,platform);
}
/** Normalize the deepest existing ancestor, including for a not-yet-created workspace. */
export function workspacePathKey(value){
  if(process.platform==='win32')return lexicalPathKey(value);
  const missing=[];let path=resolve(value);
  for(;;){
    try{return join(realpathSync(path),...missing);}
    catch(e){if(e.code!=='ENOENT'||dirname(path)===path)throw e;missing.unshift(basename(path));path=dirname(path);}
  }
}
/** A writer can use only a canonical, nonlinked root; aliasing mounts can share an inode. */
export async function physicalWriteRoot(path,platform=process.platform){
  if(!path)return null;
  const key=lexicalPathKey(path,platform);
  try{
    const st=await lstat(path,{bigint:true});
    if(!st.isDirectory()||st.isSymbolicLink()||!samePath(await realpath(path),path,platform))throw Error('Unverified storage root');
    return {key,inode:platform==='win32'?null:`${st.dev}:${st.ino}`};
  }catch(e){if(e.code!=='ENOENT')throw e;return {key,inode:null};}
}
export const sameWriteRoot=(a,b)=>!!a&&!!b&&(a.key===b.key||a.inode!==null&&a.inode===b.inode);
