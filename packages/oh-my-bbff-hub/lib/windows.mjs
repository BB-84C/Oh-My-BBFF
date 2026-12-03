import {lstat,realpath} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {doorRegistrationPath,doorReleasePaths} from './door-control.mjs';
import {windowsPowerShell} from './windows-powershell.mjs';
import {makeHandleAdapter,waitProcessExit} from './native-handle.mjs';
import {nativeInventory} from './native-inventory.mjs';
import {excludeVerifiedDoor} from './door-writer-exemption.mjs';
const fields=['pid','creationKey','executable','commandLine','sessionId','ownerId'];
export const sameIdentity=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
const exec=promisify(execFile), script=fileURLToPath(new URL('../scripts/service.ps1',import.meta.url));
const helper=fileURLToPath(new URL('../bin/oh-my-bbff-hub.mjs',import.meta.url));
const launchShim=fileURLToPath(new URL('./no-console-window.cjs',import.meta.url));
const hubTaskName=home=>'Oh-My-BBFF-Hub-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
const hubRegistrationPath=home=>join(home,'profiles','bbff-hub','hub-registration.json');
function hubService(s){
  return async action=>{
    try{
      const {stdout}=await windowsPowerShell(['-File',script,action,'-TaskName',s.taskName,'-DshHome',s.home,'-Port',String(s.config.hubPort),'-Node',s.exe,'-Cli',helper,'-DshEntry',s.entry,'-ManagedConfig',hubRegistrationPath(s.home)],{timeout:75000,maxBuffer:65536});
      return JSON.parse(stdout.trim());
    }catch(e){const phase=e.stderr?.match(/\bBBFF_SERVICE_CHECK (TASK_[A-Z_]+) (0x[\dA-F]{8})\b/);throw Error(`Hub service ${action} failed${phase?` (${phase[1]} ${phase[2]})`:''}.`,{cause:e});}
  };
}
function doorService(paths,reg){
  const {script,entry}=doorReleasePaths(paths,reg.digest,reg.directoryLayout??'full',reg.schedulerScript??'service.ps1');
  return async action=>{
    try{
      const r=await windowsPowerShell(['-File',script,action,'-TaskName',reg.taskName,'-DshHome',reg.home,'-Port',String(reg.port),'-Node',reg.exe,'-Cli',entry,'-DshEntry',reg.dshEntry,'-ManagedConfig',doorRegistrationPath(paths)],{timeout:75000,maxBuffer:65536});
      return JSON.parse(r.stdout.trim());
    }catch(e){const detail=e.stderr?.match(/\bBBFF_SERVICE_CHECK (TASK_[A-Z_]+) (0x[\dA-F]{8})\b/);throw Error(`Door task ${action} failed${detail?` (${detail[1]} ${detail[2]})`:''}.`,{cause:e});}
  };
}
async function entryPath(input){
  if(input){const p=resolve(input);return realpath(/\.m?js$/i.test(p)?p:join(dirname(p),'node_modules','@deepseek-ai','dsh','lib','bin.js'));}
  const {stdout}=await exec('where.exe',['dsh'],{windowsHide:true,timeout:4000});
  for(const p of stdout.trim().split(/\r?\n/)){try{return await entryPath(p);}catch{}}
  throw Error('No npm-installed DSH entry found; specify --dsh-entry');
}
export function windowsAdapter(platform=process.platform){
  const handles=platform==='win32'?makeHandleAdapter({platform}):undefined;
  const unsupported=()=>{throw Object.assign(Error('UNSUPPORTED: Hub child lifecycle has only a Windows implementation'),{code:'UNSUPPORTED'});};
  function inspect(pid){const h=handles?handles.open(pid):unsupported();try{return h?.active()?h.metadata():null;}finally{h?.close();}}
  async function terminate(expected){
    const h=handles?handles.open(expected.pid,{creationKey:expected.creationKey,signal:true}):unsupported();
    try{if(!h?.active())return;if(!sameIdentity(h.metadata(),expected))throw Error('Process identity changed');h.terminate();if(!await waitProcessExit(h,5000))throw Error('Exact handle did not exit');}
    finally{h?.close();}
  }
  return {
    get supported(){return platform==='win32';},handles,
    async inspect(pid){return inspect(pid);},
    async inventory(reason){return handles?excludeVerifiedDoor(nativeInventory(handles,reason),handles):unsupported();},
    terminate,terminateHub:terminate,
    hubTaskName,hubRegistrationPath,hubService,doorService,entryPath,launchShim,
    async privateDirectory(path){if(!handles)return;const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe Hub directory');
      const id=inspect(process.pid);if(!id)throw Error('Cannot secure the Hub workspace');handles.secureDirectory(path,id.ownerId);},
  };
}
