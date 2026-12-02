import {readDoorStatus} from './door-control.mjs';
import {publishDoorRoutes} from './door-routes.mjs';

/** Host-side view: the door is supervised independently; status is advisory. */
export function doorLink(paths,{registration,connectionConfig,devices,onError=()=>{}}){
  let last=null, publishedState=null, mergingAt=null, queue=Promise.resolve();
  function sync(state){
    const work=queue.then(async()=>{
      const key=JSON.stringify([state.homeId,state.revision]);
      if(publishedState!==key){try{const result=await publishDoorRoutes(paths,state,connectionConfig);publishedState=result.pendingBirth?null:key;}catch(e){onError(e);}}
      try{
        const s=await readDoorStatus(paths);
        if(s?.digest===registration.digest&&s.port===registration.port&&Math.abs(Date.now()-s.at)<15_000){
          last=s;
          if(s.at!==mergingAt){await devices.mergeLastSeen(s.lastSeenAt);mergingAt=s.at;}
        }else last=null;
      }catch{last=null;}
    });
    queue=work.catch(onError);return queue;
  }
  const current=()=>last&&Math.abs(Date.now()-last.at)<15_000?last:null;
  return {controlPort:registration.port,sync,has:port=>current()?.ports.includes(port)??false,
    status:()=>{const s=current();return {running:!!s,pid:s?.pid??null,routeRevision:s?.routeRevision??null};}};
}
