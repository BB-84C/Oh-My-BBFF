import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises'
import {join,parse,resolve,sep} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import test from 'node:test'

const workspace=fileURLToPath(new URL('../../../../',import.meta.url))
const scratch=join(workspace,'.dsh','artifacts','next-gen-hub','multi-profile','widgets')
const worker=fileURLToPath(new URL('./support/storage-process.mjs',import.meta.url))
const plugin='oh-my-bbff-widgets',sessionId='fixture-session'
const readJson=async file=>JSON.parse(await readFile(file,'utf8'))
async function fixture(t){
 assert.notEqual(resolve(workspace),parse(workspace).root)
 await mkdir(scratch,{recursive:true})
 const dir=await mkdtemp(join(scratch,'storage-run-'))
 assert.ok(dir.startsWith(scratch+sep))
 await Promise.all(['base','re'].map(name=>mkdir(join(dir,'profiles',name),{recursive:true})))
 const disposers=[]
 t.after(async()=>{try{await Promise.all(disposers.map(stop=>stop()))}finally{await rm(dir,{recursive:true,force:true})}})
 return {home:dir,disposers}
}
async function start({home,disposers},name){
 const child=fork(worker,[home,name],{cwd:home,execArgv:[],windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],env:{...process.env,DSH_HOME:home,TEMP:home,TMP:home,TMPDIR:home}})
 const exit=once(child,'exit')
 const receive=async()=>{
  const reply=await Promise.race([once(child,'message').then(([value])=>value),exit.then(([code])=>{throw Error(`Widget fixture exited: ${code}`)})])
  assert.equal(reply.error,undefined);return reply
 }
 const call=async input=>{const reply=receive();child.send(input);return reply}
 const stop=async()=>{if(!child.connected)return;assert.equal((await call({stop:true})).kind,'stopped');assert.deepEqual(await exit,[0,null])}
 disposers.push(stop)
 const ready=await receive();assert.deepEqual(ready,{kind:'ready',pid:child.pid})
 return {pid:child.pid,stop,call,route:async body=>call({body}),settings:async()=> (await call({body:{action:'settings'}})).value,notes:async()=> (await call({body:{action:'human',op:'list'}})).value.humanTodos,exposure:async()=> (await call({body:{action:'exposure',sessionId}})).value.exposure.tools}
}
async function until(read,accept){
 const end=Date.now()+5000
 for(;;){const value=await read();if(accept(value))return value;if(Date.now()>=end)assert.fail('Fixture did not reach expected state: '+JSON.stringify(value));await sleep(20)}
}
const patch=(proc,revision,patch)=>proc.route({action:'settings-update',revision,patch})
const add=(proc,text)=>proc.route({action:'human',op:'add',text})
const toggle=(proc,name,enabled=false)=>proc.route({action:'exposure-toggle',sessionId,kind:'tool',name,enabled})
const noteTexts=items=>items.map(row=>row.text).sort()
const enabled=(tools,name)=>tools.find(row=>row.name===name)?.enabled

