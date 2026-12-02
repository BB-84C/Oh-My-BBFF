import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {lstat,unlink} from 'node:fs/promises';
import {privateSnapshot} from './private-snapshot.mjs';
import {parseDoorLedger} from './remote/door-devices.mjs';
import {hubPaths,BACKEND_RESERVED_PORTS} from './hub-paths.js';
import {windowsPowerShell} from './windows-powershell.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {doorRegistrationPath,doorReleasePaths,doorTaskName,readDoorRegistration} from './door-control.mjs';
import {stageDoorFiles,verifyDoorFiles} from './door-files.mjs';
import {publishDoorRoutes} from './door-routes.mjs';
import {portIsFree} from './service.mjs';
import {effectiveConnections,requiresDoorV2} from './remote/connections.mjs';
import {stageDoorV2} from './door-files-v2.mjs';

export function nativeDoorService(paths,reg){
  const {script,entry}=doorReleasePaths(paths,reg.digest,reg.directoryLayout??'full',reg.schedulerScript??'service.ps1');
  return async action=>{
    try{
      const r=await windowsPowerShell(['-File',script,action,'-TaskName',reg.taskName,'-DshHome',reg.home,'-Port',String(reg.port),'-Node',reg.exe,'-Cli',entry,'-DshEntry',reg.dshEntry,'-ManagedConfig',doorRegistrationPath(paths)],{timeout:75000,maxBuffer:65536});
      return JSON.parse(r.stdout.trim());
    }catch(e){const detail=e.stderr?.match(/\bBBFF_SERVICE_CHECK (TASK_[A-Z_]+) (0x[\dA-F]{8})\b/);throw Error(`Door task ${action} failed${detail?` (${detail[1]} ${detail[2]})`:''}.`,{cause:e});}
  };
}
async function freeControl(excluded){
  const deny=new Set([...BACKEND_RESERVED_PORTS,...excluded]);
  for(let n=0;n<12;n++){
    const socket=createServer(), listening=once(socket,'listening');socket.listen(0,'127.0.0.1');await listening;
    const port=socket.address().port;await new Promise(done=>socket.close(done));if(!deny.has(port))return port;
  }
  throw Error('No free door control port');
}

export function doorManagement(home,adapter,{service=nativeDoorService,stage=stageDoorFiles,stageV2=stageDoorV2,verify=verifyDoorFiles,publish=publishDoorRoutes}={}){
  const paths=hubPaths(home), file=doorRegistrationPath(paths);
  async function configure(saved,state,{rollbackState}={}){
    const proposed=doorReleasePaths(paths,'0'.repeat(64));
    const longest=Math.max(...[proposed.wrapper,proposed.script,proposed.entry,doorRegistrationPath(paths),paths.home,saved.exe,saved.entry].filter(p=>typeof p==='string').map(p=>p.length));
    if(longest>=260)throw Object.assign(Error(`Door Scheduler paths require a shorter DSH_HOME or DSH/Node installation path (longest path is ${longest} characters; limit is 259). The existing door was not stopped.`),{code:'DOOR_PATH_TOO_LONG'});
    const current=await readDoorRegistration(paths);
    // A brand-new home can have no ledger yet. Existing homes must prove that
    // the actual reader will accept their committed grants before any drain.
    const fresh=!state&&!current&&await lstat(paths.deviceState).then(()=>false,e=>e.code==='ENOENT');
    if(!fresh&&!await privateSnapshot(paths.deviceState,{parse:raw=>parseDoorLedger(raw,{allowEmpty:true})}).refresh())throw Error('Invalid or unreadable device ledger; door activation refused. The existing Hub was not stopped.');
    const cfg={connections:saved.config.connections,legacy:saved.config.legacyExposure,profile:saved.config.profile};
    const advanced=requiresDoorV2(effectiveConnections(cfg,state));
    const version=advanced||current?.runtime===2?2:1;
    const staged=await (version===2?stageV2:stage)(paths), old=current&&service(paths,current);
    const excludes=[saved.config.hubPort,...(Object.values(state?.instances??{}).flatMap(x=>[x.publicPort,x.backendPort])),state?.worker?.backendPort];
    const next=current&&current.digest===staged.digest&&current.exe===saved.exe&&current.dshEntry===saved.entry?current:{schema:1,directoryLayout:'short',schedulerScript:'door-service.ps1',home,taskName:doorTaskName(home),digest:staged.digest,port:current?.port??await freeControl(excludes),exe:saved.exe,dshEntry:saved.entry,...(version===2?{runtime:2}:{}),token:randomBytes(32).toString('base64url')};
    const persist=r=>writeFileAtomic(file,JSON.stringify(r)+'\n');
    const launch=async r=>{
      const ctl=service(paths,r), installed=await ctl('install');if(installed.installed!==true)throw Error('Door task not installed');
      const started=await ctl('start');if(started.running!==true)throw Error('Door task did not start');
      return started;
    };
    if(current){await verify(paths,current.digest,current.directoryLayout??'full');await old('status');}
    else if((await service(paths,next)('check-empty')).installed!==false)throw Error('Door task name is not available');
    if(state)await publish(paths,state,{...cfg,doorVersion:version});
    return {
      async activate(){
        if(next===current){const status=await old('status');return status.runtime?.running?status.runtime:await launch(current);}
        if(old){const result=await old('uninstall');if(result.installed!==false||!await portIsFree(current.port))throw Error('Old door did not release its control port');}
        await persist(next);
        try{return await launch(next);}
        catch(e){
          // Preserve the verifiable task binding on any ambiguous failure.
          const removed=await service(paths,next)('uninstall').catch(()=>null);
          if(removed?.installed===false){if(current){if(rollbackState)await publish(paths,rollbackState,{...cfg,doorVersion:current.runtime??1});await persist(current);await launch(current);}else await unlink(file);}
          throw e;
        }
      }
    };
  }
  async function remove({state}={}){
    const current=await readDoorRegistration(paths);if(!current)return false;
    await verify(paths,current.digest,current.directoryLayout??'full');
    const result=await service(paths,current)('uninstall');
    if(result.installed!==false||!await portIsFree(current.port))throw Error('Door task or control port did not release');
    for(const r of Object.values(state?.instances??{}))if(r.publicPort!==null&&!await portIsFree(r.publicPort))throw Error('A configured door port is still held');
    await unlink(file);return true;
  }
  return {configure,remove};
}
