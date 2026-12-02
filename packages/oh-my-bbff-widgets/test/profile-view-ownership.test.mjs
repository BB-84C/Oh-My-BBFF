import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readdir,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {createIncrementalViews} from '../lib/incremental-views.js'

const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/dsh-cpu-20261201/',import.meta.url))
async function fixture(t){
 await mkdir(scratch,{recursive:true})
 const dir=await mkdtemp(join(scratch,'views-'))
 const own=new Set(['local']),live=new Set(['live']),logs=new Map(),opens=[],reads=[],stats=[]
 let now=0
 const append=(id,content)=>{
  const events=logs.get(id)||[]
  events.push({seq:events.length,type:'todo/write',data:{todos:[{content,status:'pending'}]}})
  logs.set(id,events)
 }
 for(const id of ['foreign','local','live','too-large'])append(id,id+' initial')
 const header=id=>({id,version:4})
 const services={
  workspaceRegistry:{list:()=>[{sessionIds:[...own]}]},
  agents:{get:id=>live.has(id)?{id,session:{header:header(id),seq:logs.get(id)?.length}}:undefined},
  sessionPersistence:{async stat(id){stats.push(id);const log=logs.get(id);return log?{header:header(id),revision:String(log.length),eventCount:log.length}:undefined},
   async open(id,access){assert.equal(access,'read');opens.push(id);return {header:header(id),inheritedEventCount:0,async read(offset){reads.push([id,offset]);return {events:logs.get(id).slice(offset)}},async close(){}}}},
 }
 const listeners=new Map()
 const views=createIncrementalViews({get:name=>services[name],on(name,fn){listeners.set(name,fn);return()=>listeners.delete(name)}},{dir,now:()=>now,sessionBudget:{async check(id,{exempt}={}){return id==='too-large'&&!exempt?{skipped:true,stats:{sizeBytes:40*1024*1024},ageMs:10*86400000,limits:{maxSizeMb:30,maxAgeDays:7}}:{skipped:false}}}})
 t.after(async()=>{try{await views.dispose()}finally{await rm(dir,{recursive:true,force:true})}})
 return {views,dir,own,append,opens,reads,stats,tick:async()=>{now+=20_000;for(const id of [...own,...live])listeners.get('session/disposed')?.({id,header:header(id)});await views.idle()}}
}

test('foreign automatic tracking opens nothing; explicit view stays transient across growing revisions',async t=>{
 const {views,dir,opens,stats,append,tick}=await fixture(t)
 views.track('foreign');await tick()
 assert.deepEqual(opens,[],'exposure metadata tracking must not decode a foreign session')
 await views.refresh('foreign',{wait:true});assert.deepEqual(opens,['foreign'])
 assert.equal(views.snapshot('foreign').data.todos[0].content,'foreign initial')
 const statCount=stats.length
 for(let i=0;i<5;i++){append('foreign','foreign '+i);await tick();views.request('foreign');await views.idle()}
 await views.flush()
 assert.deepEqual(opens,['foreign']);assert.equal(stats.length,statCount,'foreign IDs should not be restatted on every timer')
 assert.deepEqual(await readdir(dir),[],'no foreign checkpoint is written')
})

test('owned and live sessions update while user reads are deduplicated and always budgeted',async t=>{
 const {views,opens,reads,append,tick}=await fixture(t)
 await Promise.all(Array.from({length:12},()=>views.refresh('foreign',{wait:true})))
 assert.deepEqual(reads,[['foreign',0]])
 await views.refresh('local',{wait:true});await views.refresh('live',{wait:true})
 append('local','local appended');await tick()
 assert.deepEqual(reads.filter(([id])=>id==='local'),[['local',0],['local',1]])
 assert.equal(views.snapshot('local').data.todos[0].content,'local appended')
 views.request('too-large');await views.refresh('too-large',{wait:true});await tick()
 assert.ok(!opens.includes('too-large'));assert.ok(views.snapshot('too-large').diagnostics.entries.some(row=>row.code==='session-read-skipped'))
})
