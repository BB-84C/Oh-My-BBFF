import {constants} from 'node:fs';
import {open,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {writeFileAtomic} from './atomic.mjs';
import {linuxServiceRefusalMessage as serviceRefusalMessage} from './linux-service-exit.mjs';
import {darwinNativeUnsupported} from './darwin-native.mjs';

export const macRefusal=()=>Object.assign(Error(serviceRefusalMessage),{code:'LAUNCHD_MANAGED_INSTANCE_UNVERIFIED'});
export {serviceRefusalMessage};
export const darwinRefused=e=>e?.code==='LAUNCHD_MANAGED_INSTANCE_UNVERIFIED'||darwinNativeUnsupported(e);
export const darwinInvalidRegistration=e=>e instanceof SyntaxError||['ENOENT','ELOOP','DARWIN_SERVICE_FILE_INVALID','DARWIN_REGISTRATION_INVALID','LAUNCHD_MANAGED_INSTANCE_UNVERIFIED'].includes(e?.code);
export const darwinRefusalText=e=>darwinNativeUnsupported(e)?'The macOS native process ABI is unsupported — rerun setup with a supported Node/macOS build.':serviceRefusalMessage;
const marker=(paths,role)=>join(paths.run,`darwin-${role}-refusal.json`);
export async function privateDarwinFile(path,limit=1024*1024){
  try{
    const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const s=await fd.stat();if(!s.isFile()||s.nlink!==1||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.size>limit)throw Object.assign(Error('Unverified macOS service file'),{code:'DARWIN_SERVICE_FILE_INVALID'});return await fd.readFile('utf8');}
    finally{await fd.close();}
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export async function resetDarwinRefusal(paths,role){
  const file=marker(paths,role);if(await privateDarwinFile(file,2048)!==null)await unlink(file);
}
export async function darwinRefusalRecorded(paths,role,label){
  try{const data=JSON.parse(await privateDarwinFile(marker(paths,role),2048));return data?.code===77&&data.label===label?darwinRefusalText({nativeUnsupported:data.nativeUnsupported===true}):null;}
  catch{return null;}
}
// launchd only filters success vs failure, not specific numeric codes. The
// deterministic refusal keeps its typed value in private diagnostics and is
// represented by a clean exit to launchd. All other startup errors stay nonzero.
export async function darwinRefusalExit(paths,role,label,error){
  if(!darwinRefused(error))return 1;
  if(process.env.BBFF_LAUNCHD_LABEL!==label)return 77;
  try{await writeFileAtomic(marker(paths,role),JSON.stringify({label,code:77,...(darwinNativeUnsupported(error)?{nativeUnsupported:true}:{})})+'\n');}
  catch{/* Even a missing/damaged DSH home must not create a restart storm. */}
  return 0;
}
