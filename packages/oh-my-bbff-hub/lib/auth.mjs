import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
const tokenRx=/^[A-Za-z0-9_-]{43}$/;
const random=()=>randomBytes(32).toString('base64url');
const TTL=60_000, SESSION=8*60*60*1000;
async function readPrivate(path){
  try{const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink())throw Error('Unsafe Hub auth file');if(s.size>32768)throw Error('Invalid Hub auth file size');return await readFile(path,'utf8');}
  catch(e){if(e.code==='ENOENT')return;throw e;}
}
export async function openAuth(paths,authority,{now=Date.now,initialize=true}={}) {
  const key=initialize?await withFileLock(paths.authKey,async()=>{
    const existing=await readPrivate(paths.authKey);if(existing!==undefined)return existing;
    const made=random();await writeFileAtomic(paths.authKey,made);return made;
  }):await readPrivate(paths.authKey);
  if(!tokenRx.test(key??''))throw Error('Hub auth is not initialized, or signing key is invalid');
  const name=`bbff-hub-${hash(authority).slice(0,24)}`;
  const sig=payload=>createHmac('sha256',Buffer.from(key,'base64url')).update(authority+'\0'+payload).digest('base64url');
  const transact=async fn=>withFileLock(paths.pendingTokens,async()=>{
    const input=await readPrivate(paths.pendingTokens);
    const values=input===undefined?[]:JSON.parse(input);
    if(!Array.isArray(values)||values.length>64||values.some(x=>!x||!/^[\da-f]{64}$/.test(x.hash)||!Number.isSafeInteger(x.exp)))throw Error('Invalid Hub launch-token store');
    const current=values.filter(x=>x.exp>now());const result=fn(current);
    await writeFileAtomic(paths.pendingTokens,JSON.stringify(current));return result;
  });
  const localSession=()=>{
    const payload=`${now()+SESSION}.${random()}`;
    return `${name}=${payload}.${sig(payload)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION/1000}`;
  };
  return {
    localSession,
    async mint(){const value=random();await transact(list=>{if(list.length===64)list.shift();list.push({hash:hash(value),exp:now()+TTL});});return value;},
    async redeem(value){
      if(!tokenRx.test(value??''))return null;
      const accepted=await transact(list=>{const i=list.findIndex(item=>item.hash===hash(value));if(i<0)return false;list.splice(i,1);return true;});
      if(!accepted)return null;
      return localSession();
    },
    authenticated(header){
      const cookie=String(header??'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(name+'='));
      if(cookie.length!==1)return false;
      const value=cookie[0].slice(name.length+1),m=value.match(/^(\d{13})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/);
      return !!m&&Number(m[1])>now()&&timingSafeEqual(Buffer.from(m[3]),Buffer.from(sig(m[1]+'.'+m[2])));
    }
  };
}
