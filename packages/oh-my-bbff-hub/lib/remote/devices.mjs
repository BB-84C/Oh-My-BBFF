// Adapted from dsh-mobile-common/src/devices.js and dsh-mobile-server/src/gateway.js (MIT).
import {createHash,randomBytes,randomInt,randomUUID} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {EventEmitter} from 'node:events';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {writeFileAtomic,withFileLock} from '../atomic.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
import {currentDeviceSession,deviceCookies,isLocalDevice} from '../door-contract.mjs';
export {currentDeviceSession,deviceCookies} from '../door-contract.mjs';
const pairingMs=5*60_000, localGrantLimit=16, localRevocationLimit=256, revokeGrace=5_000, ledgerLimit=257;
const empty=()=>({version:1,pairings:[],devices:[],sessions:[]});
const view=(row,current)=>{const {id,name,access,createdAt=null,lastSeenAt,revokedAt}=row;return {id,name,access,createdAt,lastSeenAt,revokedAt,...(isLocalDevice(row)?{kind:'local-sign-in',current:id===current}:{})};};
export async function openDevices(paths,{now=Date.now,wait=delay}={}){
  const file=paths.deviceState, tombFile=join(paths.auth,'local-grant-tombstones.json'), events=new EventEmitter(), lastUsed=new Map();
  async function read(){
    let info;try{info=await lstat(file);}catch(e){if(e.code==='ENOENT')return empty();throw e;}
    if(!info.isFile()||info.isSymbolicLink()||info.size>2**20)throw Error('Invalid Hub device ledger');
    const s=JSON.parse(await readFile(file,'utf8'));
    if(s?.version!==1||!['pairings','devices','sessions'].every(k=>Array.isArray(s[k])))throw Error('Invalid Hub device ledger');
    return s;
  }
  const cookies=deviceCookies(paths.home), value=cookies.cookieValue;
  const revokedKeys=async()=>{
    try{
      const st=await lstat(tombFile);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>32768)throw Error('Invalid local grant tombstones');
      const keys=JSON.parse(await readFile(tombFile,'utf8'));
      if(!Array.isArray(keys)||keys.length>localRevocationLimit||keys.some(x=>!/^[a-f0-9]{64}$/.test(x)))throw Error('Invalid local grant tombstones');
      return keys;
    }catch(e){if(e.code==='ENOENT')return [];throw e;}
  };
  const markRevoked=(s,d,t)=>{d.revokedAt??=t;s.sessions=s.sessions.filter(x=>x.id!==d.id);lastUsed.delete(d.id);};
  async function sweep(s,t){
    const expired=s.devices.filter(d=>isLocalDevice(d)&&d.revokedAt!==null&&d.revokedAt+revokeGrace<=t);
    const moved=[...expired.map(d=>d.localKey),...(s.revokedLocalGrants??[]).map(x=>x.key)].filter(x=>/^[a-f0-9]{64}$/.test(x??''));
    const keys=await revokedKeys();if(moved.length)await writeFileAtomic(tombFile,JSON.stringify([...new Set([...keys,...moved])].slice(-localRevocationLimit))+'\n');
    if(expired.length){const ids=new Set(expired.map(d=>d.id));s.devices=s.devices.filter(d=>!ids.has(d.id));}
    delete s.revokedLocalGrants;delete s.legacyLocalRevoked;
  }
  const tx=fn=>withFileLock(file,async()=>{
    const s=await read(), t=now();
    s.pairings=s.pairings.filter(x=>x.expiresAt>t);s.sessions=s.sessions.filter(x=>currentDeviceSession(x,t));
    await sweep(s,t);
    const result=await fn(s,t);await writeFileAtomic(file,JSON.stringify(s)+'\n');return result;
  });
  await read();
  async function inspectCredential(header){
    const present=String(header??'').split(';').some(s=>s.trim().startsWith(cookies.cookieName+'='));
    const sid=value(header);if(!sid)return {state:present?'invalid':'missing',present,device:null};
    const key=hash(sid), s=await read(), nowMs=now(), session=s.sessions.find(x=>x.hash===key&&currentDeviceSession(x,nowMs));
    const d=s.devices.find(x=>x.id===session?.id&&x.revokedAt===null);
    if(!d)return {state:'invalid',present,device:null};
    const device=nowMs-d.lastSeenAt<5*60_000?view(d):await tx((next,t)=>{
      const active=next.devices.find(x=>x.id===d.id&&x.revokedAt===null);
      if(!active||!next.sessions.some(x=>x.id===d.id&&x.hash===key&&currentDeviceSession(x,t)))return null;
      active.lastSeenAt=t;return view(active);
    });
    return {state:device?'valid':'invalid',present,device};
  }
  return {
    ...cookies,
    async issue({name,access}={}){
      if(typeof name!=='string'||!name.trim()||name.trim().length>64||/[\x00-\x1f\x7f]/.test(name)||!['web','operator'].includes(access))throw Object.assign(Error('Invalid pairing name or access'),{code:'BAD_PAIRING'});
      return tx((s,t)=>{
        if(s.pairings.length>=20||s.devices.length>=256)throw Object.assign(Error('Device limit reached'),{code:'PAIRING_LIMIT'});
        let code,key;do{code=String(randomInt(1000000)).padStart(6,'0');key=hash(code);}while(s.pairings.some(x=>x.codeHash===key));
        const row={id:randomUUID(),name:name.trim(),access,expiresAt:t+pairingMs};s.pairings.push({...row,codeHash:key});return {...row,code};
      });
    },
    async pair(code){
      if(!/^\d{6}$/.test(typeof code==='string'?code:''))return null;
      const key=hash(code);
      return tx((s,t)=>{
        const i=s.pairings.findIndex(p=>p.codeHash===key);if(i<0||s.devices.length>=256)return null;
        const [p]=s.pairings.splice(i,1), sid=randomBytes(32).toString('base64url');
        const device={id:randomUUID(),name:p.name,access:p.access,createdAt:t,lastSeenAt:t,revokedAt:null};
        s.devices.push(device);s.sessions.push({id:device.id,hash:hash(sid)});return {device:view(device),sid};
      });
    },
    async localSignIn(sid,{issue=false}={}){
      if(!/^l\.[A-Za-z0-9_-]{43}$/.test(sid??''))return null;
      const localKey=hash(sid), lookup=s=>s.devices.find(d=>d.kind==='local-sign-in'&&d.localKey===localKey);
      const prior=lookup(await read());
      if(prior){if(prior.revokedAt!==null)return null;lastUsed.set(prior.id,now());return view(prior);}
      if(!issue)return null;
      for(let n=0;n<3;n++){
        const result=await tx(async(s,t)=>{
          const active=lookup(s);if(active)return active.revokedAt===null?{grant:view(active)}:{grant:null};
          if((await revokedKeys()).includes(localKey))return {grant:null};
          const open=s.devices.filter(d=>d.kind==='local-sign-in'&&d.revokedAt===null);
          const lru=open.sort((a,b)=>Math.max(a.lastSeenAt,lastUsed.get(a.id)??0)-Math.max(b.lastSeenAt,lastUsed.get(b.id)??0))[0];
          let evicted;
          if(lru&&(open.length>=localGrantLimit||s.devices.length>=ledgerLimit)){markRevoked(s,lru,t);evicted=lru.id;}
          if(s.devices.length>=ledgerLimit){
            // Keep a positive revocation long enough for the unchanged Door's
            // 500 ms snapshot to see it. Never evict a paired device.
            const retire=s.devices.filter(d=>isLocalDevice(d)&&d.revokedAt!==null).map(d=>d.revokedAt+revokeGrace);
            return {resume:retire.length?Math.min(...retire):null,evicted};
          }
          const row={id:randomUUID(),name:'Local browser sign-in',kind:'local-sign-in',access:'operator',localKey,createdAt:t,lastSeenAt:t,revokedAt:null};
          s.devices.push(row);s.sessions.push({id:row.id,hash:localKey});return {grant:view(row),evicted};
        });
        if(result.evicted)events.emit('revoke',result.evicted);
        if(Object.hasOwn(result,'grant'))return result.grant;
        if(result.resume===null)break;
        await wait(Math.max(1,result.resume-now()));
      }
      throw Object.assign(Error('Local sign-in could not be allocated. Existing sessions were preserved.'),{code:'LOCAL_SIGNIN_UNAVAILABLE',status:503});
    },
    async prepareCredentialRollback(){await tx((s,t)=>{
      // Use only after the native Door was removed; old builds will mint a
      // fresh legacy grant instead of reusing a revoked local-owner row.
      const legacy=s.devices.find(x=>x.id==='local-owner'&&x.revokedAt!==null);
      if(legacy)s.devices=s.devices.filter(x=>x.id!==legacy.id);
    });},
    localGrant(header){return tx((s,t)=>{
      const current=value(header);
      if(current&&s.sessions.some(x=>x.id==='local-owner'&&x.expiresAt===undefined&&x.hash===hash(current)))return current;
      const sid=randomBytes(32).toString('base64url');
      if(!s.devices.some(d=>d.id==='local-owner'))s.devices.push({id:'local-owner',name:'Local operator',access:'operator',lastSeenAt:t,revokedAt:null});
      const old=s.sessions.filter(x=>x.id==='local-owner');
      if(old.length>=16)s.sessions.splice(s.sessions.indexOf(old[0]),1);
      s.sessions.push({id:'local-owner',hash:hash(sid)});
      return sid;
    });},
    inspectCredential,
    async authenticate(header){return (await inspectCredential(header)).device;},
    async mergeLastSeen(seen){
      if(!seen||!Object.values(seen).length)return;
      const canAdvance=(d,t)=>d.revokedAt===null&&Object.hasOwn(seen,d.id)&&Number.isSafeInteger(seen[d.id])&&seen[d.id]<=t&&seen[d.id]>d.lastSeenAt;
      if(!(await read()).devices.some(d=>canAdvance(d,now())))return;
      await tx((s,t)=>{for(const d of s.devices)if(canAdvance(d,t))d.lastSeenAt=seen[d.id];});
    },
    async list(current){const s=await read();return {devices:s.devices.filter(d=>d.id!=='local-owner'||s.sessions.some(x=>x.id===d.id)).map(d=>view(d,current)),pending:s.pairings.filter(x=>x.expiresAt>now()).map(({id,name,expiresAt})=>({id,name,expiresAt}))};},
    cancel:id=>tx(s=>{const i=s.pairings.findIndex(p=>p.id===id);if(i<0)return false;s.pairings.splice(i,1);return true;}),
    async revoke(id){const result=await tx((s,t)=>{
      const d=s.devices.find(x=>x.id===id);if(!d)return null;
      markRevoked(s,d,t);return view(d);
    });if(result)events.emit('revoke',id);return result;},
    onRevoke(fn){events.on('revoke',fn);return ()=>events.off('revoke',fn);}
  };
}
