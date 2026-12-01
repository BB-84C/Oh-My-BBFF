import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {privateSnapshot} from '../private-snapshot.mjs';
import {currentDeviceSession,deviceCookies} from '../door-contract.mjs';

const isId=id=>id==='local-owner'||typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const timestamp=value=>Number.isSafeInteger(value)&&value>=0;
export function parseDoorLedger(raw,{allowEmpty=false}={}){
  const reject=()=>{throw Error('Unverifiable device ledger');};
  if(raw?.version!==1||!Array.isArray(raw.devices)||!allowEmpty&&!raw.devices.length||raw.devices.length>257||!Array.isArray(raw.sessions)||raw.sessions.length>272||!Array.isArray(raw.pairings)||raw.pairings.length>20)reject();
  const devices=new Map(), sessions=new Map(), unsupported=new Set(), revocations=new Set();
  for(const d of raw.devices){
    if(isId(d?.id)&&d.kind!==undefined&&d.kind!=='local-sign-in'){if(devices.has(d.id)||unsupported.has(d.id))reject();unsupported.add(d.id);continue;}
    if(!isId(d?.id)||d.kind==='local-sign-in'&&(d.id==='local-owner'||d.access!=='operator')||devices.has(d.id)||unsupported.has(d.id)||!['web','operator'].includes(d.access)||typeof d.name!=='string'||!timestamp(d.lastSeenAt)||!(d.revokedAt===null||timestamp(d.revokedAt)))reject();
    devices.set(d.id,{id:d.id,access:d.access,name:d.name,createdAt:d.createdAt??null,lastSeenAt:d.lastSeenAt,revokedAt:d.revokedAt,...(d.kind?{kind:d.kind}:{})});
  }
  for(const s of raw.sessions){
    if(unsupported.has(s?.id))continue;
    if(!devices.has(s?.id)||typeof s.hash!=='string'||!/^[a-f0-9]{64}$/.test(s.hash)||sessions.has(s.hash)||s.expiresAt!==undefined&&!timestamp(s.expiresAt))reject();
    sessions.set(s.hash,{id:s.id,expiresAt:s.expiresAt});
  }
  const retired=raw.revokedLocalGrants??[];
  if(!Array.isArray(retired)||retired.length>256||raw.legacyLocalRevoked!==undefined&&raw.legacyLocalRevoked!==true)reject();
  for(const t of retired){if(!isId(t?.id)||t.id==='local-owner'||devices.has(t.id)||!timestamp(t.revokedAt)||!/^[a-f0-9]{64}$/.test(t.key??''))reject();revocations.add(t.id);}
  if(raw.legacyLocalRevoked===true)revocations.add('local-owner');
  return {devices,sessions,revocations};
}

export async function openDoorDevices(paths,{now,wallNow=Date.now,unknownLimit=10_000}={}){
  const cookies=deviceCookies(paths.home), events=new EventEmitter().setMaxListeners(0), revoked=new Set(), seen=new Map(), monotonic=now??(()=>performance.now());
  let lastMiss=-Infinity, missFlight;
  const snapshot=privateSnapshot(paths.deviceState,{parse:parseDoorLedger,now:monotonic,accept(ledger){
    const ids=new Set([...ledger.revocations,...[...ledger.devices.values()].filter(d=>d.revokedAt!==null).map(d=>d.id)]);
    for(const id of ids)if(!revoked.has(id)){revoked.add(id);seen.delete(id);events.emit('revoke',id);}
    for(const [id,at] of seen){const d=ledger.devices.get(id);if(!d||at<=d.lastSeenAt)seen.delete(id);}
  }});
  await snapshot.refresh();
  return {...cookies,start:snapshot.start,refresh:snapshot.refresh,close:snapshot.close,
    async authenticate(header){
      const raw=cookies.cookieValue(header);if(!raw)return null;
      const hash=createHash('sha256').update(raw).digest('hex');
      const lookup=()=>snapshot.unknownFor()<unknownLimit?snapshot.current()?.sessions.get(hash):null;
      let session=lookup();
      if(!session){
        if(!missFlight&&monotonic()-lastMiss>=500){lastMiss=monotonic();missFlight=snapshot.refresh({force:true}).finally(()=>missFlight=null);}
        if(missFlight)await missFlight;
        session=lookup();
      }
      const d=snapshot.current()?.devices.get(session?.id), t=wallNow();
      if(!d||revoked.has(d.id)||d.revokedAt!==null||!currentDeviceSession(session,t))return null;
      if(t-Math.max(d.lastSeenAt,seen.get(d.id)??0)>=300_000)seen.set(d.id,t);
      return d;
    },
    lastSeen:()=>Object.fromEntries(seen),
    onRevoke(fn){events.on('revoke',fn);return ()=>events.off('revoke',fn);}
  };
}
