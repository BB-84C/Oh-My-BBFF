import {randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {lstat,unlink} from 'node:fs/promises';
import {BACKEND_RESERVED_PORTS,hubPaths} from './hub-paths.js';
import {writeFileAtomic} from './atomic.mjs';
import {privateSnapshot} from './private-snapshot.mjs';
import {parseDoorLedger} from './remote/door-devices.mjs';
import {linuxDoorRegistration,readLinuxDoor} from './linux-door-control.mjs';
import {linuxService,stageLinuxFiles,linuxStageInputs} from './linux-service.mjs';
import {portIsFree} from './service.mjs';
import {publishDoorRoutes} from './door-routes.mjs';
const entry='bin/bbff-linux-door.mjs';
// Deliberately no DSH, Hub management modules, Windows code or native add-ons.
const closure=[entry,'lib/linux-birth.mjs','lib/linux-service-exit.mjs','lib/linux-door-control.mjs','lib/linux-door-runtime.mjs','lib/linux-door-routes.mjs',
  'lib/door-route-reader.mjs','lib/door-route-reader-v2.mjs','lib/door-contract.mjs','lib/door-paths.js','lib/atomic.mjs','lib/storage-atomic.js',
  'lib/private-snapshot.mjs','lib/native-route.mjs','lib/native-handshake.mjs','lib/remote/door-devices.mjs','lib/remote/door-gate.mjs'];
export async function reserveDoorControlPort(excluded){
  for(let i=0;i<12;i++){
    const s=createServer(), listening=once(s,'listening');s.listen(0,'127.0.0.1');await listening;const {port}=s.address();await new Promise(r=>s.close(r));
    if(!excluded.includes(port)&&!BACKEND_RESERVED_PORTS.includes(port))return port;
  }throw Error('No private Linux Door control port available');
}
export function linuxDoorManagement(home,adapter){
  const paths=hubPaths(home), directory=join(paths.root,'linux-door-releases'), file=linuxDoorRegistration(paths);
  const stage=async()=>stageLinuxFiles(directory,[...await linuxStageInputs(closure),['package.json',fileURLToPath(new URL('./linux-door-package.json',import.meta.url))]],entry);
  const service=(r,next,history)=>linuxService({role:'door',home,port:r.port,exe:r.exe,adapter,path:r.path,stage:()=>next??stage(),history,args:(staged,id)=>[staged.entry,id],ready:async({identity,id})=>{
    try{
      const reply=await fetch(`http://127.0.0.1:${r.port}/status`,{headers:{Authorization:`Bearer ${r.token}`},redirect:'manual',signal:AbortSignal.timeout(1200)});
      if(reply.status!==200){await reply.body?.cancel();return null;}
      const s=await reply.json();return s.pid===identity.pid&&s.birth===identity.creationKey&&s.digest===r.digest&&s.serviceId===id&&s.port===r.port&&adapter.active(identity.pid,identity.creationKey)?{ports:s.ports,routeRevision:s.routeRevision}:null;
    }catch{return null;}
  }});
  return {
    async status(){const r=await readLinuxDoor(paths);return r?(await service(r)('status')).runtime:null;},
    async configure(saved,state,{rollbackState}={}){
      const current=await readLinuxDoor(paths), fresh=!state&&!current&&await lstat(paths.deviceState).then(()=>false,e=>e.code==='ENOENT');
      if(!fresh&&!await privateSnapshot(paths.deviceState,{parse:raw=>parseDoorLedger(raw,{allowEmpty:true})}).refresh())throw Error('Invalid or unreadable device ledger; Linux Door activation refused.');
      const staged=await stage(), cfg={connections:saved.config.connections,legacy:saved.config.legacyExposure,profile:saved.config.profile,doorVersion:2,platform:'linux'};
      const old=current&&service(current), status=old&&await old('status');
      const next=current&&current.digest===staged.digest&&current.exe===saved.exe&&current.path===saved.path?current:
        {schema:1,platform:'linux',home,port:current?.port??await reserveDoorControlPort([saved.config.hubPort,saved.config.instancePort,...Object.values(state?.instances??{}).flatMap(x=>[x.publicPort,x.backendPort]),state?.worker?.backendPort]),
          exe:saved.exe,path:saved.path,digest:staged.digest,runtime:2,token:current?.token??randomBytes(32).toString('base64url')};
      const ctl=service(next,staged,status?.proof);
      if(!current&&(await ctl('check-empty')).installed)throw Error('Linux Door service name is occupied');
      if(state)await publishDoorRoutes(paths,state,cfg);
      return {async activate(){
        if(next===current&&status.runtime.running)return status.runtime;
        if(old&&next!==current)await old('uninstall');
        if(next!==current)await writeFileAtomic(file,JSON.stringify(next)+'\n');
        try{await ctl('install');return await ctl('start');}
        catch(e){if(rollbackState)await publishDoorRoutes(paths,rollbackState,cfg);throw e;}
      }};
    },
    async remove({state}={}){
      const r=await readLinuxDoor(paths);if(!r)return false;
      await service(r)('uninstall');
      for(const row of Object.values(state?.instances??{}))if(row.publicPort!==null&&!await portIsFree(row.publicPort))throw Error('A configured Linux Door port is still held');
      await unlink(file);return true;
    }
  };
}
