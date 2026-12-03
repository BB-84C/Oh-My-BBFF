import {lstat,readFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {actorReceipt} from './generation-handle.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {linuxPath,linuxUnitName,systemdWord} from './linux-platform.mjs';
import {processCgroup,sameLinuxIdentity} from './linux-process.mjs';
import {requestDshShutdown} from './native-stop.mjs';
const unknown={state:'unknown',reason:'Linux generation ownership is not verified'};
const gone={state:'gone',code:'PROCESS_EXITED'};
const props=['LoadState','Transient','MainPID','InvocationID','ControlGroup','ActiveState','KillMode'];
const rx=/^[a-f0-9]{32}$/;
function privateActor({paths,row,value}){
  if(value?.version!==2||value.platform!=='linux'||value.generation!==row.launch.generation||value.specDigest!==row.launch.specDigest||value.unit!==linuxUnitName('dsh',paths.home,row.launch.generation)||!rx.test(value.invocation??'')||!value.identity||value.identity.platform!=='linux'||!Number.isSafeInteger(value.identity.pid)||value.identity.pid<1||!value.controlGroup?.startsWith('/')||value.controlGroup.split('/').some(x=>x==='.'||x==='..')||basename(value.controlGroup)!==value.unit||row.process&&!sameLinuxIdentity(row.process,value.identity))throw Error('Linux actor receipt does not match the generation');
  return value;
}
export async function readLinuxActor(paths,row){
  const name=actorReceipt(paths,row.launch.generation);
  try{const st=await lstat(name);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077)!==0||st.size>32*1024)throw Error('Unsafe Linux actor file');return privateActor({paths,row,value:JSON.parse(await readFile(name,'utf8'))});}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
