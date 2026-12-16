import {wmsg as msg} from './locale-keys.js'
import {DSH_CONVENTIONS,nativeRuntimeGeneration,resolvedGoalDefaults,verifyNativeContent} from './dsh-adapter.js'
import {readNativeContent} from './native-content.js'
import {rootContext} from './dsh-host.js'

/** Project the exact active goal provider's resolved config, never its private state. */
export function readGoalDefaults(ctx){
 const source=msg('goal.defaults.source'),fallback=()=>({...resolvedGoalDefaults(undefined),source})
 try{
  const root=rootContext(ctx),packages=ctx.get('pluginPackages'),store=root?.reflect?.store
  const basis=DSH_CONVENTIONS.find(row=>row.inference==='goal-defaults'),generation=nativeRuntimeGeneration(ctx.get('tools'))
  if(!ctx.get('goals')||!basis||!packages||!store||!generation)return fallback()
  // ctx.get gives a traceable proxy, not the store's value. Use Cordis's
  // public isolation map to select the provision this caller can see.
  const isolation=ctx[Symbol.for('cordis.isolate')]?.goals
  if(typeof isolation!=='symbol')return fallback()
  const impl=store[isolation],fiber=impl?.ctx?.fiber,entry=fiber?.entry
  if(impl?.name!=='goals'||!impl.value||!entry||entry.fiber?.ctx?.fiber!==fiber)return fallback()
  fiber.assertActive()
  let owner
  for(const base of new Set([entry.parent?.tree?.ctx?.baseUrl,fiber.ctx?.baseUrl,ctx.baseUrl,root.baseUrl].filter(Boolean))){
   try{owner=packages.packageOf(entry.options.name,base);if(owner)break}catch{}
  }
  if(!verifyNativeContent(basis,readNativeContent(owner,generation),generation))return fallback()
  // Cordis keeps raw loader input in config; effectiveConfig is what the
  // active provider received after schema defaults and config hooks.
  return {...resolvedGoalDefaults(fiber.effectiveConfig),source}
 }catch{return fallback()}
}
