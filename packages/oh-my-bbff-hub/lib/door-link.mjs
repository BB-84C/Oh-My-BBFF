import {readDoorStatus} from './door-control.mjs';
import {readLinuxDoorStatus,linuxDoorServiceId} from './linux-door-control.mjs';
import {readDarwinDoorStatus} from './darwin-door-control.mjs';
import {darwinServiceId} from './darwin-binding.mjs';
import {publishDoorRoutes} from './door-routes.mjs';
import {isPort} from './door-contract.mjs';
import {legacyTicks} from './native-handle.mjs';

// A listening port is a scheduling fact, not permission to open a generation.
// Both Hub layouts use this predicate. Direct native Open does not use a Door.
export const doorOpenable=(door,profile,row)=>!door||door.applied(profile,row);
const heartbeat=(paths,r)=>r.platform==='linux'?readLinuxDoorStatus(paths):r.platform==='darwin'?readDarwinDoorStatus(paths):readDoorStatus(paths);
const sameProcess=(a,b)=>a.pid===b.pid&&(a.filetime??a.birth)===(b.filetime??b.birth);

export function doorLink(paths,{registration,connectionConfig,devices,onError=()=>{},publish=publishDoorRoutes,readStatus=heartbeat,request=fetch,now=Date.now}){
  let last=null,previous=null,publishedState=null,expected=null,mergingAt=null,queue=Promise.resolve();
  let ack=null,confirming=null,confirmed=null,epoch=0;
  const current=()=>last&&Math.abs(now()-last.at)<15_000?last:null;
  const seen=()=>ack&&now()-ack.checkedAt<15_000?ack:null;
  function observe(){
    if(confirming||!expected||!current())return;
    const ref=registration, version=epoch, service=ref.platform==='darwin'?darwinServiceId('door',paths.home):ref.platform==='linux'?linuxDoorServiceId(paths.home):last.serviceId;
    const flight=(async()=>{
      let answer=null;
      try{
        const reply=await request(`http://127.0.0.1:${ref.port}/status`,{headers:{Authorization:`Bearer ${ref.token}`},redirect:'error',signal:AbortSignal.timeout(1000)});
        if(reply.status!==200)await reply.body?.cancel();
        else{
          const value=await reply.json(), heartbeat=current();
          if(heartbeat&&value.schema===1&&value.serviceId===service&&value.digest===ref.digest&&value.port===ref.port&&sameProcess(value,heartbeat)&&Number.isSafeInteger(value.routeRevision)&&Array.isArray(value.ports)&&value.ports.length<=128&&value.ports.every(isPort))answer={...value,checkedAt:now()};
        }
      }catch{/* absence of authenticated evidence does not stop DSH */}
      if(epoch!==version)return;
      ack=answer;
      if(ack&&expected?.phase==='generation'&&ack.routeRevision===expected.revision&&expected.ports.every(p=>ack.ports.includes(p)))confirmed=expected.layout;
    })();
    confirming=flight;
    void flight.finally(()=>{if(confirming===flight)confirming=null;});
  }
  function sync(state){
    const work=queue.then(async()=>{
      const key=JSON.stringify([state.homeId,state.revision]), value=seen(), version=epoch;
      if(publishedState!==key||expected?.phase==='topology'){
        try{
          const prior=expected, acknowledged=prior&&value?.routeRevision===prior.revision&&prior.ports.every(p=>value.ports.includes(p));
          const result=await publish(paths,state,{...connectionConfig,doorVersion:registration.runtime??1,platform:registration.platform,
            windowsFence:{confirmed,lastRevision:prior?.revision,observed:acknowledged?{layout:prior.layout,revision:prior.revision}:null}});
          if(epoch!==version)return null;
          publishedState=result.pendingBirth?null:key;
          expected={key,revision:result.revision,ports:result.routes.map(r=>r.publicBind),routes:result.routes,phase:result.phase??'generation',layout:result.layout};
        }catch(e){expected=null;onError(e);}
      }
      try{
        const s=await readStatus(paths,registration);
        if(epoch!==version)return null;
        if(s?.digest===registration.digest&&s.port===registration.port&&Math.abs(now()-s.at)<15_000){
          if(s.at!==last?.at){previous=last;last=s;}
          if(s.at!==mergingAt){await devices.mergeLastSeen(s.lastSeenAt);mergingAt=s.at;}
        }else last=null;
      }catch{last=null;}
      observe();
      return expected?.key===key&&expected.phase!=='topology'?expected.revision:null;
    });
    queue=work.catch(onError);return queue;
  }
  return {controlPort:registration.port,sync,version:()=>registration.runtime??1,
    use(next){
      if(!next||next.port!==registration.port)throw Error('Door control port changed');
      registration=next;epoch++;publishedState=null;expected=null;last=null;previous=null;ack=null;confirmed=null;confirming=null;
    },has:port=>current()?.ports.includes(port)??false,
    applied(profile,row){
      const a=seen(), heartbeat=current();
      if(!row?.launch||!row.process||!a||!heartbeat||!sameProcess(a,heartbeat)||expected?.phase!=='generation'||a.routeRevision!==expected.revision||!a.ports.includes(row.publicPort))return false;
      return expected.routes.some(r=>r.profile===profile&&r.publicBind===row.publicPort&&r.backendPort===row.backendPort&&r.generation===row.launch.generation&&r.pid===row.process.pid&&(r.birth??legacyTicks(r.filetime))===row.process.creationKey);
    },portConflict:port=>{
      const s=current();
      return !!(s&&previous&&expected?.ports.includes(port)&&s.routeRevision===expected.revision&&previous.routeRevision===expected.revision&&!s.ports.includes(port)&&!previous.ports.includes(port));
    },status:()=>{const s=current(),a=seen();return {running:!!s,pid:s?.pid??null,routeRevision:s&&a&&sameProcess(s,a)?a.routeRevision:null};}};
}
