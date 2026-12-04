// Kept identical to the Hub's path primitives and longest-prefix expression.
import {realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,parse,relative,resolve,sep} from 'node:path';
import {samePath} from './path-identity.mjs';
const identity=v=>typeof v==='string'&&v.length>0&&v.trim()===v;
export function pathKey(value){
  if(!identity(value)||!isAbsolute(value)||resolve(value)===parse(resolve(value)).root)throw Error('Invalid absolute workspace ownership path');
  const p=resolve(value);
  if(process.platform!=='darwin')return process.platform==='win32'?p.toLowerCase():p;
  let at=p;const suffix=[];
  for(;;){
    try{return join(realpathSync.native(at),...suffix);}
    catch(e){if(e.code!=='ENOENT'||at===dirname(at))throw e;suffix.unshift(basename(at));at=dirname(at);}
  }
}
export function containsPath(base,path){
  if(process.platform==='darwin'){
    try{for(let at=path;;at=dirname(at)){if(samePath(base,at))return true;if(at===dirname(at))return false;}}
    catch{return false;}
  }
  const rel=relative(base,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));
}
export function workspaceOwner(p,cwd){
  let key;try{key=pathKey(cwd)}catch{return null}
  if(p.privateWorkspace&&key===p.privateWorkspace.path)return p.privateWorkspace.profile;
  return p.workspaceRules.find(row=>containsPath(row.path,key))?.profile??p.defaultProfile;
}
