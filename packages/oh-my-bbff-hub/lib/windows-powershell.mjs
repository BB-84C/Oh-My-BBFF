import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec=promisify(execFile);

/** Windows PowerShell 5.1 must discover its own modules, even when the
 * caller (including DSH's pwsh tool) is PowerShell 7. */
export function windowsPowerShell(args,{env=process.env,...options}={}){
  const childEnv=Object.fromEntries(Object.entries(env).filter(([key])=>key.toLowerCase()!=='psmodulepath'));
  return exec('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',...args],{...options,env:childEnv,windowsHide:true});
}
