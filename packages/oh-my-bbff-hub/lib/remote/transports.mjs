import { createTunnelClient } from './relay-tunnel.mjs';
import { BACKEND_RESERVED_PORTS } from '../hub-paths.js';

const idPattern=/^[a-z0-9-]{1,32}$/;
const validPort=n=>Number.isInteger(n)&&n>0&&n<=65535;

// Based on mobile-common's `tailscale serve --bg --https` path. No process spawn here.
export function tailscalePlan({hostname,hubHttpsPort,webHttpsPort=443,hubPort,webPort}){
  if(typeof hostname!=='string'||!/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(hostname)||![hubHttpsPort,webHttpsPort,hubPort,webPort].every(validPort)||hubHttpsPort===webHttpsPort||hubPort===webPort)throw Error('Invalid Tailscale Serve plan');
  const row=(tls,port)=>({authority:hostname+(tls===443?'':':'+tls),args:['serve','--bg',`--https=${tls}`,`http://127.0.0.1:${port}`]});
  return {hub:row(hubHttpsPort,hubPort),web:row(webHttpsPort,webPort)};
}

export async function registerRelay(config,profiles,{fetchImpl=fetch}={}){
  const {machine,instanceToken}=config??{}, base=new URL(config?.url??'');
  if(!idPattern.test(machine??'')||typeof instanceToken!=='string'||!/^[\da-f]{64}$/i.test(instanceToken)||base.username||base.password||base.pathname!=='/'||base.search||base.hash||!(base.protocol==='https:'||base.protocol==='http:'&&base.hostname==='127.0.0.1'))throw Error('Invalid relay configuration');
  let r;
  try{r=await fetchImpl(new URL('/relay/api/hub/routes',base),{method:'POST',redirect:'manual',headers:{'Content-Type':'application/json',Authorization:`Bearer ${instanceToken}`},body:JSON.stringify({machine,profiles}),signal:AbortSignal.timeout(8000)});}
  catch{throw Error('Relay route registration unavailable');}
  if(!r.ok)throw Error(`Relay route registration failed (${r.status})`);
  const {routes}=await r.json();const seen=new Set();const selected=Object.create(null);
  for(const profile of profiles){
    const v=routes?.[profile];const u=new URL(v?.origin??'');
    if(!/^bbff-[a-f0-9]{32}$/.test(v?.id??'')||u.origin!==v.origin||u.hostname!==base.hostname||u.protocol!==base.protocol||u.origin===base.origin||!u.port||BACKEND_RESERVED_PORTS.includes(Number(u.port))||seen.has(u.origin))throw Error('Invalid assigned relay origin');
    seen.add(u.origin);selected[profile]={id:v.id,origin:u.origin,authority:u.host,scheme:u.protocol.slice(0,-1)};
  }
  return selected;
}

export function startRelayRoutes(config,routes,targets,onStatus){
  const active=[];
  try{
    for(const [profile,route] of Object.entries(routes)){
      const tunnel=createTunnelClient({config:{relay:{url:config.url,instanceToken:config.instanceToken,instanceId:route.id,displayName:`${config.machine}-${profile}`}},targetPort:targets[profile],authority:route.authority,log:{log(){},error(){}},writeStatus:s=>onStatus?.(profile,s.connected)});
      active.push(tunnel.start());
    }
  }catch(e){for(const h of active)h.stop();throw e;}
  return {stop(){for(const h of active)h.stop();}};
}
