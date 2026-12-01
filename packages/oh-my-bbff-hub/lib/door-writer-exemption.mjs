import {isAbsolute,resolve} from 'node:path';
import {realpath} from 'node:fs/promises';
import {hubPaths,resolveDshHome} from './hub-paths.js';
import {doorReleasePaths,readDoorRegistration,readDoorStatus} from './door-control.mjs';
import {nodeScript} from './native-inventory.mjs';

const launcher=row=>{const {args,entry}=nodeScript(row.commandLine);return args[entry];};
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&isAbsolute(a)&&isAbsolute(b)&&resolve(a).toLowerCase()===resolve(b).toLowerCase();

/** An exemption needs the exact staged script, a protected receipt and a held
 * birth, not merely a recognizable executable, port or command-line argument. */
export async function excludeVerifiedDoor(observed,handles,{home=resolveDshHome,readRegistration=readDoorRegistration,readStatus=readDoorStatus}={}){
  const candidates=observed.processes.filter(row=>/[\\/]bbff-door\.mjs$/i.test(launcher(row)??'')&&row.ownerId===observed.ownerId&&row.sessionId===observed.sessionId);
  if(!candidates.length)return observed;
  let held;
  try{
    const paths=hubPaths(await realpath(home())), reg=await readRegistration(paths), stamp=await readStatus(paths);
    if(!reg||stamp?.digest!==reg.digest||stamp.port!==reg.port)return observed;
    const row=candidates.find(x=>x.pid===stamp.pid);
    if(!row||!samePath(row.executable,reg.exe)||!samePath(launcher(row),doorReleasePaths(paths,reg.digest,reg.directoryLayout??'full').entry))return observed;
    held=handles.open(row.pid,{filetime:stamp.filetime});
    if(!held?.active()||held.filetime!==stamp.filetime)return observed;
    const live=held.metadata();
    if(!['pid','creationKey','executable','commandLine','sessionId','ownerId'].every(key=>row[key]===live[key]))return observed;
    return {...observed,processes:observed.processes.filter(x=>x!==row)};
  }catch{return observed;}
  finally{try{held?.close();}catch{/* a query-only handle cannot authorize lifecycle */}}
}
