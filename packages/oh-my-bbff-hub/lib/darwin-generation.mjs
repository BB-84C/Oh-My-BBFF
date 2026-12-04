import {lstat,open,readFile,unlink,writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {actorReceipt} from './generation-handle.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {darwinLabel,renderLaunchAgent} from './darwin-launchd.mjs';
import {darwinPath} from './darwin-platform.mjs';
import {sameDarwinIdentity} from './darwin-native.mjs';
import {requestDshShutdown} from './native-stop.mjs';

const unknown={state:'unknown',reason:'macOS generation ownership is not verified'}, gone={state:'gone',code:'PROCESS_EXITED'};
const digest=b=>createHash('sha256').update(b).digest('hex');
const plistFile=(paths,gen)=>paths.generation(gen).receipt.replace(/\.json$/,'.launchd.plist');
async function privateBytes(file,limit){
  try{
    const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const s=await fd.stat();if(!s.isFile()||s.uid!==process.getuid()||s.nlink!==1||s.mode&0o077||s.size>limit)throw Error('Unverified macOS generation file');return await fd.readFile();}
    finally{await fd.close();}
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
}
const binding=(paths,row,value)=>{
  if(value?.platform!=='darwin'||value.version!==2||value.generation!==row.launch.generation||value.specDigest!==row.launch.specDigest||value.label!==darwinLabel('dsh',paths.home,value.generation)||!value.identity||!sameDarwinIdentity(value.identity,row.process??value.identity)||!/^[a-f0-9]{64}$/.test(value.plistSha??''))throw Error('Invalid macOS generation receipt');
  return value;
};
export async function readDarwinActor(paths,row){
  const b=await privateBytes(actorReceipt(paths,row.launch.generation),32768);return b?binding(paths,row,JSON.parse(b)):null;
}
export function darwinGenerations({paths,adapter,matches,graceful=requestDshShutdown,readActor=readDarwinActor,readBytes=privateBytes}){
  const {manager}=adapter;let cached=null,watcher=null,closed=false,checked=null;
  const labelFor=gen=>darwinLabel('dsh',paths.home,gen);
  const replace=(value,watch)=>{watcher?.close();cached=value;watcher=watch;};
  async function observe(info,spec,plist,value){
    if(!info)return null;
    const label=labelFor(spec.generation);
    if(info.runs>1||info.path!==plist||info.program!==spec.exe)throw Error('macOS generation label binding changed');
    if(!info.pid){if(info.runs===1&&info.state==='not running')return null;throw Error('macOS generation has not reached a verifiable state');}
    const identity=await adapter.inspect(info.pid);
    if(info.runs!==1||!identity||identity.ownerId!==`uid:${manager.uid}`||!matches(identity,spec)||value&&!sameDarwinIdentity(identity,value.identity))throw Error('macOS generation birth differs from the saved launch');
    return identity;
  }
  async function persist(spec,identity,plistSha){
    const watcher=adapter.watch(identity.pid,identity.creationKey);
    if(!watcher?.active()){watcher?.close();throw Error('macOS generation exited before recording custody');}
    const value={version:2,platform:'darwin',generation:spec.generation,specDigest:spec.digest,label:labelFor(spec.generation),plistSha,identity};
    try{await writeFileAtomic(actorReceipt(paths,spec.generation),JSON.stringify(value)+'\n');replace(value,watcher);return identity;}
    catch(e){watcher.close();throw e;}
  }
  async function verifiedPlist(spec,value){
    const file=plistFile(paths,spec.generation), raw=await readBytes(file,128*1024);
    if(!raw||value&&digest(raw)!==value.plistSha)throw Error('macOS generation plist changed or went missing');
    return {file,hash:digest(raw)};
  }
  async function waitGone(identity,watch,ms){
    const end=performance.now()+ms;
    while(performance.now()<end){if(watch?!watch.active():!await adapter.active(identity.pid,identity.creationKey))return true;await delay(100);}
    return false;
  }
  return {
    async spawn(spec,env){
      const gen=spec.generation, label=labelFor(gen), file=plistFile(paths,gen), log=paths.generation(gen).log;
      if(await manager.info(label))throw Error('macOS generation label is already registered');
      const safe={PATH:darwinPath(spec.exe,env.PATH),HOME:manager.userHome,...(env.BBFF_DREAMING_CONTROL_TOKEN?{BBFF_DREAMING_CONTROL_FILE:'1'}:{}),...Object.fromEntries(Object.entries(env).filter(([k])=>['BBFF_SHUTDOWN_ENDPOINT','BBFF_HUB_GENERATION','npm_config_store_dir','DSH_HUB_NAVIGATION','DSH_BOOTSTRAP_ROLE'].includes(k)))};
      const bytes=renderLaunchAgent({label,exe:spec.exe,args:spec.args,home:paths.home,cwd:paths.cwd,log,env:safe,generation:true});
      // No rewrite or second bootstrap of this generation, including after a
      // crash. This exclusive file remains a spent-label marker until cleanup.
      await writeFile(file,bytes,{flag:'wx',mode:0o600});await manager.lint(file);
      await manager.bootstrap(file);
      try{
        const end=performance.now()+2500;
        while(performance.now()<end){
          const info=await manager.info(label);
          if(info?.pid){const identity=await observe(info,spec,file);return await persist(spec,identity,digest(bytes));}
          if(!info||info.runs>1||info.runs===1&&info.state==='not running')break;
          await delay(100);
        }
        throw Error('macOS generation did not acquire an identifiable process');
      }catch(error){
        // Bootstrap success plus an exact once-only label and its approved
        // file is custody here, without trusting the outcome of a PID read.
        const current=await manager.info(label);
        if(current&&current.runs<=1&&current.path===file&&current.program===spec.exe)await manager.bootout(label);
        throw error;
      }
    },
    async adopt(row,spec){
      if(closed)return unknown;
      try{
        let value=cached?.generation===spec.generation?binding(paths,row,cached):await readActor(paths,row);
        if(value){
          if(cached!==value||!watcher){const watch=adapter.watch(value.identity.pid,value.identity.creationKey);if(!watch)return gone;replace(value,watch);}
          if(!watcher.active())return gone;
          const identity=await adapter.inspect(value.identity.pid);
          return sameDarwinIdentity(identity,value.identity)&&matches(identity,spec)?{state:'owned',identity}:unknown;
        }
        // A crash between bootstrap and the actor write may be recovered once
        // by launchd, off the ready/request path. Never substitute a PID guess.
        if(checked===spec.generation)return unknown;checked=spec.generation;
        const info=await manager.info(labelFor(spec.generation));
        if(!info)return gone;
        if(row.process)return unknown;
        const {file,hash}=await verifiedPlist(spec,null), identity=await observe(info,spec,file);
        if(!identity)return gone;
        return {state:'owned',identity:await persist(spec,identity,hash)};
      }catch{return unknown;}
    },
    held(row){
      if(!cached||cached.generation!==row?.launch?.generation||!sameDarwinIdentity(cached.identity,row.process))return null;
      return watcher;
    },
    async stop(row,spec){
      const value=await readActor(paths,row).catch(()=>null), identity=row.process;
      if(!identity||!matches(identity,spec))throw Error('Unverified macOS stop target');
      const {pid,creationKey}=identity, active=()=>adapter.active(pid,creationKey);
      const watched=adapter.watch(pid,creationKey);
      try{
        if(await active()){
          let ack;try{ack=(await graceful(paths,row)).ack;}catch{}
          if(ack&&await waitGone(identity,watched,8000))return {mode:'graceful'};
        }
        if(!value){if(!await active())return {mode:'gone'};throw Error('macOS generation has no verified LaunchAgent custody; hard stop refused.');}
        const {file}=await verifiedPlist(spec,value), label=value.label;
        const live=await observe(await manager.info(label),spec,file,value);
        if(!live){if(await active())throw Error('The saved macOS process is outside its generation job');return {mode:'gone'};}
        try{await manager.kill(label);}catch(error){ // never use a numeric PID or process group
          if(!await active())return {mode:'gone'};
          throw error;
        }
        if(!await waitGone(identity,watched,5000))throw Error('The exact macOS generation did not exit');
        return {mode:'forced',warning:'Detached session children may remain running on macOS.'};
      }finally{watched?.close();}
    },
    allowRecovery(){checked=null;},
    async retire(row){
      const gen=row.launch.generation,label=labelFor(gen), file=plistFile(paths,gen);
      if(cached?.generation===gen)replace(null,null);
      // Confirm the once-only, exited job before unloading it. An unknown or
      // replaced label is left untouched, and is not useful for any new birth.
      const current=await manager.info(label);
      if(current){
        if(current.pid||current.path!==file||current.runs!==1||current.state!=='not running')throw Error('macOS generation job remains active or unverified');
        const value=await readActor(paths,row);
        const {file:checkedFile}=await verifiedPlist({generation:gen},value);
        if(checkedFile!==file)throw Error('Unverified macOS generation job file');
        await manager.bootout(label);
        if(await manager.info(label))throw Error('macOS generation job survived unload');
      }
      // A gone label is not evidence that an arbitrary file is ours.
      const st=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
      if(st){if(!await readBytes(file,128*1024)||dirname(file)!==dirname(paths.generation(gen).receipt))throw Error('Unverified macOS generation file');await unlink(file);}
    },
    close(){closed=true;replace(null,null);},
  };
}
