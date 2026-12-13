import {inPortRanges} from '../public-ports.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {browserBinding,effectiveConnections,normalizeConnections,requiresDoorV2} from './connections.mjs';
import {BACKEND_RESERVED_PORTS} from '../hub-paths.js';
import {isPort} from '../door-contract.mjs';

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const refuse=(code,message,status=409)=>Object.assign(Error(message),{code,status});
const exact=(x,keys)=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));

export function connectionSettings({snapshot,config,doorVersion,controlPort,portAvailable,prepareBrowser,commit,waitForRoutes,portPolicy=async()=>({dynamic:[]}),now=Date.now}){
  const plans=new Map(), digest=s=>hash([effectiveConnections(config,s),Object.entries(s.instances).map(([k,r])=>[k,r.publicPort,r.backendPort]),s.worker?.backendPort]);
  function view(){
    const s=snapshot(), current=effectiveConnections(config,s);
    return {...current,revision:digest(s),ports:{hub:browserBinding(current,controlPort).port,instances:Object.entries(s.instances).map(([profile,r])=>({profile,port:r.publicPort}))}};
  }
  function validate(selected,ports,s){
    const settings=normalizeConnections(selected), bind=browserBinding(settings,controlPort);
    if(!Array.isArray(ports)||ports.length!==Object.keys(s.instances).length||bind.port!==controlPort&&BACKEND_RESERVED_PORTS.includes(bind.port))throw refuse('BAD_CONNECTIONS','Use a different browser port.',400);
    const expected=new Set(Object.keys(s.instances)), used=new Set([controlPort,bind.port,s.worker?.backendPort,...Object.values(s.instances).map(r=>r.backendPort)]), byName=Object.create(null);
    for(const row of ports){
      if(!exact(row,['profile','port'])||!expected.delete(row.profile)||!isPort(row.port)||used.has(row.port)||BACKEND_RESERVED_PORTS.includes(row.port)&&row.port!==(row.profile===s.escapeProfile?3080:-1))throw refuse('BAD_CONNECTIONS','Each profile needs a distinct, unreserved listening port.',400);
      byName[row.profile]=row.port;used.add(row.port);
    }
    if(settings.public.some(r=>r.role==='instance'&&!Object.hasOwn(byName,r.profile)))throw refuse('BAD_CONNECTIONS','Choose a registered profile for each instance address.',400);
    return {settings,bind,ports:byName};
  }
  async function probe(next,prior){
    if(next.bind.separate&&(next.bind.port!==prior.bind.port||next.bind.host!==prior.bind.host)&&!await portAvailable(next.bind.port,next.bind.host))throw refuse('PORT_CONFLICT','The browser listening port is already in use.');
    for(const [key,port] of Object.entries(next.ports))if(port!==prior.ports[key]&&!await portAvailable(port,next.bind.host))throw refuse('PORT_CONFLICT',`The selected port for ${key} is already in use.`);
  }
  return {
    view,
    async preview(input,actor){
      if(!exact(input,['connections','ports','expectedRevision'])||typeof actor!=='string')throw refuse('BAD_CONNECTIONS','Review a connection change first.',400);
      const s=snapshot(), stamp=digest(s);if(input.expectedRevision!==stamp)throw refuse('STALE_PLAN','The listening configuration changed. Review it again.');
      const current=effectiveConnections(config,s), prior={settings:current,bind:browserBinding(current,controlPort),ports:Object.fromEntries(Object.entries(s.instances).map(([k,r])=>[k,r.publicPort]))};
      const next=validate(input.connections,input.ports,s);await probe(next,prior);
      const recycleDoor=requiresDoorV2(next.settings)&&doorVersion()!==2;
      const dropped=Object.keys(next.ports).filter(k=>next.ports[k]!==prior.ports[k]);
      const changedBrowser=next.bind.port!==prior.bind.port||next.bind.host!==prior.bind.host;
      const policy=await portPolicy().catch(()=>null);
      const dynamicPorts=policy?[...new Set([...dropped.map(k=>next.ports[k]),...(changedBrowser&&next.bind.separate?[next.bind.port]:[])])].filter(p=>inPortRanges(p,policy.dynamic)):[];
      for(const [id,p] of plans)if(p.until<=now())plans.delete(id);
      if(plans.size>=32)throw refuse('ACTION_PENDING','Too many unconfirmed connection changes.');
      const unencrypted=next.settings.public.some(r=>r.origin.startsWith('http:'));
      const planId=randomUUID();plans.set(planId,{actor,stamp,prior,next,recycleDoor,unencrypted,until:now()+90000});
      return {planId,recycleDoor,dropped,changedBrowser,unencrypted,dynamicPorts,connections:next.settings,ports:next.ports};
    },
    take({planId,confirm,confirmUnencrypted},actor){
      const p=plans.get(planId);if(confirm!==true||!p||p.actor!==actor||p.until<=now())throw refuse('STALE_PLAN','Review and confirm the current connection change.');
      if(p.unencrypted&&confirmUnencrypted!==true)throw refuse('HTTP_CONFIRMATION_REQUIRED','Confirm that device cookies will travel unencrypted on the HTTP address.',400);
      plans.delete(planId);
      return async()=>{
        if(digest(snapshot())!==p.stamp)throw refuse('STALE_PLAN','The listening configuration changed. Review it again.');
        await probe(p.next,p.prior);
        const staged=await prepareBrowser(p.next.bind,p.prior.bind);let changed=false;
        try{await commit(p.next,p.stamp,digest);changed=true;await waitForRoutes(p.next,{recycleDoor:p.recycleDoor,previous:p.prior});await staged.activate();}
        catch(e){
          await staged.discard();
          if(changed)try{await commit(p.prior);await waitForRoutes(p.prior,{recycleDoor:false,previous:p.next});}
          catch{throw refuse('CONNECTION_RECOVERY_REQUIRED','The previous listener could not be verified. Check the local connection configuration.');}
          throw e;
        }
      };
    }
  };
}
