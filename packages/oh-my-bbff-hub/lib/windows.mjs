import {fileURLToPath} from 'node:url';
import {lstat} from 'node:fs/promises';
import {windowsPowerShell} from './windows-powershell.mjs';
import {makeHandleAdapter,waitProcessExit} from './native-handle.mjs';
import {nativeInventory} from './native-inventory.mjs';
const helper=fileURLToPath(new URL('./windows-identity.ps1',import.meta.url));
const fields=['pid','creationKey','executable','commandLine','sessionId','ownerId'];
export const sameIdentity=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
// Backward-compatibility test witness, not a runtime ownership adapter.
export async function legacyWindowsInspection(args){
  const {stdout}=await windowsPowerShell(['-File',helper,...args],{timeout:12000,maxBuffer:2*1024*1024});
  return JSON.parse(stdout.trim());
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
    async inventory(reason){return handles?nativeInventory(handles,reason):unsupported();},
    terminate,terminateHub:terminate,
    async privateDirectory(path){if(!handles)return;const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Unsafe Hub directory');
      const id=inspect(process.pid);if(!id)throw Error('Cannot secure the Hub workspace');handles.secureDirectory(path,id.ownerId);},
  };
}
