import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {lstat,open,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {get as httpGet} from 'node:http';
import {parseDocument} from 'yaml';

const decode=s=>{
  if(typeof s!=='string'||!/^[A-Za-z0-9_-]+$/.test(s))return null;
  const b=Buffer.from(s,'base64url');return b.toString('base64url')===s?b:null;
};
const keyError=()=>Object.assign(Error('Native browser signing key unavailable or incompatible'),{code:'NATIVE_SIGNING_KEY_UNAVAILABLE'});
export function parseNativeSigningKey(text){
  try{
    const doc=parseDocument(text,{uniqueKeys:true,strict:true});if(doc.errors.length)throw keyError();
    const root=doc.toJS({maxAliasCount:0}), row=root?.records?.['client-connection/browser-session'];
    const key=decode(row?.payload?.secret);
    if(root?.version!==1||row?.kind!=='grant'||row.payload.version!==1||key?.length!==32)throw keyError();
    return key;
  }catch{throw keyError();}
}
const credentialLimit=16*2**20;
export async function nativeSigningKey(home){
  try{
    const p=join(home,'.credentials.yaml'), s=await lstat(p);
    if(!s.isFile()||s.isSymbolicLink()||s.size>credentialLimit)throw keyError();
    const fd=await open(p,'r');
    try{
      const current=await fd.stat();
      if(!current.isFile()||current.dev!==s.dev||current.ino!==s.ino||current.size>credentialLimit)throw keyError();
      // Allow ordinary credential growth, but never read past the verified size.
      const bytes=Buffer.allocUnsafe(current.size);
      for(let offset=0;offset<bytes.length;){
        const {bytesRead}=await fd.read(bytes,offset,bytes.length-offset,offset);
        if(!bytesRead)throw keyError();
        offset+=bytesRead;
      }
      const end=await fd.stat();
      if(end.size!==current.size||end.mtimeMs!==current.mtimeMs)throw keyError();
      return parseNativeSigningKey(bytes.toString('utf8'));
    }finally{await fd.close();}
  }catch{throw keyError();}
}

export function parseLaunchToken(text,port){
  for(const m of text.matchAll(/(?:^|\n)\s*dsh web:\s*(http:\/\/\S*)/g)){
    let u;try{u=new URL(m[1]);}catch{continue;}
    const token=u.searchParams.get('token');
    if(u.host===`127.0.0.1:${port}`&&u.pathname==='/'&&/^[\w-]{20,128}$/.test(token??''))return token;
  }
  return null;
}
export async function privateLaunchToken(path,port){
  const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||await realpath(path)!==path)return null;
  const fd=await open(path,'r');
  try{
    const cur=await fd.stat();if(cur.dev!==s.dev||cur.ino!==s.ino||cur.nlink!==1||!cur.isFile())return null;
    const bytes=Buffer.alloc(65536), {bytesRead}=await fd.read(bytes,0,bytes.length,0);
    return parseLaunchToken(bytes.toString('utf8',0,bytesRead),port);
  }finally{await fd.close();}
}

const retry={state:'retry'}, contradicted={state:'contradiction'};
function authorityGet(url,{headers,signal}){
  return new Promise((resolve,reject)=>{
    // Fetch normalizes Host to the loopback URL. DSH signs the browser's
    // exact authority, so forward it explicitly using the HTTP client.
    httpGet(url,{headers,signal},res=>{
      res.on('error',()=>{});res.resume();
      resolve({status:res.statusCode,headers:{get:name=>res.headers[name],getSetCookie:()=>res.headers['set-cookie']??[]}});
    }).once('error',reject);
  });
}
export async function nativeHandshake({port,token,secret,authority=`127.0.0.1:${port}`,request=authority===`127.0.0.1:${port}`?fetch:authorityGet,now=Date.now,timeoutMs=2500,clockSlopMs=250}){
  if(!Number.isInteger(port)||port<1||port>65535||decode(token)?.length!==32||!Buffer.isBuffer(secret)||secret.length!==32||!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(authority))return retry;
  const started=now();let r;
  try{
    r=await request(`http://127.0.0.1:${port}/?token=${token}`,{method:'GET',redirect:'manual',...(authority===`127.0.0.1:${port}`?{}:{headers:{Host:authority}}),signal:AbortSignal.timeout(timeoutMs)});
    await r.body?.cancel();
  }catch{return retry;}
  if(r.status===401)return contradicted;
  if(r.status!==303)return r.status>=500?retry:contradicted;
  if(r.headers.get('location')!=='./')return contradicted;
  const headers=r.headers.getSetCookie();if(headers.length!==1)return contradicted;
  const name='dsh-auth-'+createHash('sha256').update(authority).digest('base64url');
  const cookie=headers[0].split(';',1)[0], prefix=`${name}=v1.`;
  if(!cookie.startsWith(prefix))return contradicted;
  const [body,mac,...extra]=cookie.slice(prefix.length).split('.'), received=decode(mac), serialized=decode(body);
  if(extra.length||received?.length!==32||!serialized||!timingSafeEqual(received,createHmac('sha256',secret).update(body).digest()))return contradicted;
  let p;try{p=JSON.parse(serialized.toString('utf8'));}catch{return contradicted;}
  if(p?.version!==1||p.authority!==authority||!Number.isSafeInteger(p.issuedAt)||!Number.isSafeInteger(p.expiresAt)||p.expiresAt<=p.issuedAt)return contradicted;
  const observed=now();
  if(p.issuedAt<started-clockSlopMs||p.issuedAt>observed+clockSlopMs||p.expiresAt<=observed)return {state:'retry',reason:'freshness'};
  return {state:'verified',cookie,setCookie:headers[0],expiresAt:p.expiresAt};
}

// One private cookie for one exact generation and backend endpoint. Browser
// handoffs still call nativeHandshake directly with the visitor's authority.
export function makeNativeHealthProbe({now=Date.now}={}){
  let current;
  return ({generation,port,readToken,readKey,request=fetch,timeoutMs=2500})=>{
    if(typeof generation!=='string'||!generation||!Number.isInteger(port)||port<1||port>65535)return Promise.resolve(retry);
    const id=`${generation}:${port}`;
    if(current?.id!==id)current={id,proof:null,flight:null,nextMint:0};
    const state=current;
    if(state.flight)return state.flight;
    state.flight=(async()=>{
      if(state.proof?.expiresAt>now()){
        let status;
        try{
          const r=await request(`http://127.0.0.1:${port}/`,{method:'GET',redirect:'manual',headers:{Cookie:state.proof.cookie},signal:AbortSignal.timeout(timeoutMs)});
          status=r.status;await r.body?.cancel();
        }catch{return retry;}
        if(status===200)return current===state?state.proof:retry;
        if(status>=500)return retry;
        state.proof=null;
        if(status!==401)return contradicted;
      }
      if(current!==state||now()<state.nextMint)return retry;
      let token,secret;
      try{token=await readToken();if(!token)return {...retry,reason:'launch-token'};secret=await readKey();}
      catch{return {...retry,reason:'signing-key'};}
      if(current!==state)return retry;
      // A timed-out login can already have persisted its credential. Do not
      // turn transient failures into a burst of new device registrations.
      state.nextMint=now()+5000;
      const result=await nativeHandshake({port,token,secret,request,now,timeoutMs});
      if(current!==state)return retry;
      if(result.state==='verified'){state.proof=result;state.nextMint=0;}
      return result;
    })().finally(()=>{state.flight=null;});
    return state.flight;
  };
}
