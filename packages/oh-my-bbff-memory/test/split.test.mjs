import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { hostname } from 'node:os'
import * as legacy from '../index.js'
import { saveSettingsPatch, settingsPaths, settingsSnapshot } from '../lib/settings.js'
import { saveToggles, loadToggles, setSessionMode, togglesPaths } from '../lib/toggles.js'
import { commitStage, stageChange } from '../lib/dreaming/changes.js'
import { dreamingPaths } from '../lib/dreaming/state.js'
import { recordCandidateDecision } from '../lib/dreaming/candidates.js'

const base = resolve(process.env.BBFF_TEST_ARTIFACTS || fileURLToPath(new URL('../../../../.dsh/artifacts/bbff-test-fixtures/p3-memory', import.meta.url)))
assert.equal(basename(base), 'p3-memory')

// Model the Host inclusion boundary; the SDK's AgentToolRegistry itself is native.
function fixtureToolHost() {
  let source
  const tools = { include(next){source=next;return()=>{source=undefined}}, get:(name, agent)=>source?.get(name, agent), getAll:agent=>source?.getAll(agent)??[], restrict:()=>()=>{}, guard:()=>()=>{} }
  return { tools, effect: fn => fn() }
}
const executePrivate = (tools, agent, name, args) => {
  const definition = tools.get(name, agent)
  return definition.execute(args, { agent, definition })
}

