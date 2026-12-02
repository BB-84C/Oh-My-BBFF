import {watch as watchDirectory} from 'node:fs'
import {mkdir,readFile} from 'node:fs/promises'
import {basename,dirname} from 'node:path'
import {writeFileAtomic} from './storage-ownership.js'
import {pathKey,workspaceOwner} from './workspace-routing.js'

// Local Session events cannot observe another profile's writes. If the
// directory watcher cannot mount (or errors), keep a slow reconciliation path.
const INV_MS=300_000
const PATH_DEBOUNCE_MS=750
const name=v=>typeof v==='string'&&/^[a-zA-Z0-9][\w.-]{0,63}$/.test(v)
const object=v=>v&&typeof v==='object'&&!Array.isArray(v)
const schemaKeys=(raw,allow)=>Object.keys(raw).every(k=>allow.includes(k))
export function parseRouting(raw,profile){
 if(!object(raw)||!schemaKeys(raw,['schemaVersion','revision','workProfiles','defaultProfile','workspaceRules','privateWorkspace'])||raw.schemaVersion!==1||typeof raw.revision!=='string'||!raw.revision.trim()||raw.revision.length>128)return null
 const members=raw.workProfiles
 if(!Array.isArray(members)||members.length<2||members.length>64||!members.every(name)||new Set(members).size!==members.length||!members.includes(raw.defaultProfile)||!members.includes(profile)||!Array.isArray(raw.workspaceRules)||raw.workspaceRules.length>4096)return null
 try{
  const rules=new Map()
  for(const row of raw.workspaceRules){
   if(!object(row)||!schemaKeys(row,['path','profile'])||!members.includes(row.profile))return null
   const key=pathKey(row.path)
   if(rules.has(key))return null
   rules.set(key,row.profile)
  }
  let privateWorkspace
  if(raw.privateWorkspace!==undefined){
   const row=raw.privateWorkspace
   if(!object(row)||!schemaKeys(row,['path','profile'])||!name(row.profile)||members.includes(row.profile))return null
   privateWorkspace=Object.freeze({path:pathKey(row.path),profile:row.profile})
  }
  return Object.freeze({schemaVersion:1,revision:raw.revision,workProfiles:Object.freeze(members.slice()),defaultProfile:raw.defaultProfile,workspaceRules:Object.freeze([...rules].sort(([a],[b])=>b.length-a.length||a.localeCompare(b)).map(([path,profile])=>Object.freeze({path,profile}))),...(privateWorkspace?{privateWorkspace}: {})})
 }catch{return null}
}
export const ownProfile=(policy,cwd)=>policy?workspaceOwner(policy,cwd):null
const headerOf=session=>session?.header
const tick=()=>new Promise(resolve=>setImmediate(resolve))

