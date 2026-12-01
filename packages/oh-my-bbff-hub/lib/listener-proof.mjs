import {sameIdentity} from './windows.mjs';

/** Seal a loopback listener to one supervisor generation off the HTTP path. */
export function listenerProof({adapter,ready,keyOf=r=>r.launch.generation,now=Date.now,pollMs=20000,maxAgeMs=45000,onLost=()=>{}}){
  const key=r=>r?.launch&&r?.process?`${keyOf(r)}:${r.process.pid}:${r.process.creationKey}:${r.backendPort}`:null;
  let cached=null, flight=null, attempted=null, epoch=0, closed=false;
  function current(){
    const r=ready();return !closed&&cached&&cached.key===key(r)&&now()-cached.at<=maxAgeMs?r:null;
  }
  function verify(){
    if(closed)return;
    const r=ready(), id=key(r);
    if(!id){cached=null;return;}
    if(cached?.key!==id)cached=null;
    if(flight)return flight;
    if(attempted?.key===id&&now()-attempted.at<pollMs)return;
    attempted={key:id,at:now()};const revision=epoch;
    flight=(async()=>{
      let correct=false;
      try{correct=sameIdentity(await adapter.inspect(r.process.pid),r.process)&&await adapter.listener(r.backendPort)===r.process.pid;}catch{}
      if(closed||revision!==epoch||key(ready())!==id)return;
      if(correct)cached={key:id,at:now()};
      else if(cached){cached=null;onLost(r.launch.generation);}
    })().finally(()=>{flight=null;});
    return flight;
  }
  function connectionError(up){
    const r=ready();if(closed||!r||r.launch.generation!==up.generation||r.backendPort!==up.port)return;
    const hadProof=!!cached;
    cached=null;attempted=null;epoch++;
    if(hadProof)onLost(up.generation);
    // Only the fleet's next background census may establish a new proof.
  }
  return {current,verify,connectionError,close(){closed=true;cached=null;epoch++;return flight;}};
}
