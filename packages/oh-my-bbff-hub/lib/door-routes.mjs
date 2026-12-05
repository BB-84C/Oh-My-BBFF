import {lstat,readFile} from 'node:fs/promises';
import {hubPaths} from './hub-paths.js';
import {isPort} from './door-contract.mjs';
import {browserBinding,connectionRoutes,effectiveConnections,requiresDoorV2} from './remote/connections.mjs';
import {parseDoorRoutesV2} from './door-route-reader-v2.mjs';
import {persistedGenerationBirth} from './generation-handle.mjs';
import {readLinuxActor} from './linux-generation.mjs';
import {posixRoutesPath,parsePosixRoutes} from './linux-door-routes.mjs';
import {readDarwinActor} from './darwin-generation.mjs';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {doorRoutesPath,parseDoorRoutes,doorRouteLimit as limit,doorRouteSchema as schema,doorIdentityKeys as identityKeys,invalidDoorRoutes as invalid} from './door-route-reader.mjs';
export {doorRoutesPath,parseDoorRoutes,openDoorRoutes} from './door-route-reader.mjs';

// Only the listener layout can make the frozen Windows apply yield before
// updating an existing slot. Same-layout apply updates all existing slots
// synchronously before attempting missing binds. The frozen Windows v1/v2
// reconcile serializes apply calls: observing topology revision R1 start
// makes R2 wait for R1 to finish. R2 keeps the layout, so R2 plus a bound
// target port witnesses that target generation, even when another bind fails.
export const doorLayout=s=>JSON.stringify([s.bindHost??'127.0.0.1',s.routes.map(r=>r.publicBind).sort((a,b)=>a-b)]);
export function planWindowsDoorPublication(prior,next,fence){
  const layout=doorLayout(next);
  if(fence.confirmed===layout&&prior&&doorLayout(prior)===layout&&fence.lastRevision===prior.revision)
    return {layout,phase:'generation',snapshot:next};
  if(fence.observed?.layout===layout&&fence.observed.revision===prior?.revision)
    return {layout,phase:'generation',snapshot:next,advance:true};
  if(prior&&doorLayout(prior)===layout)return {layout,phase:'topology',snapshot:prior};
  const routes=next.routes.map(r=>{
    const previous=prior?.routes.find(p=>p.publicBind===r.publicBind&&p.profile===r.profile);
    if(previous&&identityKeys.every(k=>previous[k]===r[k]))return r;
    return {...r,...Object.fromEntries(identityKeys.map(k=>[k,null]))};
  });
  return {layout,phase:'topology',snapshot:{...next,routes}};
}

/** Boot or health alone cannot change a route revision. Call with a read-back store snapshot. */
export async function publishDoorRoutes(paths,state,config={}){
  if(!state||![1,2].includes(state.schemaVersion)||!isPort(state.hubPort))throw invalid();
  const platform=config.platform, posix=platform==='linux'||platform==='darwin', parse=posix?(raw,p)=>parsePosixRoutes(raw,p,platform):parseDoorRoutesV2, birthField=posix?'birth':'filetime';
  const actor=platform==='darwin'?readDarwinActor:readLinuxActor;
  const file=posix?posixRoutesPath(paths,platform):doorRoutesPath(paths);
  return withFileLock(file,async()=>{
    let prior=null;
    try{const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>limit)throw invalid();prior=parse(JSON.parse(await readFile(file,'utf8')),paths);}
    catch(e){if(e.code!=='ENOENT')throw e;}
    const settings=effectiveConnections(config,state);
    const v2=requiresDoorV2(settings);
    if(v2&&config.doorVersion!==2)throw Error('This connection setup needs the opt-in Door runtime.');
    const declared=connectionRoutes(settings,state.instances), remoteEntry=v2?null:declared.primary?.entryUrl??null, routes=[];
    const bind=browserBinding(settings,state.hubPort), bindHost=bind.host;
    const allocated=new Set([state.hubPort,...Object.values(state.instances).flatMap(r=>[r.publicPort,r.backendPort])]);
    let pendingBirth=false;
    for(const [profile,r] of Object.entries(state.instances).sort(([a],[b])=>a.localeCompare(b))){
      if(r.publicPort===null)continue;
      const p=hubPaths(paths.home,profile), slot={profile,publicBind:r.publicPort,authorities:[],entryUrl:`http://127.0.0.1:${bind.port}/`,pid:null,generation:null,[birthField]:null,logPath:null,backendPort:null};
      if(v2)slot.endpoints=declared.publicRows.filter(r=>r.role==='instance'&&r.profile===profile).map(r=>{
        const {scheme,authority,entryUrl}=declared.endpoint(profile,r.authority);return {scheme,authority,entryUrl};
      });
      else{const external=declared.instance(profile);if(external)slot.authorities.push(external.authority);}
      if(r.launch&&r.process){
        const birth=await (posix?actor(p,r).then(a=>a?.identity.creationKey):persistedGenerationBirth(p,r)).catch(()=>null);
        if(birth)Object.assign(slot,{pid:r.process.pid,generation:r.launch.generation,[birthField]:birth,backendPort:r.backendPort,logPath:p.generation(r.launch.generation).log});
        else{
          // An unavailable receipt is not an exit. Keep this slot's last
          // exact actor (still independently verified by door), and publish
          // other valid rows and positive authority changes normally.
          pendingBirth=true;
          const last=prior?.routes.find(x=>x.profile===profile&&x.publicBind===r.publicPort&&x.generation);
          if(last&&(last.backendPort===r.backendPort||!allocated.has(last.backendPort))){for(const key of identityKeys)if(key==='filetime')slot[birthField]=last[birthField];else slot[key]=last[key];allocated.add(last.backendPort);}
        }
      }
      routes.push(slot);
    }
    const next={schema:v2?2:schema,revision:(prior?.revision??0)+1,hubPort:bind.port,remoteEntry,routes,...(v2?{bindHost}:{}),...(posix?{platform}:{})};
    const plan=!posix&&config.windowsFence?planWindowsDoorPublication(prior,next,config.windowsFence):null;
    const candidate=plan?.snapshot??next;
    parse(candidate,paths);
    const changed=candidate!==prior&&(plan?.advance||!prior||JSON.stringify({...prior,revision:candidate.revision})!==JSON.stringify(candidate));
    const result=changed?candidate:prior;
    if(changed)await writeFileAtomic(file,JSON.stringify(result)+'\n');
    return {...result,...(pendingBirth?{pendingBirth}:{}),...(plan?{phase:plan.phase,layout:plan.layout}:{})};
  });
}