if (process.argv[2] === 'writer') {
  const [home, label] = process.argv.slice(3)
  assert.equal(dirname(home), base)
  const settings = settingsPaths({ home }), toggles = togglesPaths({ home }), paths = dreamingPaths({ home })
  const before = settingsSnapshot({ file: settings.file }).settings, previous = loadToggles({ file: toggles.file, strict: true })
  const patch = label === 'a' ? { routeTopK: 5 } : { wakeIntervalHours: 15 }
  mkdirSync(paths.memoryRoot, { recursive: true });stageChange({ paths, runId: label, file: label + '.md', content: '# ' + label, now: 1, reason:'test', evidence:'fixture' })
  writeFileSync(join(home, label + '.ready'), '')
  for (let i = 0; !existsSync(join(home, 'go')); i++) { if (i > 300) throw Error('barrier timeout');await delay(10) }
  if (process.env.BBFF_SPLIT_RED) {
    // Existing host behavior: separate read and whole-file replace through only an in-process queue.
    await saveToggles({ file: toggles.file, toggles: setSessionMode({ toggles: previous, rootSessionId: label, mode: 'routed' }) })
  } else {
    const { updateSharedSettings, updateSharedToggles } = await import('../lib/shared-settings.js')
    await updateSharedSettings(settings.file, patch)
    await updateSharedToggles(toggles.file, previous => setSessionMode({ toggles: previous, rootSessionId: label, mode: 'routed' }))
  }
  writeFileSync(join(home, label + '.committing'), '')
  await commitStage({ paths, runId: label, now: 2 })
  void before;void saveSettingsPatch
} else {
  function fixture(t) {
    mkdirSync(base, { recursive: true });const home = mkdtempSync(join(base,'fixture-'))
    t.after(() => { assert.equal(dirname(home), base);rmSync(home, { recursive:true, force:true }) });return home
  }
  function stub({ root, state, registrations, route, persistence }) {
    return { get(name) {
      if (name === 'sessionPersistence') return persistence
      if (name === 'tools') return { register(tool) { registrations.tools.push(tool.name);return () => {} } }
      if (name === 'webServer') return { getOrigin: () => 'http://fixture.invalid', register(value) { route.value=value;return () => {} } }
      if (name === 'profileContext') return { dir: join(root, 'profiles', 'test') }
      if (name === 'bbffFamily') return { contract: 1, registerModule(value) { registrations.descriptor=value;return () => {} }, resolveRoot: async id => ({ rootSessionId: id, cwd: root, resolved: true }) }
      if (name === 'agentPresets') return { register() { registrations.resident++ }, mount() {}, presetForSession() {} }
      if (name === 'agents') return { list: () => [], create: () => { registrations.resident++;throw Error('unexpected Agent creation') }, resume: () => { registrations.resident++;throw Error('unexpected Agent resume') } }
      if (name === 'schedule') return { view() { registrations.resident++;throw Error('unexpected schedule view') } }
    }, reflect:{trace:x=>x}, inject(names, fn) { registrations.inject.push(...names);return () => {} }, on(name, fn) { registrations.events.push(name);return () => {} }, logger: { warn() {} } }
  }
  async function post(route, body, properties = {}, raw = false) {
    const req = Readable.from([raw ? body : JSON.stringify(body)]);req.url=route.path;req.method='POST';Object.assign(req,properties)
    const res={setHeader(){},end(body){this.data=JSON.parse(body)}};await route.handler(req,res);return res
  }
  async function get(route, query, properties = {}) {
    const req = Readable.from([]);req.url=route.path+query;req.method='GET';Object.assign(req,properties)
    const res={setHeader(){},end(body){this.data=JSON.parse(body)}};await route.handler(req,res);return res
  }
  test('Memory contains an Agent hook registration fault and does not stop later serial creation listeners', async t => {
    const home=fixture(t), before=process.env.DSH_HOME, events=new Map(), warnings=[]
    process.env.DSH_HOME=home;t.after(()=>{if(before===undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME=before})
    const ctx=stub({root:home,state:{},registrations:{tools:[],inject:[],events:[]},route:{},persistence:{memoryProfileRole:'interactive'}})
    ctx.on=(name,fn)=>{events.set(name,fn);return()=>events.delete(name)}
    ctx.logger.warn=text=>warnings.push(text)
    const {apply}=await import('../interactive.js'), dispose=apply(ctx)
    try {
      const attachFault={id:'fixture-attach-fault',ctx:{on(){throw Error('fixture registration failed')}}}
      let later=0
      const ordered=[events.get('agent/created'),()=>{later++}]
      for(const listener of ordered) if(await listener({agent:attachFault})!==undefined)break
      assert.equal(later,1)
      assert(warnings.some(warning=>warning.includes('fixture registration failed')))
      let installed=0
      const healthy={id:'fixture-attach-ok',ctx:{on(){installed++;return()=>{}}}}
      assert.equal(await events.get('agent/created')({agent:healthy}),undefined)
      assert.equal(installed,1)
    } finally { await dispose() }
  })
  test('interactive entry cannot start a Resident for an existing persisted task; legacy remains opt-out compatible', async t => {
    const home = fixture(t), oldHome = process.env.DSH_HOME;process.env.DSH_HOME = home
    t.after(() => { if (oldHome === undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME = oldHome })
    const regs={ tools:[], inject:[], events:[], resident:0 }, route={}, paths=dreamingPaths({home}), state={residentSessionId:'saved-resident',scheduleTaskId:'scheduled-away'}
    mkdirSync(paths.dreamingRoot,{recursive:true});writeFileSync(paths.statePath,JSON.stringify(state))
    const ctx=stub({root:home,state,registrations:regs,route,persistence:{memoryProfileRole:'interactive'}})
    const entry = process.env.BBFF_SPLIT_RED ? legacy : await import('../interactive.js')
    const dispose=entry.apply(ctx,{dreamEnabled:true,dreamAutoWake:true})
    try {
      await delay(10)
      assert.equal(regs.tools.length,8);assert.equal(regs.resident,0)
      assert.ok(!regs.inject.includes('schedule'));assert.ok(!regs.events.includes('schedule/resolve-agent'))
      assert.ok(!entry.FAMILY_DESCRIPTOR.tools.some(name => name.startsWith('dream_')))
      assert.equal(entry.FAMILY_DESCRIPTOR.exclusiveTools,undefined)
      assert.equal((await get(route.value,'?dream=status')).statusCode,404)
      assert.equal((await get(route.value,'?dream=wake')).statusCode,404)
      for(const action of ['dream-wake','dream-rotate','candidate-review']) assert.equal((await post(route.value,{action,sessionId:'root',confirm:true})).data.ok,false)
      assert.deepEqual(JSON.parse(readFileSync(paths.statePath)),state)
    } finally { await dispose() }
    assert.ok(legacy.FAMILY_DESCRIPTOR.tools.includes('dream_commit'))
  })
  test('client registers Dreaming only with the standalone projection', async () => {
    const {runInNewContext}=await import('node:vm'), source=readFileSync(new URL('../client.js',import.meta.url),'utf8')
    for(const dreaming of [null,{residentStatus:'idle'}]) {
      const cards=[], disposals=[];let client
      runInNewContext(source,{window:{__ModuleLoader__:{load({factory}){client=factory(()=>({createElement(){}}))}}},setTimeout,clearTimeout})
      const ui={contract:1,kit:{msg:x=>x,getJson:async()=>({ok:true,moduleId:'memory',...(dreaming?{dreaming}:{})})},registerCard(row){cards.push(row.id);return ()=>cards.splice(cards.indexOf(row.id),1)},registerSettingsSection(){return ()=>{}}}
      client.apply({inject(_keys,apply){apply({get:()=>ui,effect(fn){disposals.push(fn())}})}})
      await delay(0)
      assert.deepEqual(cards,dreaming?['memory','dreaming']:['memory'])
      for(const dispose of disposals.reverse())dispose()
      assert.deepEqual(cards,[])
    }
    legacy.apply({get(){assert.fail('client-only carrier attempted to register on the Host')}},{clientOnly:true})
  })
  test('wrong split layering refuses role mismatches before registering any hooks', async t => {
    const home=fixture(t), interactive=await import('../interactive.js'), oldHome=process.env.DSH_HOME
    process.env.DSH_HOME=home
    t.after(()=>{ if(oldHome===undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME=oldHome })
    for(const [entry,persistence] of [[interactive,{}],[interactive,{memoryProfileRole:'dreaming'}],[legacy,{memoryProfileRole:'interactive'}],[legacy,{memoryProfileRole:'dreaming'}]]) {
      const registrations={tools:[],events:[],inject:[],resident:0},route={}
      const ctx=stub({root:home,registrations,route,persistence})
      try { const dispose=entry.apply(ctx);await dispose();assert.fail('unexpected activation') }
      catch (error) { assert.match(error.message,/role|split profile/i) }
      assert.deepEqual(registrations.events,[]);assert.equal(registrations.resident,0);assert.equal(route.value,undefined)
    }
  })
  test('legacy deferred injection refuses a split provider without registering anything', async t => {
    const home=fixture(t), oldHome=process.env.DSH_HOME
    process.env.DSH_HOME=home
    t.after(()=>{ if(oldHome===undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME=oldHome })
    const registrations={tools:[],events:[],inject:[],resident:0},route={}
    let delivered, disposed=false
    const ctx=stub({root:home,registrations,route})
    const cleanup=legacy.apply({...ctx,inject(names,callback){assert.deepEqual(names,['sessionPersistence']);delivered=callback;return {dispose(){disposed=true}}}})
    try {
      assert.equal(typeof delivered,'function')
      const split=stub({root:home,registrations,route,persistence:{memoryProfileRole:'interactive'}})
      assert.throws(()=>delivered(split),/cannot activate in a split profile/)
      assert.deepEqual(registrations,{tools:[],events:[],inject:[],resident:0})
      assert.equal(route.value,undefined)
      assert.equal(existsSync(dreamingPaths({home}).statePath),false)
    } finally { await cleanup() }
    assert.equal(disposed,true)
  })
  const commissioningId='a'.repeat(64)
  const workerConfig={commissioningId,commissioningResume:false}
  const commissioningFile=paths=>join(paths.dreamingRoot,'worker-commissioning.json')
  function fixtureArmed(paths, residentSessionId, taskId) {
    mkdirSync(paths.dreamingRoot,{recursive:true})
    writeFileSync(commissioningFile(paths),JSON.stringify({version:1,phase:'armed',id:commissioningId,taskId,residentSessionId,resume:false,route:{provider:'fixture-owner',model:'fixture-model',reasoningEffort:'high'}}))
  }
  test('worker restricts schedule resolution and private control while registering no ordinary tools', async t => {
    const home=fixture(t), oldHome=process.env.DSH_HOME, oldToken=process.env.BBFF_DREAMING_CONTROL_TOKEN
    process.env.DSH_HOME=home;process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token'
    t.after(()=>{ for (const [key,value] of [['DSH_HOME',oldHome],['BBFF_DREAMING_CONTROL_TOKEN',oldToken]]) { if (value === undefined) delete process.env[key];else process.env[key]=value } })
    const entry=await import('../dreaming.js'), listeners={}, roles=[], route={}
    const ctx={get(key){ return ({ sessionPersistence:{memoryProfileRole:'dreaming'},tools:{register(t){roles.push(t.name)}},webServer:{register(row){route.value=row;return()=>{}}},agentPresets:{register(){return()=>{}},mount(){},presetForSession(){}} })[key] }, logger:{warn(){}}, reflect:{trace:x=>x}, on(key,fn){listeners[key]=fn;return()=>{delete listeners[key]}}}
    assert.throws(()=>entry.apply({...ctx,get:key=>key==='sessionController'?{}:ctx.get(key)}),/private worker profile/)
    const paths=dreamingPaths({home})
    fixtureArmed(paths,'fixture-resident','fixture-task');writeFileSync(paths.statePath,JSON.stringify({residentSessionId:'fixture-resident',scheduleTaskId:'fixture-task'}))
    const dispose=entry.apply(ctx,{...workerConfig,dreamEnabled:false})
    try {
      const command={action:'wake',confirm:true}, fromLoopback={socket:{remoteAddress:'127.0.0.1',localPort:54321},headers:{host:'127.0.0.1:54321',authorization:'Bearer fixture-private-token'}}
      assert.equal(process.env.BBFF_DREAMING_CONTROL_TOKEN,undefined)
      assert.equal(route.value.kind,'exact');assert.equal(route.value.path,entry.CONTROL_PATH)
      assert.equal(route.value.auth,'anonymous','only this dedicated route uses its own bearer in place of browser authorization')
      assert.equal((await get(route.value,'',fromLoopback)).statusCode,200)
      for (const headers of [{authorization:'Bearer wrong'},{host:'localhost:54321'},{host:'127.0.0.1:54322'},{host:undefined},{origin:''},{forwarded:''},{'x-forwarded-for':''},{'tailscale-user-login':''}]) {
        const response=await get(route.value,'',{...fromLoopback,headers:{...fromLoopback.headers,...headers}})
        assert.equal(response.statusCode,403,JSON.stringify(headers));assert.equal(response.data.code,'control-denied')
      }
      assert.equal((await get(route.value,'',{...fromLoopback,socket:{...fromLoopback.socket,remoteAddress:'192.0.2.10'}})).statusCode,403)
      assert.equal((await post(route.value,'{',fromLoopback,true)).statusCode,400)
      assert.equal((await post(route.value,{action:'configure',confirm:true,settings:{wakeIntervalHours:'not a duration'}},fromLoopback)).statusCode,400)
      assert.equal((await post(route.value,command)).statusCode,403)
      assert.equal((await post(route.value,command,{...fromLoopback,headers:{...fromLoopback.headers,origin:'http://fixture.invalid'}})).statusCode,403)
      assert.equal((await post(route.value,{action:'wake'},fromLoopback)).statusCode,400)
      assert.equal((await post(route.value,command,fromLoopback)).statusCode,409)
      await assert.rejects(listeners['schedule/resolve-agent']('ordinary',()=>assert.fail('native fallback called')),/foreign session/)
      assert.deepEqual(roles,[])
    } finally { await dispose() }
    const reapplied=entry.apply(ctx,{...workerConfig,dreamEnabled:false})
    try {
      const previousBearer={socket:{remoteAddress:'127.0.0.1',localPort:54321},headers:{host:'127.0.0.1:54321',authorization:'Bearer fixture-private-token'}}
      assert.deepEqual((await get(route.value,'',previousBearer)).data,{ok:false,code:'control-denied'},'the consumed generation bearer is not available to a re-applied plugin')
    } finally { await reapplied() }
  })
  test('uncommissioned worker stays inert even with owner auto-wake and rotation enabled', async t => {
    const home=fixture(t), previousHome=process.env.DSH_HOME, oldToken=process.env.BBFF_DREAMING_CONTROL_TOKEN
    process.env.DSH_HOME=home;process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token'
    t.after(()=>{ for(const [key,value] of [['DSH_HOME',previousHome],['BBFF_DREAMING_CONTROL_TOKEN',oldToken]]) { if(value===undefined) delete process.env[key];else process.env[key]=value } })
    const entry=await import('../dreaming.js'), paths=dreamingPaths({home}), listeners={}, route={}
    const id='fixture-resident', taskId='fixture-task', preset='oh-my-bbff-memory-dreaming', state=JSON.stringify({residentSessionId:id,scheduleTaskId:taskId,checkpoint:{at:42,sessions:{}}})
    const settings=settingsPaths({home}).file, ownerSettings=JSON.stringify({dreamEnabled:true,dreamAutoWake:true,rotationEnabled:true,residentModelMode:'session'})
    mkdirSync(paths.dreamingRoot,{recursive:true});writeFileSync(paths.statePath,state);mkdirSync(dirname(settings),{recursive:true});writeFileSync(settings,ownerSettings)
    const ownedRoute={provider:'fixture-owner',model:'fixture-model',reasoningEffort:'high'}, agent={id,session:{id},model:{current:()=>ownedRoute}}
    const counts={resume:0,dispose:0,create:0,edit:0,run:0,lookup:0,defaults:0}
    let savedPreset='locked-old-preset', taskStatus='paused', routeAvailable=false, replyLost=false, updatedAt=1
    const task=()=>({id:taskId,status:taskStatus,target:{kind:'session',sessionId:id},scheduledAt:null,updatedAt})
    const schedule={view:async()=>task(),create(){counts.create++;throw Error('unexpected schedule creation')},async edit(request){
      assert.equal(request.id,taskId);assert.equal(request.expectedUpdatedAt,updatedAt)
      counts.edit++;taskStatus=request.patch.active?'active':'paused';updatedAt++
      if(replyLost&&request.patch.active)throw Error('private schedule acknowledgement failure')
      return task()
    },run(){counts.run++;throw Error('unexpected review delivery')}}
    const agents={get:()=>undefined,list:()=>[],create(){counts.create++;throw Error('replacement not permitted')},async resume({resumeSessionId,setup}){
      assert.equal(resumeSessionId,id);counts.resume++;await setup({},agent);return {agent,async dispose(){counts.dispose++}}
    }}
    const presets={register(){return ()=>{}},mount(){},presetForSession(){return savedPreset},select(){throw Error('forbidden native preset rewrite')}}
    const services={schedule,agents,agentPresets:presets,agentDefaultModel:{currentSelection(){counts.defaults++;throw Error('forbidden fallback')}},llm:{async resolveCallConfig(selected){counts.lookup++;assert.deepEqual(selected,ownedRoute);if(!routeAvailable)throw Error('private adapter diagnostic');return selected}},sessionPersistence:{memoryProfileRole:'dreaming'},webServer:{register(row){route.value=row;return ()=>{}}}}
    const ctx={get:key=>services[key],logger:{warn(){}},reflect:{trace:x=>x},on(key,fn){listeners[key]=fn;return()=>{delete listeners[key]}}}, local={socket:{remoteAddress:'127.0.0.1',localPort:54321},headers:{host:'127.0.0.1:54321',authorization:'Bearer fixture-private-token'}}
    const config={commissioningId,commissioningResume:true}
    let dispose=entry.apply(ctx,config)
    const restart = async next => { await dispose();process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,next) }
    try {
      await delay(20)
      assert.equal(counts.resume,0,'paused migrated task must not be adopted on boot')
      assert.equal(counts.edit,0);assert.equal(counts.create,0)
      const view=await get(route.value,'',local)
      assert.equal(view.data.commissioning.armed,false);assert.equal(view.data.schedule.status,'paused')
      assert.deepEqual((await post(route.value,{action:'wake',confirm:true},local)).data,{ok:false,code:'commissioning-required'})
      await assert.rejects(listeners['schedule/resolve-agent'](id,()=>assert.fail('must not use native fallback')),/commission/i)
      assert.equal(counts.resume,0)
      const arm={action:'arm',confirm:true,commissioningId,residentSessionId:id,taskId}
      assert.equal((await post(route.value,arm)).statusCode,403)
      const mismatched=await post(route.value,{...arm,commissioningId:'b'.repeat(64)},local)
      assert.equal(mismatched.statusCode,409);assert.equal(mismatched.data.code,'commissioning-id-mismatch');assert.equal(taskStatus,'paused')
      assert.equal((await post(route.value,{...arm,taskId:'other'},local)).statusCode,409)
      taskStatus='active';assert.equal((await post(route.value,arm,local)).data.code,'commissioning-schedule-mismatch');taskStatus='paused'
      assert.equal((await post(route.value,arm,local)).data.code,'commissioning-preset-mismatch')
      savedPreset=preset
      const noRoute=await post(route.value,arm,local)
      assert.equal(noRoute.data.code,'commissioning-route-unavailable')
      assert.equal(JSON.stringify(noRoute.data).includes('private adapter diagnostic'),false)
      routeAvailable=true;replyLost=true
      const lost=await post(route.value,arm,local)
      assert.equal(lost.statusCode,409);assert.equal(lost.data.code,'commissioning-arm-failed')
      assert.equal(taskStatus,'paused');assert.equal((await get(route.value,'',local)).data.commissioning.armed,false)
      assert.equal(JSON.parse(readFileSync(commissioningFile(paths),'utf8')).phase,'prepared')
      replyLost=false
      // Simulate a restart after the adapter committed its native edit and never acknowledged it.
      taskStatus='active';updatedAt++
      const resumesBeforeRestart=counts.resume
      await restart(config);await delay(10)
      const interrupted=await get(route.value,'',local)
      assert.equal(interrupted.data.health.code,'commissioning-recovery-required');assert.equal(interrupted.data.commissioning.armed,false)
      assert.equal(counts.resume,resumesBeforeRestart)
      await assert.rejects(listeners['schedule/resolve-agent'](id,()=>assert.fail('must not use native fallback')),/commission/i)
      const accepted=await post(route.value,arm,local)
      assert.equal(accepted.statusCode,200);assert.equal(accepted.data.commissioning.armed,true)
      assert.equal(taskStatus,'active')
      assert.deepEqual(accepted.data.commissioning.route,ownedRoute)
      assert.equal(JSON.parse(readFileSync(commissioningFile(paths),'utf8')).phase,'armed')
      assert.equal(counts.create,0);assert.equal(counts.edit,4);assert.equal(counts.run,0);assert.equal(counts.defaults,0)
      assert.equal((await post(route.value,arm,local)).statusCode,200);assert.equal(counts.edit,4)
      assert.equal(readFileSync(settings,'utf8'),ownerSettings);assert.equal(readFileSync(paths.statePath,'utf8'),state)
      // Disable the native Schedule service in this composition-only restart, without changing the stored row.
      services.schedule=undefined
      await restart(config)
      assert.equal((await get(route.value,'',local)).data.commissioning.armed,true)
      await restart({...config,commissioningId:'c'.repeat(64)})
      assert.equal((await get(route.value,'',local)).data.commissioning.armed,false)
    } finally { await dispose() }
  })
  test('one wake admission budget bounds looping steps and retries, preserves evidence, and permits a normal commit', async t => {
    const home=fixture(t), previousHome=process.env.DSH_HOME, oldToken=process.env.BBFF_DREAMING_CONTROL_TOKEN
    process.env.DSH_HOME=home;process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token'
    t.after(()=>{for(const [key,value] of [['DSH_HOME',previousHome],['BBFF_DREAMING_CONTROL_TOKEN',oldToken]])if(value===undefined)delete process.env[key];else process.env[key]=value})
    const entry=await import('../dreaming.js'), paths=dreamingPaths({home}), events={}, hooks={}, http={}, {tools,effect}=fixtureToolHost()
    const id='fixture-resident', taskId='fixture-task', checkpoint={at:42,sessions:{other:{cursor:1,byteOffset:0,complete:true}}}
    fixtureArmed(paths,id,taskId);writeFileSync(paths.statePath,JSON.stringify({residentSessionId:id,scheduleTaskId:taskId,checkpoint}))
    const sourceRoute={provider:'fixture-owner',model:'fixture-model',reasoningEffort:'high'}, cancellations=[]
    let controller=new AbortController()
    const prompt={getSectionOrder:()=>0,getContextOrder:()=>0,section:()=>()=>{},context:()=>()=>{}}
    const agentCtx={tools,get:key=>({tools,systemPrompt:prompt})[key],reflect:{trace:x=>x},on(name,fn){hooks[name]=fn;return ()=>{delete hooks[name]}},effect(){return ()=>{}}}
    const agent={id,ctx:agentCtx,session:{id},model:{current:()=>sourceRoute,select(route){assert.deepEqual(route,sourceRoute)}},cancel(cause){cancellations.push(cause);controller.abort()}}
    const task={id:taskId,status:'paused',target:{kind:'session',sessionId:id},title:'BBFF Dreaming Resident 🌙'}, schedule={view:async()=>task,create:()=>assert.fail('must not create'),edit:()=>assert.fail('must not reschedule'),run:()=>assert.fail('must not replay')}
    let live
    const agents={get:requested=>requested===id?live:undefined,list:()=>live?[live]:[],create:()=>assert.fail('must not replace'),async resume({setup}){await setup(agentCtx,agent);live=agent;return {agent,async dispose(){live=undefined}}}}
    const services={agents,schedule,agentPresets:{register(){return ()=>{}},mount(){},presetForSession(){return 'oh-my-bbff-memory-dreaming'},composedPreset(){return 'oh-my-bbff-memory-dreaming'}},sessionPersistence:{memoryProfileRole:'dreaming'},webServer:{register(row){http.value=row;return ()=>{}}}}
    const ctx={tools,agents,effect,get:key=>services[key],logger:{warn(){}},reflect:{trace:x=>x},on(name,fn){
      const before=events[name]
      events[name]=before?(...args)=>{before(...args);fn(...args)}:fn
      return ()=>{events[name]=before}
    }}
    const local={socket:{remoteAddress:'127.0.0.1',localPort:54321},headers:{host:'127.0.0.1:54321',authorization:'Bearer fixture-private-token'}}
    const storageRoot=join(home,'profiles','fixture','storages');mkdirSync(storageRoot,{recursive:true})
    writeFileSync(join(storageRoot,'workspace.json'),JSON.stringify({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[],archivedSessionIds:[]},tables:{workspaces:{}}}))
    const dreamingArchivePolicy={schemaVersion:1,defaultProfile:'fixture',workspaceRules:[],workProfiles:[{name:'fixture',storageRoot}]}
    const config={...workerConfig,dreamAutoWake:false,rotationEnabled:false,maxWakeAdmissions:3,dreamingArchivePolicy}
    let dispose=entry.apply(ctx,config)
    const lastRun=async()=>(await get(http.value,'',local)).data.lastRun
    const turnEnd=(turn,reason,endedAt=Date.now())=>{
      events['session/event'](agent.session,{type:'turn/end',...(endedAt===null?{}:{time:endedAt}),data:{turn,reason}})
      return endedAt
    }
    const message=(receipt)=>({id:receipt,source:{kind:'schedule'},content:[{type:'text',text:`[SCHEDULE REMINDER]\nschedule_id_json: ${JSON.stringify(taskId)}`}]})
    let calls=0
    const step=async(turn,step,receipt,owner=agent)=>{const messages=receipt?[message(receipt)]:[];const result=await hooks['agent/pre-step']({agent:owner,turn,step,signal:controller.signal,messages},async()=>({kind:'enter',messages}));if(owner===agent&&result.kind==='enter')calls++;return result}
    const retry=async(turn,step,owner=agent)=>{const result=await hooks['agent/request-error']({agent:owner,turn,step,signal:controller.signal},async()=>({kind:'retry'}));if(owner===agent&&result?.kind==='retry')calls++;return result}
    try {
      await events['schedule/resolve-agent'](id,()=>assert.fail('wrong agent'))
      assert.equal(typeof hooks['agent/request-error'],'function','wake must guard the native retry admission path')
      assert.equal(hooks['agent/request'],undefined,'do not add a deprecated hook')
      assert.equal(await lastRun(),null,'legacy state has no recorded review; never infer from scheduler data')
      const startedAfter=Date.now()
      assert.equal((await step(1,1,'receipt-loop')).kind,'enter')
      assert.equal(await lastRun(),null,'an in-flight review is not a result')
      const runId=JSON.parse(readFileSync(paths.statePath,'utf8')).activeRun.runId
      const staged=await executePrivate(tools,agent,'dream_stage',{file:'fixture-draft.md',content:'# Candidate',reason:'fixture',evidence:'fixture'})
      assert.equal(staged.staged.changed,1)
      for(let i=2;i<=3;i++)assert.equal((await step(1,i)).kind,'enter')
      assert.equal((await step(1,4)).kind,'reject');assert.equal(calls,3)
      const blocked=JSON.parse(readFileSync(paths.statePath,'utf8'))
      assert.deepEqual(blocked.checkpoint,checkpoint);assert.equal(blocked.scheduleLastMessageId,'receipt-loop');assert.equal(blocked.lastCommitAt,null)
      assert.equal(blocked.activeRun.runId,runId);assert.equal(existsSync(join(paths.memoryRoot,'fixture-draft.md')),false)
      assert.equal(await executePrivate(tools,agent,'dream_status',{}).then(s=>s.staging.changed),1)
      const health=(await get(http.value,'',local)).data.health
      assert.deepEqual(health,{code:'wake-budget-exceeded',at:blocked.wakeBudget.exhaustedAt})
      const loopEnd=turnEnd(1,{kind:'blocked'}), loop=await lastRun()
      assert.deepEqual(loop,{startedAt:blocked.activeRun.startedAt,endedAt:loopEnd,outcome:'failed',reasonCode:'wake-budget-exceeded',reason:'The review reached its model request limit.',wakeBudget:{used:3,limit:3}})
      assert.ok(loop.startedAt>=startedAfter && loop.startedAt<=loop.endedAt)
      assert.equal((await step(2,1,'receipt-loop')).kind,'reject','duplicate native occurrence must not get a fresh budget')
      assert.equal((await step(3,1,'receipt-retry')).kind,'enter')
      assert.deepEqual(await lastRun(),loop,'a second run does not erase the previous terminal result')
      for(let i=0;i<2;i++)assert.equal((await retry(3,1)).kind,'retry')
      const foreign={id:'ordinary',cancel:()=>assert.fail('must not cancel another process-local agent')}
      assert.equal((await retry(3,1,foreign)).kind,'retry');assert.equal(cancellations.length,0)
      // A different turn of the same Resident is not part of this native wake.
      assert.deepEqual(await hooks['agent/request-error']({agent,turn:99,step:1,signal:controller.signal},async()=>({kind:'retry'})),{kind:'retry'})
      assert.equal(cancellations.length,0)
      assert.equal(await retry(3,1),undefined);assert.equal(calls,6)
      assert.deepEqual(cancellations,[{kind:'hook',reason:'wake-budget-exceeded'}])
      assert.equal((await get(http.value,'',local)).data.health.code,'wake-budget-exceeded')
      controller=new AbortController()
      assert.equal((await step(4,1,'receipt-normal')).kind,'enter')
      await executePrivate(tools,agent,'dream_delta',{});assert.equal((await step(4,2)).kind,'enter')
      await executePrivate(tools,agent,'dream_commit',{note:'No-change fixture'})
      const normal=JSON.parse(readFileSync(paths.statePath,'utf8'))
      assert.ok(normal.lastCommitAt);assert.equal(normal.activeRun,null);assert.equal(calls,8)
      assert.equal((await get(http.value,'',local)).data.health.code,null)
      assert.equal((await step(4,3)).kind,'enter')
      assert.equal((await step(4,4)).kind,'reject','a model cannot spin after commit in the same wake turn')
      assert.equal(JSON.parse(readFileSync(paths.statePath,'utf8')).lastCommitAt,normal.lastCommitAt)
      // A commit does not prove the turn finished normally, especially after budget exhaustion.
      turnEnd(4,{kind:'blocked'})
      assert.equal((await lastRun()).reasonCode,'wake-budget-exceeded')
      assert.equal((await step(5,1,'receipt-ok')).kind,'enter')
      await executePrivate(tools,agent,'dream_delta',{})
      await executePrivate(tools,agent,'dream_commit',{note:'Second no-change review'})
      assert.equal((await step(5,2)).kind,'enter')
      const end=turnEnd(5,{kind:'completed'}), good=await lastRun()
      assert.deepEqual(good,{startedAt:JSON.parse(readFileSync(paths.statePath,'utf8')).lastWakeAt,endedAt:end,outcome:'ok',wakeBudget:{used:2,limit:3}})
      assert.deepEqual(JSON.parse(readFileSync(paths.statePath,'utf8')).lastRun,good)
      await dispose();process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,config)
      assert.deepEqual(await lastRun(),good,'a restarted worker reads facts from disk')
      await events['schedule/resolve-agent'](id,()=>assert.fail('wrong agent'))
      assert.equal((await step(6,1,'receipt-error')).kind,'enter')
      turnEnd(99,{kind:'completed'})
      assert.deepEqual(await lastRun(),good,'an unrelated turn cannot close a review')
      turnEnd(6,{kind:'error',error:{code:'fixture-provider-error',message:'PRIVATE_FIXTURE_ERROR'}})
      const failed=await lastRun()
      assert.equal(failed.outcome,'failed');assert.equal(failed.reasonCode,'turn-error')
      assert.equal(JSON.stringify(failed).includes('PRIVATE_FIXTURE_ERROR'),false)
      assert.deepEqual(failed.wakeBudget,{used:1,limit:3})
      assert.equal((await step(7,1,'receipt-without-commit')).kind,'enter')
      turnEnd(7,{kind:'completed'})
      const uncommitted=await lastRun()
      assert.equal(uncommitted.reasonCode,'uncommitted')
      assert.equal((await step(8,1,'receipt-interrupted')).kind,'enter')
      assert.deepEqual(await lastRun(),uncommitted)
      await dispose();process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,config)
      const interrupted=await lastRun()
      assert.deepEqual(interrupted.wakeBudget,{used:1,limit:3})
      assert.equal(interrupted.reasonCode,'interrupted');assert.equal(interrupted.outcome,'failed')
      await events['schedule/resolve-agent'](id,()=>assert.fail('wrong agent'))
      assert.equal((await step(9,1,'receipt-clock')).kind,'enter')
      await executePrivate(tools,agent,'dream_commit',{note:'Clock moved back'})
      const started=JSON.parse(readFileSync(paths.statePath,'utf8')).lastWakeAt
      turnEnd(9,{kind:'completed'},started-1)
      assert.deepEqual(await lastRun(),{startedAt:started,endedAt:started,outcome:'ok',wakeBudget:{used:1,limit:3}})
      assert.equal((await step(10,1,'receipt-no-event-time')).kind,'enter')
      await executePrivate(tools,agent,'dream_commit',{note:'Native event has no time'})
      turnEnd(10,{kind:'completed'},null)
      assert.equal((await lastRun()).outcome,'ok')
      await dispose()
      const predecessor=JSON.parse(readFileSync(paths.statePath,'utf8')), startedAt=Date.now()-1000, interruptedId='fixture-interrupted'
      const marker={...predecessor,activeRun:{runId:interruptedId,startedAt},wakeBudget:{runId:interruptedId,messageId:'fixture-hard-stop',startedAt,used:2,limit:3}}
      writeFileSync(paths.statePath,JSON.stringify(marker))
      const foreignLock={version:1,pid:process.pid,host:hostname(),token:'not-this-holder',heartbeatAt:Date.now()}
      writeFileSync(paths.lockPath,JSON.stringify(foreignLock))
      process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,config)
      await delay(10)
      assert.deepEqual(await lastRun(),predecessor.lastRun,'a fresh foreign lease prevents recovery writes')
      assert.deepEqual(JSON.parse(readFileSync(paths.lockPath,'utf8')),foreignLock)
      await dispose()
      // Simulate the previous worker's lock no longer being present, with its unfinished marker on disk.
      rmSync(paths.lockPath);process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,config)
      await delay(10)
      const recovered=await lastRun()
      assert.equal(recovered.reasonCode,'interrupted');assert.equal(recovered.startedAt,startedAt)
      assert.deepEqual(recovered.wakeBudget,{used:2,limit:3});assert.ok(recovered.endedAt>=startedAt)
      assert.deepEqual(JSON.parse(readFileSync(paths.statePath,'utf8')).activeRun,marker.activeRun,'evidence remains available')

      await events['schedule/resolve-agent'](id,()=>assert.fail('wrong agent'))
      assert.equal((await step(11,1,'receipt-dispose-on-release')).kind,'enter')
      await executePrivate(tools,agent,'dream_stage',{file:'committed-before-release.md',content:'# Committed',reason:'fixture',evidence:'fixture'})
      const readState=()=>JSON.parse(readFileSync(paths.statePath,'utf8'))
      const expectedCheckpoint=JSON.parse(readFileSync(paths.deltaPath,'utf8')).nextCheckpoint
      assert(readState().activeRun)
      const original=fs.promises.unlink, lock=join(paths.dreamingRoot,'mutation.lock'), file=join(paths.memoryRoot,'committed-before-release.md')
      let released=false, stateAtRelease
      fs.promises.unlink=async path=>{
        if(path===lock){
          assert.equal(readFileSync(file,'utf8'),'# Committed','publication precedes disposal')
          stateAtRelease=readState()
          released=true;await dispose()
        }
        return original(path)
      };syncBuiltinESMExports()
      try { assert.equal((await executePrivate(tools,agent,'dream_commit',{note:'Interrupt during lock release'})).changed,true) }
      finally { fs.promises.unlink=original;syncBuiltinESMExports() }
      assert.equal(released,true);assert(stateAtRelease.lastCommitAt);assert.equal(stateAtRelease.activeRun,null)
      assert.deepEqual(stateAtRelease.checkpoint,expectedCheckpoint)
      const committed=readState();assert.equal(committed.activeRun,null);assert.equal(committed.lastRun.outcome,'ok');assert.equal(committed.execution.phase,'committed')
    } finally { await dispose() }
  })
  test('automatic post-rotation delivery skips native pause while Wake now is an explicit override', async () => {
    const {createResidentSchedule}=await import('../lib/dreaming/schedule.js')
    const id='native-resident', rec={id,status:'paused'}, calls=[]
    const native={view:async()=>rec,create(){assert.fail('Do not create a replacement schedule')},edit(){assert.fail('Do not edit owner activation')},run:async request=>{calls.push(request.id);return rec}}
    const kernel={readState:()=>({state:{scheduleTaskId:id}})}
    const schedule=createResidentSchedule({getSchedule:()=>native,kernel})
    assert.equal((await schedule.run({automaticFor:id})).code,'schedule_not_active')
    assert.deepEqual(calls,[])
    assert.equal((await schedule.run()).id,id)
    assert.deepEqual(calls,[id])
    rec.status='active';assert.equal((await schedule.run({automaticFor:id})).id,id)
    assert.deepEqual(calls,[id,id])
  })
  test('versioned private worker management validates owner commands and reports actual application', async t => {
    const home=fixture(t), oldHome=process.env.DSH_HOME, oldToken=process.env.BBFF_DREAMING_CONTROL_TOKEN
    process.env.DSH_HOME=home;process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token'
    t.after(()=>{for(const [key,value] of [['DSH_HOME',oldHome],['BBFF_DREAMING_CONTROL_TOKEN',oldToken]])if(value===undefined)delete process.env[key];else process.env[key]=value})
    const entry=await import('../dreaming.js'), paths=dreamingPaths({home}), events={}, http={}, {tools,effect}=fixtureToolHost()
    const id='fixture-resident', taskId='fixture-task', route0={provider:'fixture-owner',model:'initial',reasoningEffort:'high'}, route1={provider:'fixture-owner',model:'replacement',reasoningEffort:'high'}
    fixtureArmed(paths,id,taskId);writeFileSync(paths.statePath,JSON.stringify({residentSessionId:id,scheduleTaskId:taskId,scheduleIntervalHours:6,execution:{actualRoute:route0}}))
    mkdirSync(join(paths.candidateRoot,'session-fixture'),{recursive:true})
    writeFileSync(join(paths.candidateRoot,'session-fixture','review.md'),'Untrusted fixture candidate text.')
    let selected=route0, refuseScheduleEdit=true, status='idle', nativeStatus='paused', updates=0, revision='r1', target=id, replacements=0, failCreate=false, unlistedChecks=0
    const task=()=>({id:taskId,kind:'rrule',rrule:`DTSTART:20261201T020000Z\nRRULE:FREQ=MINUTELY;INTERVAL=${revision==='r1'?360:240}`,status:nativeStatus,updatedAt:revision,target:{kind:'session',sessionId:target},title:'BBFF Dreaming Resident 🌙'})
    const prompt={getSectionOrder:()=>0,getContextOrder:()=>0,section:()=>()=>{},context:()=>()=>{}}
    const agentCtx={tools,get:key=>({tools,systemPrompt:prompt})[key],reflect:{trace:x=>x},on(){return ()=>{}},effect(){return ()=>{}}}
    function makeAgent(id) { return {id,ctx:agentCtx,session:{id},get status(){return status},model:{current:()=>selected,select(route){selected=route}}} }
    let agent=makeAgent(id)
    const services={agents:{get:requested=>requested===agent.id?agent:undefined,list:()=>[agent],async create({sessionId,agentOptions,setup}){
      assert.equal(revision,'r2');assert.deepEqual(agentOptions,route1)
      if(failCreate)throw new Error('fixture replacement cannot be created')
      replacements++;agent=makeAgent(sessionId);await setup(agentCtx,agent);return {agent,async dispose(){}}
    },resume(){assert.fail('Resident already live')}},agentPresets:{register(){return ()=>{}},mount(){},presetForSession(){return 'oh-my-bbff-memory-dreaming'},composedPreset(){return 'oh-my-bbff-memory-dreaming'}},
      schedule:{view:async()=>task(),create(){assert.fail('must not replace the existing native task')},run(){assert.fail('configuration must not trigger a wake')},async edit(r){
        assert.equal(r.id,taskId);assert.equal(r.expectedUpdatedAt,revision);updates++
        if(Object.hasOwn(r.patch,'active')) nativeStatus=r.patch.active?'active':'paused'
        if(revision==='r2') { assert.deepEqual(r.patch,{target:{kind:'session',sessionId:agent.id}});target=agent.id;revision='r3';return task() }
        assert.deepEqual(Object.keys(r.patch),['timing']);assert.match(r.patch.timing.rrule,/INTERVAL=240$/)
        if(refuseScheduleEdit) return {code:'schedule_conflict'}
        revision='r2';return task()
      }},
      sessionPersistence:{memoryProfileRole:'dreaming'},webServer:{register(row){http.value=row;return ()=>{}}},llm:{listProviders:()=>[{id:'fixture-owner',name:'Fixture',secret:'never-project'}],listModels:async()=>[{id:'initial',name:'Initial'},{id:'replacement',name:'Replacement'}],
        async resolveModelInfo(provider,model){assert.equal(provider,'fixture-owner');return {provider,id:model,reasoning:{efforts:[{id:'high',name:'High'}],defaultEffort:'high'}}},
        async resolveCallConfig(choice){if(choice.model==='unregistered')unlistedChecks++;return choice}}}
    const ctx={tools,agents:services.agents,effect,get:key=>services[key],logger:{warn(){}},reflect:{trace:x=>x},on(name,fn){events[name]=fn;return ()=>{delete events[name]}}}
    const local={socket:{remoteAddress:'127.0.0.1',localPort:54321},headers:{host:'127.0.0.1:54321',authorization:'Bearer fixture-private-token'}}
    const config={...workerConfig,dreamAutoWake:false,rotationEnabled:false};let dispose=entry.apply(ctx,config)
    const command=(command,args={},auth=local)=>post(http.value,{action:'manage',version:1,command,...args},auth)
    const view=async()=>{const r=await command('view');assert.equal(r.statusCode,200);return r.data.result}
    try {
      await events['schedule/resolve-agent'](id,()=>assert.fail('wrong agent'))
      const publicStatus=await get(http.value,'',local)
      assert.equal(publicStatus.data.manageVersion,1)
      assert.equal(Object.hasOwn(publicStatus.data,'settings'),false)
      assert.equal((await command('view',{},{})).statusCode,403)
      assert.equal((await command('view',{}, {...local,headers:{...local.headers,origin:'http://fixture.invalid'}})).statusCode,403)
      assert.deepEqual((await command('view',{version:2})).data,{ok:false,code:'unsupported-manage-version'})
      assert.deepEqual((await command('view',{unexpected:true})).data,{ok:false,code:'invalid-manage-command'})
      assert.deepEqual((await command('models')).data.result,{providers:[{id:'fixture-owner',name:'Fixture'}]})
      assert.equal((await command('models',{provider:'fixture-owner',model:'replacement'})).data.result.defaultEffort,'high')
      let state=await view()
      assert.deepEqual(state.settings.modelRoute,null);assert.deepEqual(state.effective.modelRoute,route0);assert.deepEqual(state.pending,[])
      assert.deepEqual((await command('configure',{expectedRevision:state.revision,settings:{modelRoute:route1}})).data,{ok:false,code:'confirmation-required'})
      assert.equal((await command('configure',{expectedRevision:'stale',confirm:true,settings:{modelRoute:route1}})).statusCode,409)
      const unavailable=await command('configure',{expectedRevision:state.revision,confirm:true,settings:{modelRoute:{...route1,model:'unregistered'}}})
      assert.deepEqual(unavailable.data,{ok:false,code:'model-route-unavailable'});assert.deepEqual(selected,route0);assert.equal(unlistedChecks,0)
      status='running'
      assert.deepEqual((await command('rotate',{expectedRevision:state.revision,confirm:true})).data,{ok:false,code:'worker-busy'})
      const pending=await command('configure',{expectedRevision:state.revision,confirm:true,settings:{modelRoute:route1,wakeIntervalHours:4,rotationContextRatio:.5}})
      assert.equal(pending.statusCode,202);assert.deepEqual(pending.data.result.pending,['model','cadence']);assert.deepEqual(selected,route0);assert.equal(updates,0)
      assert.deepEqual(pending.data.result.settings.modelRoute,route1)
      status='idle';events['agent/status']({agent,status})
      for(let i=0;updates===0 && i<10;i++)await delay(2)
      assert.equal(updates,1,'the native idle notification tries the saved changes once')
      const partial=await view()
      assert.deepEqual(partial.pending,['cadence']);assert.deepEqual(selected,route1)
      assert.deepEqual(partial.effective.lastRequestRoute,route0)
      await dispose();process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,config)
      await events['schedule/resolve-agent'](id,()=>assert.fail('wrong agent'))
      state=await view();assert.deepEqual(state.pending,['cadence'],'saved but not applied survives a worker restart')
      refuseScheduleEdit=false
      const applied=await command('retry-apply',{expectedRevision:state.revision,confirm:true})
      assert.equal(applied.statusCode,200);assert.deepEqual(applied.data.result.pending,[]);assert.equal(applied.data.result.effective.wakeIntervalHours,4)
      const candidate=(await command('candidates')).data.result.items[0];assert.equal(candidate.status,'proposed');assert.equal(Object.hasOwn(candidate,'path'),false)
      const detail=(await command('candidate',{id:candidate.id})).data.result;assert.equal(detail.content,'Untrusted fixture candidate text.');assert.equal(detail.trusted,false)
      const request={id:candidate.id,expectedRevision:detail.item.revision,confirm:true,status:'rejected',reason:'Fixture review'}
      assert.equal((await command('candidate-decision',{...request,expectedRevision:'wrong'})).statusCode,409)
      const decision=await command('candidate-decision',request);assert.equal(decision.statusCode,200);assert.equal(decision.data.result.item.status,'rejected')
      const ledger=join(paths.candidateRoot,'decisions.json'), stored=JSON.parse(readFileSync(ledger,'utf8'))[candidate.id]
      assert.equal(stored.actor,'owner');assert.equal(stored.runId,null)
      await assert.rejects(async()=>recordCandidateDecision({paths,ids:[candidate.id],status:'reviewed',runId:'fixture-review',actor:'resident',reason:'Do not overwrite the owner',now:Date.now()}), {code:'memory-candidate-owner-decision'})
      assert.deepEqual(JSON.parse(readFileSync(ledger,'utf8'))[candidate.id],stored)
      assert.equal((await command('candidates')).data.result.pending,0)
      assert.equal((await command('candidate-decision',request)).statusCode,409)
      assert.equal((await post(http.value,{action:'configure',confirm:true,settings:{wakeIntervalHours:3}},local)).statusCode,400,'legacy route cannot set cadence or models')
      assert.equal(replacements,0)
      failCreate=true
      const failedRotation=await command('rotate',{expectedRevision:applied.data.result.revision,confirm:true})
      assert.equal(failedRotation.statusCode,503)
      state=await view()
      assert.equal(JSON.parse(readFileSync(paths.statePath,'utf8')).residentSessionId,id,'a failed create restores the retained Resident immediately')
      assert.equal(task().target.sessionId,id);assert.deepEqual(state.effective.modelRoute,route1)
      await dispose()
      const stable=JSON.parse(readFileSync(paths.statePath,'utf8'))
      writeFileSync(paths.statePath,JSON.stringify({...stable,residentSessionId:null,previousResidentSessionIds:[id],rotation:{phase:'requested',from:id,to:null,carriedRoute:route1,at:Date.now()}}))
      process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,config)
      for(let i=0;JSON.parse(readFileSync(paths.statePath,'utf8')).residentSessionId===null && i<10;i++)await delay(4)
      assert.equal(JSON.parse(readFileSync(paths.statePath,'utf8')).residentSessionId,id,'a cold successor repairs the mid-rotation crash marker')
      failCreate=false
      const rotate=await command('rotate',{expectedRevision:(await view()).revision,confirm:true})
      assert.equal(rotate.statusCode,200,JSON.stringify(rotate.data))
      assert.equal(rotate.data.result.from,id);assert.equal(rotate.data.result.to,target);assert.notEqual(target,id)
      assert.equal(replacements,1);assert.equal(task().status,'paused');assert.equal(task().id,taskId)
      assert.deepEqual(rotate.data.result.view.effective.modelRoute,route1)
      assert.deepEqual(JSON.parse(readFileSync(paths.statePath,'utf8')).previousResidentSessionIds,[id])
      await dispose();process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token';dispose=entry.apply(ctx,{...config,commissioningId:'c'.repeat(64)})
      state=await view();assert.deepEqual(state.pending,['commissioning'])
      assert.equal((await command('models')).statusCode,200)
      const previousUpdates=updates
      const saveOnly=await command('configure',{settings:{modelRoute:route0,wakeIntervalHours:5},expectedRevision:state.revision,confirm:true})
      assert.equal(saveOnly.statusCode,202);assert.deepEqual(saveOnly.data.result.pending,['commissioning','model','cadence'])
      assert.deepEqual((await view()).settings.modelRoute,route0);assert.deepEqual(selected,route1);assert.equal(updates,previousUpdates)
      assert.equal((await command('retry-apply',{expectedRevision:saveOnly.data.result.revision,confirm:true})).data.code,'commissioning-required')
    } finally { await dispose() }
  })
  test('rotation publish write failure disposes the uncommitted agent before restoring the retained Resident', async t => {
    const { createDreamingKernel }=await import('../lib/dreaming/kernel.js'), { createDreamingResident, RESIDENT_PRESET }=await import('../lib/dreaming/resident.js')
    const paths=dreamingPaths({home:fixture(t)}), route={provider:'fixture-owner',model:'saved-model',reasoningEffort:'high'}, original='fixture-retained', taskId='fixture-native-task'
    const getSettings=()=>({dreamEnabled:true,dreamAutoWake:false,rotationEnabled:false,residentModelMode:'fixed',residentProvider:route.provider,residentModel:route.model,residentReasoningEffort:route.reasoningEffort})
    const kernel=createDreamingKernel({paths,getSettings}), successfulWrite=kernel.write
    kernel.write({...kernel.readState().state,residentSessionId:original,scheduleTaskId:taskId})
    let refusal=false, disposedCreated=0, selections=0, armed=true, resumed=[]
    kernel.write=state=>{
      if(refusal && state.rotation?.phase==='created') {refusal=false;throw Object.assign(new Error('injected publication failure'),{code:'EPERM'})}
      return successfulWrite(state)
    }
    const agents=new Map(), scopes=new Map(), {tools,effect}=fixtureToolHost()
    function agent(id){
      const systemPrompt={getSectionOrder:()=>0,getContextOrder:()=>0,section:()=>()=>{},context:()=>()=>{}}
      const a={id,session:{id},status:'idle',model:{current:()=>route,select(value){assert.deepEqual(value,route);selections++}},ctx:{tools,get:key=>({tools,systemPrompt})[key],on:()=>()=>{},effect:()=>()=>{},reflect:{trace:x=>x}}}
      agents.set(id,a);return a
    }
    agent(original)
    const native={id:taskId,status:'paused',title:'BBFF Dreaming Resident 🌙',target:{kind:'session',sessionId:original}}
    const services={schedule:{view:async()=>native,create(){assert.fail('restore never creates a schedule')},edit(){assert.fail('restore never edits the schedule')},run(){assert.fail('restore never wakes the Resident')}},agentPresets:{register(){return()=>{}},mount(){},presetForSession(){return RESIDENT_PRESET},composedPreset(){return RESIDENT_PRESET}},agents:{get:id=>agents.get(id),list:()=>[...agents.values()],async create({sessionId,setup}){const a=agent(sessionId);await setup(a.ctx,a);return {agent:a,async dispose(){disposedCreated++;agents.delete(sessionId)}}},async resume({resumeSessionId,setup}){resumed.push(resumeSessionId);const a=agent(resumeSessionId);await setup(a.ctx,a);return {agent:a,async dispose(){agents.delete(resumeSessionId)}}}}}
    const ctx={tools,agents:services.agents,effect,get:key=>services[key],logger:{warn(){}},reflect:{trace:x=>x},on(key,fn){scopes.set(key,fn);return()=>scopes.delete(key)}}
    const runtime=()=>createDreamingResident({ctx,kernel,getSettings,worker:true,isArmed:()=>armed})
    let resident=runtime()
    try {
      await resident.start();refusal=true
      await assert.rejects(resident.rotate({trigger:'manual'}),{code:'EPERM'})
      assert.equal(disposedCreated,1,'release the newly created handle before recovering')
      assert.deepEqual([...agents.keys()],[original]);assert.deepEqual(resumed,[])
      const restored=kernel.readState().state
      assert.equal(restored.residentSessionId,original);assert.equal(restored.rotation.phase,'restored');assert.equal(native.target.sessionId,original)
      await resident.dispose();armed=false
      kernel.write({...restored,residentSessionId:null,previousResidentSessionIds:[original],rotation:{phase:'requested',from:original,to:null,at:Date.now(),carriedRoute:route}})
      const selectionsBefore=selections
      resident=runtime();await resident.start()
      assert.equal(kernel.readState().state.residentSessionId,original,'unarmed worker repairs identity from the verified existing task')
      assert.equal(kernel.readState().state.rotation.phase,'restored');assert.equal(selections,selectionsBefore);assert.deepEqual(resumed,[])
      await assert.rejects(scopes.get('schedule/resolve-agent')(original,()=>assert.fail('native fallback')),/commissioning-required/)
    } finally { await resident.dispose() }
  })
  test('cold Resident writer conflict is a sanitized wake refusal and health outcome without replacement', async t => {
    const home=fixture(t), previousHome=process.env.DSH_HOME, oldToken=process.env.BBFF_DREAMING_CONTROL_TOKEN
    process.env.DSH_HOME=home;process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token'
    t.after(()=>{ for(const [key,value] of [['DSH_HOME',previousHome],['BBFF_DREAMING_CONTROL_TOKEN',oldToken]]) { if(value===undefined) delete process.env[key];else process.env[key]=value } })
    const native=createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
    const { SessionAlreadyOwnedError }=await import(pathToFileURL(native.resolve('@deepseek-ai/dsh-session-persistence')).href)
    const entry=await import('../dreaming.js'), paths=dreamingPaths({home}), listeners={}, route={}, resumed=[]
    const id='fixture-resident', task={id:'fixture-task',status:'paused',scheduledAt:null}, stored=JSON.stringify({residentSessionId:id,scheduleTaskId:task.id})
    mkdirSync(paths.dreamingRoot,{recursive:true});writeFileSync(paths.statePath,stored)
    let spawned=0, mode='held'
    const schedule={view:async()=>task,create:async()=>assert.fail('must not create another schedule'),edit:async()=>assert.fail('must not edit the schedule'),async run(){
      if(mode==='acknowledge') return task
      await listeners['schedule/resolve-agent'](id,()=>assert.fail('must not use native fallback'))
    }}
    const agents={get:()=>undefined,list:()=>[],create(){spawned++;throw new Error('must not create replacement')},async resume({resumeSessionId}){
      resumed.push(resumeSessionId)
      if(mode==='held') throw new SessionAlreadyOwnedError('private native diagnostic, ' + home)
      throw new Error('private unrelated failure')
    }}
    const services={schedule,agents,sessionPersistence:{memoryProfileRole:'dreaming'},webServer:{register(row){route.value=row;return()=>{}}},agentPresets:{register(){return()=>{}},mount(){},presetForSession(){}}}
    const ctx={get:key=>services[key],logger:{warn(){}},reflect:{trace:x=>x},on(key,fn){listeners[key]=fn;return()=>{delete listeners[key]}}}
    fixtureArmed(paths,id,task.id)
    const dispose=entry.apply(ctx,{...workerConfig,dreamAutoWake:false})
    try {
      const request={action:'wake',confirm:true}, local={socket:{remoteAddress:'127.0.0.1',localPort:54321},headers:{host:'127.0.0.1:54321',authorization:'Bearer fixture-private-token'}}
      const since=Date.now(), blocked=await post(route.value,request,local)
      assert.equal(blocked.statusCode,409)
      assert.deepEqual(blocked.data,{ok:false,code:'writer-held'})
      const status=await get(route.value,'',local)
      assert.equal(status.data.residentSessionId,id);assert.equal(status.data.health.code,'writer-held')
      assert.ok(Number.isSafeInteger(status.data.health.at) && status.data.health.at >= since && status.data.health.at <= Date.now())
      assert.equal(JSON.stringify(status.data).includes(home),false)
      assert.equal(JSON.stringify(status.data).includes('private native diagnostic'),false)
      mode='unrelated'
      const failed=await post(route.value,request,local)
      assert.equal(failed.statusCode,503);assert.deepEqual(failed.data,{ok:false,code:'worker-operation-failed'})
      mode='acknowledge'
      const admitted=await post(route.value,request,local)
      assert.equal(admitted.statusCode,202);assert.deepEqual(admitted.data,{ok:true,code:'native-schedule-run'})
      assert.ok(resumed.length >= 2 && resumed.every(value=>value===id));assert.equal(spawned,0)
      assert.equal(readFileSync(paths.statePath,'utf8'),stored)
    } finally { await dispose() }
  })
  test('native JSONL façades allow shared corpus reads but reject foreign write open before the real backend', async t => {
    if (process.env.BBFF_SPLIT_RED) return
    const home=fixture(t), old=process.env.DSH_HOME;process.env.DSH_HOME=home
    const host=createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
    const { Context } = await import(pathToFileURL(host.resolve('@deepseek-ai/cordis')).href)
    const nativePersistence=await import('../lib/profile-persistence.js')
    const paths=dreamingPaths({home}), root=join(home,'sessions'), interactive=new Context(), worker=new Context();mkdirSync(paths.dreamingRoot,{recursive:true})
    const resident='native-resident', ordinary='native-ordinary';writeFileSync(paths.statePath, JSON.stringify({residentSessionId:resident}))
    try {
      const interactiveFiber=interactive.plugin(nativePersistence,{role:'interactive',root})
      await interactiveFiber.await()
      await worker.plugin(nativePersistence,{role:'dreaming',root}).await()
      const a=interactive.get('sessionPersistence'), b=worker.get('sessionPersistence')
      assert.ok(a&&b)
      const meta={version:4,createdAt:Date.now(),isSeeded:false,delegationDepth:0}
      const w=await a.create({...meta,id:ordinary,cwd:join(home,'workspace')})
      try {
        await w.append([{seq:0,time:Date.now(),type:'user/message',surfaceOp:'append',data:{id:'u',role:'user',source:{kind:'user'},content:[{type:'text',text:'fixture text'}]}}]);await w.flush()
        const r=await b.open(ordinary,'read')
        try { assert.equal((await r.read(0)).events[0].data.content[0].text,'fixture text') }
        finally { await r.close() }
        await assert.rejects(b.open(ordinary,'write'), { code:'bbff/session-profile-mismatch' })
        await w.flush()
      } finally { await w.close() }
      const wr=await b.create({...meta,id:resident,cwd:paths.residentWorkspace,agentPreset:'oh-my-bbff-memory-dreaming'});await wr.flush();await wr.close()
      // The dedicated session is cold and no worker writer holds it.
      await assert.rejects(a.open(resident,'write'), { code:'bbff/session-profile-mismatch' })
      const resumed=await b.open(resident,'write');await resumed.close()
      await interactiveFiber.dispose()
      assert.equal(interactive.get('sessionPersistence'),undefined)
      await assert.rejects(nativePersistence.apply(interactive,{role:'interactive',root}),/restart-only/)
    } finally { await worker.fiber.dispose();await interactive.fiber.dispose();process.env.DSH_HOME=old }
  })
  test('legacy composite applies settings, session mode and memory writes through dead PID locks', async t => {
    const home=fixture(t), old=process.env.DSH_HOME, paths=dreamingPaths({home})
    process.env.DSH_HOME=home
    t.after(()=>{ if(old===undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME=old })
    const exited=spawn(process.execPath,['-e',''],{windowsHide:true,stdio:'ignore',env:{...process.env,DSH_HOME:home}})
    const pid=exited.pid
    await new Promise((resolve,reject)=>{exited.once('error',reject);exited.once('exit',code=>code===0?resolve():reject(Error('fixture exit '+code)))})
    const settings=settingsPaths({home}),toggles=togglesPaths({home}),mutation=join(paths.dreamingRoot,'mutation.lock')
    mkdirSync(settings.root,{recursive:true});mkdirSync(paths.dreamingRoot,{recursive:true})
    for(const path of [settings.file+'.lock',toggles.file+'.lock',mutation]) writeFileSync(path,pid+'\n')
    const route={}, defs=new Map(), root={id:'root',session:{header:{id:'root',cwd:home,isSeeded:false}}}, registration={events:[],tools:[],inject:[],resident:0}
    const base=stub({root:home,route,registrations:registration,persistence:{}})
    const ctx={...base,get(key){if(key==='tools')return {register(d){defs.set(d.name,d);return()=>{}}};if(key==='agents')return {get:id=>id===root.id?root:undefined,list:()=>[]};return base.get(key)}}
    const dispose=legacy.apply(ctx,{dreamEnabled:false})
    try {
      assert(legacy.FAMILY_DESCRIPTOR.tools.includes('dream_commit'))
      assert.equal((await post(route.value,{action:'memory-settings',sessionId:'root',settings:{routeTopK:5}})).statusCode,200)
      assert.equal((await post(route.value,{action:'memory-mode',sessionId:'root',mode:'routed'})).statusCode,200)
      const tool=defs.get('memory_write'),args={scope:'global',file:'hello.md',content:'fixture'},exec={agent:root}
      const preview=await tool.execute(args,exec)
      assert.equal((await tool.execute({...args,apply:true,previewToken:preview.previewToken},exec)).applied,true)
      assert.equal(readFileSync(join(paths.memoryRoot,'hello.md'),'utf8'),'fixture')
      assert.equal(settingsSnapshot(settings).settings.routeTopK,5)
      assert.equal(loadToggles(toggles).sessions.root.mode,'routed')
      for(const path of [settings.file+'.lock',toggles.file+'.lock',mutation]) assert.equal(existsSync(path),false)
    } finally { await dispose() }
  })
  test('malformed lock records block the shared domains without modifying them', {timeout:10000}, async t => {
    const home=fixture(t),paths=dreamingPaths({home}),settings=settingsPaths({home}),toggles=togglesPaths({home}),mutation=join(paths.dreamingRoot,'mutation.lock')
    mkdirSync(settings.root,{recursive:true});mkdirSync(paths.dreamingRoot,{recursive:true})
    const bad='{"pid":123,"token":"legacy"}'
    for(const path of [settings.file+'.lock',toggles.file+'.lock',mutation]) writeFileSync(path,bad)
    const {updateSharedSettings,updateSharedToggles}=await import('../lib/shared-settings.js')
    stageChange({paths,runId:'blocked',file:'blocked.md',content:'never',now:1,reason:'test',evidence:'fixture'})
    await Promise.all([
      assert.rejects(updateSharedSettings(settings.file,{routeTopK:5}),/timed out acquiring lock/i),
      assert.rejects(updateSharedToggles(toggles.file,()=>assert.fail('lock never acquired')),/timed out acquiring lock/i),
      assert.rejects(commitStage({paths,runId:'blocked',now:2}),/timed out acquiring lock/i),
    ])
    for(const path of [settings.file+'.lock',toggles.file+'.lock',mutation]) assert.equal(readFileSync(path,'utf8'),bad)
    for(const path of [settings.file,toggles.file,paths.changelogPath,join(paths.memoryRoot,'blocked.md')]) assert.equal(existsSync(path),false)
  })
  test('two real writers preserve both changes in shared toggles, settings and history', { timeout: 15000 }, async t => {
    const home=fixture(t), own=fileURLToPath(import.meta.url), children=['a','b'].map(label => {
      const proc=spawn(process.execPath,[own,'writer',home,label],{stdio:'inherit',windowsHide:true,env:{...process.env,DSH_HOME:home}})
      return new Promise((done,reject)=>{proc.once('error',reject);proc.once('exit',(code,signal) => done({code,signal}))})
    })
    for(let i=0;!['a','b'].every(label=>existsSync(join(home,label+'.ready')));i++){if(i>300)break;await delay(10)}
    const paths=dreamingPaths({home}), {withFileLock}=await import('../lib/storage-atomic.js')
    await withFileLock(join(paths.dreamingRoot,'mutation'),async()=>{
      writeFileSync(join(home,'go'),'')
      for (let i=0; !['a','b'].every(label=>existsSync(join(home,label+'.committing')));i++) { if(i>100) throw Error('writers did not reach commit');await delay(10) }
      await delay(100)
      assert.equal(existsSync(paths.changelogPath),false,'neither writer crosses the held transaction lock')
    })
    for(const result of await Promise.all(children)) assert.deepEqual(result,{code:0,signal:null})
    const toggles=loadToggles(togglesPaths({home}));assert.deepEqual(Object.keys(toggles.sessions).sort(),['a','b'])
    const effective=settingsSnapshot(settingsPaths({home})).settings;assert.equal(effective.routeTopK,5);assert.equal(effective.wakeIntervalHours,15)
    const log=readFileSync(paths.changelogPath,'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(log.filter(row=>row.kind==='create').map(row=>row.file).sort(),['a.md','b.md'])
    assert.equal(log.filter(row=>row.kind==='transaction-commit').length,2)
    for(const label of ['a','b']) assert.equal(readFileSync(join(paths.memoryRoot,label+'.md'),'utf8'),'# '+label)
  })
}
