import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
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
export async function nativeSigningKey(home){
  try{
    const p=join(home,'.credentials.yaml'), s=await lstat(p);
    if(!s.isFile()||s.isSymbolicLink()||s.size>2**20)throw keyError();
    return parseNativeSigningKey(await readFile(p,'utf8'));
  }catch{throw keyError();}
}

const retry={state:'retry'}, contradicted={state:'contradiction'};
export async function nativeHandshake({port,token,secret,request=fetch,now=Date.now,timeoutMs=2500,clockSlopMs=250}){
  if(!Number.isInteger(port)||port<1||port>65535||decode(token)?.length!==32||!Buffer.isBuffer(secret)||secret.length!==32)return retry;
  const authority=`127.0.0.1:${port}`, started=now();let r;
  try{
    r=await request(`http://${authority}/?token=${token}`,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(timeoutMs)});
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
  return {state:'verified',cookie};
}
