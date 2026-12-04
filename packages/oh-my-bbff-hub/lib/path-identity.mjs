import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {checkedDarwinRoot,darwinPathKey} from './darwin-platform.mjs';
export function lexicalPathKey(path,platform=process.platform){
  const p=resolve(path);return platform==='win32'?p.toLowerCase():platform==='darwin'?darwinPathKey(p):p;
}
export function samePath(a,b,platform=process.platform){
  return typeof a==='string'&&typeof b==='string'&&isAbsolute(a)&&isAbsolute(b)&&lexicalPathKey(a,platform)===lexicalPathKey(b,platform);
}
/** A writer can use only a canonical, nonlinked root; aliasing mounts can share an inode. */
export async function physicalWriteRoot(path,platform=process.platform){
  if(!path)return null;
  if(platform==='darwin')checkedDarwinRoot(path,{allowMissing:true});
  const key=lexicalPathKey(path,platform);
  try{
    const st=await lstat(path,{bigint:true});
    if(!st.isDirectory()||st.isSymbolicLink()||platform!=='darwin'&&!samePath(await realpath(path),path,platform))throw Error('Unverified storage root');
    return {key,inode:platform==='win32'?null:`${st.dev}:${st.ino}`};
  }catch(e){if(e.code!=='ENOENT')throw e;return {key,inode:null};}
}
export const sameWriteRoot=(a,b)=>!!a&&!!b&&(a.key===b.key||a.inode!==null&&a.inode===b.inode);
