/** Root-owned human preferences. Defaults/limits are returned as data, never hidden UI policy. */
import {writeFile} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {committedJson} from './storage.js'
import {transactShared} from './storage-ownership.js'
import {MODULE_ID_PATTERN,CARD_ID_PATTERN} from './bbff-contract.js'
import { wmsg as msg } from './locale-keys.js'
import {ROOT_DISPLAY_LABEL_DEFAULTS,ROOT_DISPLAY_LABEL_LIMITS,rootSettingsDescriptors,normalizeDisplayLabels,mergeDisplayLabels,isShippedDisplayLabel} from './settings-metadata.js'
const freeze=value=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const item of Object.values(value))freeze(item);Object.freeze(value)}return value}
const clone=value=>JSON.parse(JSON.stringify(value))
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value)
export const ROOT_SETTINGS_DEFAULTS=freeze({refreshIntervalMs:5000,historyReuseIntervalMs:15000,stateMaxSessions:64,stateRouteMaxEntries:512,showDiagnostics:false,autoOpenOnGoal:true,noteMaxLength:500,notesMaxItems:200,goalObjectiveMaxLength:4000,snapshotMaxRoots:64,snapshotMaxTools:512,snapshotMaxBytes:4194304,sessionReadMaxSizeMb:30,sessionReadMaxAgeDays:7,cardPreferences:{},settingsSectionOrder:[],displayLabels:{}})
export const ROOT_SETTINGS_LIMITS=freeze({refreshIntervalMs:{min:1000,max:60000},historyReuseIntervalMs:{min:15000,max:60000},stateMaxSessions:{min:1,max:4096},stateRouteMaxEntries:{min:1,max:20000},noteMaxLength:{min:1,max:20000},notesMaxItems:{min:1,max:20000},goalObjectiveMaxLength:{min:1,max:200000},snapshotMaxRoots:{min:1,max:4096},snapshotMaxTools:{min:1,max:20000},snapshotMaxBytes:{min:65536,max:33554432},sessionReadMaxSizeMb:{min:1,max:4096},sessionReadMaxAgeDays:{min:1,max:3650},cards:{heightMin:80,heightMax:900,orderMin:0,orderMax:10000}})
export const ROOT_CARD_DEFAULTS=freeze(Object.fromEntries([['skills',220],['tools',220],['mcp',200],['goal',260],['history',220],['team',220],['teamTasks',180],['todos',180]].map(([name,height],order)=>[name,{visible:true,order,defaultHeight:height}])))
export const ROOT_CARD_PREFERENCE_DEFAULTS=freeze({visible:true,order:100,defaultHeight:220})
const id=value=>{if(typeof value!=='string')return false;const parts=value.split('/');return parts.length===1?CARD_ID_PATTERN.test(parts[0]):parts.length===2&&MODULE_ID_PATTERN.test(parts[0])&&CARD_ID_PATTERN.test(parts[1])}
function normalizePatch(patch){
 if(!object(patch)||Object.keys(patch).some(key=>!Object.hasOwn(ROOT_SETTINGS_DEFAULTS,key)))throw new Error('Unknown settings field')
 const next={}
 for(const [key,value]of Object.entries(patch)){
  if(key==='autoOpenOnGoal'||key==='showDiagnostics'){if(typeof value!=='boolean')throw new Error(key+' must be boolean');next[key]=value}
  else if(key==='displayLabels'){next[key]=normalizeDisplayLabels(value)}
   else if(key==='cardPreferences'){
   if(!object(value))throw new Error('cardPreferences must be an object')
   const cards=[]
   for(const [name,raw]of Object.entries(value)){
    if(!id(name)||!object(raw)||Object.keys(raw).some(key=>!['visible','order','defaultHeight'].includes(key)))throw new Error('Invalid card preference')
    const card={}
    if(raw.visible!==undefined){if(typeof raw.visible!=='boolean')throw new Error('Invalid card visibility');card.visible=raw.visible}
    if(raw.order!==undefined){if(!Number.isFinite(raw.order)||raw.order<ROOT_SETTINGS_LIMITS.cards.orderMin||raw.order>ROOT_SETTINGS_LIMITS.cards.orderMax)throw new Error('Invalid card order');card.order=raw.order}
    if(raw.defaultHeight!==undefined){if(!Number.isSafeInteger(raw.defaultHeight)||raw.defaultHeight<ROOT_SETTINGS_LIMITS.cards.heightMin||raw.defaultHeight>ROOT_SETTINGS_LIMITS.cards.heightMax)throw new Error('Invalid card height');card.defaultHeight=raw.defaultHeight}
    cards.push([name,card])
   }
   next[key]=Object.fromEntries(cards)
  }else if(key==='settingsSectionOrder'){
   if(!Array.isArray(value)||value.some(name=>!id(name)||!name.includes('/'))||new Set(value).size!==value.length)throw new Error('Invalid qualified settings section order')
   next[key]=value.slice()
  }else{
   const limits=ROOT_SETTINGS_LIMITS[key]
   if(!limits||!Number.isSafeInteger(value)||value<limits.min||value>limits.max)throw new Error('Invalid '+key+' range')
   next[key]=value
  }
 }
 return next
}
function decodeSettings(bytes){
 if(bytes===null)return {settings:ROOT_SETTINGS_DEFAULTS,revision:0}
 try{
  const doc=JSON.parse(bytes)
  if(!object(doc)||doc.version!==1||!Number.isSafeInteger(doc.revision)||doc.revision<0||!object(doc.settings)||Object.keys(doc).some(key=>!['version','revision','settings'].includes(key)))throw new Error('Invalid settings document')
  const normalized=normalizePatch(doc.settings)
  return {settings:{...ROOT_SETTINGS_DEFAULTS,...normalized,displayLabels:Object.fromEntries(Object.entries(normalized.displayLabels||{}).filter(([path,value])=>!isShippedDisplayLabel(path,value)))},revision:doc.revision}
 }catch{return {settings:ROOT_SETTINGS_DEFAULTS,revision:0,corrupt:true}}
}
export function createRootSettingsStore({storage,root={},onChange=()=>{}}={}){
 const file=storage.path,readCache=committedJson(file,decodeSettings)
 let settings=ROOT_SETTINGS_DEFAULTS,revision=0,loaded=false,issue,lastRead,queue=Promise.resolve()
 function observe(next){
  if(next===lastRead&&!issue)return
  lastRead=next;settings=next.settings;revision=next.revision;loaded=true
  issue=next.corrupt?msg('diag.settings.read-failed'):undefined
  try{onChange(settings)}catch{}
 }
 let lastCheck=-Infinity
 function refresh(force=true){
  const now=performance.now()
  if(!force&&now-lastCheck<250)return
  lastCheck=now
  try{observe(readCache())}catch{issue=msg('diag.settings.read-failed')}
 }
 const diagnostic=reason=>({code:'settings-storage-error',inference:'settings',severity:'warning',reason})
 function payload(){return freeze({ok:true,root:{...root},revision,settings:clone(settings),defaults:clone(ROOT_SETTINGS_DEFAULTS),limits:{...ROOT_SETTINGS_LIMITS,displayLabels:ROOT_DISPLAY_LABEL_LIMITS},descriptors:rootSettingsDescriptors(settings,ROOT_SETTINGS_DEFAULTS,ROOT_SETTINGS_LIMITS),cardDefaults:ROOT_CARD_DEFAULTS,cardPreferenceDefaults:ROOT_CARD_PREFERENCE_DEFAULTS,settingsSectionRule:{source:msg('settings.rule.source'),default:msg('settings.rule.description'),settingPath:'settingsSectionOrder'},fixedContracts:[{id:'read-user-notes',title:'read_user_notes',source:msg('settings.fixed.source'),description:msg('settings.fixed.description')}],diagnostics:issue?[diagnostic(issue)]:[]})}
 const failure=(status,code,error)=>({...payload(),ok:false,status,code,error})
 const read=()=>{refresh();return payload()}
 function commit(patch,expectedRevision,{reset=false}={}){
  const run=queue.then(async()=>{
   if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0){refresh();return failure(400,'invalid-settings-revision',msg('error.settings-revision-required'))}
   try{return await transactShared(storage,async tx=>{
    const bytes=await tx.read(),current=decodeSettings(bytes)
    observe(current)
    if(expectedRevision!==current.revision)return failure(409,'stale-settings',msg('error.settings-stale'))
    if(current.corrupt&&!reset)return failure(500,'storage-error',msg('error.settings-need-reset'))
    let proposed
    try{const normalized=reset?null:normalizePatch(patch);proposed=reset?ROOT_SETTINGS_DEFAULTS:{...current.settings,...normalized,displayLabels:mergeDisplayLabels(current.settings.displayLabels,normalized.displayLabels)}}catch(error){return failure(400,'invalid-settings',msg('error.settings-invalid',{detail:error.message}))}
    // Only an explicit reset may replace malformed bytes. Preserve the exact bytes
    // that were read under this lock, never a snapshot from an earlier read.
    if(current.corrupt)await writeFile(file+'.corrupt-'+new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID(),bytes,{flag:'wx',mode:0o600})
    const next={settings:proposed,revision:current.revision+1}
    await tx.write(JSON.stringify({version:1,...next},null,2)+'\n')
    observe(next);return payload()
   })}catch{refresh();return failure(500,'storage-error',msg('diag.settings.write-failed'))}
  })
  queue=run.catch(()=>{});return run
 }
 return Object.freeze({file,read,peek:read,isLoaded:()=>loaded,current:()=>{refresh(false);return freeze(clone(settings))},update:(patch,expectedRevision)=>commit(patch,expectedRevision),reset:expectedRevision=>commit({},expectedRevision,{reset:true}),flush:()=>queue})
}
