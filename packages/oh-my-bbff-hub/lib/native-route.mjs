// A request consumes an admitted snapshot. Only background work attests it.
export function nativeRoute({candidate,active,handshake,onRetire=()=>{},now=Date.now}){
  const key=r=>r?.launch&&r?.process?`${r.launch.generation}:${r.process.pid}:${r.process.creationKey}:${r.backendPort}`:null;
  let proof,flight,epoch=0,closed=false,suspect=false,refused=0,lastProbe=0,knownKey;
  function current(){const r=candidate();return !closed&&proof&&proof.key===key(r)?r:null;}
  function target(){const r=current();return r&&{generation:r.launch.generation,port:r.backendPort,attestation:proof};}
  function revoke(retire){const old=proof;proof=null;epoch++;refused=0;suspect=false;if(old&&retire)onRetire(old.generation);}
  function liveness(){
    const r=candidate(), id=key(r);
    if(id!==knownKey){knownKey=id;revoke(true);lastProbe=0;}
    if(!id)return null;
    try{const alive=active(r);if(alive===false){if(proof||flight)revoke(true);return null;}return alive===true?r:null;}
    catch{return null;} // an unreadable handle is not evidence of exit
  }
  function verify({poll=false}={}){
    if(closed)return;
    const r=liveness(), id=key(r);if(!id)return;
    if(flight)return flight;
    // An action may seed a new generation or retry a refused one, but ordinary
    // lifecycle ticks must not turn into a second steady handshake timer.
    if(!poll&&!suspect&&(proof||lastProbe&&now()-lastProbe<1500))return;
    lastProbe=now();const before=epoch;
    flight=(async()=>{
      let result;try{result=await handshake(r);}catch{result={state:'retry'};}
      if(closed||before!==epoch||key(candidate())!==id)return;
      if(result.state==='verified'){
        if(liveness())proof={key:id,generation:r.launch.generation};
        suspect=false;refused=0;
      }else if(result.state==='contradiction')revoke(false);
      else if(suspect&&result.reason!=='freshness'&&++refused>=2)revoke(false);
    })().finally(()=>flight=null);
    return flight;
  }
  function connectionError(up,error){
    if(!proof||up?.attestation!==proof||!current()||error?.syscall!=='connect'||error.code!=='ECONNREFUSED')return;
    if(!suspect){suspect=true;refused=0;epoch++;}
  }
  function pulse(){liveness();if(suspect)void verify();}
  return {current,target,verify,pulse,connectionError,close(){closed=true;epoch++;proof=null;return flight;}};
}
