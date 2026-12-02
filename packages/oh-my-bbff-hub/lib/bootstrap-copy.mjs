import {createHash} from 'node:crypto';
import {lstat,readFile,readdir,realpath} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {basename,isAbsolute,join,relative,resolve,toNamespacedPath} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMap,isScalar,isSeq,parseDocument} from 'yaml';
import {containsPath} from './workspace-routing.js';

const require=createRequire(import.meta.url), native=process.platform==='win32';
const pkg=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const rowName=value=>typeof value==='string'&&/^[\w@./-]{1,120}$/.test(value)?value:null;
export const sourceBlocked=(message,rowIds=[])=>Object.assign(Error(message),{code:'SOURCE_BLOCKED',status:409,rowIds:[...new Set(rowIds)].sort()});
let getAttributes;
function reparse(path){
  if(!native)return false;
  if(!getAttributes)getAttributes=require('koffi').load('kernel32.dll').func('__stdcall','GetFileAttributesW','uint32',['str16']);
  // Node's filesystem APIs accept long paths; use the equivalent Win32
  // spelling here so the independent reparse check sees the same entry.
  const value=getAttributes(toNamespacedPath(path));
  if(value===0xffffffff)throw sourceBlocked('The source profile tree could not be verified.');
  return (value&0x400)!==0;
}
async function assertTree(dir,{fingerprint=false}={}){
  const root=await lstat(dir);
  if(!root.isDirectory()||root.isSymbolicLink()||reparse(dir)||relative(dir,await realpath(dir))!=='')throw sourceBlocked('The source profile is a reparse point or junction.');
  const pending=[dir], rows=[];let count=0,total=0;
  while(pending.length){
    const at=pending.pop();
    const items=await readdir(at,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    for(const item of items){
      if(!fingerprint&&at===dir&&(native?item.name.toLowerCase():item.name)==='storages')continue;
      if(++count>100_000)throw sourceBlocked('The source profile tree exceeds its verification bound.');
      const path=join(at,item.name);
      let linked;
      try{linked=item.isSymbolicLink()||reparse(path);}
      catch(e){const exists=await lstat(path).then(()=>true,x=>{if(x.code==='ENOENT')return false;throw x;});if(!exists)continue;throw e;}
      if(linked)throw sourceBlocked('The source profile contains a reparse point or junction.');
      if(item.isDirectory()){
        pending.push(path);if(fingerprint)rows.push([relative(dir,path),'directory']);
      }else if(!item.isFile())throw sourceBlocked('The source profile contains an unsupported filesystem entry.');
      else if(fingerprint){
        const st=await lstat(path);
        if(!st.isFile()||st.isSymbolicLink()||(total+=st.size)>96*1024*1024)throw sourceBlocked('The created profile exceeds its Undo verification bound.');
        rows.push([relative(dir,path),createHash('sha256').update(await readFile(path)).digest('hex')]);
      }
    }
  }
  if(fingerprint)return createHash('sha256').update(JSON.stringify(rows.sort(([a],[b])=>a.localeCompare(b)))).digest('hex');
}
export const bootstrapEscrowSeal=dir=>assertTree(dir,{fingerprint:true});
async function direct(file,{optional=false,limit=2**20}={}){
  try{
    const st=await lstat(file);
    if(!st.isFile()||st.isSymbolicLink()||reparse(file)||st.nlink!==1||st.size>limit)throw sourceBlocked('The source profile manifest or patch is not a safe regular file.');
    return await readFile(file);
  }catch(e){if(optional&&e.code==='ENOENT')return null;throw e;}
}
function resolvesToSource(value,dir){
  if(typeof value!=='string')return false;
  let raw=value.trim();
  if(/^file:\/\//i.test(raw)){try{raw=fileURLToPath(raw);}catch{return false;}}
  else if(/^file:/i.test(raw))raw=raw.slice(5);
  if(!isAbsolute(raw)&&!/^\.{1,2}[\\/]/.test(raw))return false;
  const key=resolve(dir,raw);
  return containsPath(native?dir.toLowerCase():dir,native?key.toLowerCase():key);
}
function hazardousRows(bytes,dir){
  if(!bytes)return [];
  const doc=parseDocument(bytes.toString('utf8'),{strict:true,uniqueKeys:true,customTags:tags=>tags});
  if(doc.errors.length||doc.warnings.some(w=>!w.message.includes('tag:yaml.org,2002:js'))||doc.contents!==null&&!isSeq(doc.contents))throw sourceBlocked('The source profile patch could not be parsed safely.');
  // Refuse alias expansion instead of inspecting a divergent view of the patch.
  try{doc.toJS({maxAliasCount:0});}catch{throw sourceBlocked('The source profile patch contains an unresolved alias.');}
  const found=new Set();
  function visit(x,id){
    if(isScalar(x)){
      let hazard=resolvesToSource(x.value,dir);
      if(!hazard&&x.tag==='tag:yaml.org,2002:js'&&typeof x.value==='string'){
        const strings=[...x.value.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map(m=>m[2].replaceAll('\\\\','\\'));
        hazard=strings.some(text=>resolvesToSource(text,dir));
      }
      if(hazard)found.add(id);
    }else if(isMap(x)){
      const next=rowName(x.get('id'))??id;
      for(const pair of x.items)if(pair.key?.value!=='id')visit(pair.value,next);
    }else if(isSeq(x))for(const child of x.items)visit(child,id);
  }
  for(const [i,row] of (doc.contents?.items??[]).entries())visit(row,`patch row ${i+1}`);
  return [...found];
}

export async function bootstrapSourceStamp(dir,patchName){
  const stamp=async path=>{
    try{const a=await lstat(path,{bigint:true});return [a.dev,a.ino,a.size,a.mtimeNs,a.ctimeNs,a.nlink].join(':')+':'+a.isSymbolicLink();}
    catch(e){if(e.code==='ENOENT')return 'missing';throw e;}
  };
  return (await Promise.all(['package.json',patchName].map(name=>stamp(join(dir,name))))).join('|');
}

// The only byte payload returned internally is the patch. Never return it to a browser.
export async function readBootstrapSource(dir,patchName){
  if(basename(patchName)!==patchName)throw sourceBlocked('Invalid native profile patch name.');
  await assertTree(dir);
  const manifest=await direct(join(dir,'package.json')), patch=await direct(join(dir,patchName),{optional:true});
  let raw;
  try{raw=JSON.parse(manifest);}catch{throw sourceBlocked('The source profile manifest could not be parsed.');}
  const deps=raw.dependencies??{};
  if(!deps||typeof deps!=='object'||Array.isArray(deps))throw sourceBlocked('Invalid native dependency declarations.');
  const bundles=raw.dsh?.profile?.bundles;
  if(!Array.isArray(bundles)||bundles.some(id=>typeof id!=='string'||!pkg.test(id))||new Set(bundles).size!==bundles.length)throw sourceBlocked('Invalid native bundle declarations.');
  const specs=[], ids=[], hazards=[];
  for(const [id,value] of Object.entries(deps)){
    if(!pkg.test(id)||typeof value!=='string'||!value||value!==value.trim()||value.length>1024||/[\0\r\n]/.test(value))throw sourceBlocked('The source has an unsupported dependency declaration.',[rowName(id)??'dependency']);
    if(/^link:/i.test(value)||/^file:/i.test(value)&&(!isAbsolute(value.slice(5))||!/\.tgz$/i.test(value)||resolvesToSource(value,dir))){hazards.push(id);continue;}
    const spec=value.startsWith('file:')?value:`${id}@${value}`;
    if(!value.startsWith('file:')&&!/^(?:npm:[@\w./-]+@)?[\w.*^~+<>=| -]+$/i.test(value))throw sourceBlocked('Only registry dependencies and absolute tarballs can be copied.',[id]);
    specs.push(spec);ids.push(id);
  }
  const rowIds=[...hazards,...hazardousRows(patch,dir)];
  if(rowIds.length)throw sourceBlocked('Fix the listed relative, linked, or source-local dependencies and patch paths before copying.',rowIds);
  const seal=createHash('sha256').update(manifest).update('\0').update(patch??'').digest('hex');
  return {specs,ids,bundles,patch,seal};
}
