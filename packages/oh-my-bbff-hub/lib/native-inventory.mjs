import {legacyTicks} from './native-handle.mjs';
const argv=line=>[...(line??'').matchAll(/"([^"\r\n]*)"|([^\s"]+)/g)].map(m=>m[1]??m[2]);
const directBin=p=>typeof p==='string'&&/[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.test(p);

export function servingDsh(row){
  const args=argv(row.commandLine), portable=/[\\/]dsh\.exe$/i.test(row.executable??'');
  const entry=portable?0:args.findIndex(directBin);
  if(entry<0)return false;
  const cli=args.slice(entry+1);
  // --dump-config and --version explicitly don't open a server.
  if(cli.some(x=>x==='--dump-config'||x==='--version'||x==='--help'))return false;
  return cli.some(x=>x==='web'||x==='--port'||x.startsWith('--port='));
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
