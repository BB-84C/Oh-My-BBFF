import {readFileSync,statSync} from 'node:fs'
import pkg from '../package.json' with {type:'json'}
import {LOCALE_TEMPLATE_FILE,USER_LOCALE_DIR} from './bbff-contract.js'
import {inventoryStorage,resolveStorage} from './storage-ownership.js'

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

/** Read-side cache only: writes must use the bytes read inside the SDK transaction.
 * Atomic replacement changes file identity even for equal-sized commits at the same time. */
export function committedJson(file,decode){
 let generation,cached
 return ()=>{
  let stat
  try{stat=statSync(file,{bigint:true})}catch(error){if(error.code!=='ENOENT')throw error}
  const key=stat?`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`:'missing'
  if(key!==generation){
   let bytes
   if(stat)try{bytes=readFileSync(file)}catch(error){if(error.code!=='ENOENT')throw error;return decode(null)}
   cached=decode(bytes??null);generation=key
  }
  return cached
 }
}
