import {directLoopback} from './door-contract.mjs';
import {openDoorRoutesV2} from './door-route-reader-v2.mjs';
import {once} from 'node:events';
import {BACKEND_RESERVED_PORTS} from './door-paths.js';
import {makeHandleAdapter} from './native-handle.mjs';
import {makeNativeHealthProbe,nativeHandshake,nativeSigningKey,privateLaunchToken} from './native-handshake.mjs';
import {nativeRoute} from './native-route.mjs';
import {openDoorDevices} from './remote/door-devices.mjs';
import {createGate,listenPublic} from './remote/door-gate.mjs';

async function listenDeclared(server,host,port,excluded){
  if(host==='127.0.0.1')return listenPublic(server,port,excluded);
  if(host!=='0.0.0.0'||!Number.isInteger(port)||port<1||port>65535||excluded.includes(port)||port!==3080&&BACKEND_RESERVED_PORTS.includes(port))throw Error('Invalid public listener');
  const ready=once(server,'listening');server.listen({host,port,exclusive:true});await ready;return port;
}
const hosts=r=>r?.endpoints?.map(e=>e.authority)??r?.authorities??[];
const address=v=>v?.bindHost??'127.0.0.1';

const routeKey=r=>r?.generation?`${r.generation}:${r.pid}:${r.filetime}:${r.backendPort}:${r.logPath}`:null;

/** Data plane only. No Hub RPC, no process enumeration, no ledger writes. */
export async function openInstanceDoor({paths,controlPort,handles=makeHandleAdapter(),onError=()=>{}}){
  const devices=await openDoorDevices(paths), gates=new Map();
  let snapshot=null, wanted=null, applying=null, closed=false, pulseTimer, pollTimer;
  const slots=openDoorRoutesV2(paths,{accept:value=>{wanted=value;if(!applying)reconcile();}});
  const onFailure=e=>{try{onError(e);}catch{}};
  async function prove(slot,record,authority){
    if(slot.rec!==record||!slot.handle?.active())return {state:'retry'};
    try{
      const port=record.backendPort,readKey=()=>nativeSigningKey(paths.home),readToken=async()=>{
        const token=slot.token??await privateLaunchToken(record.logPath,port);
        if(slot.rec!==record)return null;return slot.token=token;
      };
      const verdict=authority===undefined?await slot.health({generation:routeKey(record),port,readToken,readKey}):
        await nativeHandshake({port,token:await readToken(),secret:await readKey(),authority});
      return slot.rec===record&&slot.handle?.active()?verdict:{state:'retry'};
    }catch{return {state:'retry'};}
  }
  function closeHandle(slot){const h=slot.handle;slot.handle=null;try{h?.close();}catch(e){onFailure(e);}}
  function findHandle(slot){
    if(slot.handle||!slot.rec?.generation)return;
    try{slot.handle=handles.open(slot.rec.pid,{filetime:slot.rec.filetime});}
    catch(e){const now=performance.now();if(now-(slot.openErrorAt??-Infinity)>=60_000){slot.openErrorAt=now;onFailure(e);}}
  }
  function endpoint(slot,req){
    const r=slot.rec;if(!r)return null;
    if(directLoopback(req,r.publicBind))return {authority:req.headers.host,scheme:'http',local:true,entryUrl:r.entryUrl,profile:r.profile};
    const declared=r.endpoints?.find(e=>e.authority===req.headers.host);
    if(declared)return {...declared,local:false,profile:r.profile};
    if(snapshot?.remoteEntry&&r.authorities.includes(req.headers.host))return {authority:req.headers.host,scheme:'https',local:false,entryUrl:snapshot.remoteEntry,profile:r.profile};
    return null;
  }
  async function add(rec){
    const slot={rec,token:null,handle:null,health:makeNativeHealthProbe()};
    const route=slot.route=nativeRoute({candidate:()=>slot.rec?.generation?{launch:{generation:slot.rec.generation},process:{pid:slot.rec.pid,creationKey:slot.rec.filetime},backendPort:slot.rec.backendPort}:null,
      active:()=>slot.handle?.active(),handshake:()=>prove(slot,slot.rec),onRetire:()=>slot.gate.dropOld(null)});
    slot.gate=createGate({devices,pairing:false,endpoint:req=>endpoint(slot,req),target:route.waitTarget,isCurrentTarget:up=>route.target()?.attestation===up.attestation,onConnectError:route.connectionError,onError:onFailure,exchange:async(up,authority)=>{
      const r=slot.rec;
      if(!route.current()||r.generation!==up.generation||authority!==`127.0.0.1:${r.publicBind}`&&!hosts(r).includes(authority))return null;
      const result=await prove(slot,r,authority);
      return route.target()?.attestation===up.attestation&&result.state==='verified'&&/;\s*Path=\/(?:;|$)/i.test(result.setCookie)&&/;\s*HttpOnly(?:;|$)/i.test(result.setCookie)&&!/;\s*Domain=/i.test(result.setCookie)?result.setCookie:null;
    }});
    try{await listenDeclared(slot.gate.server,address(snapshot),rec.publicBind,[snapshot.hubPort,controlPort]);gates.set(rec.publicBind,slot);}
    catch(e){await slot.gate.close();onFailure(e);return;}
    findHandle(slot);void route.verify();
  }
  async function apply(value){
    const rebind=address(snapshot)!==address(value);snapshot=value;const byPort=new Map(value.routes.map(r=>[r.publicBind,r]));
    for(const [port,slot] of gates){
      const next=byPort.get(port);
      if(!next||rebind){gates.delete(port);await drop(slot);continue;}
      const prior=slot.rec;
      for(const host of hosts(prior))if(!hosts(next).includes(host))slot.gate.dropAuthority(host);
      if(routeKey(prior)!==routeKey(next)){
        slot.rec=next;slot.token=null;closeHandle(slot);slot.route.pulse();findHandle(slot);void slot.route.verify();
      }else if(JSON.stringify(prior)!==JSON.stringify(next))slot.rec=next;
    }
    for(const r of value.routes)if(!closed&&!gates.has(r.publicBind))await add(r);
  }
  async function drop(slot){slot.rec=null;const closing=slot.route.close();try{await slot.gate.close();await closing;}finally{closeHandle(slot);}}
  function reconcile(){
    if(closed||applying||!wanted)return applying;
    const next=wanted;wanted=null;
    applying=apply(next).catch(onFailure).finally(()=>{applying=null;if(wanted)reconcile();});return applying;
  }
  function pulse(poll){
    for(const slot of gates.values()){
      findHandle(slot);slot.route.pulse();void slot.route.verify({poll});
    }
  }
  await slots.refresh();await applying;
  // Observe first admission for the startup probe without keeping unrelated binds waiting.
  await Promise.all([...gates.values()].map(s=>s.route.verify()));
  slots.start();devices.start();
  pulseTimer=setInterval(()=>{pulse(false);if(!applying&&!wanted&&snapshot&&gates.size!==snapshot.routes.length){wanted=snapshot;reconcile();}},2000);pulseTimer.unref();
  pollTimer=setInterval(()=>pulse(true),15000);pollTimer.unref();
  return {refreshDevices:devices.refresh,refreshRoutes:async()=>{await slots.refresh();await applying;},
    status:()=>({routeRevision:snapshot?.revision??null,ports:[...gates.keys()].sort((a,b)=>a-b),lastSeenAt:devices.lastSeen()}),
    async close(){if(closed)return;closed=true;clearInterval(pulseTimer);clearInterval(pollTimer);await slots.close();await applying;await Promise.allSettled([...gates.values()].map(drop));gates.clear();await devices.close();}};
}
