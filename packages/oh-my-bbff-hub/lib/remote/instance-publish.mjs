import {inPortRanges} from '../public-ports.mjs';
import {isPort} from '../door-contract.mjs';
import {effectiveConnections,normalizeConnections,parsePublicOrigin} from './connections.mjs';

const slots=Object.freeze([443,2053,2083,2087,2096,8443]);
const refuse=(code,message)=>Object.assign(Error(message),{code,status:409});
const originPort=r=>{const u=new URL(r.origin);return Number(u.port|| (u.protocol==='https:'?443:80));};

export async function planInstancePublish({state,config,profile,enabled,policy,probe,doorPort}){
  const current=effectiveConnections(config,state), row=state.instances[profile];
  const owned=current.public.filter(r=>r.role==='instance'&&r.profile===profile);
  const rest=current.public.filter(r=>!owned.includes(r));
  const assigned=row.publish.httpsPort??(owned.find(r=>r.origin.startsWith('https:'))?originPort(owned.find(r=>r.origin.startsWith('https:'))):null);
  if(!enabled)return {connections:normalizeConnections({...current,public:rest}),publish:{enabled:false,httpsPort:assigned}};
  if(!isPort(row.publicPort))throw refuse('PUBLISH_LISTENER_REQUIRED','Assign a local listening port before turning on paired-device access.');
  const hubs=rest.filter(r=>r.role==='hub'&&r.origin.startsWith('https:'));
  if(!hubs.length)throw refuse('PUBLISH_HTTPS_REQUIRED','Declare an HTTPS Hub address in Connections first.');
  if(owned.length&&row.publish.enabled)return {connections:current,publish:row.publish};
  const used=new Set([state.hubPort,state.remote?.hubHttpsPort,state.worker?.backendPort,current.browserPort,doorPort,
    ...rest.map(originPort),...Object.entries(state.instances).flatMap(([k,r])=>[r.publicPort,r.backendPort,...(k===profile?[]:[r.publish.httpsPort])])]);
  const {excluded}=await policy();
  const available=p=>!used.has(p)&&!inPortRanges(p,excluded);
  let httpsPort=assigned;
  if(httpsPort!==null){
    // An external proxy might already serve the saved assignment. This Hub
    // does not bind the HTTPS endpoint or reallocate it when toggled off.
    if(!available(httpsPort))throw refuse('PUBLISH_PORT_UNAVAILABLE','The saved HTTPS port now conflicts with another address or an excluded port.');
  }else for(const p of slots){if(available(p)&&await probe(p)){httpsPort=p;break;}}
  if(httpsPort===null)throw refuse('PUBLISH_PORT_UNAVAILABLE','No free HTTPS port in the paired-device port pool.');
  const entries=hubs.map(r=>{const {hostname}=parsePublicOrigin(r.origin);
    return {role:'instance',profile,origin:`https://${hostname}${httpsPort===443?'':`:${httpsPort}`}`};
  });
  return {connections:normalizeConnections({...current,public:[...rest,...entries]}),publish:{enabled:true,httpsPort}};
}
