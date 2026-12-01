import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {privateSnapshot} from '../private-snapshot.mjs';
import {currentDeviceSession,deviceCookies} from './devices.mjs';

const isId=id=>id==='local-owner'||typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const timestamp=value=>Number.isSafeInteger(value)&&value>=0;
export function parseDoorLedger(raw){
  const reject=()=>{throw Error('Unverifiable device ledger');};
  if(raw?.version!==1||!Array.isArray(raw.devices)||!raw.devices.length||raw.devices.length>257||!Array.isArray(raw.sessions)||raw.sessions.length>272||!Array.isArray(raw.pairings)||raw.pairings.length>20)reject();
  const devices=new Map(), sessions=new Map();
  for(const d of raw.devices){
    if(!isId(d?.id)||devices.has(d.id)||!['web','operator'].includes(d.access)||typeof d.name!=='string'||!timestamp(d.lastSeenAt)||!(d.revokedAt===null||timestamp(d.revokedAt)))reject();
    devices.set(d.id,{id:d.id,access:d.access,name:d.name,createdAt:d.createdAt??null,lastSeenAt:d.lastSeenAt,revokedAt:d.revokedAt});
  }
  for(const s of raw.sessions){
    if(!devices.has(s?.id)||typeof s.hash!=='string'||!/^[a-f0-9]{64}$/.test(s.hash)||sessions.has(s.hash)||s.expiresAt!==undefined&&!timestamp(s.expiresAt))reject();
    sessions.set(s.hash,{id:s.id,expiresAt:s.expiresAt});
  }
  return {devices,sessions};
}

export async function openDoorDevices(paths,{now,wallNow=Date.now,unknownLimit=10_000}={}){
  const cookies=deviceCookies(paths.home), events=new EventEmitter().setMaxListeners(0), revoked=new Set(), seen=new Map();
  const snapshot=privateSnapshot(paths.deviceState,{parse:parseDoorLedger,now,accept(ledger){
    for(const d of ledger.devices.values())if(d.revokedAt!==null&&!revoked.has(d.id)){
      revoked.add(d.id);seen.delete(d.id);events.emit('revoke',d.id);
    }
    for(const [id,at] of seen){const d=ledger.devices.get(id);if(!d||at<=d.lastSeenAt)seen.delete(id);}
  }});
  await snapshot.refresh();
  return {...cookies,start:snapshot.start,refresh:snapshot.refresh,close:snapshot.close,
    authenticate(header){
      const raw=cookies.cookieValue(header), v=snapshot.current();
      if(!raw||!v||snapshot.unknownFor()>=unknownLimit)return null;
      const session=v.sessions.get(createHash('sha256').update(raw).digest('hex')), d=v.devices.get(session?.id), t=wallNow();
      if(!d||revoked.has(d.id)||d.revokedAt!==null||!currentDeviceSession(session,t))return null;
      if(t-Math.max(d.lastSeenAt,seen.get(d.id)??0)>=300_000)seen.set(d.id,t);
      return d;
    },
    lastSeen:()=>Object.fromEntries(seen),
    onRevoke(fn){events.on('revoke',fn);return ()=>events.off('revoke',fn);}
  };
}
