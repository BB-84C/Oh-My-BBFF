import {isMap,isSeq,parseDocument} from 'yaml';
import {fingerprint,vetPartitionPath} from './migrate-storages.mjs';
import {pathKey} from './workspace-routing.js';

/** This is an optional feature probe, not the required Memory role proof. */
export async function probeDreamingArchiveCapability(run,profile,onWarning){
  try{
    const value=JSON.parse(await run(['profiles','dreaming-archive-capability',profile]));
    if(typeof value!=='boolean')throw Object.assign(Error('Unexpected capability result'),{code:'INVALID_READBACK'});
    return value;
  }catch(error){
    const reason=/^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code??'')?error.code:'PROBE_FAILED';
    try{onWarning?.(Error(`Dreaming archive capability for ${profile} could not be verified (${reason}). Starting without the optional policy.`));}catch{/* Optional diagnostics cannot prevent launch. */}
    return false;
  }
}

/** One closed projection from the verified native ownership and roots. */
export async function archivePolicyFor(home,{defaultProfile,workspaceRules,privateWorkspace},profiles){
  const names=new Set(), roots=new Set(), workProfiles=[];
  for(const {name,storageRoot,mayBeAbsent=false} of profiles){
    const path=await vetPartitionPath(home,storageRoot,{required:!mayBeAbsent}), key=pathKey(path);
    if(names.has(name)||roots.has(key))throw Error('Dreaming profile roots are ambiguous');
    names.add(name);roots.add(key);workProfiles.push({name,storageRoot:path,...(mayBeAbsent?{mayBeAbsent:true}:{})});
  }
  if(!names.has(defaultProfile)||workspaceRules.some(r=>!names.has(r.profile)))throw Error('Dreaming workspace ownership has no verified work root');
  return {schemaVersion:1,defaultProfile,workspaceRules:workspaceRules.map(({path,profile})=>({path,profile})),...(privateWorkspace?{privateWorkspace}:{}),workProfiles};
}
function memoryRow(dump,id){
  const prefix=`- id: ${id}`;
  const blocks=dump.split(/^(?=- id: )/m).filter(text=>text.split(/\r?\n/,1)[0].trimEnd()===prefix);
  if(!blocks.length)return null;
  if(blocks.length!==1)throw Error('Ambiguous Dreaming composition');
  const doc=parseDocument(blocks[0],{strict:true,uniqueKeys:true,customTags:tags=>tags});
  if(doc.errors.length||doc.warnings.some(w=>!w.message.includes('tag:yaml.org,2002:js'))||!isSeq(doc.contents)||doc.contents.items.length!==1||!isMap(doc.contents.items[0]))throw Error('Invalid Dreaming composition');
  return {doc,row:doc.contents.items[0]};
}
export function inlineArchiveOverlay(dump,policy){
  const parsed=memoryRow(dump,'oh-my-bbff-memory');
  if(!parsed||parsed.row.get('disabled')===true)return '';
  const {row,doc}=parsed;
  if(!['oh-my-bbff-memory/legacy','oh-my-bbff-memory'].includes(row.get('name'))||row.get('disabled',true)?.tag||row.getIn(['config','clientOnly'])===true)throw Error('Cannot verify the inline Dreaming runtime');
  if(row.has('config')&&!isMap(row.get('config',true)))throw Error('Cannot safely extend the inline Dreaming configuration');
  // Keep the parsed config AST rather than reserializing values as JSON:
  // native YAML can carry tagged owner expressions.
  for(const pair of [...row.items])if(!['id','config'].includes(pair.key?.value))row.delete(pair.key.value);
  row.setIn(['config','dreamingArchivePolicy'],doc.createNode(policy));
  return doc.toString();
}
export function assertArchiveOverlay(dump,id,policy){
  const parsed=memoryRow(dump,id);
  const actual=parsed?.doc.toJS({maxAliasCount:0})?.[0];
  if(!actual||actual.disabled===true||fingerprint(actual.config?.dreamingArchivePolicy??null)!==fingerprint(policy))throw Error('Effective Dreaming archive policy does not match verified ownership');
}