for(const store of ['settings','notes','exposure','derived','locale'])test(`multiprocess Widgets storage: ${store}`,{timeout:15000},async t=>{
 const options=await fixture(t),{home}=options,shared=join(home,plugin),baseDir=join(home,'profiles','base',plugin),reDir=join(home,'profiles','re',plugin)
 const [a,b]=await Promise.all([start(options,'base'),start(options,'re')]);assert.notEqual(a.pid,b.pid)
 if(store==='settings'){
  const [beforeA,beforeB]=await Promise.all([a.settings(),b.settings()]);assert.equal(beforeA.revision,0);assert.equal(beforeB.revision,0)
  assert.equal((await patch(a,beforeA.revision,{notesMaxItems:201})).status,200)
  const stale=await patch(b,beforeB.revision,{noteMaxLength:501})
  assert.equal(stale.status,409,'a stale revision cannot replace committed settings');assert.equal(stale.value.settings.notesMaxItems,201)
  assert.equal((await b.route({action:'settings-reset',revision:0})).status,409)
  assert.equal((await patch(b,stale.value.revision,{noteMaxLength:501})).status,200)
  const live=await a.settings();assert.equal(live.revision,2);assert.equal(live.settings.noteMaxLength,501)
  assert.deepEqual((await readJson(join(shared,'settings.json'))).settings,live.settings)
  await a.stop();const restarted=await start(options,'base');assert.deepEqual(await restarted.settings(),live)
 }else if(store==='notes'){
  assert.deepEqual(await Promise.all([a.notes(),b.notes()]),[[],[]])
  const results=await Promise.all([add(a,'note from base'),add(b,'note from re')]);assert.ok(results.every(row=>row.value.ok))
  const expected=['note from base','note from re']
  assert.deepEqual(noteTexts(await a.notes()),expected,'base cache sees both edits');assert.deepEqual(noteTexts(await b.notes()),expected,'re cache sees both edits')
  assert.deepEqual(noteTexts((await b.call({tool:true})).value.notes),expected)
  assert.deepEqual(noteTexts((await readJson(join(shared,'human-todos.json'))).items),expected)
  await a.stop();const restarted=await start(options,'base');assert.deepEqual(noteTexts(await restarted.notes()),expected)
 }else if(store==='exposure'){
  assert.ok((await a.exposure()).length);assert.ok((await b.exposure()).length)
  // A live PID deliberately holds the SDK lock: ignoring the lock is a failure,
  // even on fast filesystems where unlocked read/rename races may not reproduce.
  const file=join(shared,'exposure.json'),lock=file+'.lock'
  await mkdir(shared,{recursive:true});await writeFile(lock,`${process.pid}\n`,{flag:'wx'})
  let blocked;try{blocked=await toggle(a,'shared_a')}finally{await rm(lock)}
  assert.equal(blocked.status,500,'the Widgets writer cannot enter a live SDK lock')
  await assert.rejects(readFile(file),{code:'ENOENT'})
  const results=await Promise.all([toggle(a,'shared_a'),toggle(b,'shared_b')]);assert.ok(results.every(row=>row.value.ok))
  assert.deepEqual((await readJson(file)).sessions[sessionId].tools,['shared_a','shared_b'])
  for(const proc of [a,b]){const rows=await proc.exposure();assert.equal(enabled(rows,'shared_a'),false);assert.equal(enabled(rows,'shared_b'),false)}
  await a.stop();const restarted=await start(options,'base');assert.equal(enabled(await restarted.exposure(),'shared_b'),false)
  // Poll the native guard callback, not the expose/read route: the latter would
  // itself refresh the cache and hide a missing background invalidation.
  await until(async()=> (await b.call({guard:'shared_a'})).value,value=>value===true)
  assert.equal((await toggle(restarted,'shared_a',true)).status,200)
  await until(async()=> (await b.call({guard:'shared_a'})).value,value=>value===false)
  assert.equal((await b.call({guard:'shared_b'})).value,true)
  // No fallback to a cached snapshot may overwrite unreadable authoritative bytes.
  await writeFile(file,'{bad data');assert.equal((await toggle(restarted,'shared_a')).status,500)
  assert.equal(await readFile(file,'utf8'),'{bad data')
 }else if(store==='derived'){
  for(const proc of [a,b]){
   const own=proc===a?'base':'re',other=own==='base'?'re':'base'
   await proc.call({event:'tools/change'})
   const value=await until(async()=> (await proc.route({action:'catalog'})).value.catalog,view=>view.entries.some(row=>row.name===own+'_tool'))
   assert.ok(!value.entries.some(row=>row.name===other+'_tool'),'catalog must not include the other profile')
   const rows=await proc.exposure();assert.ok(rows.some(row=>row.name===own+'_tool'));assert.ok(!rows.some(row=>row.name===other+'_tool'))
   await until(async()=> (await proc.route({action:'state',sessionId})).value,value=>value.display?.ready?.history===true)
  }
  await Promise.all([a.stop(),b.stop()])
  for(const [dir,own] of [[baseDir,'base'],[reDir,'re']]){
   const names=rows=>rows.map(row=>row.name).filter(name=>['base_tool','re_tool'].includes(name))
   assert.deepEqual(names((await readJson(join(dir,'catalog.json'))).entries),[own+'_tool'])
   assert.deepEqual(names((await readJson(join(dir,'exposure-snapshots.json'))).sessions[sessionId].tools),[own+'_tool'])
   const [checkpoint]=await readdir(join(dir,'session-views'));const view=await readJson(join(dir,'session-views',checkpoint))
   assert.equal(view.sessionId,sessionId);assert.equal(view.offset,1)
   assert.deepEqual(view.state.todos,[{content:'Folded native fixture event',status:'pending'}])
  }
  for(const file of ['catalog.json','catalog.json.lock','exposure-snapshots.json','session-views'])await assert.rejects(stat(join(shared,file)),{code:'ENOENT'})
 }else{
  const dir=join(home,'oh-my-bbff','locale'),file=join(dir,'template.en.json'),user=join(dir,'fr.json')
  await mkdir(dir,{recursive:true});await writeFile(user,'{ "language": { "id": "fr", "label": "French" }, "packages": { "oh-my-bbff-widgets": { "ui": { "test": "Bonjour" } } } }\n')
  const original=await readFile(user)
  await a.route({action:'locales'});await assert.rejects(readFile(file),{code:'ENOENT'})
  const lock=file+'.lock';await writeFile(lock,`${process.pid}\n`,{flag:'wx'})
  let blocked;try{blocked=await a.route({action:'locales-template'})}finally{await rm(lock)}
  assert.equal(blocked.status,500);await assert.rejects(readFile(file),{code:'ENOENT'})
  const results=await Promise.all([a.route({action:'locales-template'}),b.route({action:'locales-template'})]);assert.ok(results.every(row=>row.value.ok))
  assert.ok(Object.keys((await readJson(file)).packages[plugin].ui).length>0);assert.deepEqual(await readFile(user),original)
 }
})
