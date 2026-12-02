import {createHash} from 'node:crypto';
import {parseDocument} from 'yaml';
import {pathKey} from './workspace-routing.js';
import {WORKER_PROFILE} from './storage-domains.mjs';

export const WIDGETS_ROW='oh-my-bbff-widgets';
export const routingOverlay=(policy,navigation)=>`- id: ${WIDGETS_ROW}\n  config:\n    foreignSessionRouting: ${JSON.stringify(policy)}${navigation?'\n    hubNavigation: '+JSON.stringify(navigation):''}\n`;

// v1.0.9 introduced the config field before it had manifest capability metadata.
export function widgetsSupportsRouting(bundle){
  const version=typeof bundle?.version==='string'&&bundle.version.match(/^1\.(\d+)\.(\d+)(?:\+[\w.-]+)?$/);
  return !!(bundle?.enabled===true&&version&&(Number(version[1])>0||Number(version[2])>=9));
}

/** Take the normalized ownership in a verified partition activation, not raw edits
 * to hub.config.json. Changing a live routing rule needs a new approved binding. */
export function routingForVerifiedWork(profile,ownership){
  if(profile?.role!=='interactive'||!Array.isArray(ownership?.workProfiles)||!ownership.workProfiles.includes(profile.name)||ownership.workProfiles.length<2)return null;
  const workProfiles=[...ownership.workProfiles].sort(), defaultProfile=ownership.defaultProfile;
  if(!workProfiles.includes(defaultProfile)||new Set(workProfiles).size!==workProfiles.length)throw Error('Invalid verified foreign-session routing profiles');
  const workspaceRules=ownership.workspaceRules.map(({path,profile})=>({path:pathKey(path),profile})).sort((a,b)=>b.path.length-a.path.length||a.path.localeCompare(b.path));
  if(workspaceRules.some((row,i)=>!workProfiles.includes(row.profile)||i>0&&row.path===workspaceRules[i-1].path))throw Error('Invalid verified foreign-session routing rules');
  const privateWorkspace=ownership.dreamingCwd===undefined?null:{path:pathKey(ownership.dreamingCwd),profile:WORKER_PROFILE};
  const inputs={workProfiles,defaultProfile,workspaceRules,...(privateWorkspace?{privateWorkspace}:{})};
  return {schemaVersion:1,revision:createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),...inputs};
}

export function optionalLaunchRouting(profile,proof,{widgetsAvailable=false,onWarning=()=>{}}={}){
  if(!widgetsAvailable||profile?.role!=='interactive'||!Array.isArray(proof?.profiles)||!proof.profiles.some(p=>p?.name===profile.name&&p.role==='interactive'))return null;
  try{
    const ownership=proof.routingOwnership;
    if(!Array.isArray(ownership?.workProfiles)||!ownership.workProfiles.includes(profile.name))throw Error('Missing verified routing projection');
    return routingForVerifiedWork(profile,ownership);
  }catch{
    try{onWarning(Error('Foreign-session routing was omitted: the verified launch policy is unavailable.'));}catch{/* Optional feature cannot block lifecycle. */}
    return null;
  }
}

const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
export function assertForeignRouting(text,policy,navigation){
  // Parse only the Widgets row from a bounded native composition. Its config
  // may contain unrelated owner settings and native !!js expressions.
  const start=/^- id: oh-my-bbff-widgets\s*$/m, pos=text.search(start);
  if(pos<0)return false; // A removed row is unavailable; it was not inserted.
  const next=text.slice(pos+1).search(/^- id: /m), block=text.slice(pos,next<0?undefined:pos+next+1);
  const doc=parseDocument(block,{strict:true,uniqueKeys:true,customTags:tags=>tags});
  if(doc.errors.length||doc.warnings.some(w=>!w.message.includes('tag:yaml.org,2002:js')))throw Error('Invalid native Widgets row');
  const [row]=doc.toJS({maxAliasCount:0});
  if(row.name!==WIDGETS_ROW)throw Error('Unexpected native Widgets row identity');
  if(row.disabled===true)return false;
  if(JSON.stringify(canonical(row.config?.foreignSessionRouting))!==JSON.stringify(canonical(policy)))throw Error('Effective foreign-session routing does not match the verified overlay');
  if(navigation&&JSON.stringify(canonical(row.config?.hubNavigation))!==JSON.stringify(canonical(navigation)))throw Error('Effective Hub navigation does not match the verified overlay');
  return true;
}
