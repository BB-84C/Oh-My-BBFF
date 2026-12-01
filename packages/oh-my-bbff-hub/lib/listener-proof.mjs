import {sameIdentity} from './windows.mjs';

/** Admit a READY generation once, then retain its proof until contradicted. */
export function listenerProof({adapter,ready,candidate=ready,now=Date.now,pollMs=20000,onLost=()=>{}}){
  const key=r=>r?.launch&&r?.process?`${r.launch.generation}:${r.process.pid}:${r.process.creationKey}:${r.backendPort}`:null;
  let proof=null, admitted=null, flight=null, attempted=null, invalidation=null, revision=0, closed=false;
  function current(){
    const r=candidate();return !closed&&proof&&proof.key===key(r)?r:null;
  }
  function target(){
    const r=current();return r&&{generation:r.launch.generation,port:r.backendPort,attestation:proof};
  }
  function clear(generation){
    const hadProof=!!proof;proof=null;
    if(hadProof)onLost(generation);
  }
  function verify(){
    if(closed)return;
    const r=candidate(), id=key(r);
    if(proof&&proof.key!==id)clear(proof.generation);
    if(!id||admitted!==id&&!ready())return;
    if(flight)return flight;
    const startedAt=adapter.observationStartedAt?.()??now();
    if(invalidation?.key===id&&startedAt<=invalidation.at)return;
    if(attempted?.key===id&&now()-attempted.at<pollMs)return;
    attempted={key:id,at:now()};const before=revision;
    flight=(async()=>{
      let correct;
      try{
        if(await adapter.listener(r.backendPort)!==r.process.pid)correct=false;
        else{
          const observed=await adapter.inspect(r.process.pid);
          // A partial native row is uncertainty, not proof of a foreign process.
          if(observed&&(!observed.creationKey||!observed.executable||!observed.commandLine||!observed.ownerId||!observed.sessionId))return;
          correct=sameIdentity(observed,r.process);
        }
      }catch(e){if(e.code==='AMBIGUOUS_LISTENER')correct=false;else return;}
      if(closed||before!==revision||key(candidate())!==id)return;
      if(correct){proof={key:id,generation:r.launch.generation};admitted=id;invalidation=null;}
      else clear(r.launch.generation);
    })().finally(()=>{flight=null;});
    return flight;
  }
  function connectionError(up,error){
    // Node reports ECONNRESET on local cancellation, aborted polling, and
    // closed streams. Only a refused loopback connect contradicts this proof.
    if(closed||!current()||up?.attestation!==proof||error?.code!=='ECONNREFUSED'||error.syscall!=='connect')return;
    invalidation={key:proof.key,at:now()};attempted=null;revision++;clear(up.generation);
    // Never initiate a native probe from a proxy callback.
  }
  return {current,target,verify,connectionError,close(){closed=true;proof=null;revision++;return flight;}};
}
