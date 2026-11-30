import {createHash} from 'node:crypto';
import {isAbsolute,parse,relative,resolve,join,dirname,sep,basename} from 'node:path';
import {lstat,mkdir,readFile,readdir,realpath,rename,writeFile} from 'node:fs/promises';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {mergeStorages,splitStorages} from './storage-domains.mjs';
export {mergeStorages,splitStorages};

const digest=content=>createHash('sha256').update(content).digest('hex');
const sum=files=>Object.fromEntries(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([name,bytes])=>[name,digest(bytes)]));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const inside=(base,p)=>{const s=relative(base,p);return s&&s!=='..'&&!s.startsWith('..'+sep)&&!isAbsolute(s);};
const norm=p=>process.platform==='win32'?p.toLowerCase():p;
const exists=async p=>{try{return await lstat(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
async function vet(base,p,{leafFile=false}={}){
  if(typeof p!=='string'||!isAbsolute(p)||!inside(base,resolve(p)))throw Error('Migration path escapes its assigned home');
  const result=resolve(p);let cursor=base;
  for(const part of relative(base,result).split(sep)){
    cursor=join(cursor,part);const info=await exists(cursor);if(!info)break;
    if(info.isSymbolicLink()||(!info.isDirectory()&&!(leafFile&&cursor===result&&info.isFile()))||norm(await realpath(cursor))!==norm(cursor))throw Error('Migration path is a link, alias, or unsafe entry');
  }
  return result;
}
async function normalize(config){
  const {home,direction='split',inspectOffline}=config;
  if(typeof home!=='string'||!isAbsolute(home)||resolve(home)===parse(resolve(home)).root||!['split','merge'].includes(direction)||typeof inspectOffline!=='function')throw Error('Explicit home and offline process inspector are required');
  const base=resolve(home), info=await lstat(base);
  if(!info.isDirectory()||info.isSymbolicLink()||norm(await realpath(base))!==norm(base))throw Error('Unsafe home alias');
  const legacy=await vet(base,config.legacy), web=await vet(base,config.web), dreaming=await vet(base,config.dreaming), out=await vet(base,config.out),
    journal=await vet(base,direction==='merge'?config.manifest+'.rollback':config.manifest,{leafFile:true});
  const dirs=[legacy,web,dreaming,out];
  if(dirs.some((a,i)=>dirs.some((b,j)=>i!==j&&(norm(a)===norm(b)||inside(norm(a),norm(b)))))||dirs.some(a=>norm(a)===norm(journal)||inside(norm(a),norm(journal))))throw Error('Storage roots and migration journal must be disjoint (no aliases)');
  return {base,legacy,web,dreaming,out,journal,direction,inspectOffline,ownership:config.ownership,renameDirectory:config.renameDirectory??rename};
}
async function requireOffline(c){
  const observed=await c.inspectOffline({home:c.base});
  if(!Array.isArray(observed)||observed.length!==0)throw Error('Offline proof failed: a writer may still own this home');
}
async function snapshot(root){
  const info=await lstat(root);if(!info.isDirectory()||info.isSymbolicLink())throw Error('Unsafe migration source directory');
  const files=Object.create(null);let total=0;
  async function walk(dir,prefix=''){
    for(const name of (await readdir(dir)).sort()){
      const rel=prefix+name, path=join(dir,name), stat=await lstat(path);
      if(stat.isSymbolicLink())throw Error('Native storage tree contains a linked entry');
      if(stat.isDirectory()){
        if(!['session_projcache','session_projcache/sessions'].includes(rel))throw Error(`Unknown native storage directory: ${rel}`);
        await walk(path,rel+'/');
      }else if(stat.isFile()){
        if(stat.nlink>1)throw Error('Native storage input has an external hard link');
        if(++total>20000)throw Error('Native storage exceeds migration file limit');
        if(stat.size>32*1024*1024)throw Error('Native storage file exceeds migration size limit');
        files[rel]=await readFile(path);
      }else throw Error('Unsupported native storage entry');
    }
  }
  await walk(root);
  return files;
}
function diff(input,output){
  return Object.keys(output).sort().map(path=>({path,before:input[path]??null,after:output[path],changed:input[path]!==output[path]}));
}
async function calculate(c){
  await requireOffline(c);
  let input,result,reference;
  if(c.direction==='split'){
    const files=await snapshot(c.legacy);input={legacy:sum(files)};reference=input.legacy;
    const {web,dreaming,residentPreviousStatus}=splitStorages(files,c.ownership);
    result={files:{web,dreaming},residentPreviousStatus};
  }else{
    const web=await snapshot(c.web),dreaming=await snapshot(c.dreaming);input={web:sum(web),dreaming:sum(dreaming)};reference={...input.web,...input.dreaming};
    result={files:{out:mergeStorages({web,dreaming},c.ownership)}};
  }
  const outputs=Object.fromEntries(Object.entries(result.files).map(([k,v])=>[k,sum(v)]));
  const destinations=Object.fromEntries(Object.keys(outputs).map(k=>[k,c[k]]));
  const sourceRoots=c.direction==='split'?{legacy:c.legacy}:{web:c.web,dreaming:c.dreaming};
  const facts={version:1,direction:c.direction,sourceRoots,destinations,input,outputs,residentPreviousStatus:result.residentPreviousStatus??null};
  const differences=Object.fromEntries(Object.entries(outputs).map(([k,v])=>[k,diff(reference,v)]));
  return {descriptor:{...facts,id:digest(JSON.stringify(facts)),differences},files:result.files};
}

/** Read-only fingerprint. No mutation or activation before offline verification and exact revalidation. */
export async function planMigration(config){const c=await normalize(config);return (await calculate(c)).descriptor;}
function stagePath(c,id,key){const d=c[key];return join(dirname(d),`.${basename(d)}.bbff-stage-${id}-${key}`);}
async function readJournal(c){try{return JSON.parse(await readFile(c.journal,'utf8'));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
async function stageTree(path,files){
  await mkdir(dirname(path),{recursive:true});
  // An unjournaled leftover is preserved and refused, never deleted automatically.
  await mkdir(path,{mode:0o700});
  for(const [name,content] of Object.entries(files)){
    const f=join(path,...name.split('/'));await mkdir(dirname(f),{recursive:true});await writeFile(f,content,{flag:'wx',mode:0o600});
  }
}
async function proveTree(path,expected){if(!equal(sum(await snapshot(path)),expected))throw Error('Staging or destination hash changed');}

/** Stage new immutable output roots. Never overwrite source or existing target data. This does not start DSH. */
export async function applyMigration(config,approval){
  if(!/^[\da-f]{64}$/.test(approval??''))throw Error('Exact migration approval fingerprint is required');
  const c=await normalize(config);await requireOffline(c);
  return withFileLock(c.journal,async()=>{
    const {descriptor,files}=await calculate(c);
    if(descriptor.id!==approval)throw Error('Migration approval fingerprint changed');
    const keys=Object.keys(files), expectedStages=Object.fromEntries(keys.map(k=>[k,stagePath(c,approval,k)]));
    for(const p of Object.values(expectedStages))await vet(c.base,p);
    let receipt=await readJournal(c);
    if(receipt){
      if(!equal(receipt.approval,descriptor)||!equal(receipt.stages,expectedStages)||!['prepared','activated'].includes(receipt.phase))throw Error('Incompatible migration journal; explicit recovery is required');
      if(receipt.phase==='activated'){
        for(const k of keys)await proveTree(c[k],descriptor.outputs[k]);
        return {...receipt,...descriptor,alreadyApplied:true};
      }
    }else{
      for(const k of keys)if(await exists(c[k])||await exists(expectedStages[k]))throw Error('Migration target or unjournaled stage already exists; explicit recovery is required');
      for(const k of keys)await stageTree(expectedStages[k],files[k]);
      for(const k of keys)await proveTree(expectedStages[k],descriptor.outputs[k]);
      receipt={phase:'prepared',approval:descriptor,stages:expectedStages};
      await writeFileAtomic(c.journal,JSON.stringify(receipt,null,2)+'\n');
    }
    for(const k of keys){
      await requireOffline(c);
      const stage=expectedStages[k], output=c[k];await vet(c.base,output);await vet(c.base,stage);
      const destExists=await exists(output), stageExists=await exists(stage);
      if(destExists&&stageExists||!destExists&&!stageExists)throw Error('Ambiguous staged migration; explicit recovery is required');
      await proveTree(destExists?output:stage,descriptor.outputs[k]);
      if(!destExists)await c.renameDirectory(stage,output);
    }
    await requireOffline(c);
    for(const k of keys)await proveTree(c[k],descriptor.outputs[k]);
    receipt={...receipt,phase:'activated'};await writeFileAtomic(c.journal,JSON.stringify(receipt,null,2)+'\n');
    return {...receipt,...descriptor,alreadyApplied:false};
  });
}
