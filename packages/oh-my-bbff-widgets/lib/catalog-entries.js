/** Build current-view picker rows from native facts and compatible family declarations. */
import {nativeToolTrait,reservedTool,DSH_CONVENTIONS} from './dsh-adapter.js'
import {EXPOSURE_TEXT_MAX_LENGTH} from './bbff-contract.js'
import {wmsg as msg} from './locale-keys.js'
const sorted=values=>[...new Set(values)].sort()
const moduleInfo=module=>({id:module.id,title:module.title})
const freeze=value=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const item of Object.values(value))freeze(item);Object.freeze(value)}return value}
const conventions=new Map(DSH_CONVENTIONS.map(row=>[row.inference,row.ownerPackage]))

export function buildCatalogEntries({facts=[],modules=[],attributeTool,packageVersions={},nativeResidueProven=false,nativeTools}={}){
  const entries=new Map(),declared=new Map(),exclusive=new Map()
  const basis=(inference,source)=>{
    const packageName=conventions.get(inference)||'',packageVersion=packageVersions[packageName]
    return {kind:'adapter',source,inference,packageName,...(packageVersion?{packageVersion}:{})}
  }
  function ensure(kind,name){
    const key=kind+'\0'+name
    if(!entries.has(key))entries.set(key,{kind,name,description:'',sources:[],owner:{kind:'unknown'},ownerBasis:basis('registration-provenance',msg('catalog.owner.no-evidence')),declaredBy:[],present:false,stale:false,seenThisRun:false})
    return entries.get(key)
  }
  for(const fact of facts){
    if(!fact||!['tool','mcp','skill'].includes(fact.kind)||typeof fact.name!=='string'||!fact.name)continue
    const row=ensure(fact.kind,fact.name)
    if(fact.description)row.description=String(fact.description).slice(0,EXPOSURE_TEXT_MAX_LENGTH)
    row.present||=fact.present!==false
    row.stale||=fact.stale===true
    row.seenThisRun=true
    row.sources.push(...(fact.sources||[]))
    if(fact.kind==='tool')row.sessionLocal||=fact.sessionLocal===true
    else if(fact.kind==='mcp'){
      if(fact.configured!==undefined)row.configured=fact.configured
      if(fact.configuredEnabled!==undefined)row.configuredEnabled=fact.configuredEnabled
    }else{
      row.modelInvocable||=fact.modelInvocable!==false
      row.userInvocable||=fact.userInvocable!==false
      row.skillSource=fact.skillSource
      row.skillProviders=fact.skillProvider?[fact.skillProvider]:[]
    }
  }
  for(const module of modules.filter(row=>row.compatible!==false)){
    for(const name of module.tools||[]){
      const row=ensure('tool',name);row.sources.push('bbff:'+module.id);row.declaredBy.push(moduleInfo(module))
      if(!declared.has(name))declared.set(name,module)
    }
    for(const name of module.exclusiveTools?.tools||[])if(!exclusive.has(name))exclusive.set(name,module)
  }
  for(const row of entries.values()){
    if(row.kind!=='tool')continue
    const owner=declared.get(row.name),mcp=attributeTool?.(row.name)
    if(mcp?.server)row.mcpServer=mcp.server
    const reserved=reservedTool(row.name)
    if(reserved){row.reserved=reserved;row.owner={kind:'dsh'};row.ownerBasis=basis('reserved-transport',msg('catalog.owner.reserved-transport'))}
    else if(owner){row.owner={kind:'bbff',module:moduleInfo(owner)};row.ownerBasis={kind:'contract',source:msg('catalog.owner.declared-by',{module:owner.title}),module:moduleInfo(owner)}}
    else if(mcp?.server){row.owner={kind:'mcp',server:mcp.server};row.ownerBasis=basis('mcp-tool-name',msg('catalog.owner.mcp-attribution',{basis:mcp.basis}))}
    else if(nativeResidueProven){row.owner={kind:'dsh'};row.ownerBasis=basis('registration-provenance',msg('catalog.owner.registration-audit'))}
    const control=exclusive.get(row.name)
    if(control){const {reason,reasonLocales}=control.exclusiveTools;row.exclusive={module:moduleInfo(control),reason,...(reasonLocales?{reasonLocales}:{})}}
    const trait=owner?.toolTraits?.[row.name]
    if(trait){row.effect=trait.effect;row.effectBasis={kind:'contract',source:msg('catalog.owner.tool-effect',{module:owner.title}),module:moduleInfo(owner)}}
    else if(row.owner.kind==='dsh'){
      const native=nativeToolTrait(row.name,nativeTools)
      if(native.value.effect){row.effect=native.value.effect;row.effectBasis=basis('native-tool-classes',msg('catalog.owner.native-effect'))}
    }
    if(row.mcpServer){
      const server=ensure('mcp',row.mcpServer);server.sources.push('mcp:'+row.mcpServer);server.toolCount=(server.toolCount||0)+1
      if(row.present){server.currentToolCount=(server.currentToolCount||0)+1;server.present=true;server.seenThisRun=true}
    }
  }
  for(const row of entries.values()){
    row.sources=sorted(row.sources)
    if(row.kind==='mcp'){
      row.owner={kind:'mcp',server:row.name};row.ownerBasis=basis('mcp-section-name',msg('catalog.owner.mcp-section'));row.toolCount??=0;row.currentToolCount??=0
    }
  }
  return freeze([...entries.values()].sort((a,b)=>a.kind.localeCompare(b.kind)||a.name.localeCompare(b.name)))
}
