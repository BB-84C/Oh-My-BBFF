import {privateSnapshot} from './private-snapshot.mjs';
import {doorRoutesPath,doorRouteLimit,invalidDoorRoutes,parseDoorRoutes} from './door-route-reader.mjs';

const authority=/^[a-z0-9][a-z0-9.-]*(?::\d{1,5})?$/;
const parseOrigin=(scheme,host)=>{
  if(!['http','https'].includes(scheme)||typeof host!=='string'||!authority.test(host))throw invalidDoorRoutes();
  const u=new URL(`${scheme}://${host}/`);
  if(u.host!==host||u.hostname==='localhost'||u.hostname.endsWith('.localhost')||u.hostname.startsWith('127.')||u.hostname==='0.0.0.0'||u.port==='0')throw invalidDoorRoutes();
  return u;
};
export function parseDoorRoutesV2(raw,paths){
  if(raw?.schema===1)return parseDoorRoutes(raw,paths);
  if(raw?.schema!==2||!['127.0.0.1','0.0.0.0'].includes(raw.bindHost)||raw.remoteEntry!==null||!Array.isArray(raw.routes))throw invalidDoorRoutes();
  // Reuse the shipped v1 identity validator. Only the socket and public
  // endpoint projections differ in v2, not PID, path or generation custody.
  parseDoorRoutes({...raw,schema:1,routes:raw.routes.map(r=>({...r,authorities:[]}))},paths);
  const claims=new Set();
  for(const r of raw.routes){
    if(!Array.isArray(r.endpoints)||r.endpoints.length>16||!Array.isArray(r.authorities)||r.authorities.length!==0)throw invalidDoorRoutes();
    for(const e of r.endpoints){
      if(!e||Object.keys(e).length!==3||typeof e.entryUrl!=='string'||claims.has(e.authority))throw invalidDoorRoutes();
      const u=parseOrigin(e.scheme,e.authority), entry=new URL(e.entryUrl);
      if(entry.protocol!==u.protocol||entry.hostname!==u.hostname||entry.origin+'/'!==e.entryUrl||entry.host===u.host)throw invalidDoorRoutes();
      claims.add(e.authority);
    }
  }
  return raw;
}
export function openDoorRoutesV2(paths,options={}){
  let previous;
  return privateSnapshot(doorRoutesPath(paths),{...options,limit:doorRouteLimit,parse:raw=>parseDoorRoutesV2(raw,paths),accept(next){
    if(previous&&next.revision<=previous.revision){
      if(next.revision!==previous.revision||JSON.stringify(previous)!==JSON.stringify(next))throw invalidDoorRoutes();return;
    }
    previous=next;options.accept?.(next);
  }});
}
