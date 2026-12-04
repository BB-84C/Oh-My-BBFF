// Door-owned transport. Hub pairing and legacy gate edits do not update this bundle.
// Streaming gateway and device socket tracking adapted from dsh-mobile-server/src/gateway.js (MIT).
import http from 'node:http';
import {isLocalDevice} from '../door-contract.mjs';
import {once} from 'node:events';
import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {BACKEND_RESERVED_PORTS} from '../door-paths.js';
const loopback='127.0.0.1', launchPath='/_bbff/launch/', marker='_bbff_tried';
export const pairPath='/_bbff/pair', pairStylePath='/_bbff/gate.css';
const noStore={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"};
const staticHop=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','proxy-connection','te','trailer','transfer-encoding','upgrade']);
const proxyPrivate=/^x-(?:forwarded|relay|bbff-hub)-/i;
const send=(res,status,body='',headers={})=>{res.writeHead(status,{...noStore,'Content-Type':'text/plain; charset=utf-8',...headers});res.end(body);};
const escape=value=>value.replace(/[&"<>]/g,c=>({'&':'&amp;','"':'&quot;','<':'&lt;','>':'&gt;'}[c]));
const webFile=name=>readFile(new URL('../../web/'+name,import.meta.url),'utf8');
const htmlHeaders={'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':noStore['Content-Security-Policy']+"; style-src 'self'"};
const wantsHtml=req=>String(req.headers.accept??'').split(',').some(item=>{
  const [media,...params]=item.trim().toLowerCase().split(';');
  return media.trim()==='text/html'&&!params.some(param=>/^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param));
});
const withSession=(path,u)=>{const s=safeSession(u.searchParams.get('bbff_session'));return s?path+'?'+new URLSearchParams({bbff_session:s}):path;};
export async function sendPairStyle(res){return send(res,200,await webFile('style.css'),{'Content-Type':'text/css; charset=utf-8'});}
const redirect=(res,path,headers={})=>send(res,303,'',{Location:path,...headers});
const cookieKey=s=>createHash('sha256').update(s).digest('hex');
const safeMethod=m=>['GET','HEAD','OPTIONS'].includes(m);
const sessionPattern=/^(?:session-|ses[-_])[\w-]{1,124}$/;
export function safeSession(value){return typeof value==='string'&&sessionPattern.test(value)?value:'';}
function rootPath(session,tried){const q=new URLSearchParams();if(session)q.set('bbff_session',session);if(tried)q.set(marker,tried);return '/'+(q.size?'?'+q.toString():'');}
function allowed(req, endpoint, upgrade=false){
  if(!endpoint)return false;
  const origin=`${endpoint.scheme}://${endpoint.authority}`;
  if(!['http','https'].includes(endpoint.scheme)||req.headers.host!==endpoint.authority)return false;
  if(req.headers.origin!==undefined&&req.headers.origin!==origin)return false;
  return !(upgrade||!safeMethod(req.method))||req.headers.origin===origin&&req.headers['sec-fetch-site']!=='cross-site';
}
function pathOf(req){const target=req.url;if(typeof target!=='string'||!target.startsWith('/')||target.startsWith('//')||target.includes('\\'))return null;return new URL(target,'http://local.invalid');}
function headersOf(headers,{upgrade=false,request=false,cookieName}={}){
  const nominated=new Set(String(headers.connection??'').toLowerCase().split(',').map(v=>v.trim()));
  const out={};
  for(const [k,v] of Object.entries(headers)){
    if(k==='host'||k==='origin'){if(request)out[k]=v;continue;}
    if(staticHop.has(k)||nominated.has(k))continue;
    if(request&&(k==='forwarded'||k==='authorization'||proxyPrivate.test(k)))continue;
    if(request&&k==='cookie'){
      const c=String(v).split(';').map(s=>s.trim()).filter(s=>s&&!s.startsWith(`${cookieName}=`)&&!s.startsWith('bbff-hub-'));
      if(c.length)out.cookie=c.join('; ');continue;
    }
    out[k]=v;
  }
  if(upgrade){out.connection='Upgrade';out.upgrade='websocket';}
  return out;
}
export async function listenPublic(server,requested,excluded=[]){
  const denied=new Set([...BACKEND_RESERVED_PORTS.filter(p=>requested==='auto'||p!==3080),...excluded]);
  if(requested!=='auto'&&(!Number.isInteger(requested)||requested<1||requested>65535||denied.has(requested)))throw Error('Public port is invalid or reserved');
  for(let i=0;i<10;i++){
    const started=once(server,'listening');server.listen({host:loopback,port:requested==='auto'?0:requested,exclusive:true});await started;
    const n=server.address().port;if(!denied.has(n))return n;
    await new Promise(resolve=>server.close(resolve));
  }
  throw Error('No nonreserved public port available');
}
export function makePairHandler(devices,{returnProfile}={}){
  const budgets=new Map();
  async function pair(req,res,route,u){
    const session=safeSession(u.searchParams.get('bbff_session'));
    const profile=returnProfile?.(u.searchParams.get('returnProfile'));
    const formAction=profile?`${pairPath}?${new URLSearchParams({returnProfile:profile,...(session?{bbff_session:session}:{})})}`:withSession(pairPath,u);
    const after=profile?`/?${new URLSearchParams({returnProfile:profile})}#unit-${encodeURIComponent(profile)}`:rootPath(session);
    // A no-referrer policy would turn the native HTML form's POST Origin into null.
    // This route never carries the pairing code in the URL.
    const form=async(status,error='')=>send(res,status,(await webFile('device-pair.html'))
      .replace('{{PAIR_ACTION}}',()=>escape(formAction)).replace('{{ERROR}}',()=>escape(error)),{...htmlHeaders,'Referrer-Policy':'same-origin'});
    if(req.method==='GET')return form(200);
    const failure=(status,plain,html)=>wantsHtml(req)?form(status,html):send(res,status,plain);
    if(req.method!=='POST')return send(res,405,'Method not allowed.');
    const now=Date.now(), addr=req.socket.remoteAddress??'';
    for(const [k,b] of budgets)if(b.reset<=now)budgets.delete(k);
    // Global limit also bounds clients behind unknown/spoofable forwarding hops.
    for(const k of ['',addr].filter((x,i,a)=>a.indexOf(x)===i)){
      const b=budgets.get(k)??{n:0,reset:now+60000};if(++b.n>12)return failure(429,'Too many attempts.','Too many attempts. Wait a minute, then try again.');budgets.set(k,b);
    }
    if(!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type']??''))return send(res,400,'Invalid form.');
    const chunks=[];let n=0;for await(const c of req){n+=c.length;if(n>1024){send(res,413,'Invalid form.');return;}chunks.push(c);}
    const code=new URLSearchParams(Buffer.concat(chunks).toString('utf8')).getAll('code');
    const grant=code.length===1?await devices.pair(code[0]):null;
    return grant?redirect(res,after,{'Set-Cookie':devices.cookie(grant.sid,route.scheme==='https')})
      :failure(401,'Invalid or expired pairing code.','That code is wrong or has expired. Get a new one on the computer that runs the Hub.');
  }
  return pair;
}
export function createGate({endpoint,devices,target,exchange,pairing=true,isCurrentTarget=()=>true,onError=()=>{},onConnectError=()=>{}}){
  const tickets=new Map(), exchanged=new Map(), sockets=new Set(), tracked=new Map(), revoked=new Set();
  const pair=pairing?makePairHandler(devices):null;
  const release=devices.onRevoke(id=>{revoked.add(id);for(const s of tracked.get(id)??[])s.destroy();tracked.delete(id);});
  function track(req,device,generation){
    if(req.socket.destroyed||revoked.has(device.id))return false;
    const socket=req.socket;
    let set=tracked.get(device.id);if(!set)tracked.set(device.id,set=new Set());
    if(!set.has(socket)){set.add(socket);socket.once('close',()=>{set.delete(socket);if(!set.size&&tracked.get(device.id)===set)tracked.delete(device.id);});}
    if(generation)socket.bbffGeneration=generation;
    return true;
  }
  const navigation=(req,u)=>req.method==='GET'&&u.pathname==='/'&&wantsHtml(req);
  const authorized=async(req,route)=>{
    const device=await devices.authenticate(req.headers.cookie);
    return isLocalDevice(device)&&!route.local?null:device;
  };
  function ticket(req,device,up,route){
    const now=Date.now();for(const [id,t] of tickets)if(t.expires<=now)tickets.delete(id);
    if(tickets.size>=64)return null;
    const id=randomUUID();tickets.set(id,{device:device.id,cookie:cookieKey(devices.cookieValue(req.headers.cookie)),generation:up.generation,authority:route.authority,expires:now+15000,session:safeSession(pathOf(req).searchParams.get('bbff_session'))});return id;
  }
  const server=http.createServer({requestTimeout:30000,headersTimeout:10000,maxHeaderSize:16384},(req,res)=>void (async()=>{
    const route=endpoint(req), u=pathOf(req);if(!u)return send(res,400,'Invalid request target.');
    if(!allowed(req,route)||!pairing&&!route.entryUrl)return send(res,403,'Invalid Host or Origin.');
    if(!route.entryUrl&&u.pathname===pairPath)return pair(req,res,route,u);
    if(!route.entryUrl&&u.pathname===pairStylePath&&req.method==='GET')return sendPairStyle(res);
    const device=await authorized(req,route);
    if(route.entryUrl&&!device){
      if(req.method==='GET'&&wantsHtml(req)&&!u.pathname.startsWith('/api/')&&(!u.pathname.startsWith('/_bbff/')||u.pathname===pairPath)){
        const entry=new URL(route.local?'/':pairPath,route.entryUrl);
        entry.searchParams.set('returnProfile',route.profile);
        if(route.local)entry.hash=`unit-${encodeURIComponent(route.profile)}`;
        return redirect(res,entry.href,{Vary:'Accept'});
      }
      return send(res,401,'Sign in at the Hub first.',{Vary:'Accept'});
    }
    if(!device){
      if(req.method==='GET'&&wantsHtml(req)&&!u.pathname.startsWith('/api/')&&!u.pathname.startsWith('/_bbff/')){
        if(route.local)return send(res,401,(await webFile('gate-local.html')).replace('{{HUB_URL}}',()=>escape(route.hubUrl)),{...htmlHeaders,Vary:'Accept'});
        const url=withSession(route.pairingUrl??pairPath,u);
        return send(res,401,(await webFile('gate-pair.html')).replace('{{PAIR_URL}}',()=>escape(url)),{...htmlHeaders,Vary:'Accept'});
      }
      return send(res,401,route.local?'Open DSH from the local Hub.':'Pair this device first.',{Vary:'Accept'});
    }
    if(!track(req,device))return res.destroy();
    req.socket.bbffAuthority=route.authority;
    const keep=devices.renew?.(req.headers.cookie,route.scheme==='https');
    if(keep)res.setHeader('Set-Cookie',keep);
    const up=await target();
    if(req.socket.destroyed||revoked.has(device.id))return;
    if(!up||!isCurrentTarget(up))return send(res,503,'DSH is not ready. Return to Hub to start it.');
    if(u.pathname.startsWith(launchPath)&&req.method==='GET'){
      const id=u.pathname.slice(launchPath.length), t=tickets.get(id);
      if(!t||t.expires<=Date.now()||t.device!==device.id||t.cookie!==cookieKey(devices.cookieValue(req.headers.cookie))||t.authority!==route.authority||t.generation!==up.generation)return send(res,401,'Launch expired. Open DSH again from the Hub.');
      tickets.delete(id);
      const cookie=await Promise.resolve().then(()=>exchange(up,route.authority)).catch(e=>{onConnectError(up,e.cause??e);throw e;});
      if(!cookie)return send(res,401,'DSH sign-in failed. Open DSH again from the Hub.');
      if(req.socket.destroyed||revoked.has(device.id))return;
      const native=route.scheme==='https'&&!/;\s*Secure(?:;|$)/i.test(cookie)?cookie+'; Secure':cookie;
      const now=Date.now();for(const [key,p] of exchanged)if(p.expires<=now)exchanged.delete(key);
      if(exchanged.size>=64)exchanged.delete(exchanged.keys().next().value);
      exchanged.set(id,{device:device.id,generation:up.generation,authority:route.authority,expires:now+30000});
      return redirect(res,rootPath(t.session,id),{'Set-Cookie':keep?[keep,native]:native});
    }
    if(u.pathname.startsWith('/_bbff/'))return send(res,404,'Not found.');
    if(u.pathname==='/'&&u.searchParams.has('token'))return send(res,400,'Open DSH from the Hub.');
    const marked=exchanged.get(u.searchParams.get(marker));
    const tried=marked?.device===device.id&&marked.generation===up.generation&&marked.authority===route.authority&&marked.expires>Date.now();
    // Preserve native encoding unless removing our marker, including stale ones.
    const requestTarget=u.searchParams.has(marker)?`${u.pathname}${(u.searchParams.delete(marker),u.search)}`:req.url;
    track(req,device,up.generation);
    const out=http.request({hostname:loopback,port:up.port,path:requestTarget,method:req.method,headers:headersOf(req.headers,{request:true,cookieName:devices.cookieName})},incoming=>{
      if(incoming.statusCode===401&&navigation(req,u)){
        incoming.resume();
        const id=!tried&&ticket(req,device,up,route);
        if(id)return redirect(res,`${launchPath}${id}`);
        return send(res,401,'DSH sign-in did not complete. Open DSH again from the Hub.');
      }
      const headers=headersOf(incoming.headers);
      if(keep&&headers['set-cookie'])headers['set-cookie']=[keep,...headers['set-cookie']];
      res.writeHead(incoming.statusCode,headers);res.flushHeaders();incoming.pipe(res);
      incoming.on('error',()=>res.destroy());res.on('close',()=>incoming.destroy());
    });
    out.on('error',error=>{onConnectError(up,error);if(!res.headersSent)send(res,502,'DSH connection unavailable.');else res.destroy();});
    res.on('close',()=>out.destroy());req.pipe(out);
  })().catch(e=>{onError(e);if(!res.headersSent)send(res,500,'Hub request failed.');else res.destroy();}));
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});
  server.on('upgrade',(req,socket,head)=>void (async()=>{
    const route=endpoint(req), u=pathOf(req);const reject=(code,text)=>socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on('error',()=>{});
    if(!u||u.pathname.startsWith('/_bbff/')||!allowed(req,route,true)||req.headers.upgrade?.toLowerCase()!=='websocket')return reject(403,'Forbidden');
    const device=await authorized(req,route);if(!device)return reject(401,'Unauthorized');
    if(!track(req,device))return socket.destroy();
    socket.bbffAuthority=route.authority;
    const up=await target();if(!up||!isCurrentTarget(up))return reject(503,'Unavailable');
    if(!track(req,device,up.generation))return socket.destroy();
    const out=http.request({hostname:loopback,port:up.port,path:req.url,method:'GET',headers:headersOf(req.headers,{upgrade:true,request:true,cookieName:devices.cookieName})});
    out.on('upgrade',(incoming,peer,first)=>{
      socket.write(`HTTP/1.1 ${incoming.statusCode} ${incoming.statusMessage}\r\n`+incoming.rawHeaders.map((v,i)=>i%2?v+'\r\n':v+': ').join('')+'\r\n');
      if(first.length)socket.write(first);if(head.length)peer.write(head);
      peer.on('error',()=>socket.destroy());socket.once('close',()=>peer.destroy());peer.once('close',()=>socket.destroy());socket.pipe(peer).pipe(socket);
    });
    out.on('response',reply=>{reply.resume();reject(reply.statusCode,'Upgrade rejected');});out.on('error',error=>{onConnectError(up,error);socket.destroy();});socket.once('close',()=>out.destroy());out.end();
  })().catch(()=>socket.destroy()));
  return {server,dropAuthority(authority){for(const s of sockets)if(s.bbffAuthority===authority)s.destroy();},dropOld(generation){for(const s of sockets)if(s.bbffGeneration&&s.bbffGeneration!==generation)s.destroy();},async close(){release();for(const socket of sockets)socket.destroy();if(server.listening)await new Promise(resolve=>server.close(resolve));}};
}
