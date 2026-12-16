import {randomBytes} from 'node:crypto';
import {lstat,unlink} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {BACKEND_RESERVED_PORTS,hubPaths} from './hub-paths.js';
import {writeFileAtomic} from './atomic.mjs';
import {privateSnapshot} from './private-snapshot.mjs';
import {parseDoorLedger} from './remote/door-devices.mjs';
import {darwinDoorRegistration,readDarwinDoor} from './darwin-door-control.mjs';
import {darwinService,stageDarwinRuntime} from './darwin-service.mjs';
import {portIsFree} from './service.mjs';
import {publishDoorRoutes} from './door-routes.mjs';
import {reserveDoorControlPort} from './linux-door-managed.mjs';
const entry='bin/bbff-darwin-door.mjs';
// Independent Door runtime closure. In particular no Hub, mutable plugin tree,
// launchctl queries or DSH startup imports live on this path.
const closure=[entry,'lib/darwin-native.mjs','lib/darwin-binding.mjs','lib/darwin-service-exit.mjs','lib/darwin-door-control.mjs',
  'lib/linux-birth.mjs','lib/linux-service-exit.mjs','lib/linux-door-control.mjs','lib/linux-door-runtime.mjs','lib/linux-door-routes.mjs',
  'lib/door-route-reader.mjs','lib/door-route-reader-v2.mjs','lib/door-contract.mjs','lib/door-paths.js','lib/atomic.mjs','lib/storage-atomic.js',
  'lib/private-snapshot.mjs','lib/native-route.mjs','lib/native-handshake.mjs','lib/remote/door-devices.mjs','lib/remote/door-gate.mjs'];
export function darwinDoorManagement(home,adapter){
  const paths=hubPaths(home), file=darwinDoorRegistration(paths);
  const stage=()=>stageDarwinRuntime(paths,'door',closure,entry,[['package.json',fileURLToPath(new URL('./linux-door-package.json',import.meta.url))]]);
  const service=(r,next,setupTimeoutSeconds)=>darwinService({role:'door',home,port:r.port,exe:r.exe,adapter,path:r.path,setupTimeoutSeconds,stage:()=>next??stage(),args:(staged,id)=>[staged.entry,id],ready:async({id,timeoutMs=1200})=>{
    try{
      const reply=await fetch(`http://127.0.0.1:${r.port}/status`,{headers:{Authorization:`Bearer ${r.token}`},redirect:'manual',signal:AbortSignal.timeout(Math.min(1200,timeoutMs))});
      if(reply.status!==200){await reply.body?.cancel();return null;}
      const s=await reply.json();return Number.isSafeInteger(s.pid)&&s.pid>1&&typeof s.birth==='string'&&s.digest===r.digest&&s.serviceId===id&&s.port===r.port?{pid:s.pid,creationKey:s.birth,ready:true,ports:s.ports,routeRevision:s.routeRevision}:null;
    }catch{return null;}
  }});
  return {
    async status(){const r=await readDarwinDoor(paths);return r?(await service(r)('status')).runtime:null;},
    async configure(saved,state,{rollbackState}={}){
      const current=await readDarwinDoor(paths),fresh=!state&&!current&&await lstat(paths.deviceState).then(()=>false,e=>e.code==='ENOENT');
      if(!fresh&&!await privateSnapshot(paths.deviceState,{parse:raw=>parseDoorLedger(raw,{allowEmpty:true})}).refresh())throw Error('Invalid or unreadable device ledger; macOS Door activation refused.');
      const staged=await stage(), cfg={connections:saved.config.connections,legacy:saved.config.legacyExposure,profile:saved.config.profile,doorVersion:2,platform:'darwin'};
      const old=current&&service(current), status=old&&await old('status');
      const next=current&&current.digest===staged.digest&&current.exe===saved.exe&&current.path===saved.path?current:
        {schema:1,platform:'darwin',home,port:current?.port??await reserveDoorControlPort([saved.config.hubPort,saved.config.instancePort,...BACKEND_RESERVED_PORTS,...Object.values(state?.instances??{}).flatMap(x=>[x.publicPort,x.backendPort]),state?.worker?.backendPort]),
          exe:saved.exe,path:saved.path,digest:staged.digest,runtime:2,token:current?.token??randomBytes(32).toString('base64url')};
      const ctl=service(next,staged,saved.config.setupTimeoutSeconds);
      if(!current&&(await ctl('check-empty')).installed)throw Error('macOS Door service name is occupied');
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
      const r=await readDarwinDoor(paths);if(!r)return false;
      await service(r)('uninstall');
      for(const row of Object.values(state?.instances??{}))if(row.publicPort!==null&&!await portIsFree(row.publicPort))throw Error('A configured macOS Door port is still held');
      await unlink(file);return true;
    }
  };
}
