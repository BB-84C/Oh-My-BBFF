import {lstat,readFile} from 'node:fs/promises';
import {hubPaths} from './hub-paths.js';
import {isPort} from './door-contract.mjs';
import {persistedGenerationBirth} from './generation-handle.mjs';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {doorRoutesPath,parseDoorRoutes,doorRouteLimit as limit,doorRouteSchema as schema,doorIdentityKeys as identityKeys,invalidDoorRoutes as invalid} from './door-route-reader.mjs';
export {doorRoutesPath,parseDoorRoutes,openDoorRoutes} from './door-route-reader.mjs';
const authority=(hostname,port)=>port===443?hostname:`${hostname}:${port}`;

/** Boot or health alone cannot change a route revision. Call with a read-back store snapshot. */
export async function publishDoorRoutes(paths,state,{tailscale}={}){
  if(!state||![1,2].includes(state.schemaVersion)||!isPort(state.hubPort))throw invalid();
  const file=doorRoutesPath(paths);
  return withFileLock(file,async()=>{
    let prior=null;
    try{const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>limit)throw invalid();prior=parseDoorRoutes(JSON.parse(await readFile(file,'utf8')),paths);}
    catch(e){if(e.code!=='ENOENT')throw e;}
    const enabled=state.schemaVersion===1?!!tailscale:!!tailscale&&!!state.remote?.enabled;
    const remoteEntry=enabled?`https://${authority(tailscale.hostname,state.remote?.hubHttpsPort??tailscale.hubHttpsPort??443)}/`:null, routes=[];
    const allocated=new Set([state.hubPort,...Object.values(state.instances).flatMap(r=>[r.publicPort,r.backendPort])]);
    let pendingBirth=false;
    for(const [profile,r] of Object.entries(state.instances).sort(([a],[b])=>a.localeCompare(b))){
      if(r.publicPort===null)continue;
      const p=hubPaths(paths.home,profile), slot={profile,publicBind:r.publicPort,authorities:[],entryUrl:`http://127.0.0.1:${state.hubPort}/`,pid:null,generation:null,filetime:null,logPath:null,backendPort:null};
      if(enabled){const publication=state.schemaVersion===1?{enabled:true,httpsPort:tailscale.webHttpsPort??443}:r.publish;
        if(publication?.enabled&&isPort(publication.httpsPort))slot.authorities.push(authority(tailscale.hostname,publication.httpsPort));}
      if(r.launch&&r.process){
        const filetime=await persistedGenerationBirth(p,r).catch(()=>null);
        if(filetime)Object.assign(slot,{pid:r.process.pid,generation:r.launch.generation,filetime,backendPort:r.backendPort,logPath:p.generation(r.launch.generation).log});
        else{
          // An unavailable receipt is not an exit. Keep this slot's last
          // exact actor (still independently verified by door), and publish
          // other valid rows and positive authority changes normally.
          pendingBirth=true;
          const last=prior?.routes.find(x=>x.profile===profile&&x.publicBind===r.publicPort&&x.generation);
          if(last&&(last.backendPort===r.backendPort||!allocated.has(last.backendPort))){for(const key of identityKeys)slot[key]=last[key];allocated.add(last.backendPort);}
        }
      }
      routes.push(slot);
    }
    const next={schema,revision:(prior?.revision??0)+1,hubPort:state.hubPort,remoteEntry,routes};
    parseDoorRoutes(next,paths);
    const result=prior&&prior.hubPort===next.hubPort&&prior.remoteEntry===remoteEntry&&JSON.stringify(prior.routes)===JSON.stringify(routes)?prior:next;
    if(result===next)await writeFileAtomic(file,JSON.stringify(next)+'\n');
    return pendingBirth?{...result,pendingBirth}:result;
  });
}
