import {join} from 'node:path';
import {privateSnapshot} from './private-snapshot.mjs';
import {doorRouteLimit,invalidDoorRoutes} from './door-route-reader.mjs';
import {parseDoorRoutesV2} from './door-route-reader-v2.mjs';

export const linuxRoutesPath=paths=>join(paths.run,'linux-routes.json');
export function parseLinuxRoutes(raw,paths){
  if(raw?.platform!=='linux'||!Array.isArray(raw.routes))throw invalidDoorRoutes();
  const routes=raw.routes.map(r=>{
    if(!r||Object.hasOwn(r,'filetime')||!Object.hasOwn(r,'birth')||r.birth!==null&&!/^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d{1,20}$/.test(r.birth))throw invalidDoorRoutes();
    if((r.birth===null)!==(r.generation===null))throw invalidDoorRoutes();
    // Reuse the protocol's address, path and route checks. Windows FILETIME
    // never crosses the Linux wire; this projection is only for validation.
    return {...r,filetime:r.birth===null?null:'1'};
  });
  parseDoorRoutesV2({...raw,routes},paths);return raw;
}
export function openLinuxRoutes(paths,accept){
  let previous;
  return privateSnapshot(linuxRoutesPath(paths),{limit:doorRouteLimit,parse:raw=>parseLinuxRoutes(raw,paths),accept(next){
    if(previous&&next.revision<=previous.revision){if(JSON.stringify(previous)!==JSON.stringify(next))throw invalidDoorRoutes();return;}
    previous=next;accept(next);
  }});
}
