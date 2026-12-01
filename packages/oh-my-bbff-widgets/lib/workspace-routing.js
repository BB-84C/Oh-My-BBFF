// Kept identical to the Hub's path primitives and longest-prefix expression.
import {isAbsolute,parse,relative,resolve,sep} from 'node:path';
const identity=v=>typeof v==='string'&&v.length>0&&v.trim()===v;
export function pathKey(value){
  if(!identity(value)||!isAbsolute(value)||resolve(value)===parse(resolve(value)).root)throw Error('Invalid absolute workspace ownership path');
  const p=resolve(value);return process.platform==='win32'?p.toLowerCase():p;
}
export function containsPath(base,path){
  const rel=relative(base,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));
}
export function workspaceOwner(p,cwd){
  let key;try{key=pathKey(cwd)}catch{return null}
  if(p.privateWorkspace&&key===p.privateWorkspace.path)return p.privateWorkspace.profile;
  return p.workspaceRules.find(row=>containsPath(row.path,key))?.profile??p.defaultProfile;
}
