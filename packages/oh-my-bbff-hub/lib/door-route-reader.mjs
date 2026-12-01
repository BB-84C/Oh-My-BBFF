import {join} from 'node:path';
import {hubPaths,isHubProfile,BACKEND_RESERVED_PORTS} from './door-paths.js';
import {isPort} from './door-contract.mjs';
import {privateSnapshot} from './private-snapshot.mjs';

export const doorRouteLimit=128*1024, doorRouteSchema=1;
const generationId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const remoteAuthority=/^[a-z0-9][a-z0-9.-]*(?::\d{1,5})?$/;
export const doorRoutesPath=paths=>join(paths.run,'routes.json');
export const doorIdentityKeys=['pid','generation','filetime','logPath','backendPort'];
export const invalidDoorRoutes=()=>Error('Invalid or unsupported door route snapshot');
export function parseDoorRoutes(value,paths){
  const {revision,hubPort,remoteEntry,routes}=value??{};
  if(value?.schema!==doorRouteSchema||!Number.isSafeInteger(revision)||revision<1||!isPort(hubPort)||!Array.isArray(routes)||routes.length>128)throw invalidDoorRoutes();
  let host=null;
  if(remoteEntry!==null){
    const address=new URL(remoteEntry);host=address.hostname;
    if(address.protocol!=='https:'||!remoteAuthority.test(address.host)||remoteEntry!==address.origin+'/')throw invalidDoorRoutes();
  }
  const local=`http://127.0.0.1:${hubPort}/`, ports=new Set([hubPort]), profiles=new Set(), claims=new Set();
  for(const r of routes){
    if(!isHubProfile(r?.profile)||profiles.has(r.profile)||!isPort(r.publicBind)||ports.has(r.publicBind)||r.entryUrl!==local||!Array.isArray(r.authorities)||r.authorities.length>1)throw invalidDoorRoutes();
    ports.add(r.publicBind);profiles.add(r.profile);
    for(const auth of r.authorities){
      if(typeof auth!=='string'||!remoteAuthority.test(auth)||claims.has(auth)||auth===new URL(remoteEntry??local).host||new URL('https://'+auth).hostname!==host||new URL('https://'+auth).host!==auth)throw invalidDoorRoutes();
      claims.add(auth);
    }
    if(doorIdentityKeys.every(key=>r[key]===null))continue;
    if(!Number.isSafeInteger(r.pid)||r.pid<1||r.pid>0xffffffff||!generationId.test(r.generation??'')||typeof r.filetime!=='string'||!/^[1-9]\d{0,19}$/.test(r.filetime)||BigInt(r.filetime)>(1n<<64n)-1n||!isPort(r.backendPort)||BACKEND_RESERVED_PORTS.includes(r.backendPort)||r.logPath!==hubPaths(paths.home,r.profile).generation(r.generation).log)throw invalidDoorRoutes();
  }
  for(const r of routes)if(r.backendPort!==null){if(ports.has(r.backendPort))throw invalidDoorRoutes();ports.add(r.backendPort);}
  return value;
}

export function openDoorRoutes(paths,options={}){
  let accepted;
  const source=privateSnapshot(doorRoutesPath(paths),{...options,limit:doorRouteLimit,parse:raw=>parseDoorRoutes(raw,paths),accept(next){
    if(accepted&&next.revision<=accepted.revision){
      if(next.revision<accepted.revision||JSON.stringify(next)!==JSON.stringify(accepted))throw invalidDoorRoutes();
      return;
    }
    accepted=next;options.accept?.(next);
  }});
  return source;
}
