import {readDoorStatus} from './door-control.mjs';
import {readLinuxDoorStatus} from './linux-door-control.mjs';
import {readDarwinDoorStatus} from './darwin-door-control.mjs';
import {publishDoorRoutes} from './door-routes.mjs';

/** Host-side view: the door is supervised independently; status is advisory. */
export function doorLink(paths,{registration,connectionConfig,devices,onError=()=>{}}){
  let last=null, previous=null, publishedState=null, expected=null, mergingAt=null, queue=Promise.resolve();
  function sync(state){
    const work=queue.then(async()=>{
      const key=JSON.stringify([state.homeId,state.revision]);
      if(publishedState!==key){try{const result=await publishDoorRoutes(paths,state,{...connectionConfig,doorVersion:registration.runtime??1,platform:registration.platform});publishedState=result.pendingBirth?null:key;expected={key,revision:result.revision,ports:new Set(result.routes.map(r=>r.publicBind))};}catch(e){expected=null;onError(e);}}
      try{
        const s=await (registration.platform==='linux'?readLinuxDoorStatus(paths):registration.platform==='darwin'?readDarwinDoorStatus(paths):readDoorStatus(paths));
        if(s?.digest===registration.digest&&s.port===registration.port&&Math.abs(Date.now()-s.at)<15_000){
          if(s.at!==last?.at){previous=last;last=s;}
          if(s.at!==mergingAt){await devices.mergeLastSeen(s.lastSeenAt);mergingAt=s.at;}
        }else last=null;
      }catch{last=null;}
      return expected?.key===key?expected.revision:null;
    });
    queue=work.catch(onError);return queue;
  }
  const current=()=>last&&Math.abs(Date.now()-last.at)<15_000?last:null;
  return {controlPort:registration.port,sync,version:()=>registration.runtime??1,use(next){if(!next||next.port!==registration.port)throw Error('Door control port changed');registration=next;publishedState=null;expected=null;last=null;previous=null;},has:port=>current()?.ports.includes(port)??false,
    portConflict:port=>{
      const s=current();
      // One heartbeat can race the Door's asynchronous bind on a new route.
      return !!(s&&previous&&expected?.ports.has(port)&&s.routeRevision===expected.revision&&previous.routeRevision===expected.revision&&!s.ports.includes(port)&&!previous.ports.includes(port));
    },status:()=>{const s=current();return {running:!!s,pid:s?.pid??null,routeRevision:s?.routeRevision??null};}};
}
