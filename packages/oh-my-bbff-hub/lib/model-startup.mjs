import {lstat,readFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {isMap,isSeq,parseDocument} from 'yaml';

const pi='@deepseek-ai/dsh-llm-pi-ai';
const stock=new Map([['@deepseek-ai/dsh-llm-deepseek-api-key','deepseek-official'],['@deepseek-ai/dsh-llm-deepseek-account','deepseek-account']]);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(x);
const fileName=p=>/^[\p{L}\p{N}_. ()-]{1,72}$/u.test(basename(p))?basename(p):'a user overlay';
const names=(values,n=4)=>`${values.slice(0,n).join(', ')}${values.length>n?' and '+(values.length-n)+' more':''}`;
const typed=(code,message)=>Object.assign(Error(message),{code,status:409,startDetail:message});
const unreadable=()=>typed('MODEL_COMPOSITION_UNVERIFIED','Hub could not verify the next model configuration. Check the DSH profile and its overlays before starting it.');
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
function decode(text){
  try{
    const doc=parseDocument(text,{strict:true,uniqueKeys:true,logLevel:'silent'});
    if(doc.errors.length||!isSeq(doc.contents))throw Error();
    return doc;
  }catch{throw unreadable();}
}
function listRows(items,out=[]){
  for(const item of items){
    if(!isMap(item))continue;
    out.push(item);
    const insert=item.get('insert',true), nested=item.get('config',true);
    if(isSeq(insert))listRows(insert.items,out);
    if(item.get('group')===true&&isSeq(nested))listRows(nested.items,out);
  }
  return out;
}
const keys=node=>isMap(node)?node.items.map(p=>p.key?.value).filter(id):[];
const providers=row=>keys(row.getIn(['config','providers'],true));
const enabled=row=>row.get('disabled')!==true;
const notKnown=node=>node?.tag&&node.tag!=='tag:yaml.org,2002:str';
async function bounded(file,max=4*1024*1024){
  const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.size>max)throw unreadable();
  return readFile(file,'utf8');
}
async function optionalJson(file){
  try{return JSON.parse(await bounded(file));}catch(e){if(e.code==='ENOENT')return null;throw unreadable();}
}

/** DSH's native patches assign `config` wholesale. Duplicate config writes in
 * one user file with a lost provider are mistakes, not our own layered overrides. */
export function rejectProviderOverwrite(text,path){
  // An intentionally empty patch is valid in DSH.
  if(!text.replace(/^\s*#.*$/gm,'').trim())return;
  const rows=listRows(decode(text).contents.items), writer=new Map();
  for(const row of rows){
    const key=row.get('id');if(!id(key)||!row.has('config'))continue;
    const current=providers(row), earlier=writer.get(key);
    if(earlier?.some(name=>!current.includes(name))){
      const lost=earlier.filter(name=>!current.includes(name));
      const file=fileName(path);
      throw typed('MODEL_OVERLAY_DUPLICATE',`${file} configures ${key} twice and drops provider ${names(lost,2)}. Merge both provider maps into one row.`.slice(0,267));
    }
    writer.set(key,current);
  }
}

/** Read only the relevant scalars from a DSH native dump, never credential refs,
 * headers, backend URLs, or serialized raw config. */
export function readProviderComposition(dump){
  if(typeof dump!=='string'||dump.length>4*1024*1024)throw unreadable();
  const rows=listRows(decode(dump).contents.items), available=new Set(), selected=new Set();
  let team=false,resident=null;
  for(const row of rows){
    if(!enabled(row))continue;
    const name=row.get('name'), opts=row.get('config',true);
    if(name===pi)for(const provider of providers(row))available.add(provider);
    if(stock.has(name))available.add(stock.get(name));
    if(name==='@deepseek-ai/dsh-agent-default-model'){
      const provider=row.getIn(['config','provider'],true);
      if(id(provider?.value)&&!notKnown(provider))selected.add(provider.value);
    }
    if(name==='oh-my-bbff-team')team=true;
    if(name==='oh-my-bbff-memory/dreaming'||name==='oh-my-bbff-memory/legacy'||name==='oh-my-bbff-memory'&&row.getIn(['config','clientOnly'])!==true){
      resident={mode:isMap(opts)?opts.get('residentModelMode'):null,provider:isMap(opts)?opts.get('residentProvider'):null};
    }
  }
  return {available,selected,resident,team};
}

export function assessProviderComposition(summary,{overlayFiles=[],dreamingProvider,tiers=[]}={}){
  const selected=new Set(summary.selected);
  if(summary.resident&&id(dreamingProvider))selected.add(dreamingProvider);
  const missing=[...selected].filter(p=>!summary.available.has(p));
  if(missing.length){
    const files=[...new Set(overlayFiles.map(fileName))], source=files.length?` (${names(files,2)})`:'';
    throw typed('MODEL_PROVIDER_UNAVAILABLE',`The next launch is missing provider ${names(missing,2)}${source}. Restore it in the profile or choose an available model.`.slice(0,267));
  }
  return [...new Set(tiers.filter(t=>id(t.role)&&id(t.provider)&&Number.isInteger(t.index)&&t.index>0&&!summary.available.has(t.provider)).map(({role,index,provider})=>`Team role tier ${role} #${index} uses provider ${provider}, which this profile does not have.`))].slice(0,8);
}

async function loadTeamCatalog(profileDir){
  const local=createRequire(join(profileDir,'package.json'));
  let file;try{file=local.resolve('oh-my-bbff-team/catalog');}
  catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e;try{file=createRequire(local.resolve('oh-my-bbff/package.json')).resolve('oh-my-bbff-team/catalog');}catch(e){if(e.code==='MODULE_NOT_FOUND')return null;throw e;}}
  return (await import(pathToFileURL(file).href)).loadCatalog;
}
export async function verifyUserProviderOverlays(overlayFiles){
  for(const file of overlayFiles){
    let raw;try{raw=await bounded(file);}catch{throw typed('MODEL_COMPOSITION_UNVERIFIED',`Hub could not read ${fileName(file)}. Fix or remove that overlay before starting this profile.`);}
    rejectProviderOverwrite(raw,file);
  }
}
export async function checkModelStartup(dump,{paths,overlayFiles,workspaces=[],residentProvider}={}){
  const summary=readProviderComposition(dump);
  let dreamingProvider;
  if(summary.resident){
    const saved=await optionalJson(join(paths.home,'oh-my-bbff-memory','settings.json'));
    const cfg=saved?.settings??saved??{};
    const mode=cfg.residentModelMode??summary.resident.mode;
    dreamingProvider=mode==='fixed'?cfg.residentProvider??summary.resident.provider:residentProvider;
  }
  // Warnings do not make profile lifecycle depend on an optional Team bundle.
  const tiers=[];
  if(summary.team)try{
    const readCatalog=await loadTeamCatalog(paths.profileDir);
    if(readCatalog)for(const cwd of [undefined,...new Set(workspaces)].slice(0,128)){
      const {roles}=readCatalog({home:paths.home,cwd});
      for(const role of roles)for(const [i,tier] of (role.models??[]).entries())tiers.push({role:role.id,index:i+1,provider:tier.provider});
    }
  }catch{/* A Team review warning is advisory. */}
  return assessProviderComposition(summary,{overlayFiles,dreamingProvider,tiers});
}
