import {fileURLToPath} from 'node:url';
import {windowsPowerShell} from './windows-powershell.mjs';
import {makeHandleAdapter} from './native-handle.mjs';
const helper=fileURLToPath(new URL('./windows-identity.ps1',import.meta.url));
const fields=['pid','creationKey','executable','commandLine','sessionId','ownerId'];
export const sameIdentity=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
export function windowsAdapter(platform=process.platform) {
  const call=async args=>{
    if(platform!=='win32')throw Object.assign(Error('UNSUPPORTED: Hub child lifecycle has only a Windows implementation'),{code:'UNSUPPORTED'});
    let stdout;
    try{({stdout}=await windowsPowerShell(['-File',helper,...args],{timeout:args[0].startsWith('terminate')?65000:12000,maxBuffer:2*1024*1024}));}
    catch(e){throw Error('Windows process verification failed; no replacement was started',{cause:e});}
    return JSON.parse(stdout.trim());
  };
  return {
    get supported(){return platform==='win32';},
    handles:platform==='win32'?makeHandleAdapter({platform}):undefined,
    inspect:pid=>call(['identity',String(pid)]),inventory:()=>call(['inventory',String(process.pid)]),listener:port=>call(['listener',String(port)]),
    census:ports=>call(['census',String(process.pid),Buffer.from(JSON.stringify([...new Set(ports)])).toString('base64')]),
    async terminateHub(expected){
      const confirmed=await call(['terminate-hub',String(expected.pid),Buffer.from(JSON.stringify(expected)).toString('base64')]);
      if(!confirmed)throw Error('STOP_UNVERIFIED: exact Hub process handle was not terminated');
    },
    async terminate(expected){
      const confirmed=await call(['terminate',String(expected.pid),Buffer.from(JSON.stringify(expected)).toString('base64')]);
      if(!confirmed)throw Error('STOP_UNVERIFIED: exact process handle was not terminated');
    },
    async privateDirectory(path){if(platform==='win32')await call(['private','0',Buffer.from(path).toString('base64')]);}
  };
}
