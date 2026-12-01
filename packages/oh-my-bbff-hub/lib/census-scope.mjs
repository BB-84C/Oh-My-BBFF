import {AsyncLocalStorage} from 'node:async_hooks';

/** Bound process and listener reads to a single native sample during a steady tick only. */
export function censusScope(native){
  const scope=new AsyncLocalStorage();
  const adapter={...native,
    inventory:()=>scope.getStore()?.sample??native.inventory(),
    inspect:pid=>{const s=scope.getStore();return s?s.processes.get(pid)??null:native.inspect(pid);},
    listener:port=>{
      const s=scope.getStore();if(!s)return native.listener(port);
      if(!Object.hasOwn(s.sample.listeners,port))throw Error('Port was not in the current Hub census');
      const actor=s.sample.listeners[port];if(actor===-1)throw Error('Ambiguous port ownership');return actor;
    },
  };
  let latest;
  return {adapter,fresh:fn=>scope.exit(fn),async sample(ports,fn){
    if(!native.census)return fn();
    const sample=await native.census([...new Set(ports.filter(p=>Number.isInteger(p)&&p>0))]);
    if(!Array.isArray(sample.processes)||!sample.listeners)throw Error('Incomplete native Hub census');
    const identities=[...sample.processes,...(sample.self?[sample.self]:[])];
    latest={at:Date.now(),sample,processes:new Map(identities.map(p=>[p.pid,p]))};
    return scope.run(latest,fn);
  },passive(fn){
    if(!latest||Date.now()-latest.at>45000)throw Error('Waiting for the next native Hub census');
    return scope.run(latest,fn);
  }};
}
