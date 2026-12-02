import {isInstanceProfile,isV2} from '../state.mjs';
import {isPort} from '../door-contract.mjs';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const bad=()=>Object.assign(Error('Use an exact public HTTP or HTTPS address, with no path, credentials or query.'),{code:'BAD_CONNECTIONS',status:400});
const hostname=/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const loopback=name=>name==='localhost'||name.endsWith('.localhost')||name.startsWith('127.')||name==='0.0.0.0';

export function parsePublicOrigin(value){
  if(typeof value!=='string'||value.length>300||!/^https?:\/\/[a-z0-9.:-]+\/?$/i.test(value))throw bad();
  const u=new URL(value);if(!hostname.test(u.hostname)||loopback(u.hostname)||u.pathname!=='/'||u.port==='0')throw bad();
  return {origin:u.origin,authority:u.host,scheme:u.protocol.slice(0,-1),hostname:u.hostname,entryUrl:u.origin+'/'};
}

/** Public origins are declarations, not verified third-party routes. One Hub
 * entry and one origin per instance per hostname preserve host-only cookies. */
export function normalizeConnections(value={listen:'local',public:[]}){
  if(!object(value)||Object.keys(value).some(k=>!['listen','public','browserPort'].includes(k))||!['local','lan'].includes(value.listen)||!Array.isArray(value.public)||value.public.length>128||value.browserPort!==undefined&&!isPort(value.browserPort))throw bad();
  const hubs=new Map(), identities=new Set(), authorities=new Set(), endpointCounts=new Map();
  const rows=value.public.map(r=>{
    if(!object(r)||!['hub','instance'].includes(r.role)||Object.keys(r).length!==(r.role==='hub'?2:3)||r.role==='hub'&&Object.hasOwn(r,'profile')||r.role==='instance'&&!isInstanceProfile(r.profile))throw bad();
    const route=parsePublicOrigin(r.origin), {origin,authority,hostname,scheme}=route, key=r.role==='hub'?`hub/${hostname}`:`instance/${r.profile}/${hostname}`;
    if(identities.has(key)||authorities.has(authority))throw bad();identities.add(key);authorities.add(authority);
    if(r.role==='hub')hubs.set(hostname,scheme);
    else{const count=(endpointCounts.get(r.profile)??0)+1;if(count>16)throw bad();endpointCounts.set(r.profile,count);}
    return {role:r.role,...(r.role==='instance'?{profile:r.profile}:{}),origin};
  });
  for(const row of rows)if(row.role==='instance'){
    const route=parsePublicOrigin(row.origin);
    if(hubs.get(route.hostname)!==route.scheme)throw Object.assign(Error('Each instance address needs a Hub address with the same hostname and scheme so pairing can work.'),{code:'BAD_CONNECTIONS',status:400});
  }
  return {listen:value.listen,public:rows,...(value.browserPort!==undefined?{browserPort:value.browserPort}:{})};
}

/** Decode already-saved legacy configuration only. Never ask a proxy for state. */
export function readLegacyExposure(legacy){
  if(!object(legacy)||Object.keys(legacy).some(k=>!['hostname','hubHttpsPort','webHttpsPort'].includes(k)))throw bad();
  const host=legacy.hostname, hub=legacy.hubHttpsPort, web=legacy.webHttpsPort??443;
  if(typeof host!=='string'||!/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)||!isPort(hub)||!isPort(web)||hub===web)throw bad();
  return {hostname:host,hubHttpsPort:hub,webHttpsPort:web};
}
export function effectiveConnections({connections,legacy,profile='web'}={},state){
  if(state?.connections!==undefined||connections!==undefined)return normalizeConnections(state?.connections??connections);
  if(!legacy||!state)return normalizeConnections();
  const old=readLegacyExposure(legacy), enabled=!isV2(state)||state.remote?.enabled!==false;
  if(!enabled)return normalizeConnections();
  const origin=port=>`https://${old.hostname}${port===443?'':':'+port}`;
  const hub=state.remote?.hubHttpsPort??old.hubHttpsPort;
  const instances=isV2(state)?Object.entries(state.instances).filter(([,r])=>r.publish?.enabled&&isPort(r.publish.httpsPort)&&isPort(r.publicPort)).map(([key,r])=>[key,r.publish.httpsPort]):[[state.profile??profile,old.webHttpsPort]];
  return normalizeConnections({listen:'local',public:[{role:'hub',origin:origin(hub)},...instances.map(([key,port])=>({role:'instance',profile:key,origin:origin(port)}))]});
}

export function connectionRoutes(connections,instances={}){
  const rows=connections.public.map(r=>({...r,...parsePublicOrigin(r.origin)})).filter(r=>r.role==='hub'||isPort(instances[r.profile]?.publicPort));
  const hubs=rows.filter(r=>r.role==='hub'), instancesAt=(key)=>rows.filter(r=>r.role==='instance'&&r.profile===key);
  const hub=(authority)=>hubs.find(r=>r.authority===authority)??null;
  const instance=(key,authority)=>{
    const host=authority===undefined?null:hub(authority)?.hostname;if(authority!==undefined&&!host)return null;
    const row=instancesAt(key).find(r=>!host||r.hostname===host);if(!row)return null;
    return {...row,entryUrl:hubs.find(r=>r.hostname===row.hostname).entryUrl};
  };
  const endpoint=(key,authority)=>{const row=instancesAt(key).find(r=>r.authority===authority);return row?{...row,entryUrl:hubs.find(r=>r.hostname===row.hostname).entryUrl}:null;};
  return {hub,instance,endpoint,primary:hubs[0]??null,authorities:key=>[...new Set(instancesAt(key).map(r=>r.hostname))],publicRows:rows};
}
export const requiresDoorV2=c=>c.listen==='lan'||c.public.filter(r=>r.role==='hub').length>1||c.public.some(r=>r.origin.startsWith('http:'));

export function browserBinding(connections,controlPort){
  const port=connections.browserPort??controlPort, host=connections.listen==='lan'?'0.0.0.0':'127.0.0.1';
  if(host==='0.0.0.0'&&port===controlPort)throw Object.assign(Error('Choose a browser port different from the private control port for LAN access.'),{code:'BROWSER_PORT_REQUIRED',status:400});
  return {host,port,separate:port!==controlPort};
}
