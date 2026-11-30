/** Scope B order. Transport and process effects are supplied by the detached runner. */
export async function transferLocalGate(ops,{dryRun=true}={}){
  const plan=await ops.preflight();await ops.receipt('preflight',plan);
  if(dryRun)return {dryRun:true};
  let mayHaveStopped=false, mayHaveChangedRoutes=false, staged=false;
  try{
    await ops.installInert();staged=true;await ops.verifyInert();await ops.receipt('hub-inert');
    mayHaveStopped=true;await ops.stopLegacy();await ops.verifyOffline();await ops.receipt('legacy-offline');
    await ops.startWeb();await ops.verifyGate();await ops.receipt('gate-ready');
    mayHaveChangedRoutes=true;await ops.publishRoutes();await ops.verifyRoutes();await ops.receipt('committed');return {committed:true};
  }catch(e){
    await ops.receipt('failed',{code:e.code??'CUTOVER_CHECK_FAILED',mayHaveStopped,mayHaveChangedRoutes});
    if(mayHaveStopped){
      // Never launch legacy if a replacement writer may still exist.
      await ops.stopHubAndChild();await ops.verifyOffline();
      if(mayHaveChangedRoutes)await ops.restoreRoutes();
      await ops.restoreLegacy();await ops.verifyLegacy();await ops.receipt('rolled-back');
    }else if(staged){await ops.stopHubAndChild();await ops.receipt('inert-hub-disabled');}
    throw e;
  }
}
