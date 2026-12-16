import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as sdk from '../dsh-adapter.js'

const config={provider:'fixture',model:'stub',reasoningEffort:'off'}
const req=(seq,fields={})=>({type:'request/header',seq,time:42,data:{header:{config,...fields}}})
const context=(seq)=>({type:'request/context',seq,time:43,data:{provider:'fixture',model:'stub',contextWindow:8192,systemPromptUpdate:'in-history'}})
const route={provider:'fixture',model:'stub',effort:'off'}

test('live request facts read native accessors, never replay the live log or substitute a pending route', async()=>{
  const session={requestHeader(){assert.equal(this,session);return {config}},requestContext(){return context(0).data},get seq(){throw Error('do not replay live log')}}
  assert.deepEqual((await sdk.readSessionRequestFacts(session)).value,{route,context:context(0).data})
  const empty={requestHeader:()=>undefined,requestContext:()=>undefined}
  assert.deepEqual((await sdk.readSessionRequestFacts(empty)).value,{})
  const broken={requestHeader(){throw Error('runtime outage')}}
  assert.equal((await sdk.readSessionRequestFacts(broken)).complete,false)
})

test('use bounded SessionData reads at the observation cut; v4 requests decode the same fields', async()=>{
  const events=Array.from({length:1100},(_,seq)=>({type:'unrelated',seq}))
  events[720]=context(720);events[760]=req(760,{tools:[]});events[800]=req(800,{config:{provider:'later',model:'do not read'}})
  const ranges=[]
  const data={seq:events.length,async readEvents(from,to){ranges.push([from,to]);return events.slice(from,to)}}
  const observed=await sdk.readSessionRequestFacts(data,{toSeqExclusive:780})
  assert.equal(observed.complete,true)
  assert.deepEqual(observed.value,{route,context:context(720).data})
  assert.deepEqual(ranges,[[524,780]])
  assert.deepEqual(sdk.sessionEventFacts(req(0)).value,{kind:'request-header',route,seq:0,time:42})
  assert.deepEqual(sdk.sessionEventFacts(context(1)).value,{kind:'request-context',context:context(1).data,seq:1,time:43})
  const corrupt={seq:2,readEvents:async()=>[req(0),req(1,{config:{provider:'fixture',model:''}})]}
  const unknown=await sdk.readSessionRequestFacts(corrupt)
  assert.equal(unknown.complete,false)
  assert.equal(unknown.value.route,undefined,'the older valid route must not mask malformed newest evidence')
  const gap={seq:2,readEvents:async()=>[req(1)]}
  assert.equal((await sdk.readSessionRequestFacts(gap)).complete,false)
})

test('rewind is ordinary but keeps the historical discriminator and ancestry',()=>{
  const facts=sdk.sessionHeaderFacts({version:4,id:'child',parentSession:'archived',cwd:'Windows fixture',origin:'rewind'})
  assert.deepEqual(facts.value,{sessionId:'child',parentId:'archived',cwd:'Windows fixture',origin:'rewind',isSubagent:false})
})
