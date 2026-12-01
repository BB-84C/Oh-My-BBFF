import {createHash} from 'node:crypto';
import {lstat,readFile,realpath,unlink} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {writeFileAtomic} from './atomic.mjs';
import {isHubProfile} from './hub-paths.js';

const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&isAbsolute(a)&&isAbsolute(b)&&resolve(a).toLowerCase()===resolve(b).toLowerCase();
export function hubCommand(id,{entry,exe}={}){
  // Exact supported Node invocation only: no runtime flags, loader/overlay
  // injection, alternative executable, or substring match on profile names.
  const line=id?.commandLine??'';
  if(!/^\s*(?:"[^"\r\n]*"|[^\s"]+)(?:[ \t]+(?:"[^"\r\n]*"|[^\s"]+))*[ \t]*$/.test(line))return null;
  const argv=[...line.matchAll(/"([^"]*)"|([^\s"]+)/g)].map(m=>m[1]??m[2]);
  if(!samePath(id.executable,exe)||!(/^(?:node|node\.exe)$/i.test(argv[0]??'')||samePath(argv[0],exe))||!samePath(argv[1],entry))return null;
  const args=argv.slice(2), profile=args[0]==='--profile'?args.splice(0,2)[1]:args.shift();
  if(profile!=='bbff-hub')return null;
  const command=args.shift();
  if(command==='setup'&&(args.length===0||args.length===2&&args[0]==='--profile'&&isHubProfile(args[1])))return command;
  if((command==='status'||command==='uninstall')&&args.length===0||command==='pair'&&args.length===1&&args[0]&&!args[0].startsWith('-'))return command;
  return null;
}
const stamp=id=>id?.creationKey&&id.ownerId&&id.sessionId&&id.executable&&id.commandLine?createHash('sha256').update(JSON.stringify([id.pid,id.creationKey,id.executable,id.commandLine,id.ownerId,id.sessionId])).digest('hex'):null;
const proofPath=(home,id)=>join(home,'profiles','bbff-hub',`command-${id.pid}-${stamp(id)}.json`);
const safeBundles=bundles=>Array.isArray(bundles)&&bundles.includes('oh-my-bbff-hub')&&bundles.every(x=>['@deepseek-ai/dsh-base','oh-my-bbff-hub'].includes(x));
export const commandServices=['storage.backend.json','storageDomain','sessionPersistence','webServer','schedule'];
export async function publishCommandProof({home,native,id,bundles,getService}){
  if(!hubCommand(id,native)||!stamp(id)||!safeBundles(bundles)||commandServices.some(getService))return;
  const dir=join(home,'profiles','bbff-hub');if(!samePath(await realpath(dir),dir))return;
  const file=proofPath(home,id);
  await writeFileAtomic(file,JSON.stringify({schema:1,identity:stamp(id),composition:'native-storage-free'})+'\n');
  return ()=>unlink(file).catch(()=>{});
}
export async function isCommandNonWriter(home,native,id){
  if(!Number.isInteger(id?.pid)||!hubCommand(id,native)||!stamp(id))return false;
  try{
    const file=proofPath(home,id), st=await lstat(file);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>256||!samePath(await realpath(file),file))return false;
    const r=JSON.parse(await readFile(file,'utf8'));
    return r.schema===1&&r.identity===stamp(id)&&r.composition==='native-storage-free';
  }catch{return false;}
}
