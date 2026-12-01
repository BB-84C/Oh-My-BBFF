import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {hubPaths,isHubProfile,BACKEND_RESERVED_PORTS} from './hub-paths.js';
import {isPort} from './state.mjs';
import {persistedGenerationBirth} from './generation-handle.mjs';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {privateSnapshot} from './private-snapshot.mjs';

const limit=128*1024, schema=1;
const generationId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const remoteAuthority=/^[a-z0-9][a-z0-9.-]*(?::\d{1,5})?$/;
export const doorRoutesPath=paths=>join(paths.run,'routes.json');
const authority=(hostname,port)=>port===443?hostname:`${hostname}:${port}`;
const identityKeys=['pid','generation','filetime','logPath','backendPort'];
const invalid=()=>Error('Invalid or unsupported door route snapshot');
export function parseDoorRoutes(value,paths){
  const {revision,hubPort,remoteEntry,routes}=value??{};
  if(value?.schema!==schema||!Number.isSafeInteger(revision)||revision<1||!isPort(hubPort)||!Array.isArray(routes)||routes.length>128)throw invalid();
  let host=null;
  if(remoteEntry!==null){
    const address=new URL(remoteEntry);host=address.hostname;
    if(address.protocol!=='https:'||!remoteAuthority.test(address.host)||remoteEntry!==address.origin+'/')throw invalid();
  }
  const local=`http://127.0.0.1:${hubPort}/`, ports=new Set([hubPort]), profiles=new Set(), claims=new Set();
  for(const r of routes){
    if(!isHubProfile(r?.profile)||profiles.has(r.profile)||!isPort(r.publicBind)||ports.has(r.publicBind)||r.entryUrl!==local||!Array.isArray(r.authorities)||r.authorities.length>1)throw invalid();
    ports.add(r.publicBind);profiles.add(r.profile);
    for(const auth of r.authorities){
      if(typeof auth!=='string'||!remoteAuthority.test(auth)||claims.has(auth)||auth===new URL(remoteEntry??local).host||new URL('https://'+auth).hostname!==host||new URL('https://'+auth).host!==auth)throw invalid();
      claims.add(auth);
    }
    if(identityKeys.every(key=>r[key]===null))continue;
    if(!Number.isSafeInteger(r.pid)||r.pid<1||r.pid>0xffffffff||!generationId.test(r.generation??'')||typeof r.filetime!=='string'||!/^[1-9]\d{0,19}$/.test(r.filetime)||BigInt(r.filetime)>(1n<<64n)-1n||!isPort(r.backendPort)||BACKEND_RESERVED_PORTS.includes(r.backendPort)||r.logPath!==hubPaths(paths.home,r.profile).generation(r.generation).log)throw invalid();
  }
  for(const r of routes)if(r.backendPort!==null){if(ports.has(r.backendPort))throw invalid();ports.add(r.backendPort);}
  return value;
}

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

export function openDoorRoutes(paths,options={}){
  let accepted;
  const source=privateSnapshot(doorRoutesPath(paths),{...options,limit,parse:raw=>parseDoorRoutes(raw,paths),accept(next){
    if(accepted&&next.revision<=accepted.revision){
      if(next.revision<accepted.revision||JSON.stringify(next)!==JSON.stringify(accepted))throw invalid();
      return;
    }
    accepted=next;options.accept?.(next);
  }});
  return source;
}
