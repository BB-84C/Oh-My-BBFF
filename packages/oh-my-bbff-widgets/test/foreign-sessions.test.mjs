import assert from 'node:assert/strict'
import {test} from 'node:test'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {readFile,mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'

// A test can run against a pre-feature source tree, with the assertions reporting
// the absent behavior instead of failing at module resolution on discovery.
const feature=await import('../lib/foreign-sessions.js').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url?.endsWith('/foreign-sessions.js'))return null;throw e})
const scratch=fileURLToPath(new URL('../../../../',import.meta.url))
const profile='research'
function required(){assert.ok(feature,'the running Widgets package has no foreign archive reconciliation');return feature}

test('policy matching uses exact Hub path primitives and longest prefix, no suffix-string guesses',async()=>{
 const {parseRouting,ownProfile}=required()
 const root=path.join(scratch,'workspace'),deep=path.join(root,'nested')
 const policy=parseRouting({schemaVersion:1,revision:'r1',workProfiles:[profile,'base'],defaultProfile:'base',workspaceRules:[{path:root,profile},{path:deep,profile:'base'}]},profile)
 assert.equal(ownProfile(policy,path.join(root,'child')),profile)
 assert.equal(ownProfile(policy,root+'2'),'base');assert.equal(ownProfile(policy,deep),'base');assert.equal(ownProfile(policy,null),null)
 assert.equal(parseRouting({schemaVersion:1,revision:'r1',workProfiles:[profile],defaultProfile:profile,workspaceRules:[]},profile),null)
 const matcher=await readFile(new URL('../lib/workspace-routing.js',import.meta.url))
 const sdk=await readFile(new URL('../../oh-my-bbff-sdk/workspace-routing.js',import.meta.url)).catch(error=>{if(error.code==='ENOENT')return null;throw error})
 if(sdk){
  assert.ok(matcher.equals(sdk),'Widgets matcher must be byte-identical to the SDK')
  const hub=await readFile(new URL('../../oh-my-bbff-hub/lib/workspace-routing.js',import.meta.url))
  assert.ok(hub.equals(sdk),'Hub matcher must be byte-identical to the SDK')
 }else{
  // This feature branch predates the SDK extraction. Keep its original check
  // against the inline Hub matcher runnable before integrating the producer.
  const hub=await readFile(new URL('../../oh-my-bbff-hub/lib/storage-domains.mjs',import.meta.url),'utf8')
  const helpers=s=>s.match(/export function pathKey[\s\S]+?export function containsPath[\s\S]+?\n}/)?.[0].replaceAll('\r\n','\n')
  assert.ok(helpers(hub));assert.equal(helpers(matcher.toString()),helpers(hub))
  const expr='p.workspaceRules.find(row=>containsPath(row.path,key))?.profile??p.defaultProfile'
  assert.ok(hub.includes(expr));assert.ok(matcher.includes(expr))
 }
})

test('routing revisions never restore archived sessions, leave the old file untouched, and defer native busy rows',async t=>{
 const {parseRouting,createForeignSessions}=required()
 const area=path.join(scratch,'.dsh','artifacts','foreign-session-tests');await mkdir(area,{recursive:true})
 const dir=await mkdtemp(path.join(area,'run-'));assert.equal(path.dirname(dir),area);t.after(()=>rm(dir,{recursive:true,force:true}))
 const archive=new Set(['manual']),actions=[],active=new Set(['busy']),headers=[{id:'manual',cwd:path.join(dir,'ours')},{id:'moved',cwd:path.join(dir,'else')},{id:'busy',cwd:path.join(dir,'else')},{id:'unknown'}]
 const registry={get archivedSessionIds(){return [...archive]},archiveSession:async(id,...args)=>{assert.equal(args.length,0);if(active.has(id)){const e=new Error('busy');e.name='WorkspaceActiveSessionError';throw e}actions.push(['archive',id]);archive.add(id)},unarchiveSession:async id=>{actions.push(['restore',id]);archive.delete(id)}}
 const service={workspaceRegistry:registry,sessionPersistence:{list:async()=>headers.map(header=>({header}))}},handlers=new Map()
 const ctx={get:key=>service[key],on:(key,fn)=>{handlers.set(key,fn);return ()=>handlers.delete(key)},logger:{warn:()=>{}}}
 const raw={schemaVersion:1,revision:'r1',workProfiles:[profile,'base'],defaultProfile:'base',workspaceRules:[{path:path.join(dir,'ours'),profile}]}
 const options={profile,stateFile:path.join(dir,'policy.json'),root:path.join(dir,'sessions')}
 const a=createForeignSessions(ctx,{...options,policy:parseRouting(raw,profile)})
 try{await a.reconcile();assert.deepEqual(actions,[['archive','moved']]);assert.deepEqual(a.snapshot().owners,{moved:'base'});assert.equal(a.snapshot().pending,1)
 const guard=handlers.get('agent/pre-step');assert.deepEqual(await guard({agent:{id:'busy',session:{header:headers[2]}}},()=>({kind:'enter'})),{kind:'reject'})
 }finally{await a.dispose()}
 await writeFile(options.stateFile,JSON.stringify(raw)+'\n')
 const oldBytes=await readFile(options.stateFile)
 const b=createForeignSessions(ctx,{...options,policy:parseRouting({...raw,revision:'r2',workspaceRules:[...raw.workspaceRules,{path:path.join(dir,'else'),profile}]},profile)})
 try{await b.reconcile();assert.deepEqual(actions,[['archive','moved']]);assert.deepEqual([...archive],['manual','moved']);assert.deepEqual(b.snapshot().owners,{});assert.deepEqual(await readFile(options.stateFile),oldBytes)}finally{await b.dispose()}
})

test('first peer creating sessions/ triggers reconciliation before any periodic tick',async t=>{
 const {parseRouting,createForeignSessions}=required()
 const area=path.join(scratch,'.dsh','artifacts','foreign-session-tests');await mkdir(area,{recursive:true})
 const dir=await mkdtemp(path.join(area,'fresh-'));assert.equal(path.dirname(dir),area)
 const root=path.join(dir,'sessions'),peer=path.join(dir,'peer'),id='first-peer',archive=new Set(),headers=[];let inventories=0
 const services={workspaceRegistry:{get archivedSessionIds(){return [...archive]},async archiveSession(value){archive.add(value)}},sessionPersistence:{async list(){inventories++;return headers.map(header=>({header}))}}}
 const policy=parseRouting({schemaVersion:1,revision:'fresh',workProfiles:[profile,'base'],defaultProfile:'base',workspaceRules:[]},profile)
 const routing=createForeignSessions({get:key=>services[key]},{profile,policy,root})
 t.after(async()=>{try{await routing.dispose()}finally{await rm(dir,{recursive:true,force:true})}})
 await routing.reconcile();assert.equal(inventories,1)
 headers.push({id,cwd:peer});await mkdir(path.join(root,'bucket',id),{recursive:true})
 const deadline=Date.now()+3000
 while(!archive.has(id)&&Date.now()<deadline)await delay(30)
 assert.ok(archive.has(id),'a native filesystem event must reconcile without an explicit call or periodic fallback')
 assert.deepEqual(routing.snapshot().owners,{[id]:'base'})
})
