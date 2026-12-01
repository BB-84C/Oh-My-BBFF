import {readFileSync,statSync} from 'node:fs'
import {writeFile} from 'node:fs/promises'
import {basename} from 'node:path'
import {randomUUID} from 'node:crypto'
import pkg from '../package.json' with {type:'json'}
import {LOCALE_TEMPLATE_FILE,USER_LOCALE_DIR} from './bbff-contract.js'
import {inventoryStorage,resolveStorage,transactShared} from './storage-ownership.js'

const declaration=(scope,kind,...segments)=>Object.freeze({scope,kind,segments:Object.freeze(segments)})
const shared=(...segments)=>declaration('global','shared-locked',...segments)
const profile=file=>declaration('profile','per-profile',pkg.name,file)
const declarations=Object.freeze({
 settings:shared(pkg.name,'settings.json'),
 notes:shared(pkg.name,'human-todos.json'),
 exposure:shared(pkg.name,'exposure.json'),
 // Catalog owns the separate JSON-token lock. These handles never go through transactShared.
 catalog:profile('catalog.json'),
 snapshots:profile('exposure-snapshots.json'),
 views:profile('session-views'),
 localeTemplate:shared(...USER_LOCALE_DIR.split('/'),LOCALE_TEMPLATE_FILE),
})

export function resolveWidgetsStorage(profileContext){
 return Object.fromEntries(inventoryStorage({home:profileContext?.home,profileContext,declarations}).map(handle=>[handle.storeId,handle]))
}
export function resolveWidgetsSettings(home){return resolveStorage({home,scope:'global',storeId:'settings',declarations})}
export function resolveForeignPolicyStorage(profileContext){return resolveStorage({home:profileContext.home,profileContext,scope:'profile',storeId:'policy',declarations:{policy:profile('foreign-session-policy.json')}})}

/** Read-side cache only: writes must use the bytes read inside the SDK transaction.
 * Atomic replacement changes file identity even for equal-sized commits at the same time. */
export function committedJson(file,decode){
 let generation,cached,issue
 return ()=>{
  let stat
  try{stat=statSync(file,{bigint:true})}catch(error){if(error.code!=='ENOENT')throw error}
  const key=stat?`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`:'missing'
  if(key!==generation){
   let bytes
   if(stat)try{bytes=readFileSync(file)}catch(error){if(error.code!=='ENOENT')throw error;return decode(null)}
   issue=undefined
   try{cached=decode(bytes??null)}catch(error){issue=error}
   generation=key
  }
  if(issue)throw issue
  return cached
 }
}
export function decodeDocument(bytes,validate){
 try{const doc=JSON.parse(bytes);if(validate(doc))return doc}catch{}
 throw Object.assign(new Error('Malformed Widgets storage document'),{code:'malformed-widget-store'})
}
export const isMalformed=error=>error?.code==='malformed-widget-store'
export function resetMalformed(storage,decode,empty){
 return transactShared(storage,async tx=>{
  const bytes=await tx.read()
  try{decode(bytes);return null}catch(error){if(!isMalformed(error))throw error}
  const backup=tx.path+'.corrupt-'+randomUUID()
  await writeFile(backup,bytes,{flag:'wx',mode:0o600})
  await tx.write(JSON.stringify(empty,null,2)+'\n')
  return basename(backup)
 })
}
