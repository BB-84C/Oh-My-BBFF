/** Registration provenance is diagnostic, and only the requested scope is inspected. */
import {DSH_CONVENTIONS,auditRegistrationEvidence} from './dsh-adapter.js'
import {rootContext} from './dsh-host.js'
export function readCatalogEvidence(ctx,modules=[],scopeOf,scope,agentKey,{exact=false}={}){
  const versions={},packages=ctx.get('pluginPackages'),anchors=[...new Set([ctx.baseUrl,rootContext(ctx)?.baseUrl].filter(Boolean))]
  function packageOf(name,base){for(const url of new Set([base,...anchors]))try{const info=packages?.packageOf(name,url);if(info?.name)return info}catch{};return undefined}
  if(!exact)for(const name of new Set(DSH_CONVENTIONS.map(row=>row.ownerPackage))){const info=packageOf(name);if(info?.version)versions[name]=info.version}
  const effects=[],owners=new Map(),trees=[],visited=new Set()
  let complete=true
  try{
    for(const runtime of ctx.registry.values())for(const fiber of runtime.fibers){
      const key=scopeOf?.(fiber.ctx)
      if(exact?key!==scope:key&&key!==scope&&key!==agentKey)continue
      for(const effect of fiber.getEffects()){owners.set(effect,fiber);trees.push([fiber,effect])}
    }
  }catch{complete=false}
  function walk(fiber,effect){
    if(!effect||visited.has(effect))return
    visited.add(effect)
    const owner=owners.get(effect)||fiber,entry=owner?.entry
    effects.push({label:effect.label,packageName:entry?packageOf(entry.options.name,entry.parent?.tree?.ctx?.baseUrl)?.name:undefined})
    for(const child of effect.children||[])walk(owner,child)
  }
  for(const [fiber,effect]of trees)try{walk(fiber,effect)}catch{complete=false}
  const compatible=modules.filter(row=>row.compatible!==false)
  const audit=auditRegistrationEvidence(effects,{traversalComplete:complete,familyPackages:compatible.map(row=>row.packageName),declaredFamilyPackages:compatible.filter(row=>Array.isArray(row.tools)).map(row=>row.packageName)})
  return {packageVersions:versions,nativeResidueProven:audit.value.nativeResidueProven,diagnostics:audit.diagnostics}
}
