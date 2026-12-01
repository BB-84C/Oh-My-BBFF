import {watch} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {basename,dirname} from 'node:path';

const seal=s=>`${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

/** A bounded, stat-gated reader. Watch is a hint, not a correctness dependency. */
export function privateSnapshot(file,{parse,accept=()=>{},limit=2**20,interval=500,now=()=>performance.now()}={}){
  let latest=null, fingerprint=null, unknownSince=null, flight=null, dirty=false, watcher,timer,closed=false;
  const invalidate=()=>{dirty=true;void refresh();};
  function refresh({force=false}={}){
    if(closed)return Promise.resolve(null);
    if(force)dirty=true;
    if(flight)return flight;
    flight=(async()=>{
      const forced=dirty;dirty=false;
      try{
        const before=await lstat(file,{bigint:true});
        if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size>BigInt(limit))throw Error('Unsafe private snapshot');
        const observed=seal(before);
        if(!forced&&observed===fingerprint&&unknownSince===null)return latest;
        const fd=await open(file,'r');let next;
        try{
          if(seal(await fd.stat({bigint:true}))!==observed)throw Error('Snapshot changed during open');
          const bytes=Buffer.alloc(Number(before.size)+1);let used=0;
          while(used<bytes.length){const {bytesRead}=await fd.read(bytes,used,bytes.length-used,used);if(!bytesRead)break;used+=bytesRead;}
          if(used!==Number(before.size)||seal(await fd.stat({bigint:true}))!==observed)throw Error('Snapshot changed during read');
          next=parse(JSON.parse(bytes.toString('utf8',0,used)));
        }finally{await fd.close();}
        if(closed)return null;
        accept(next);latest=next;fingerprint=observed;unknownSince=null;return latest;
      }catch{unknownSince??=now();return null;}
    })().finally(()=>{flight=null;if(dirty&&!closed)void refresh();});
    return flight;
  }
  function start(){
    if(timer||closed)return;
    timer=setInterval(()=>void refresh(),interval);timer.unref();
    try{watcher=watch(dirname(file),{persistent:false},(_event,name)=>{if(name===null||String(name).toLowerCase()===basename(file).toLowerCase())invalidate();});watcher.on('error',()=>watcher?.close());}catch{/* fallback poll observes the next complete snapshot */}
    void refresh({force:true});
  }
  return {refresh,start,current:()=>latest,unknownFor:()=>unknownSince===null?0:now()-unknownSince,unknown:()=>unknownSince!==null,async close(){closed=true;clearInterval(timer);watcher?.close();await flight;}};
}
