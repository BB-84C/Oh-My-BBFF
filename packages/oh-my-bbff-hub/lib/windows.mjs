import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const execute=promisify(execFile);
const helper=fileURLToPath(new URL('./windows-identity.ps1',import.meta.url));
const fields=['pid','creationKey','executable','commandLine','sessionId','ownerId'];
export const sameIdentity=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
export function windowsAdapter(platform=process.platform) {
  const call=async args=>{
    if(platform!=='win32')throw Object.assign(Error('UNSUPPORTED: Hub child lifecycle has only a Windows implementation'),{code:'UNSUPPORTED'});
    let stdout;
    try{({stdout}=await execute('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,...args],{windowsHide:true,timeout:args[0]==='terminate'?65000:12000,maxBuffer:2*1024*1024}));}
    catch(e){throw Error('Windows process verification failed; no replacement was started',{cause:e});}
    return JSON.parse(stdout.trim());
  };
  return {
    get supported(){return platform==='win32';},
    inspect:pid=>call(['identity',String(pid)]),inventory:()=>call(['inventory',String(process.pid)]),listener:port=>call(['listener',String(port)]),
    async terminate(expected){
      const confirmed=await call(['terminate',String(expected.pid),Buffer.from(JSON.stringify(expected)).toString('base64')]);
      if(!confirmed)throw Error('STOP_UNVERIFIED: exact process handle was not terminated');
    },
    async privateDirectory(path){if(platform==='win32')await call(['private','0',Buffer.from(path).toString('base64')]);}
  };
}
