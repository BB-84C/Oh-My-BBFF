const widgets='oh-my-bbff-widgets';
const capability='foreignSessionRoutingNoRevisionRestore';
function reject(profile){
  return Object.assign(Error(`Cannot verify the archive behavior of ${profile}. Update Widgets and restart that profile, or stop it and verify its installed bundles.`),{code:'WORKSPACE_WIDGETS_UPDATE_REQUIRED',status:409});
}
/** A disk manifest is not evidence for a live generation after hot edits. */
export async function requireWorkspaceArchiveCapability(profile,{running,installed,live}){
  try{
    if(running){
      const {family,graph}=await live();
      if(family?.[capability]===true)return;
      if(Array.isArray(graph)&&graph.length&&graph.every(row=>row&&typeof row.moduleName==='string'&&typeof row.enabled==='boolean')&&
        !graph.some(row=>row.enabled&&(row.moduleName===widgets||row.moduleName.startsWith(widgets+'/'))))return;
    }else{
      const facts=await installed();
      if(facts?.widgetsInstalled===false||facts?.widgetsInstalled===true&&facts?.[capability]===true)return;
    }
  }catch{/* Deliberately refuse below. */}
  throw reject(profile);
}
