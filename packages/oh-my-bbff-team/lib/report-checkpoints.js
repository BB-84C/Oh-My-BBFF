// Bounded excerpts, never native logs. Member reports survive unload/restart without replay.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { msg } from './bbff-contract.js'
import { createHash } from 'node:crypto'
import { basename, join, isAbsolute, parse, resolve } from 'node:path'
import { createSharedJson, jsonObject } from './shared-store.js'
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b))
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const recordNeedle=(id,row)=>Buffer.from(JSON.stringify(id)+': '+JSON.stringify(row,null,2).replace(/\n/g,'\n    '),'utf8')
export const REPORT_PLACEHOLDER=Object.freeze({ui:msg('report.placeholder'),model:'No report yet'})
// Every shipped locale's report.placeholder is a legacy placeholder, never a real report.
const LEGACY_PLACEHOLDER_TEXTS=Object.freeze((()=>{const dir=new URL('../locale/',import.meta.url),texts=new Set([REPORT_PLACEHOLDER.model]);try{for(const name of readdirSync(dir))if(name.endsWith('.json')){try{const text=JSON.parse(readFileSync(new URL(name,dir),'utf8'))?.ui?.['report.placeholder'];if(typeof text==='string'&&text.trim())texts.add(text.trim())}catch{}}}catch{}return [...texts]})())
export function hasLegacyReportText(member,limit=Infinity){const raw=typeof member?.lastReport==='string'?member.lastReport:'',text=raw.trim();return !!text&&!!raw.slice(0,limit).trim()&&member.reportStatus!=='none'&&text!==String(member.reportPlaceholder||'').trim()&&!LEGACY_PLACEHOLDER_TEXTS.some(value=>value.toLowerCase()===text.toLowerCase())}

function legacyRow(header, member, source, limit) {
  const id=String(header?.id||'')
  if(!id||id!==String(member?.id)||!Number.isFinite(header?.createdAt))throw new Error('Legacy report identity is unavailable or mismatched')
  if(!hasLegacyReportText(member,limit))return null
  const captured=source?.capturedAt?Date.parse(source.capturedAt):null
  if(captured!==null&&(!Number.isFinite(captured)||header.createdAt>captured))throw new Error('Legacy report predates the current session lifecycle')
  const supplied=member.reportAt??member.lastReportAt??null
  if(supplied!==null&&(typeof supplied!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(supplied)))throw new Error('Legacy report timestamp is invalid')
  const reported=supplied===null?null:Date.parse(supplied)
  if(reported!==null&&(!Number.isFinite(reported)||reported<header.createdAt||(captured!==null&&reported>captured)))throw new Error('Legacy report timestamp is invalid')
  return {identity:JSON.parse(JSON.stringify(header)),revision:null,seq:null,report:{text:member.lastReport.slice(0,limit),totalChars:member.lastReport.length,truncated:member.lastReport.length>limit,limit},timestamp:reported===null?null:new Date(reported).toISOString(),source:{kind:'legacy-roster',version:source.version,capturedAt:source.capturedAt??null,importedAt:new Date().toISOString()}}
}

