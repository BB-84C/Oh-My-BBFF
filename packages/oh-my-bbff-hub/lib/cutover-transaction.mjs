/** Scope B order. Transport and process effects are supplied by the detached runner. */
const stages={
  preflight:['preflight','Legacy identity, port, route, or candidate checks did not pass.'],
  installInert:['hub-install-inert','Could not stage the Hub while the legacy process was still live.'],
  verifyInert:['hub-verify-inert','Could not prove the inert Hub and original process were still isolated.'],
  stopLegacy:['legacy-stop','The original DSH process could not be stopped by its verified identity.'],
  verifyOffline:['verify-offline','An offline state with no DSH writer or native-port listener could not be proved.'],
  startWeb:['hub-start-web','The authenticated Hub web Start request was not accepted.'],
  verifyGate:['gate-verify','The replacement process, gate sign-in, or native RPC canary did not pass.'],
  publishRoutes:['routes-publish','Could not publish the intended Tailscale routes.'],
  verifyRoutes:['routes-verify','The Tailscale route readback did not match.'],
  stopHubAndChild:['hub-disable-and-stop','Could not prove the Hub task and replacement child were stopped.'],
  restoreRoutes:['routes-restore','Could not restore the original Tailscale route configuration.'],
  restoreLegacy:['legacy-restore','The legacy mobile launch did not complete.'],
  verifyLegacy:['legacy-verify','Could not verify the restored mobile process and routes.']
};
const details=new WeakMap();
/** `check` and `message` must be constant caller-authored strings, never error or response text. */
export async function cutoverCheck(check,message,fn){
  try{return await fn();}
  catch(cause){
    if(cause&&typeof cause==='object'&&details.has(cause))throw cause;
    const error=new Error(message,{cause});
    details.set(error,{check,code:'CUTOVER_CHECK_FAILED',message});throw error;
  }
}
export const cutoverFailure=error=>details.get(error)??{check:'runner',code:'CUTOVER_CHECK_FAILED',message:'The runner could not establish its next safe step.'};
export async function transferLocalGate(ops,{dryRun=true}={}){
  const check=name=>cutoverCheck(...stages[name],()=>ops[name]());
  let mayHaveStopped=false, mayHaveChangedRoutes=false, stagingStarted=false;
  const flags=()=>({mayHaveStopped,mayHaveChangedRoutes});
  try{
    const plan=await check('preflight');await ops.receipt('preflight',plan);
    if(dryRun)return {dryRun:true};
    stagingStarted=true;await check('installInert');await check('verifyInert');await ops.receipt('hub-inert');
    mayHaveStopped=true;await check('stopLegacy');await check('verifyOffline');await ops.receipt('legacy-offline');
    await check('startWeb');await check('verifyGate');await ops.receipt('gate-ready');
    mayHaveChangedRoutes=true;await check('publishRoutes');await check('verifyRoutes');await ops.receipt('committed');return {committed:true};
  }catch(e){
    // Journal failures may require manual recovery; they must not prevent the safe rollback attempt.
    try{await ops.receipt('failed',{...cutoverFailure(e),...flags()});}catch{}
    try{
      if(mayHaveStopped){
        // Never launch legacy if a replacement writer may still exist.
        await check('stopHubAndChild');await check('verifyOffline');
        if(mayHaveChangedRoutes)await check('restoreRoutes');
        await check('restoreLegacy');await check('verifyLegacy');await ops.receipt('rolled-back');
      }else if(stagingStarted){await check('stopHubAndChild');await ops.receipt('inert-hub-disabled');}
    }catch(rollback){try{await ops.receipt('rollback-failed',{...cutoverFailure(rollback),...flags()});}catch{}throw rollback;}
    throw e;
  }
}
