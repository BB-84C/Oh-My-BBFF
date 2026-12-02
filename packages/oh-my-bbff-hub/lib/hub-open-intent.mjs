import {containsPath,pathKey,workspaceOwner} from './workspace-routing.js';

const idPattern=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const HUB_OPEN_FRAGMENT='#bbff-open=';
export function normalizeOpenIntent(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||value.v!==1||!['session','workspace'].includes(value.kind))return null;
  const field=value.kind+'Id';
  if(Object.keys(value).length!==3||!Object.hasOwn(value,field)||typeof value[field]!=='string'||!idPattern.test(value[field]))return null;
  return {v:1,kind:value.kind,[field]:value[field]};
}
export function encodeOpenIntent(value){
  const intent=normalizeOpenIntent(value);if(!intent)throw Error('Invalid Hub Open intent');
  return HUB_OPEN_FRAGMENT+encodeURIComponent(JSON.stringify(intent));
}

/** IDs come from authenticated clients, but launch destinations never do. */
export async function resolveOpenIntent(value,{policy,catalog,readSessionPath}){
  const intent=normalizeOpenIntent(value);if(!intent||!policy)return null;
  let path;
  if(intent.kind==='workspace'){
    const rows=(await catalog()).items.filter(x=>x.workspaceId===intent.workspaceId);
    if(rows.length!==1)return null;
    const [r]=rows;path=r.path;
    if(r.profile!==workspaceOwner(policy,path))return null;
  }else path=await readSessionPath(intent.sessionId);
  try{
    const key=pathKey(path);
    if(policy.privateWorkspace&&containsPath(policy.privateWorkspace.path,key))return null;
    const profile=workspaceOwner(policy,key);
    return policy.workProfiles.includes(profile)?{profile,intent}:null;
  }catch{return null;}
}

/** Widgets 1.0.15 accepts no return URL, HTTPS, or loopback HTTP. An
 * explicitly approved plaintext LAN origin still supports typed Open. */
export function navigationForHub(route,controlPort){
  if(!route)return {returnUrl:`http://127.0.0.1:${controlPort}/`};
  return route.scheme==='https'?{returnUrl:route.origin+'/'}:{};
}
