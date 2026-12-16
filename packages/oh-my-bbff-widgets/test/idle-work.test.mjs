import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {createIncrementalViews} from '../lib/incremental-views.js'
import {createCollabReader} from '../lib/collab.js'
import {loadWidgetsClient} from './support/client-harness.mjs'
import {createBindingStore} from '../../oh-my-bbff-team/lib/bindings.js'

const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/bbff-test-fixtures/widgets-idle/',import.meta.url))

test('known cold view does no timed stats, retries a first failure, and detects peer updates only on viewed reads',async t=>{
 await mkdir(scratch,{recursive:true});const dir=await mkdtemp(join(scratch,'idle-test-'));const listeners=new Map()
 t.mock.timers.enable({apis:['setInterval']})
 let enumerations=0,stats=0,revision=0,now=0,failFirst=true
 const header={id:'owned',version:4}
 const services={workspaceRegistry:{list(){enumerations++;return [{sessionIds:['owned']}]}},sessionPersistence:{
  async stat(){stats++;if(failFirst){failFirst=false;throw Error('transient first stat')}return {header,revision:String(revision),eventCount:revision}},
  async open(){return {header,inheritedEventCount:0,read:async()=>({events:[]}),close:async()=>{}}}
 }}
 const views=createIncrementalViews({get:k=>services[k],on(name,fn){listeners.set(name,fn);return()=>listeners.delete(name)}},{dir,now:()=>now,sessionBudget:{check:async()=>({skipped:false})}})
 t.after(async()=>{try{await views.dispose()}finally{await rm(dir,{recursive:true,force:true})}})
 views.start?.();views.request('owned');await views.idle().catch(error=>assert.match(error.message,/transient first stat/))
 assert.equal(stats,1);assert.equal(views.snapshot('owned').ready,false)
 views.request('owned');await views.idle();assert.equal(stats,1)
 now=5000;views.request('owned');await views.idle();assert.equal(views.snapshot('owned').ready,true)
 const first={enumerations,stats};now=25000;revision=1;t.mock.timers.tick(15000);await views.idle()
 assert.deepEqual({enumerations,stats},first)
 views.request('owned');await views.idle();assert.equal(views.snapshot('owned').diagnostics.sourceRevision,'1')
 revision=2;now=45000;listeners.get('session/disposed')?.({id:'owned',header});await views.idle()
 assert.equal(views.snapshot('owned').diagnostics.sourceRevision,'2')
})

test('collab revisions change only for an affected input, not elapsed time',async t=>{
 let now=0
 const reader=createCollabReader({get:()=>undefined},{now:()=>now});t.after(reader.dispose)
 reader.request('one');await reader.settled('one');assert.equal(reader.counts.collaborationLoads,1)
 now=300000;reader.request('one');await reader.settled('one');assert.equal(reader.counts.collaborationLoads,1)
 reader.invalidate('two');reader.request('one');await reader.settled('one');assert.equal(reader.counts.collaborationLoads,1)
 reader.invalidate('one');reader.request('one');await reader.settled('one');assert.equal(reader.counts.collaborationLoads,2)
})

test('an active card reads peer revision and refreshes an older Team only at the bounded cadence',async t=>{
 let now=0,peer=1
 const agent={id:'root',session:{}},services={agents:{get:()=>agent},bbffTeam:{revision:()=>peer}}
 const reader=createCollabReader({get:key=>services[key]},{now:()=>now});t.after(reader.dispose)
 const read=async()=>{reader.request('root');await reader.settled('root');return reader.counts.collaborationLoads}
 assert.equal(await read(),1)
 peer=2;now=4999;assert.equal(await read(),1)
 now=5000;assert.equal(await read(),2)
 now=15000;assert.equal(await read(),2)
 services.bbffTeam={members:async()=>({})};assert.equal(await read(),3)
 now=19999;assert.equal(await read(),3)
 now=20000;assert.equal(await read(),4)
})

test('binding commits invalidate the cached Team role on the next card read, with no native event',async t=>{
 await mkdir(scratch,{recursive:true});const dir=await mkdtemp(join(scratch,'team-idle-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const agent={id:'root',status:'idle',session:{}},child={id:'member',status:'idle',session:{}},agents={get:id=>({root:agent,member:child}[id])}
 const services={agents,subagents:{rootOf:()=>agent,namesOf:()=>({self:'lead'})},sessionProjections:{snapshot:()=>({values:{agentTeam:{enabled:true,tasks:[]},subagentCatalog:{}}})}}
 const ctx={get:key=>services[key]};agent.ctx=ctx;child.ctx=ctx
 const bindings=createBindingStore(join(dir,'bindings.json'),{onChange:id=>reader.invalidate(id)})
 const reader=createCollabReader(ctx,{teamSource:{readAsync:async()=>({available:true,members:[{id:'member',name:'member',tier:'core',role:bindings.get('member')?.role||'original'}]})}});t.after(reader.dispose)
 reader.request('root');await reader.settled('root')
 assert.equal(reader.request('root').data.team.members.find(row=>row.id==='member').role,'original')
 await bindings.set('member',{role:'changed',leadId:'root'})
 reader.request('root');await reader.settled('root')
 assert.equal(reader.request('root').data.team.members.find(row=>row.id==='member').role,'changed')
})

test('visibility-scoped polling mounts only when visible and refreshes immediately on resume',async()=>{
 const listeners=new Set(),timers=new Map();let seq=0,calls=0
 const doc={visibilityState:'hidden',addEventListener(_event,fn){listeners.add(fn)},removeEventListener(_event,fn){listeners.delete(fn)}}
 const refresh=mode=>{doc.visibilityState=mode;for(const fn of [...listeners])fn()}
 const client=await loadWidgetsClient({globals:{document:doc,setInterval:fn=>{timers.set(++seq,fn);return seq},clearInterval:id=>timers.delete(id)}})
 const stop=client.internals.pollWhileVisible(()=>calls++,5000)
 try{
   assert.equal(timers.size,0);assert.equal(calls,0)
   refresh('visible');assert.equal(timers.size,1);assert.equal(calls,1)
   const tick=[...timers.values()][0];tick();assert.equal(calls,2)
   refresh('hidden');assert.equal(timers.size,0);tick();assert.equal(calls,2)
   refresh('visible');assert.equal(calls,3)
 }finally{stop();for(const cleanup of client.cleanups.reverse())cleanup()}
 assert.equal(timers.size,0);assert.equal(listeners.size,0)
})
