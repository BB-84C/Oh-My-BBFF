import {lstat,readFile,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {parseDocument} from 'yaml';

const fault=(code,message)=>Object.assign(Error(message),{code,status:409});
const unsafe=()=>fault('PROFILE_STORE_UNVERIFIED','Cannot verify the pnpm store recorded by this profile. No package change was made.');
const key=p=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);
const samePath=(a,b)=>key(a)===key(b);

async function directory(path){
  const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink()||!samePath(await realpath(path),path))throw unsafe();
}

/** A legacy/custom store is admitted only as an existing, physical pnpm
 * store layout. The first install uses one stable Hub-owned default. This
 * chooses a location, not arbitrary flags from mutable package metadata. */
export async function profileStoreBase(home,dir){
  const modules=join(dir,'node_modules'), file=join(modules,'.modules.yaml');
  let st;try{st=await lstat(file);}catch(e){
    if(e.code!=='ENOENT')throw unsafe();
    const hub=join(home,'hub'), first=join(hub,'package-store');
    await directory(home);
    for(const path of [hub,first])try{await directory(path);}catch(e){if(e.code!=='ENOENT')throw e;}
    return first;
  }
  try{
    await directory(modules);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>1024*1024||!samePath(await realpath(file),file))throw unsafe();
    const doc=parseDocument(await readFile(file,'utf8'),{strict:true,uniqueKeys:true});
    if(doc.errors.length||doc.warnings.length)throw unsafe();
    const record=doc.get('storeDir');
    if(typeof record!=='string'||!isAbsolute(record)||!/^v[1-9]\d?$/.test(basename(record))||/[\x00-\x1f\x7f]/.test(record)||process.platform==='win32'&&!/^[A-Za-z]:[\\/]/.test(record))throw unsafe();
    const store=resolve(record), base=dirname(store);await directory(base);await directory(store);
    // pnpm's content-addressable storage root is not a path to create when
    // read from a profile. Require its actual store layout at that address.
    await directory(join(store,'files'));
    return base;
  }catch(e){if(e.code==='PROFILE_STORE_UNVERIFIED')throw e;throw unsafe();}
}
export async function profilePackageEnv(home,dir,env=process.env){
  const without=Object.fromEntries(Object.entries(env).filter(([name])=>name.toLowerCase()!=='npm_config_store_dir'));
  return {...without,npm_config_store_dir:await profileStoreBase(home,dir)};
}
export function pnpmFailure(error){
  const code=[error?.stdout,error?.stderr].map(x=>typeof x==='string'?x.slice(-65536):'').join('\n').match(/\bERR_PNPM_[A-Z0-9_]{1,80}\b/)?.[0];
  return fault(code??'NATIVE_PACKAGE_CHANGE_FAILED',code?`Native package operation failed (${code}). No successful change was confirmed.`:'Native package operation failed. No successful change was confirmed.');
}
