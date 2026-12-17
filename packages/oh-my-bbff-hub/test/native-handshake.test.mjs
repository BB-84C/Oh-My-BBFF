import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {testScratch} from './scratch.mjs';
const mod=await import('../lib/native-handshake.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/native-handshake.mjs',import.meta.url).href)return {};throw e;});
const {nativeHandshake,parseNativeSigningKey,nativeSigningKey,makeNativeHealthProbe}=mod;
const key=Buffer.alloc(32,7), token=Buffer.alloc(32,8).toString('base64url'), authority='127.0.0.1:41381', time=1796111000200;
const name='dsh-auth-'+createHash('sha256').update(authority).digest('base64url');
function header(fields={},signingKey=key){
  const payload=Buffer.from(JSON.stringify({version:1,authority,issuedAt:time,expiresAt:time+30000,...fields})).toString('base64url');
  return `${name}=v1.${payload}.${createHmac('sha256',signingKey).update(payload).digest('base64url')}; Path=/; HttpOnly; SameSite=Strict`;
}
const response=(value=header(),status=303,url='./')=>new Response(null,{status,headers:{Location:url,...(value?{'Set-Cookie':value}:{})}});
const inspect=(r,now=()=>time)=>nativeHandshake({port:41381,token,secret:key,now,request:async()=>r});

test('native signing document accepts only the exact credential record and canonical key',()=>{
  assert.equal(typeof parseNativeSigningKey,'function');
  const y=`version: 1\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${key.toString('base64url')}\n`;
  assert.deepEqual(parseNativeSigningKey(y),key);
  for(const value of [y+y,y.replace('kind: grant','kind: other'),y.replace('secret: ','secret: notcanonical-')])assert.throws(()=>parseNativeSigningKey(value),{code:'NATIVE_SIGNING_KEY_UNAVAILABLE'});
});

test('native signing key survives credential growth but rejects oversized and invalid documents',async()=>{
  const dir=testScratch('native-signing-key');await mkdir(dir,{recursive:true});const home=await mkdtemp(join(dir,'credentials-')), file=join(home,'.credentials.yaml');
  const y=`version: 1\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: ${key.toString('base64url')}\n`;
  await assert.rejects(nativeSigningKey(home),{code:'NATIVE_SIGNING_KEY_UNAVAILABLE'});
  await writeFile(file,`${y}refs:\n  unrelated: ${'x'.repeat(2**20)}\n`);
  assert.deepEqual(await nativeSigningKey(home),key);
  await writeFile(file,`${y}#${'x'.repeat(16*2**20)}\n`);
  await assert.rejects(nativeSigningKey(home),{code:'NATIVE_SIGNING_KEY_UNAVAILABLE'});
  for(const bad of [y.replace(key.toString('base64url'),'not-a-key'),y+y]){
    await writeFile(file,bad);await assert.rejects(nativeSigningKey(home),{code:'NATIVE_SIGNING_KEY_UNAVAILABLE'});
  }
});

test('handshake never sends an old cookie and admits a current signed native response',async()=>{
  assert.equal(typeof nativeHandshake,'function');
  const out=await nativeHandshake({port:41381,token,secret:key,now:()=>time,request:async(url,opts)=>{
    const u=new URL(url);assert.equal(u.host,authority);assert.ok(u.searchParams.get('token')===token);
    assert.equal(opts.redirect,'manual');assert.equal(new Headers(opts.headers).has('cookie'),false);return response();
  }});
  assert.equal(out.state,'verified');assert.ok(out.cookie.startsWith(name+'='));
});

test('native health coalesces proof and reuses one signed cookie until 401 or generation change',async()=>{
  let now=time, minted=0, cached=0, status=200;
  const probe=makeNativeHealthProbe({now:()=>now});
  const get=(generation='first')=>probe({generation,port:41381,readToken:()=>token,readKey:()=>key,request:async (url,opts)=>{
    const showing=new URL(url);assert.equal(showing.origin,'http://'+authority);
    if(showing.searchParams.has('token')){minted++;assert.equal(new Headers(opts.headers).has('cookie'),false);return response(header({issuedAt:now,expiresAt:now+30000}));}
    cached++;assert.match(new Headers(opts.headers).get('cookie'),/^dsh-auth-/);return new Response(null,{status});
  }});
  assert.ok((await Promise.all([get(),get(),get()])).every(x=>x.state==='verified'));assert.equal(minted,1);
  for(let i=0;i<8;i++)assert.equal((await get()).state,'verified');assert.equal(minted,1);assert.equal(cached,8);
  status=503;assert.equal((await get()).state,'retry');assert.equal(minted,1);
  status=401;assert.equal((await get()).state,'verified');assert.equal(minted,2);
  status=200;assert.equal((await get('next')).state,'verified');assert.equal(minted,3);
  now+=32000;assert.equal((await get('next')).state,'verified');assert.equal(minted,4);
});

test('401, fake/unsigned cookies, wrong audience/redirect, and replay timing never admit a route',async()=>{
  const bad=[response(header(),401),response(null),response(header({},Buffer.alloc(32,9))),response(header({authority:'127.0.0.1:41222'})),response(header(),303,'https://invalid.example/')];
  for(const r of bad)assert.equal((await inspect(r)).state,'contradiction');
  assert.equal((await inspect(response(header({issuedAt:time-10000})))).state,'retry');
  assert.equal((await inspect(response(null,503))).state,'retry');
  assert.equal((await nativeHandshake({port:41381,token,secret:key,request:async()=>{throw Error('synthetic timeout');}})).state,'retry');
});
