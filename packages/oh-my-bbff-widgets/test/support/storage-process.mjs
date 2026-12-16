// Separate OS process running the Widgets host entry. Only native Cordis services are
// fixtures; routes, cache handling, filesystem transactions and discovery use production code.
import {registerHooks} from 'node:module'
import {join} from 'node:path'

const nativeModules={
 '@deepseek-ai/dsh-tools':'export const defineTool = value => value',
 '@deepseek-ai/dsh-scope':'export const createScope = () => { throw Error("No leased presets in fixture") }; export const scopeOf = () => undefined; export const scopeParentOf = () => undefined',
}
registerHooks({resolve(specifier,context,next){return Object.hasOwn(nativeModules,specifier)?{url:'data:text/javascript,'+encodeURIComponent(nativeModules[specifier]),shortCircuit:true}:next(specifier,context)}})
const {apply}=await import('../../index.js')
const [home,name]=process.argv.slice(2)
const id='fixture-session',header={id,version:4},events=[{seq:0,type:'todo/write',data:{todos:[{content:'Folded native fixture event',status:'pending'}]}}]
const persistence={
 async stat(sessionId){if(sessionId===id)return {header,revision:'fixture-r1',eventCount:events.length}},
 async open(sessionId,mode){if(sessionId!==id||mode!=='read')throw Error('Unexpected persistence open');return {header,inheritedEventCount:0,read:async start=>({events:events.slice(start)}),close:async()=>{}}},
}
const definitions=['shared_a','shared_b',name+'_tool'].map(name=>({name,description:name}))
let route,guard
const dispose=[],listeners=new Map(),tools={getAll:()=>definitions,get:name=>definitions.find(tool=>tool.name===name),include(){throw Error('Unexpected registry inclusion in storage fixture')},register(tool){services.notesTool=tool},guard(fn){guard=fn;return ()=>{guard=undefined}},restrict:()=>()=>{}}
const agent={id,session:{id,header,seq:events.length},ctx:{tools,get:key=>services[key],reflect:{trace:target=>target}}}
const services={
 profileContext:name==='no-profile'?undefined:{home,name,dir:join(home,'profiles',name)},
 webServer:{register(value){route=value;return ()=>{route=undefined}}},
 tools,agents:{get:value=>value===id?agent:undefined,list:()=>[agent]},sessionPersistence:persistence,
 workspaceRegistry:{list:()=>[]},skills:{snapshot:async()=>({complete:true,skills:[]})},systemPrompt:{assemble:async()=>({sections:[]})},
}
const ctx={get:key=>services[key],provide:(key,value)=>{services[key]=value},logger:{warn(){}},effect(fn){const clear=fn();const drop=()=>{const index=dispose.indexOf(drop);if(index<0)return;dispose.splice(index,1);return clear?.()};dispose.push(drop);return drop},on(event,fn){const set=listeners.get(event)||new Set();listeners.set(event,set);set.add(fn);return ()=>set.delete(fn)}}
if(name==='no-profile'){
 let refused=false
 try{apply(ctx)}catch{refused=true}
 process.send({pid:process.pid,kind:refused?'rejected':'unexpectedly-started'});process.disconnect()
}else{
apply(ctx)
process.send({pid:process.pid,kind:'ready'})
process.on('message',async message=>{
 try{
  if(message.stop){for(const fn of dispose.slice().reverse())await fn?.();process.send({kind:'stopped'});process.disconnect();return}
  if(message.tool){try{process.send({value:await services.notesTool.execute({})})}catch(error){process.send({value:{code:error.code,message:error.message}})}return}
  if(message.guard){process.send({value:!!guard?.({agent,name:message.guard,definition:tools.get(message.guard),arguments:{}})});return}
  if(message.event){for(const fn of listeners.get(message.event)||[])await fn();process.send({value:true});return}
  let status,value
  await route.handler({body:message.body},{writeHead(code){status=code},end(data){value=JSON.parse(data)}})
  process.send({status,value})
 }catch(error){process.send({error:String(error?.stack||error)})}
})
}