/** Standalone instances do not create a watcher, state file or listener. */
export function createForeignSessions(ctx,{profile,policy,root,stateFile,watch=watchDirectory}={}){
 if(!policy)return null
 const get=key=>{try{return ctx.get(key)}catch{return undefined}}
 const log=error=>{try{ctx.logger?.warn?.('Widgets foreign-session reconciliation: '+String(error?.message||error))}catch{}}
 const headers=new Map(),busy=new Set(),working=new Set(),subscriptions=[],lifecycle=new AbortController()
 let fileWatcher,timer,debounce,disposed=false,queued=false,flight,previous,initialized=false,ready=false
 const idOf=header=>typeof header?.id==='string'&&header.id?header.id:null
 const destination=header=>ownProfile(policy,header?.cwd)
 const foreign=header=>{const owner=destination(header);return !!owner&&owner!==profile}
 function remember(header){const id=idOf(header);if(id)headers.set(id,header);return id}
 const watchRoot=()=>{
  if(disposed||fileWatcher)return
  try{
   fileWatcher=watch(root,{recursive:true,persistent:false},(event,file)=>{
    if(event!=='rename'||typeof file!=='string')return
    const parts=file.split(/[\\/]/)
    // Only new buckets/session ids/materialization, not modifications of known logs.
    if(parts.length<=1||(!headers.has(parts[1])&&(parts.length===2||parts.length===3&&/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(parts[2]))))scheduleInventory()
   })
   const current=fileWatcher
   current.on('error',()=>{current.close();if(fileWatcher===current)fileWatcher=undefined})
  }catch(error){
   if(error.code!=='ENOENT')return
   // A fresh home may not yet have sessions/. Promote the one watcher when
   // the first peer materializes it, instead of waiting for the fallback tick.
   try{
    const parent=watch(dirname(root),{persistent:false},(event,file)=>{
     if(event!=='rename'||file!==basename(root)||fileWatcher!==parent)return
     parent.close();fileWatcher=undefined;watchRoot();scheduleInventory()
    })
    parent.on('error',()=>{parent.close();if(fileWatcher===parent)fileWatcher=undefined});fileWatcher=parent
   }catch{}
  }
 }
 function scheduleInventory(){
  if(disposed||debounce)return
  debounce=setTimeout(()=>{debounce=undefined;void reconcile().catch(log)},PATH_DEBOUNCE_MS);debounce.unref?.()
 }
 async function applyHeader(id,{archive,restoring=false}={}){
  if(disposed||working.has(id))return
  const header=headers.get(id),owner=destination(header)
  if(!owner)return
  const registry=get('workspaceRegistry');if(!registry)return
  working.add(id)
  try{
   const present=archive?.has(id)??registry.archivedSessionIds.includes(id)
   if(owner!==profile&&!present){await registry.archiveSession(id);archive?.add(id)}
   if(owner===profile&&restoring&&present&&previous&&previous.revision!==policy.revision){
    const before=ownProfile(previous,header.cwd)
    if(before&&before!==profile){await registry.unarchiveSession(id);archive?.delete(id)}
   }
   busy.delete(id)
  }catch(error){if(error?.name==='WorkspaceActiveSessionError'){busy.add(id);return}throw error}
  finally{working.delete(id)}
 }
 async function pass(){
  const registry=get('workspaceRegistry'),persist=get('sessionPersistence')
  if(!registry?.archiveSession||!registry?.unarchiveSession||!persist?.list)throw Error('Native workspace archive or session metadata service unavailable')
  if(!initialized){
   try{previous=parseRouting(JSON.parse(await readFile(stateFile,'utf8')),profile)}catch(error){if(error.code!=='ENOENT')log(error)}
   initialized=true
  }
  if(disposed)return
  const inventory=await persist.list({signal:lifecycle.signal})
  if(disposed)return
  for(const row of inventory||[])remember(row.header)
  const archive=new Set(registry.archivedSessionIds)
  let count=0
  for(const id of headers.keys()){
   if(disposed)return
   await applyHeader(id,{archive,restoring:true})
   if(++count%16===0)await tick()
  }
  if(disposed)return
  if(!previous||previous.revision!==policy.revision){await mkdir(dirname(stateFile),{recursive:true});await writeFileAtomic(stateFile,JSON.stringify(policy,null,2)+'\n');previous=policy}
  ready=true;watchRoot()
 }
 function reconcile(){
  if(disposed)return Promise.resolve()
  queued=true
  if(!flight)flight=(async()=>{while(queued&&!disposed){queued=false;await pass()}})().finally(()=>{flight=null})
  return flight
 }
 const on=(event,fn)=>{const stop=ctx.on?.(event,fn);if(typeof stop==='function')subscriptions.push(stop)}
 on('agent/pre-step',({agent},next)=>foreign(headerOf(agent?.session)||headers.get(String(agent?.id)))?Promise.resolve({kind:'reject'}):next())
 on('workspace/session-unarchiving',({sessionId})=>{if(foreign(headers.get(String(sessionId))))throw Error('This session belongs to another Hub work profile')})
 on('session/created',session=>{const id=remember(headerOf(session));if(id&&foreign(headerOf(session)))void applyHeader(id).catch(log);watchRoot()})
 on('agent/status',({agent})=>{if(agent?.status!=='running'&&busy.has(String(agent?.id)))void applyHeader(String(agent.id)).catch(log)})
 function start(){if(disposed||timer)return;void reconcile().catch(log);timer=setInterval(()=>{void reconcile().catch(log)},INV_MS);timer.unref?.()}
 function snapshot(){
  const ids=get('workspaceRegistry')?.archivedSessionIds||[],owners={}
  for(const id of ids){const owner=destination(headers.get(String(id)));if(owner&&owner!==profile)Object.defineProperty(owners,id,{value:owner,enumerable:true})}
  return {ok:true,enabled:true,ready,owners,pending:busy.size}
 }
 async function dispose(){disposed=true;clearTimeout(debounce);clearInterval(timer);fileWatcher?.close();lifecycle.abort();for(const stop of subscriptions)stop();try{await flight}catch{}}
 return {start,reconcile,snapshot,dispose}
}
