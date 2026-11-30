import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import * as legacy from '../index.js'
import { saveSettingsPatch, settingsPaths, settingsSnapshot } from '../lib/settings.js'
import { saveToggles, loadToggles, setSessionMode, togglesPaths } from '../lib/toggles.js'
import { commitStage, stageChange } from '../lib/dreaming/changes.js'
import { dreamingPaths } from '../lib/dreaming/state.js'

const base = resolve(process.env.BBFF_TEST_ARTIFACTS || fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p3-memory', import.meta.url)))
assert.equal(basename(base), 'p3-memory')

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
    saveToggles({ file: toggles.file, toggles: setSessionMode({ toggles: previous, rootSessionId: label, mode: 'routed' }) })
  } else {
    const { updateSharedSettings, updateSharedToggles } = await import('../lib/shared-settings.js')
    await updateSharedSettings(settings.file, patch)
    await updateSharedToggles(toggles.file, previous => setSessionMode({ toggles: previous, rootSessionId: label, mode: 'routed' }))
  }
  for (let i = 0;; i++) {
    try { commitStage({ paths, runId: label, now: 2 });break }
    catch (error) { if (i >= 300 || !/writer lock is busy/.test(error.message)) throw error;await delay(5) }
  }
  void before;void saveSettingsPatch
} else {
  function fixture(t) {
    mkdirSync(base, { recursive: true });const home = mkdtempSync(join(base,'fixture-'))
    t.after(() => { assert.equal(dirname(home), base);rmSync(home, { recursive:true, force:true }) });return home
  }
  function stub({ root, state, registrations, route }) {
    return { get(name) {
      if (name === 'tools') return { register(tool) { registrations.tools.push(tool.name);return () => {} } }
      if (name === 'webServer') return { getOrigin: () => 'http://fixture.invalid', register(value) { route.value=value;return () => {} } }
      if (name === 'profileContext') return { dir: join(root, 'profiles', 'test') }
      if (name === 'bbffFamily') return { contract: 1, registerModule(value) { registrations.descriptor=value;return () => {} }, resolveRoot: async id => ({ rootSessionId: id, cwd: root, resolved: true }) }
      if (name === 'agentPresets') return { register() { registrations.resident++ }, mount() {}, presetForSession() {} }
      if (name === 'agents') return { list: () => [], create: () => { registrations.resident++;throw Error('unexpected Agent creation') }, resume: () => { registrations.resident++;throw Error('unexpected Agent resume') } }
      if (name === 'schedule') return { view() { registrations.resident++;throw Error('unexpected schedule view') } }
    }, reflect:{trace:x=>x}, inject(names, fn) { registrations.inject.push(...names);return () => {} }, on(name, fn) { registrations.events.push(name);return () => {} }, logger: { warn() {} } }
  }
  async function post(route, body, properties = {}) {
    const req = Readable.from([JSON.stringify(body)]);req.url=route.path;req.method='POST';Object.assign(req,properties)
    const res={setHeader(){},end(body){this.data=JSON.parse(body)}};await route.handler(req,res);return res
  }
  async function get(route, query) {
    const req = Readable.from([]);req.url=route.path+query;req.method='GET'
    const res={setHeader(){},end(body){this.data=JSON.parse(body)}};await route.handler(req,res);return res
  }
  test('interactive entry cannot start a Resident for an existing persisted task; legacy remains opt-out compatible', async t => {
    const home = fixture(t), oldHome = process.env.DSH_HOME;process.env.DSH_HOME = home
    t.after(() => { if (oldHome === undefined) delete process.env.DSH_HOME;else process.env.DSH_HOME = oldHome })
    const regs={ tools:[], inject:[], events:[], resident:0 }, route={}, paths=dreamingPaths({home}), state={residentSessionId:'saved-resident',scheduleTaskId:'scheduled-away'}
    mkdirSync(paths.dreamingRoot,{recursive:true});writeFileSync(paths.statePath,JSON.stringify(state))
    const ctx=stub({root:home,state,registrations:regs,route})
    const entry = process.env.BBFF_SPLIT_RED ? legacy : await import('../interactive.js')
    const dispose=entry.apply(ctx,{dreamEnabled:true,dreamAutoWake:true})
    try {
      await delay(10)
      assert.equal(regs.tools.length,8);assert.equal(regs.resident,0)
      assert.ok(!regs.inject.includes('schedule'));assert.ok(!regs.events.includes('schedule/resolve-agent'))
      assert.ok(!entry.FAMILY_DESCRIPTOR.tools.some(name => name.startsWith('dream_')))
      assert.equal(entry.FAMILY_DESCRIPTOR.exclusiveTools,undefined)
      assert.equal((await get(route.value,'?dream=status')).data.ok,false)
      for(const action of ['dream-wake','dream-rotate','candidate-review']) assert.equal((await post(route.value,{action,sessionId:'root',confirm:true})).data.ok,false)
      assert.deepEqual(JSON.parse(readFileSync(paths.statePath)),state)
    } finally { await dispose() }
    assert.ok(legacy.FAMILY_DESCRIPTOR.tools.includes('dream_commit'))
  })
  test('worker restricts schedule resolution and private control while registering no ordinary tools', async t => {
    const home=fixture(t), oldHome=process.env.DSH_HOME, oldToken=process.env.BBFF_DREAMING_CONTROL_TOKEN
    process.env.DSH_HOME=home;process.env.BBFF_DREAMING_CONTROL_TOKEN='fixture-private-token'
    t.after(()=>{ for (const [key,value] of [['DSH_HOME',oldHome],['BBFF_DREAMING_CONTROL_TOKEN',oldToken]]) { if (value === undefined) delete process.env[key];else process.env[key]=value } })
    const entry=await import('../dreaming.js'), listeners={}, roles=[], route={}
    const ctx={get(key){ return ({ sessionPersistence:{memoryProfileRole:'dreaming'},tools:{register(t){roles.push(t.name)}},webServer:{register(row){route.value=row;return()=>{}}},agentPresets:{register(){return()=>{}},mount(){},presetForSession(){}} })[key] }, logger:{warn(){}}, reflect:{trace:x=>x}, on(key,fn){listeners[key]=fn;return()=>{delete listeners[key]}}}
    assert.throws(()=>entry.apply({...ctx,get:key=>key==='sessionController'?{}:ctx.get(key)}),/private worker profile/)
    const dispose=entry.apply(ctx,{dreamEnabled:false})
    try {
      const command={action:'wake',confirm:true}, fromLoopback={socket:{remoteAddress:'127.0.0.1'},headers:{authorization:'Bearer fixture-private-token'}}
      assert.equal((await post(route.value,command)).statusCode,403)
      assert.equal((await post(route.value,command,{...fromLoopback,headers:{...fromLoopback.headers,origin:'http://fixture.invalid'}})).statusCode,403)
      assert.equal((await post(route.value,{action:'wake'},fromLoopback)).statusCode,400)
      assert.equal((await post(route.value,command,fromLoopback)).statusCode,409)
      await assert.rejects(listeners['schedule/resolve-agent']('ordinary',()=>assert.fail('native fallback called')),/foreign session/)
      assert.deepEqual(roles,[])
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
      await interactive.plugin(nativePersistence,{role:'interactive',root}).await()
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
    } finally { await worker.fiber.dispose();await interactive.fiber.dispose();process.env.DSH_HOME=old }
  })
  test('two real writers preserve both changes in shared toggles, settings and history', { timeout: 15000 }, async t => {
    const home=fixture(t), own=fileURLToPath(import.meta.url), children=['a','b'].map(label => {
      const proc=spawn(process.execPath,[own,'writer',home,label],{stdio:'inherit',windowsHide:true,env:{...process.env,DSH_HOME:home}})
      return new Promise((done,reject)=>{proc.once('error',reject);proc.once('exit',(code,signal) => done({code,signal}))})
    })
    for(let i=0;!['a','b'].every(label=>existsSync(join(home,label+'.ready')));i++){if(i>300)break;await delay(10)}
    writeFileSync(join(home,'go'),'')
    for(const result of await Promise.all(children)) assert.deepEqual(result,{code:0,signal:null})
    const toggles=loadToggles(togglesPaths({home}));assert.deepEqual(Object.keys(toggles.sessions).sort(),['a','b'])
    const effective=settingsSnapshot(settingsPaths({home})).settings;assert.equal(effective.routeTopK,5);assert.equal(effective.wakeIntervalHours,15)
    const paths=dreamingPaths({home}), log=readFileSync(paths.changelogPath,'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(log.filter(row=>row.kind==='create').map(row=>row.file).sort(),['a.md','b.md'])
    assert.equal(log.filter(row=>row.kind==='transaction-commit').length,2)
    for(const label of ['a','b']) assert.equal(readFileSync(join(paths.memoryRoot,label+'.md'),'utf8'),'# '+label)
  })
}
