import {lstat,readFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {isMap,isSeq,parseDocument} from 'yaml';

const pi='@deepseek-ai/dsh-llm-pi-ai';
const stock=new Map([['@deepseek-ai/dsh-llm-deepseek-api-key','deepseek-official'],['@deepseek-ai/dsh-llm-deepseek-account','deepseek-account']]);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(x);
const fileName=p=>/^[\p{L}\p{N}_. ()-]{1,72}$/u.test(basename(p))?basename(p):'a user overlay';
const names=(values,n=4)=>`${values.slice(0,n).join(', ')}${values.length>n?' and '+(values.length-n)+' more':''}`;
const typed=(code,message)=>Object.assign(Error(message),{code,status:409,startDetail:message});
const unreadable=()=>typed('MODEL_COMPOSITION_UNVERIFIED','Hub could not verify the next model configuration. Check the DSH profile and its overlays before starting it.');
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
    if(!notKnown(row.get('config',true))&&!notKnown(row.getIn(['config','providers'],true))&&earlier?.some(name=>!current.includes(name))){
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
  let team=false,resident=null,uncertain=false;
  for(const row of rows){
    if(!enabled(row))continue;
    const name=row.get('name'), opts=row.get('config',true);
    if(name===pi){
      const catalogue=row.getIn(['config','providers'],true);
      uncertain ||= !!(notKnown(opts)||notKnown(catalogue)||catalogue&&!isMap(catalogue)||notKnown(row.get('disabled',true)));
      for(const provider of providers(row))available.add(provider);
    }
    // An external plugin declaring an LLM dependency or provider config may
    // register at runtime. Static absence is not proof against that source.
    const inject=row.get('inject',true);
    if(typeof name==='string'&&!name.startsWith('@deepseek-ai/')&&!name.startsWith('oh-my-bbff-')&&
      (isSeq(inject)&&inject.items.some(x=>x?.value==='llm'||isMap(x)&&x.get('name')==='llm')||isMap(opts)&&(opts.has('provider')||opts.has('providers'))))uncertain=true;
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
  return {available,selected,resident,team,uncertain};
}

export function assessProviderComposition(summary,{overlayFiles=[],dreamingProvider,fixedDreaming=false,tiers=[],previous=[]}={}){
  const selected=new Set(summary.selected);
  if(summary.resident&&id(dreamingProvider))selected.add(dreamingProvider);
  const missing=[...selected].filter(p=>!summary.available.has(p));
  const files=[...new Set(overlayFiles.map(fileName))], source=files.length?` (${names(files,1)})`:'';
  const regressed=summary.uncertain?[]:missing.filter(p=>previous.includes(p));
  const remedy=fixedDreaming&&regressed.includes(dreamingProvider)?'Restore it in the model overlay.':'Restore it in the profile or choose an available model.';
  if(regressed.length)throw typed('MODEL_PROVIDER_UNAVAILABLE',`The next launch is missing previously available provider ${names(regressed,1)}${source}. ${remedy}`);
  const advisory=missing.map(provider=>`Provider ${provider} could not be verified for the next launch${source}.`);
  const roles=tiers.filter(t=>id(t.role)&&id(t.provider)&&Number.isInteger(t.index)&&t.index>0&&!summary.available.has(t.provider)).map(({role,index,provider})=>`Team role tier ${role} #${index} uses provider ${provider}, which this profile does not have in its verified configuration.`);
  return [...new Set([...advisory,...roles])].slice(0,8);
}

async function teamTiers(home,workspaces){
  // Do not load any plugin code into the supervisor. Read only saved role
  // providers; native Team owns runtime defaults, settings and migration.
  const base=await optionalJson(join(home,'oh-my-bbff-team','roles.json')), result=[];
  for(const cwd of [undefined,...new Set(workspaces)].slice(0,128)){
    const local=cwd?(await optionalJson(join(cwd,'.dsh','team','roles.json'))??await optionalJson(join(cwd,'.dsh','crew','roles.json'))):null;
    const roles=new Map();
    for(const layer of [base,local]){
      for(const name of Array.isArray(layer?.remove)?layer.remove:[])roles.delete(name);
      for(const role of Array.isArray(layer?.roles)?layer.roles:[])if(id(role?.id)){
        if(Array.isArray(role.models))roles.set(role.id,role.models);
      }
    }
    for(const [role,models] of roles)for(const [i,tier] of models.entries())if(id(tier?.provider))result.push({role,index:i+1,provider:tier.provider});
  }
  return result;
}
export async function verifyUserProviderOverlays(overlayFiles){
  for(const file of overlayFiles){
    let raw;try{raw=await bounded(file);}catch{throw typed('MODEL_COMPOSITION_UNVERIFIED',`Hub could not read ${fileName(file)}. Fix or remove that overlay before starting this profile.`);}
    rejectProviderOverwrite(raw,file);
  }
}
export async function checkModelStartup(dump,{paths,overlayFiles,workspaces=[],residentProvider,previous=[]}={}){
  const summary=readProviderComposition(dump);
  let dreamingProvider,fixedDreaming=false;
  if(summary.resident){
    const saved=await optionalJson(join(paths.home,'oh-my-bbff-memory','settings.json'));
    const cfg=saved?.settings??saved??{};
    fixedDreaming=(cfg.residentModelMode??summary.resident.mode)==='fixed';
    dreamingProvider=fixedDreaming?cfg.residentProvider??summary.resident.provider:residentProvider;
  }
  let tiers=[];
  if(summary.team)try{tiers=await teamTiers(paths.home,workspaces);}catch{/* Team warnings are advisory. */}
  const warnings=assessProviderComposition(summary,{overlayFiles,dreamingProvider,fixedDreaming,tiers,previous});
  const selected=[...summary.selected,...(summary.resident&&id(dreamingProvider)?[dreamingProvider]:[])];
  // A warning-only start with a missing selection must not teach Hub that
  // the missing provider was never present. Team-only advisories differ.
  const providerIds=selected.every(p=>summary.available.has(p))?[...summary.available].sort().slice(0,256):undefined;
  return {warnings,providerIds};
}
