import {lstat,open,unlink,writeFile,mkdir,rmdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {dirname,join} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {actorReceipt} from './generation-handle.mjs';
import {writeFileAtomic} from './atomic.mjs';
import {darwinLabel,renderLaunchAgent,launchNotVerified,launchCleanupUnverified} from './darwin-launchd.mjs';
import {portIsFree} from './service.mjs';
import {darwinPath} from './darwin-platform.mjs';
import {sameDarwinIdentity} from './darwin-native.mjs';
import {requestDshShutdown} from './native-stop.mjs';

const unknown={state:'unknown',reason:'macOS generation ownership is not verified'}, gone={state:'gone',code:'PROCESS_EXITED'};
const digest=b=>createHash('sha256').update(b).digest('hex');
const plistFile=(paths,gen)=>paths.generation(gen).receipt.replace(/\.json$/,'.launchd.plist');
const generationDir=(paths,gen)=>join(dirname(paths.generation(gen).receipt),'.darwin-launch-'+gen);
const slotFile=(paths,gen)=>join(generationDir(paths,gen),'slot.json');
const intentFile=(paths,gen)=>join(generationDir(paths,gen),'intent.json');
async function privateBytes(file,limit){
  try{
    const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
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
export function darwinGenerations({paths,adapter,matches,graceful=requestDshShutdown,readActor=readDarwinActor,readBytes=privateBytes,spawnTimeoutMs=25000,stopTimeoutMs=8000,free=portIsFree,pause=delay}){
  const {manager}=adapter;let cached=null,watcher=null,closed=false,checked=null;
  const labelFor=gen=>darwinLabel('dsh',paths.home,gen);
  const replace=(value,watch)=>{watcher?.close();cached=value;watcher=watch;};
  async function observe(spec,value){
    const raw=await readBytes(slotFile(paths,spec.generation),2048);
    if(raw===null||raw.length===0)return null;
    const slot=JSON.parse(raw);
    if(slot?.label!==labelFor(spec.generation)||slot.generation!==spec.generation||slot.ppid!==1||!Number.isSafeInteger(slot.pid)||slot.pid<=1)throw Error('Unverified macOS generation slot');
    const identity=await adapter.inspect(slot.pid);
    if(!identity)return null;
    if(identity.pid!==slot.pid||identity.parentPid!==1||identity.ownerId!==`uid:${manager.uid}`||!matches(identity,spec)||value&&!sameDarwinIdentity(identity,value.identity))throw Error('macOS generation birth differs from the saved launch');
    return identity;
  }
  async function verifyLabel(gen,expectedDigest){
    await adapter.privateDirectory(generationDir(paths,gen));
    const approve=await readBytes(intentFile(paths,gen),2048), bytes=await readBytes(plistFile(paths,gen),128*1024);
    if(!approve||!bytes)throw Error('macOS generation has no verified label custody');
    const proof=JSON.parse(approve);
    if(proof?.generation!==gen||proof.label!==labelFor(gen)||proof.plistSha!==digest(bytes)||proof.specDigest!==expectedDigest)throw Error('macOS generation label proof changed');
    return proof.plistSha;
  }
  async function unload(gen,expectedDigest,{port,identity,expectedSha}={}){
    const sha=await verifyLabel(gen,expectedDigest);
    if(expectedSha&&sha!==expectedSha)throw Error('macOS generation label does not match its process receipt');
    const label=labelFor(gen);
    if(await manager.exists(label))await manager.bootout(label);
    if(await manager.exists(label))throw Error('macOS generation job survived unload');
    const end=performance.now()+stopTimeoutMs;
    do{
      if((!identity||!await adapter.active(identity.pid,identity.creationKey))&&(port===undefined||await free(port)))return;
      await pause(100);
    }while(performance.now()<end);
    throw Error('The exact macOS generation or listener did not stop');
  }
  async function persist(spec,identity,plistSha){
    const watcher=adapter.watch(identity.pid,identity.creationKey);
    if(!watcher?.active()){watcher?.close();throw Error('macOS generation exited before recording custody');}
    const value={version:2,platform:'darwin',generation:spec.generation,specDigest:spec.digest,label:labelFor(spec.generation),plistSha,identity};
    try{await writeFileAtomic(actorReceipt(paths,spec.generation),JSON.stringify(value)+'\n');replace(value,watcher);return identity;}
    catch(e){watcher.close();throw e;}
  }
  async function waitGone(identity,watch,ms){
    const end=performance.now()+ms;
    while(performance.now()<end){if(watch?!watch.active():!await adapter.active(identity.pid,identity.creationKey))return true;await pause(100);}
    return false;
  }
  return {
    async spawn(spec,env){
      const gen=spec.generation,label=labelFor(gen),file=plistFile(paths,gen),log=paths.generation(gen).log;
      if(await manager.exists(label))throw Error('macOS generation label is already registered');
      const safe={PATH:darwinPath(spec.exe,env.PATH),HOME:manager.userHome,...(env.BBFF_DREAMING_CONTROL_TOKEN?{BBFF_DREAMING_CONTROL_FILE:'1'}:{}),...Object.fromEntries(Object.entries(env).filter(([k])=>['BBFF_SHUTDOWN_ENDPOINT','npm_config_store_dir','DSH_HUB_NAVIGATION','DSH_BOOTSTRAP_ROLE'].includes(k))),BBFF_HUB_GENERATION:gen,BBFF_LAUNCHD_LABEL:label,BBFF_DARWIN_SPAWN_SLOT:slotFile(paths,gen)};
      const bytes=renderLaunchAgent({label,exe:spec.exe,args:spec.args,home:paths.home,cwd:paths.cwd,log,env:safe,generation:true}),plistSha=digest(bytes);
      const dir=generationDir(paths,gen), intent=intentFile(paths,gen);
      await mkdir(dir,{mode:0o700});
      let written=false, identity;
      try{
        await adapter.privateDirectory(dir);
        await writeFile(file,bytes,{flag:'wx',mode:0o600});written=true;
        await manager.lint(file);
        // This private, exclusive intent precedes the first bootstrap. Label
        // custody expires with the generation, not with a process birth.
        await writeFile(intent,JSON.stringify({label,generation:gen,plistSha,specDigest:spec.digest})+'\n',{flag:'wx',mode:0o600});
      }catch(error){
        if(written)await unlink(file);
        await rmdir(dir);
        throw error;
      }
      try{
        await manager.bootstrap(file);
        const end=performance.now()+spawnTimeoutMs;
        do{
          try{identity=await observe(spec);}catch(e){if(!(e instanceof SyntaxError))throw launchNotVerified();}
          if(identity){
            try{return await persist(spec,identity,plistSha);}catch{throw launchNotVerified();}
          }
          await pause(100);
        }while(performance.now()<end);
        throw launchNotVerified();
      }catch(error){
        try{
          identity??=await observe(spec).catch(()=>null);
          await unload(gen,spec.digest,{port:spec.port,identity,expectedSha:plistSha});
        }catch{throw launchCleanupUnverified(error);}
        throw error;
      }
    },
    async adopt(row,spec){
      if(closed)return unknown;
      try{
        const value=cached?.generation===spec.generation?binding(paths,row,cached):await readActor(paths,row);
        if(value){
          if(cached!==value||!watcher){
            const watch=adapter.watch(value.identity.pid,value.identity.creationKey);
            if(!watch)return gone;
            try{
              const sha=await verifyLabel(spec.generation,spec.digest);
              if(sha!==value.plistSha||!await observe(spec,value))return unknown;
              replace(value,watch);
            }finally{if(watcher!==watch)watch.close();}
          }
          if(!watcher.active())return gone;
          const identity=await adapter.inspect(value.identity.pid);
          if(!identity)return gone;
          return sameDarwinIdentity(identity,value.identity)&&identity.parentPid===1&&matches(identity,spec)?{state:'owned',identity}:unknown;
        }
        // Crash recovery is a single lifecycle action, not a launchctl or slot poll.
        if(checked===spec.generation)return unknown;checked=spec.generation;
        if(!await manager.exists(labelFor(spec.generation)))return gone;
        const plistSha=await verifyLabel(spec.generation,spec.digest);
        const identity=await observe(spec).catch(()=>null);
        if(identity&&!row.process)return {state:'owned',identity:await persist(spec,identity,plistSha)};
        if(row.process&&await adapter.active(row.process.pid,row.process.creationKey))return unknown;
        await unload(spec.generation,spec.digest,{port:spec.port,identity});return gone;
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
        const live=await observe(spec,value);
        if(!live&&await active())throw Error('The saved macOS process is outside its generation job');
        await unload(spec.generation,spec.digest,{port:spec.port,identity,expectedSha:value.plistSha});
        return live?{mode:'forced',warning:'Detached session children may remain running on macOS.'}:{mode:'gone'};
      }finally{watched?.close();}
    },
    async abortStartup(row,spec){
      const reason=launchNotVerified();
      try{await unload(spec.generation,spec.digest,{port:spec.port,identity:row.process});}
      catch{throw launchCleanupUnverified(reason);}
    },
    allowRecovery(){checked=null;},
    async retire(row){
      const gen=row.launch.generation,label=labelFor(gen), file=plistFile(paths,gen);
      if(cached?.generation===gen)replace(null,null);
      if(row.process&&await adapter.active(row.process.pid,row.process.creationKey))throw Error('macOS generation is still active');
      if(await manager.exists(label)){
        await unload(gen,row.launch.specDigest,{port:row.backendPort??undefined,identity:row.process});
      }
      // A gone label is not evidence that an arbitrary file is ours.
      const st=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
      if(st){await verifyLabel(gen,row.launch.specDigest);await unlink(file);}
      const dir=generationDir(paths,gen), dirStat=await lstat(dir).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
      if(dirStat){
        await adapter.privateDirectory(dir);
        for(const f of [slotFile(paths,gen),intentFile(paths,gen)])if(await readBytes(f,2048))await unlink(f);
        await rmdir(dir);
      }
    },
    close(){closed=true;replace(null,null);},
  };
}
