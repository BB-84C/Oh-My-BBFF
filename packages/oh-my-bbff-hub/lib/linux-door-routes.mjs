import {join} from 'node:path';
import {privateSnapshot} from './private-snapshot.mjs';
import {doorRouteLimit,invalidDoorRoutes} from './door-route-reader.mjs';
import {parseDoorRoutesV2} from './door-route-reader-v2.mjs';

export const posixRoutesPath=(paths,platform)=>join(paths.run,`${platform}-routes.json`);
export const linuxRoutesPath=paths=>posixRoutesPath(paths,'linux');
const pattern={linux:/^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:\d{1,20}$/,darwin:/^darwin:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9]\d{0,19}$/};
export function parsePosixRoutes(raw,paths,platform){
  const birth=pattern[platform];
  if(!birth||raw?.platform!==platform||!Array.isArray(raw.routes))throw invalidDoorRoutes();
  const routes=raw.routes.map(r=>{
    if(!r||Object.hasOwn(r,'filetime')||!Object.hasOwn(r,'birth')||r.birth!==null&&!birth.test(r.birth))throw invalidDoorRoutes();
    if((r.birth===null)!==(r.generation===null))throw invalidDoorRoutes();
    // Reuse the protocol's address, path and route checks. Windows FILETIME
    // never crosses the Linux wire; this projection is only for validation.
    return {...r,filetime:r.birth===null?null:'1'};
  });
  parseDoorRoutesV2({...raw,routes},paths);return raw;
}
export const parseLinuxRoutes=(raw,paths)=>parsePosixRoutes(raw,paths,'linux');
export const openLinuxRoutes=(paths,accept)=>openPosixRoutes(paths,accept,'linux');
export function openPosixRoutes(paths,accept,platform){
  let previous;
  return privateSnapshot(posixRoutesPath(paths,platform),{limit:doorRouteLimit,parse:raw=>parsePosixRoutes(raw,paths,platform),accept(next){
    if(previous&&next.revision<=previous.revision){if(JSON.stringify(previous)!==JSON.stringify(next))throw invalidDoorRoutes();return;}
    previous=next;accept(next);
  }});
}