async function emptyCgroup(path){
  try{const text=await readFile(join('/sys/fs/cgroup',path,'cgroup.events'),'utf8');return /^populated 0$/m.test(text);}
  catch(e){if(e.code==='ENOENT')return true;throw e;}
}
export function linuxGenerations({paths,adapter,matches}){
  const {manager}=adapter;let cached=null,closed=false,lastChecked=null;
  const name=g=>linuxUnitName('dsh',paths.home,g);
  const vars=(env,exe)=>({PATH:linuxPath(exe,env.PATH),DSH_HOME:paths.home,...(env.BBFF_DREAMING_CONTROL_TOKEN?{BBFF_DREAMING_CONTROL_FILE:'1'}:{}),...Object.fromEntries(Object.entries(env).filter(([k])=>['BBFF_SHUTDOWN_ENDPOINT','BBFF_HUB_GENERATION','npm_config_store_dir','DSH_HUB_NAVIGATION','DSH_BOOTSTRAP_ROLE'].includes(k)))});
  async function observe(info,spec,unit){
    if(info.LoadState==='not-found'||info.ActiveState==='inactive'&&!Number(info.MainPID))return null;
    if(info.LoadState!=='loaded'||info.Transient!=='yes'||info.KillMode!=='mixed'||!rx.test(info.InvocationID??'')||basename(info.ControlGroup??'')!==unit)throw Error('Linux generation unit is not verified');
    const identity=await adapter.inspect(Number(info.MainPID));
    if(!identity||identity.ownerId!==`uid:${manager.uid}`||!matches(identity,spec)||processCgroup(identity.pid)!==info.ControlGroup)throw Error('Linux generation process does not match its launch');
    return {version:2,platform:'linux',generation:spec.generation,specDigest:spec.digest,unit,invocation:info.InvocationID,controlGroup:info.ControlGroup,identity};
  }
  async function persist(spec,value){await writeFileAtomic(actorReceipt(paths,spec.generation),JSON.stringify(value)+'\n');cached=value;return value.identity;}
  return {
    async spawn(spec,env){
      const unit=name(spec.generation), path=paths.generation(spec.generation).log;
      if((await manager.info(unit,['LoadState'])).LoadState!=='not-found')throw Error('Generation unit name is already occupied');
      const safe=vars(env,spec.exe);for(const v of [...Object.values(safe),paths.cwd,path,...spec.args])systemdWord(v);
      await manager.run(['--unit='+unit,'--collect','--service-type=exec','--expand-environment=no','--property=Restart=no','--property=KillMode=mixed','--property=TimeoutStopSec=5s','--property=UMask=0077',
        '--property=StandardOutput=append:'+path,'--property=StandardError=inherit','--working-directory='+paths.cwd,
        ...Object.entries(safe).map(([k,v])=>`--setenv=${k}=${v}`),'--',spec.exe,...spec.args]);
      try{
        const observed=await observe(await manager.info(unit,props),spec,unit);if(!observed)throw Error('Linux generation exited during launch');
        return await persist(spec,observed);
      }catch(error){
        // A successful StartTransientUnit owns this never-reused generation
        // name, even if the subsequent read or receipt write failed.
        try{await manager.ctl(['stop','--',unit],{timeout:12000});}
        catch(cleanup){throw new AggregateError([error,cleanup],'Linux generation verification and exact-unit cleanup failed');}
        throw error;
      }
    },
    async adopt(row,spec){
      if(closed)return unknown;
      try{
        let actor=cached?.generation===row.launch.generation?privateActor({paths,row,value:cached}):await readLinuxActor(paths,row);
        if(!actor){
          if(lastChecked===spec.generation)return unknown;
          lastChecked=spec.generation;
          const unit=name(spec.generation), now=await manager.info(unit,props);
          if(now.LoadState==='not-found')return row.process?unknown:gone;
          if(row.process)return unknown;
          actor=await observe(now,spec,unit);if(!actor)return gone;
          await persist(spec,actor);
        }
        cached=actor;
        const identity=await adapter.inspect(actor.identity.pid);
        if(!identity||identity.creationKey!==actor.identity.creationKey)return await emptyCgroup(actor.controlGroup)?gone:unknown;
        if(!sameLinuxIdentity(actor.identity,identity)||!matches(identity,spec)||processCgroup(identity.pid)!==actor.controlGroup)return unknown;
        return {state:'owned',identity};
      }catch{return unknown;}
    },
    held(row){
      const actor=cached;
      if(!actor||actor.generation!==row?.launch?.generation||!sameLinuxIdentity(row.process,actor.identity))return null;
      return {active:()=>adapter.active(actor.identity.pid,actor.identity.creationKey)};
    },
    async stop(row,spec){
      const actor=await readLinuxActor(paths,row);if(!actor)throw Error('No verified Linux generation unit receipt');
      const unit=actor.unit;
      const owned=async()=>{
        const info=await manager.info(unit,props);
        if(info.LoadState==='not-found'&&await emptyCgroup(actor.controlGroup))return false;
        if(info.InvocationID!==actor.invocation||info.ControlGroup!==actor.controlGroup||info.Transient!=='yes'||info.KillMode!=='mixed')throw Error('Linux generation unit identity changed');
        if(Number(info.MainPID)>0){const seen=await observe(info,spec,unit);if(!seen||!sameLinuxIdentity(seen.identity,actor.identity))throw Error('Linux generation birth changed');}
        return true;
      };
      if(!await owned())return {mode:'gone'};
      let grace;
      if(adapter.active(actor.identity.pid,actor.identity.creationKey))try{grace=await requestDshShutdown(paths,row);}catch{}
      if(grace?.ack){const end=performance.now()+8000;while(performance.now()<end){if(await emptyCgroup(actor.controlGroup))return {mode:'graceful'};await delay(100);}}
      if(!await owned())return {mode:grace?.ack?'graceful':'gone'};
      await manager.ctl(['stop','--',unit],{timeout:12000});
      if(!await emptyCgroup(actor.controlGroup))throw Error('Linux generation still has live processes');
      return {mode:'forced'};
    },
    allowRecovery(){lastChecked=null;},
    retire(row){if(cached?.generation===row.launch.generation)cached=null;},close(){closed=true;cached=null;},
  };
}
