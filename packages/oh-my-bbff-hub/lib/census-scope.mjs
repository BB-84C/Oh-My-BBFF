import {AsyncLocalStorage} from 'node:async_hooks';

/** Bound process and listener reads to a single native sample during a steady tick only. */
export function censusScope(native){
  const scope=new AsyncLocalStorage();
  const adapter={...native,
    inventory:()=>scope.getStore()?.sample??native.inventory(),
    observationStartedAt:()=>scope.getStore()?.startedAt,
    inspect:pid=>{const s=scope.getStore();if(!s)return native.inspect(pid);
      if(s.sample.uninspectablePids?.includes(pid))throw Error('Process identity is not available in the Hub census');
      return s.processes.get(pid)??null;
    },
    listener:port=>{
      const s=scope.getStore();if(!s)return native.listener(port);
      if(!Object.hasOwn(s.sample.listeners,port))throw Error('Port was not in the current Hub census');
      const actor=s.sample.listeners[port];if(actor===-1)throw Error('Ambiguous port ownership');return actor;
    },
  };
  let latest, failed=false;
  const stale=()=>!!native.census&&(failed||!latest||Date.now()-latest.at>45000);
  return {adapter,fresh:fn=>scope.exit(fn),status:()=>({stale:stale(),checkedAt:latest?.at??null}),async sample(ports,fn){
    if(!native.census)return fn();
    let sample;
    const startedAt=Date.now();
    try{
      const wanted=[...new Set(ports.filter(p=>Number.isInteger(p)&&p>0))];
      sample=await native.census(wanted);
      if(!Array.isArray(sample?.processes)||!sample.ownerId||!sample.sessionId||!sample.listeners||wanted.some(p=>!Object.hasOwn(sample.listeners,p)))throw Error('Incomplete native Hub census');
    }catch(e){failed=true;throw e;}
    const identities=[...sample.processes,...(sample.self?[sample.self]:[])];
    latest={at:Date.now(),startedAt,sample,processes:new Map(identities.map(p=>[p.pid,p]))};failed=false;
    // No caller (including supervisor actions) runs on a failed sample.
    return scope.run(latest,fn);
  },passive(fn){
    if(!latest||Date.now()-latest.at>45000)throw Error('Waiting for the next native Hub census');
    return scope.run(latest,fn);
  }};
}
