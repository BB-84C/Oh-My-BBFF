import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {once} from 'node:events';
const {createGate,listenPublic}=await import('../lib/remote/gate.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND')return {};throw e;});

test('a Hub gate cannot bind an implicit OS port',async()=>{
  const server=http.createServer();
  try{await assert.rejects(listenPublic(server,'auto'),/explicit|reserved/i);}
  finally{if(server.listening)await new Promise(resolve=>server.close(resolve));}
});
const listen=async server=>{server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;};
async function setup(t,{secure=false}={}){
  let count=0,exchange=0;let revoke,generation=1;
  const upstream=http.createServer((req,res)=>{count++;if(req.url==='/'){if(!req.headers.cookie?.includes(`dsh-auth-test=g${generation}`)){res.writeHead(401);res.end();return;}res.end('native shell');return;}if(req.url==='/events'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: ready\n\n');return;}res.end(JSON.stringify({host:req.headers.host, origin:req.headers.origin,cookie:req.headers.cookie,authorization:req.headers.authorization,leak:req.headers['x-hop'],xfp:req.headers['x-forwarded-proto']}));});
  const upstreamSockets=new Set();upstream.on('connection',s=>{upstreamSockets.add(s);s.once('close',()=>upstreamSockets.delete(s));});
  upstream.on('upgrade',(_req,socket)=>{count++;socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');});
  const backendPort=await listen(upstream);t.after(()=>{for(const s of upstreamSockets)s.destroy();upstream.close();});
  let port;const devices={cookieName:'gate',cookieValue:h=>h?.includes('gate=valid')?'valid':null,authenticate:async h=>h?.includes('gate=valid')?{id:'device'}:null,onRevoke:fn=>{revoke=fn;return()=>{};},pair:async code=>code==='123456'?{sid:'valid'}:null,cookie:(_,s)=>`gate=valid; HttpOnly; Path=/${s?'; Secure':''}`};
  const gate=createGate({endpoint:()=>({authority:`127.0.0.1:${port}`,scheme:secure?'https':'http'}),devices,target:async()=>({port:backendPort,generation:'g'+generation}),exchange:async()=>{exchange++;return `dsh-auth-test=g${generation}; Path=/; HttpOnly`;}});
  port=await listen(gate.server);t.after(()=>gate.close());
  const origin=`${secure?'https':'http'}://127.0.0.1:${port}`;
  const req=(path,headers={},method='GET',body)=>new Promise((resolve,reject)=>{const r=http.request({host:'127.0.0.1',port,path,method,headers},res=>{let data='';res.on('data',x=>data+=x);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data}));});r.on('error',reject);r.end(body);});
  return {port,origin,req,revoke:()=>revoke('device'),count:()=>count,exchange:()=>exchange,restart:()=>gate.dropOld('g'+(++generation))};
}
test('gate rejects foreign Host, Origin and scheme before touching upstream, strips hop and gate headers',async t=>{
  const g=await setup(t,{secure:true});const Cookie='gate=valid; dsh-auth-test=abc';
  assert.equal((await g.req('/api',{Host:'wrong.invalid',Cookie})).status,403);
  assert.equal((await g.req('/api',{Origin:g.origin.replace('https','http'),Cookie,'X-Forwarded-Proto':'https'})).status,403);
  assert.equal((await g.req('/api',{Origin:'https://misfit.invalid',Cookie})).status,403);
  assert.equal((await g.req('/api')).status,401);assert.equal(g.count(),0);
  const res=await g.req('/api',{Origin:g.origin,Cookie,Connection:'x-hop','X-Hop':'bad',Authorization:'Bearer gate-secret','X-Forwarded-Proto':'https'});
  assert.equal(res.status,200);assert.deepEqual(JSON.parse(res.data),{host:`127.0.0.1:${g.port}`,origin:g.origin,cookie:'dsh-auth-test=abc'});
});
test('top-level native 401 exchanges once, HTTPS cookie is Secure, blocked cookies terminate rather than loop',async t=>{
  const g=await setup(t,{secure:true});const headers={Cookie:'gate=valid',Accept:'text/html'};
  const start=await g.req('/',headers);assert.equal(start.status,303);assert.match(start.headers.location,/^\/_bbff\/launch\//);
  const redeem=await g.req(start.headers.location,headers);assert.equal(redeem.status,303);assert.match(redeem.headers.location,/^\/\?_bbff_tried=/);assert.match(redeem.headers['set-cookie'][0],/Secure/);
  assert.equal((await g.req(redeem.headers.location,headers)).status,401);
  assert.equal((await g.req(start.headers.location,headers)).status,401);assert.equal(g.exchange(),1);
  const native=headers.Cookie+'; dsh-auth-test=g1';
  const ok=await g.req(redeem.headers.location,{...headers,Cookie:native});assert.equal(ok.data,'native shell');
  g.restart();
  const again=await g.req(redeem.headers.location,{...headers,Cookie:native});assert.equal(again.status,303);assert.match(again.headers.location,/^\/_bbff\/launch\//);
  const fresh=await g.req(again.headers.location,{...headers,Cookie:native});assert.match(fresh.headers['set-cookie'][0],/dsh-auth-test=g2/);
  assert.equal((await g.req(fresh.headers.location,{...headers,Cookie:headers.Cookie+'; dsh-auth-test=g2'})).data,'native shell');
  assert.equal(g.exchange(),2);
  assert.equal((await g.req('/?token=pretend',headers)).status,400);
});
test('revocation closes live SSE and websocket without closing unrelated clients',async t=>{
  const g=await setup(t);
  const s=net.connect(g.port,'127.0.0.1');t.after(()=>s.destroy());await once(s,'connect');
  s.write(`GET /socket HTTP/1.1\r\nHost: 127.0.0.1:${g.port}\r\nOrigin: ${g.origin}\r\nCookie: gate=valid\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  const [first]=await once(s,'data');assert.match(String(first),/^HTTP\/1.1 101/);
  const req=http.get(`http://127.0.0.1:${g.port}/events`,{headers:{Cookie:'gate=valid'}});t.after(()=>req.destroy());const [res]=await once(req,'response');const [event]=await once(res,'data');assert.match(String(event),/data: ready/);
  const wsClosed=once(s,'close'), sseClosed=new Promise(resolve=>res.once('close',resolve));res.on('error',e=>assert.equal(e.code,'ECONNRESET'));g.revoke();await Promise.all([wsClosed,sseClosed]);
});
test('pairing form preserves its same-origin POST Origin without sending cross-origin referrers',async t=>{
  const g=await setup(t);const form=await g.req('/_bbff/pair');
  assert.equal(form.status,200);assert.equal(form.headers['referrer-policy'],'same-origin');
  assert.match(form.headers['content-security-policy'],/style-src 'self'/);assert.doesNotMatch(form.data,/\{\{(?:PAIR_ACTION|ERROR)\}\}/);
  assert.equal((await g.req('/_bbff/gate.css')).headers['content-type'],'text/css; charset=utf-8');
  assert.equal((await g.req('/_bbff/pair',{Origin:'null','Content-Type':'application/x-www-form-urlencoded'},'POST','code=123456')).status,403);
  const post=()=>g.req('/_bbff/pair?bbff_session=session-fixture',{Origin:g.origin,Accept:'text/html','Content-Type':'application/x-www-form-urlencoded'},'POST','code=000000');
  const invalid=await post();assert.equal(invalid.status,401);assert.match(invalid.data,/That code is wrong or has expired/);assert.match(invalid.data,/action="\/_bbff\/pair\?bbff_session=session-fixture"/);
  for(let i=1;i<12;i++)assert.equal((await post()).status,401);
  const limited=await post();assert.equal(limited.status,429);assert.match(limited.data,/Too many attempts\. Wait a minute/);
});
test('occupied fixed port is refused and excluded ports are never tried',async t=>{
  const blocker=http.createServer(), occupied=await listen(blocker);t.after(()=>blocker.close());
  await assert.rejects(listenPublic(http.createServer(),3079,[]),/reserved/i);
  for(const port of [3080,3081])await assert.rejects(listenPublic(http.createServer(),port,[port]),/reserved/i);
  await assert.rejects(listenPublic(http.createServer(),occupied,[]),{code:'EADDRINUSE'});
});