export function createReportCheckpoints(file) {
  const store=createSharedJson(file,{label:'Report checkpoint storage',empty:()=>({version:1,reports:{}}),decode(value){
    if(value?.version!==1||!jsonObject(value.reports)||(value.imports!==undefined&&!jsonObject(value.imports))||(value.fixes!==undefined&&!jsonObject(value.fixes)))throw new Error('Invalid report checkpoint document')
    return value
  }})
  const field=(map,id)=>map&&Object.hasOwn(map,id)?map[id]:null
  const peek=(fn,fallback=null)=>{try{return fn(store.read())}catch{return fallback}}
  const runtimeIdentity=new Map()
  const completed=(value)=>{
    const found=Object.entries(value.imports||{}).find(([,row])=>row.kind==='legacy-roster-import'&&row.sourceVersion==='0.5.4')
    return found?{...found[1],digest:found[0]}:null
  }
  function original(value) {
    if(!file)throw new Error('A durable report checkpoint is required')
    const bytes=existsSync(file)?readFileSync(file):null
    if(bytes&&!bytes.equals(Buffer.from(JSON.stringify(JSON.parse(bytes.toString('utf8')),null,2))))throw new Error('Noncanonical checkpoint formatting needs review before a byte-preserving edit')
    const preserved=Object.entries(value.reports).map(([id,row])=>{
      const needle=recordNeedle(id,row)
      if(!bytes?.includes(needle))throw new Error('Cannot verify the original report record bytes')
      return {id,sha256:hash(needle)}
    })
    return {bytes,sha256:bytes?hash(bytes):null,preserved}
  }
  function backup(original, path, fields={}) {
    const manifest=path+'.json'
    if(original.bytes){
      if(!existsSync(path))writeFileSync(path,original.bytes,{flag:'wx',mode:0o600})
      if(hash(readFileSync(path))!==original.sha256)throw new Error('Report backup does not match the original checkpoint')
    }
    const saved={existed:!!original.bytes,path:original.bytes?path:null,manifest,original:file,sha256:original.sha256,at:new Date().toISOString(),...fields}
    if(!existsSync(manifest))writeFileSync(manifest,JSON.stringify(saved,null,2)+'\n',{flag:'wx',mode:0o600})
    else if(JSON.parse(readFileSync(manifest,'utf8')).sha256!==saved.sha256)throw new Error('Report backup manifest does not match the original checkpoint')
    return saved
  }
  async function verifyWrite(before, after, changed, write) {
    const proposed=Buffer.from(JSON.stringify(after,null,2))
    for(const [id,row] of Object.entries(before.reports))if(!changed.has(id)&&(!same(row,after.reports[id])||!proposed.includes(recordNeedle(id,row))))throw new Error('An untouched report record changed before commit')
    await write(after)
    const bytes=readFileSync(file)
    if(!bytes.equals(proposed))throw new Error('Atomic report readback differs from the proposed bytes')
    return {afterSha256:hash(bytes),atomicWrites:1,recordBytesPreserved:true}
  }
  return {
    record(header,seq,text,limit) {
      const id=String(header.id), row={identity:JSON.parse(JSON.stringify(header)),revision:null,seq,report:{text:text.slice(0,limit),totalChars:text.length,truncated:text.length>limit,limit},timestamp:new Date().toISOString()}
      return store.transaction(async(value,write)=>{
        const before=field(value.reports,id)
        if(same(before?.identity,header)&&Number.isSafeInteger(before.seq)&&before.seq>=seq)return before
        value.reports={...value.reports,[id]:row}
        await write()
        runtimeIdentity.delete(id)
        return row
      })
    },
    revision(id,seq,revision,identity,header) {
      return store.transaction(async(value,write)=>{
        const row=field(value.reports,String(id))
        if(!row||row.seq!==seq||(header&&!same(row.identity,header)))return
        row.revision=revision
        await write()
        runtimeIdentity.set(String(id),{seq,identity})
      })
    },
    // Called as a read-only validator by the planner. The final plan takes a fresh
    // view under the same lock used by live report recording and metadata repair.
    checkLegacy(header,member,source,limit){return !!legacyRow(header,member,source,limit)},
    applyLegacyBatch(digest, makePlan, source, limit, directory) {
      return store.transaction(async(value,write)=>{
        const previous=completed(value)||field(value.imports,digest)
        if(previous)return previous
        if(!file||!/^[a-f0-9]{64}$/.test(digest)||typeof directory!=='string'||!isAbsolute(directory)||resolve(directory)===parse(resolve(directory)).root)throw new Error('An explicit non-root artifacts backup directory, durable checkpoint path and exact digest are required')
        const {plan,result}=makePlan(id=>field(value.reports,id))
        const before=original(value)
        const added=[], after={...value,reports:{...value.reports},imports:{...value.imports}}
        for(const {header,member} of plan){
          const id=String(member.id), row=legacyRow(header,member,source,limit)
          if(!row||field(after.reports,id))throw new Error('Migration addition count changed before commit; no report write was performed')
          after.reports={...after.reports,[id]:row};added.push(id)
        }
        mkdirSync(directory,{recursive:true})
        const saved=backup(before,join(directory,basename(file)+'.before-import.'+digest+'.'+(before.sha256||'absent')+'.bak'))
        const complete={...result,imported:added.length,kind:'legacy-roster-import',sourceVersion:'0.5.4',backup:saved,preserved:before.preserved,added,at:new Date().toISOString()}
        after.imports[digest]=complete
        return {...complete,beforeSha256:before.sha256,...await verifyWrite(value,after,new Set(),write)}
      })
    },
    applyTimeBackfill(marker,updates){
      return store.transaction(async(value,write)=>{
        if(!/^[a-z0-9][a-z0-9-]{2,39}$/.test(String(marker)))throw new Error('A durable fix marker id is required')
        if(field(value.fixes,marker))return value.fixes[marker]
        if(!Array.isArray(updates)||!updates.length)throw new Error('At least one metadata correction is required')
        const before=original(value),after={...value,reports:{...value.reports},fixes:{...value.fixes}},updated=[],skipped=[]
        for(const update of updates){
          const id=String(update.id||''),row=field(after.reports,id)
          if(!row||row.timestamp!==null||!row.report?.text?.trim()){skipped.push({id,reason:row?'already has a time or empty report':'unknown record'});continue}
          if(!same(update.expected,row))throw new Error('Report changed since time-fix plan; no metadata was written: '+id)
          const timestamp=String(update.timestamp||'')
          if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp)||!Number.isFinite(Date.parse(timestamp)))throw new Error('Backfilled time is not an exact ISO timestamp')
          const next={...row,timestamp,source:{...(row.source||{}),...(update.source||{})},report:{...row.report,...(update.report||{})}}
          after.reports[id]=next;updated.push({id,timestamp,timeSource:next.source.timeSource||null,eventSeq:next.source.eventSeq??null})
        }
        if(!updated.length)return {marker,updated,skipped,noop:true,reason:'No record still needed a time',preserved:before.preserved}
        const saved=backup(before,file+'.before-fix.'+marker+'.'+before.sha256.slice(0,16)+'.bak',{marker})
        const record={marker,kind:'report-time-backfill',updated,skipped,backup:{...saved,manifestPath:saved.manifest},beforeSha256:before.sha256,at:new Date().toISOString()}
        after.fixes[marker]=record
        return {...record,preserved:before.preserved,...await verifyWrite(value,after,new Set(updated.map(row=>row.id)),write)}
      })
    },
    completedLegacyImport(){return peek(completed)},
    importStatus(digest){return peek(value=>field(value.imports,digest))},
    allRows(){return peek(value=>Object.entries(value.reports).map(([id,row])=>({id,row})),[])},
    fix(marker){return peek(value=>field(value.fixes,String(marker)))},
    get(header){return peek(value=>{const row=field(value.reports,String(header?.id||''));return row&&same(row.identity,header)?row:null})},
    getById(id){return peek(value=>field(value.reports,String(id)))},
    current(row,revision,identity){const seen=row&&runtimeIdentity.get(String(row.identity.id));return !!seen&&seen.identity===identity&&seen.seq===row.seq&&row.revision!==null&&row.revision===revision},
    diagnostics(){try{return {status:'ready',reason:'Persisted per-member excerpts; native logs are never replayed',count:Object.keys(store.read().reports).length}}catch(error){return {status:'unavailable',reason:error.message,count:null}}},
  }
}
