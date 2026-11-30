import {lstatSync,realpathSync} from 'node:fs';
import {isAbsolute,join,parse,relative,resolve,sep} from 'node:path';
import {readFile,mkdir} from 'node:fs/promises';
import {withFileLock,withFileLockSync,writeFileAtomic} from './storage-atomic.js';
export {withFileLock,withFileLockSync,writeFileAtomic};

const handles=new WeakSet();
function absoluteBase(path,label,{allowAlias=false}={}){
  if(typeof path!=='string'||!isAbsolute(path)||resolve(path)===parse(resolve(path)).root)throw Error(`Invalid absolute ${label} root`);
  const result=resolve(path),actual=realpathSync.native(result);
  if(actual===parse(actual).root||!lstatSync(actual).isDirectory())throw Error(`Invalid absolute ${label} root`);
  if(!allowAlias&&relative(result,actual)!=='')throw Error(`Unsafe ${label} root alias`);
  return actual;
}
function pathSegment(value){
  if(typeof value!=='string'||!value||value==='.'||value==='..'||/[\\/:<>"|?*\u0000-\u001f]/.test(value)||/[. ]$/.test(value)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value))throw Error('Unsafe storage path segment');
  return value;
}
function vetRelative(root,path){
  const r=relative(root,path);if(!r||r==='..'||r.startsWith(`..${sep}`)||isAbsolute(r))throw Error('Storage path escapes its root');
  let at=root;
  for(const part of r.split(sep)){
    at=join(at,part);let info;
    try{info=lstatSync(at);}catch(e){if(e.code==='ENOENT')break;throw e;}
    if(info.isSymbolicLink()||at!==path&&!info.isDirectory()||at===path&&!(info.isFile()||info.isDirectory()))throw Error('Unsafe linked storage path');
  }
}
function profileRoot(home,ctx){
  if(!ctx||typeof ctx.name!=='string'||!ctx.name||typeof ctx.dir!=='string')throw Error('Trusted profileContext is required for profile storage');
  const expected=join(home,'profiles',pathSegment(ctx.name)), actual=absoluteBase(ctx.dir,'profile',{allowAlias:true});
  if(relative(expected,actual)!=='')throw Error('Profile directory does not match trusted profile layout');
  return actual;
}

/** Resolve a declared store; no create/write or production home fallback. A caller-supplied context is trusted only after its directory is checked. */
export function resolveStorage({home,profileContext,scope,storeId,workspace,declarations,write=false}={}){
  if(typeof storeId!=='string'||!declarations||!Object.hasOwn(declarations,storeId))throw Error(`Unknown declared store: ${storeId}`);
  const row=declarations[storeId], storageHome=absoluteBase(home,'home',{allowAlias:true});
  if(!row||row.scope!==scope||!['global','profile','workspace'].includes(scope)||!['shared-locked','per-profile','exclusive'].includes(row.kind)||!Array.isArray(row.segments)||!row.segments.length||row.kind==='per-profile'&&scope!=='profile')throw Error(`Invalid storage declaration or scope: ${storeId}`);
  let owner=row.owner??null;
  if(row.kind==='exclusive'){
    owner=pathSegment(owner);
    if(write){profileRoot(storageHome,profileContext);if(profileContext.name!==owner)throw Error(`Store owner mismatch: ${storeId}`);}
  }
  const root=scope==='profile'?profileRoot(storageHome,profileContext):scope==='workspace'?absoluteBase(workspace,'workspace'):storageHome;
  const path=join(root,...row.segments.map(pathSegment));vetRelative(root,path);
  const handle=Object.freeze({path,root,scope,owner,storeId,kind:row.kind});handles.add(handle);return handle;
}

export function inventoryStorage({declarations,...options}={}){
  if(!declarations||typeof declarations!=='object')throw Error('Missing storage declarations');
  const rows=Object.keys(declarations).sort().map(storeId=>resolveStorage({...options,scope:declarations[storeId]?.scope,storeId,declarations}));
  const paths=rows.map(x=>process.platform==='win32'?x.path.toLowerCase():x.path);
  if(new Set(paths).size!==paths.length)throw Error('Duplicate declared storage path');
  return rows;
}

/** Callback is invoked after exclusive acquisition. Reads see the committed bytes at that point. */
export async function transactShared(handle,callback,lockOptions){
  if(!handles.has(handle)||handle.kind!=='shared-locked'||typeof callback!=='function')throw Error('Trusted shared-locked handle and callback required');
  const {root,path}=handle;vetRelative(root,path);
  await mkdir(join(path,'..'),{recursive:true,mode:0o700});vetRelative(root,path);
  return withFileLock(path,async()=>{
    let open=true;
    const verify=()=>{if(!open)throw Error('Storage transaction is closed');vetRelative(root,path);};
    try{return await callback(Object.freeze({path,async read(){verify();try{return await readFile(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}},async write(content){verify();return writeFileAtomic(path,content,{locked:true});}}));}
    finally{open=false;}
  },lockOptions);
}
