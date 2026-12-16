import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createNativeCatalogDiscovery} from '../lib/catalog-discovery.js'
import {readGoalDefaults} from '../lib/goal-defaults.js'

const rootKey=Symbol.for('cordis.root')
const tools=rows=>({get(name){return rows.find(row=>row.name===name)},getAll(){return rows},include(){throw Error('read-only fixture')}})

test('a missing unscoped root does not erase the live preset tools or skills',async()=>{
  const scope={}, presetTools=tools([{name:'read',description:'verified preset row'}]), agentTools=tools([{name:'read',description:'verified preset row'}]), host={...tools([]),getAll(){throw Error('unscoped root not selected')}}
  const services={tools:host,skills:{async snapshot(){return {complete:true,skills:[{name:'sample-skill',provider:'test',invocation:{modelInvocable:true}}]}}},systemPrompt:{async assemble(){return {sections:[]}}}}
  const ctx={get:name=>services[name],registry:{values:()=>[]}}
  ctx[rootKey]=ctx
  const agent={id:'sample',ctx:{get:name=>name==='tools'?agentTools:services[name]},session:{header:{id:'sample',agentPreset:'fixture'}}}
  services.agentPresets={inspectCompositions:()=>[{id:'fixture'}],serviceFor:(_agent,name)=>name==='tools'?presetTools:services[name]}
  const discovery=createNativeCatalogDiscovery(ctx,{scopeAPI:{scopeOf:()=>agent,scopeParentOf:()=>scope},readEvidence:()=>({diagnostics:[]})})
  const result=await discovery({agent,presetId:'fixture'})
  assert.deepEqual(result.visibleNames,['read'])
  assert(result.facts.some(row=>row.kind==='skill'&&row.name==='sample-skill'))
  assert.equal(result.mode,'live')
})

function goalFixture(config,effectiveConfig){
  const base='file:///fixture/goal/',name='@deepseek-ai/dsh-goal'
  const nativeTools=tools([]), service={get(){}}
  const fiber={config,effectiveConfig,ctx:{},assertActive(){},entry:{options:{name}}}
  fiber.ctx.fiber=fiber
  fiber.entry.fiber={ctx:fiber.ctx}
  const impl={name:'goals',value:service,ctx:fiber.ctx}
  const isolate=Symbol('goal'),root={baseUrl:base,reflect:{store:{[isolate]:impl}}}
  const ctx={get(key){return {goals:{...service},tools:nativeTools,pluginPackages:{packageOf(id,url){assert.equal(id,name);assert.equal(url,base);return {name,dir:join(process.env.BBFF_NATIVE_RC1,'dsh-goal'),version:'diagnostic-only'}}}}[key]}}
  ctx[rootKey]=root;ctx[Symbol.for('cordis.isolate')]={goals:isolate}
  return {ctx,fiber}
}

test('Cordis 4.2 reads live resolved Goal overrides rather than raw replacement input',{skip:!process.env.BBFF_NATIVE_RC1},()=>{
  const {ctx,fiber}=goalFixture({defaultMaxGoalRounds:17},{defaultMaxGoalRounds:17})
  assert.deepEqual(readGoalDefaults(ctx).value,{maxGoalRounds:17})
  fiber.config={defaultMaxGoalRounds:24}
  assert.deepEqual(readGoalDefaults(ctx).value,{maxGoalRounds:17})
  fiber.effectiveConfig={defaultMaxGoalRounds:24}
  assert.deepEqual(readGoalDefaults(ctx).value,{maxGoalRounds:24})
})

test('no Goal override yields the native DSH 0.3 default as complete',{skip:!process.env.BBFF_NATIVE_RC1},async()=>{
  const {default: GoalService}=await import(pathToFileURL(join(process.env.BBFF_NATIVE_RC1,'dsh-goal/lib/index.js')))
  const raw={},effective=GoalService.Config(raw),{ctx}=goalFixture(raw,effective)
  assert.equal(Object.hasOwn(raw,'defaultMaxGoalRounds'),false)
  assert(effective.defaultMaxGoalRounds>0,'published schema supplies the native default')
  const result=readGoalDefaults(ctx)
  assert.deepEqual(result.value,{maxGoalRounds:effective.defaultMaxGoalRounds})
  assert.equal(result.complete,true)
})
