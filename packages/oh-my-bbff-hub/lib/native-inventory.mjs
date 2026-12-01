import {legacyTicks} from './native-handle.mjs';
import {isHubProfile} from './hub-paths.js';
const argv=line=>[...(line??'').matchAll(/"([^"\r\n]*)"|([^\s"]+)/g)].map(m=>m[1]??m[2]);
const directBin=p=>typeof p==='string'&&/[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(p);

export function commandInvocation(argv){
  const args=argv.slice();
  const profile=args[0]==='--profile'?args.splice(0,2)[1]:args.shift();
  if(profile!=='bbff-hub')return null;
  const command=args.shift();
  if(command==='setup'&&(args.length===0||args.length===2&&args[0]==='--profile'&&isHubProfile(args[1])))return command;
  if(((command==='status'||command==='uninstall')&&args.length===0)||(command==='pair'&&args.length===1&&args[0]&&!args[0].startsWith('-')))return command;
  return null;
}

export function servingDsh(row){
  const args=argv(row.commandLine), portable=/[\\/]dsh\.exe$/i.test(row.executable??'');
  const entry=portable?0:args.findIndex(directBin);
  if(entry<0)return false;
  const cli=args.slice(entry+1);
  if(entry<=1&&commandInvocation(cli))return false;
  // Web is the default: `dsh re`, `dsh --profile re`, and no args
  // all serve. Admit only known non-serving forms, not an inferred port.
  let positional;
  for(let i=0;i<cli.length;i++){
    const a=cli[i];
    if(['--dump-config','--version','--help','-V','-h'].includes(a))return false;
    if(['--profile','--patch','--from-default-profile'].includes(a)){i++;continue;}
    if(!a.startsWith('-')&&positional===undefined)positional=a;
  }
  return positional!=='plugin';
}

export function nativeInventory(handles,reason='offline',self=process.pid){
  const raw=handles.scan(reason), byPid=new Map(raw.map(r=>[r.pid,r])), parents=new Map(), processes=[], uninspectablePids=[];
  const birth=pid=>{
    if(parents.has(pid))return parents.get(pid);
    const p=byPid.get(pid);if(!p)return null;
    let h;try{h=handles.open(pid);if(!h?.active())return null;
      const row={pid,parentPid:p.parentPid,creationKey:legacyTicks(h.filetime)};parents.set(pid,row);return row;
    }catch{return null;}finally{h?.close();}
  };
  const me=handles.open(self);let context;try{context=me?.metadata();}finally{me?.close();}
  if(!context?.sessionId||!context.ownerId)throw Error('An interactive Windows login is required');
  for(const p of raw){
    if(p.pid===self||!/^(?:node|dsh)\.exe$/i.test(p.image))continue;
    let h, row;
    try{
      h=handles.open(p.pid);if(!h?.active())continue;
      row={...h.metadata(),parentPid:p.parentPid};
    }catch{
      // A portable DSH executable that cannot be inspected may be serving.
      if(/^dsh\.exe$/i.test(p.image))uninspectablePids.push(p.pid);
      continue;
    }finally{h?.close();}
    if(!servingDsh(row))continue;
    processes.push(row);parents.set(p.pid,{pid:p.pid,parentPid:p.parentPid,creationKey:row.creationKey});
    const seen=new Set([p.pid]);let next=p.parentPid;
    while(!seen.has(next)){seen.add(next);const a=birth(next);if(!a)break;next=a.parentPid;}
  }
  return {ownerId:context.ownerId,sessionId:context.sessionId,processes,parents:[...parents.values()],uninspectablePids,self:context};
}
