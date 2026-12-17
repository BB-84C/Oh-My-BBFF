import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {directLoopback,isPort} from './door-contract.mjs';
import {BACKEND_RESERVED_PORTS} from './door-paths.js';
import {openLinuxRoutes} from './linux-door-routes.mjs';
import {bootIdentity,liveProcess} from './linux-birth.mjs';
import {makeNativeHealthProbe,nativeHandshake,nativeSigningKey,privateLaunchToken} from './native-handshake.mjs';
import {nativeRoute} from './native-route.mjs';
import {openDoorDevices} from './remote/door-devices.mjs';
import {createGate,listenPublic} from './remote/door-gate.mjs';

const bindHost=s=>s?.bindHost??'127.0.0.1';
const authorities=r=>r?.endpoints?.map(e=>e.authority)??r?.authorities??[];
const identity=r=>r?.generation?`${r.generation}:${r.pid}:${r.birth}:${r.backendPort}:${r.logPath}`:null;
async function bind(server,snapshot,port,controlPort){
  const excludes=[snapshot.hubPort,controlPort], host=bindHost(snapshot);
  if(host==='127.0.0.1')return listenPublic(server,port,excludes);
  if(host!=='0.0.0.0'||!isPort(port)||excludes.includes(port)||port!==3080&&BACKEND_RESERVED_PORTS.includes(port))throw Error('Invalid gate port');
  const ready=once(server,'listening');server.listen({host,port,exclusive:true});await ready;
}
/** The Linux Door needs only persisted routes and a signed native HTTP witness. */
export async function openLinuxDoor({paths,controlPort,onError=()=>{},openRoutes=openLinuxRoutes,isLive}){
  const devices=await openDoorDevices(paths), boot=isLive?null:bootIdentity(), slots=new Map();
  let snapshot=null,appliedRevision=null,wanted=null,applying=null,closed=false,fastTimer;
  const pending=new Set();
  const source=openRoutes(paths,value=>{wanted=value;reconcile();});
  const active=r=>!!r?.generation&&(isLive?isLive(r.pid,r.birth):liveProcess(r.pid,r.birth,boot));
  function disarm(slot){
    pending.delete(slot);
    if(!pending.size){clearInterval(fastTimer);fastTimer=undefined;}
  }
  function arm(slot){
    disarm(slot);
    if(!slot.rec?.generation)return;
    slot.pendingUntil=performance.now()+120000;
    pending.add(slot);
    fastTimer??=setInterval(()=>{
      for(const item of pending){
        if(performance.now()>=item.pendingUntil||item.route.target()||!active(item.rec))disarm(item);
        else void item.route.verify({poll:true});
      }
    },350).unref();
  }
  function endpoint(slot,req){
    const r=slot.rec;
    if(!r)return null;
    if(directLoopback(req,r.publicBind))return {authority:req.headers.host,scheme:'http',local:true,entryUrl:r.entryUrl,profile:r.profile};
    const e=r.endpoints?.find(e=>e.authority===req.headers.host);
    if(e)return {...e,local:false,profile:r.profile};
    if(snapshot?.remoteEntry&&r.authorities.includes(req.headers.host))return {authority:req.headers.host,scheme:'https',local:false,entryUrl:snapshot.remoteEntry,profile:r.profile};
    return null;
  }
  async function prove(slot,record,authority){
    if(!active(record))return {state:'retry'};
    try{
      const port=record.backendPort,readKey=()=>nativeSigningKey(paths.home),readToken=async()=>{
        const token=slot.token??await privateLaunchToken(record.logPath,port);
        if(slot.rec!==record)return null;return slot.token=token;
      };
      const checked=authority===undefined?await slot.health({generation:identity(record),port,readToken,readKey}):
        await nativeHandshake({port,token:await readToken(),secret:await readKey(),authority});
      return slot.rec===record&&active(record)?checked:{state:'retry'};
    }catch{return {state:'retry'};}
  }
  // Called by the gate only after device admission. Share one bounded wait
  // per slot generation; no request starts a probe or bypasses attestation.
  async function waitForTarget(slot){
    const admitted=slot.route.target();if(admitted)return admitted;
    if(closed||!active(slot.rec))return null;
    const epoch=slot.epoch;
    if(slot.wait?.epoch!==epoch){
      const job={epoch};slot.wait=job;
      job.promise=(async()=>{
        const until=performance.now()+3000;
        while(!closed&&slot.epoch===epoch&&performance.now()<until&&active(slot.rec)){
          if(slot.route.target())return true;
          const left=until-performance.now();if(left<=0)break;
          await delay(Math.min(50,left),undefined,{ref:false});
        }
        return false;
      })().finally(()=>{if(slot.wait===job)slot.wait=null;});
    }
    const verified=await slot.wait.promise;
    return verified&&!closed&&slot.epoch===epoch&&active(slot.rec)?slot.route.target():null;
  }
  async function add(record){
    const slot={rec:record,token:null,epoch:0,health:makeNativeHealthProbe()};
    const route=slot.route=nativeRoute({candidate:()=>slot.rec?.generation?{launch:{generation:slot.rec.generation},process:{pid:slot.rec.pid,creationKey:slot.rec.birth},backendPort:slot.rec.backendPort}:null,
      active:()=>active(slot.rec),handshake:()=>prove(slot,slot.rec),onRetire:()=>slot.gate.dropOld(null)});
    slot.gate=createGate({devices,pairing:false,endpoint:req=>endpoint(slot,req),target:()=>waitForTarget(slot),onConnectError:route.connectionError,onError,exchange:async(up,authority)=>{
      const r=slot.rec;if(!route.current()||r.generation!==up.generation||authority!==`127.0.0.1:${r.publicBind}`&&!authorities(r).includes(authority))return null;
      const checked=await prove(slot,r,authority);
      return route.target()?.attestation===up.attestation&&checked.state==='verified'&&/;\s*Path=\/(?:;|$)/i.test(checked.setCookie)&&/;\s*HttpOnly(?:;|$)/i.test(checked.setCookie)&&!/;\s*Domain=/i.test(checked.setCookie)?checked.setCookie:null;
    }});
    try{await bind(slot.gate.server,snapshot,record.publicBind,controlPort);slots.set(record.publicBind,slot);arm(slot);void route.verify();}
    catch(e){await drop(slot);onError(e);}
  }
  async function drop(slot){disarm(slot);slot.rec=null;await Promise.all([slot.route.close(),slot.gate.close()]);}
  async function apply(value){
    const changed=bindHost(snapshot)!==bindHost(value), current=new Map(value.routes.map(r=>[r.publicBind,r]));snapshot=value;appliedRevision=null;
    for(const [port,slot] of slots){
      const next=current.get(port), previous=slot.rec;
      if(!next||changed){slots.delete(port);await drop(slot);continue;}
      for(const host of authorities(previous))if(!authorities(next).includes(host))slot.gate.dropAuthority(host);
      if(JSON.stringify(next)!==JSON.stringify(previous))slot.rec=next;
      if(identity(previous)!==identity(next)){slot.epoch++;slot.token=null;slot.route.pulse();arm(slot);void slot.route.verify();}
    }
    for(const r of value.routes)if(!closed&&!slots.has(r.publicBind))await add(r);
    // The revision acknowledges the completed attempt, not every bind. Each
    // individual listener is still attested by its port in status().
    if(!closed)appliedRevision=value.revision;
  }
  function reconcile(){
    if(closed||applying||!wanted)return;
    const next=wanted;wanted=null;applying=apply(next).catch(onError).finally(()=>{applying=null;if(wanted)reconcile();});
  }
  const pulse=poll=>{for(const {route} of slots.values()){route.pulse();void route.verify({poll});}};
  await source.refresh();await applying;await Promise.all([...slots.values()].map(s=>s.route.verify()));
  source.start();devices.start();
  const health=setInterval(()=>{pulse(false);if(!applying&&!wanted&&snapshot&&slots.size!==snapshot.routes.length){wanted=snapshot;reconcile();}},2000), poll=setInterval(()=>pulse(true),15000);
  health.unref();poll.unref();
  return {status:()=>({routeRevision:appliedRevision,ports:[...slots.keys()].sort((a,b)=>a-b),lastSeenAt:devices.lastSeen()}),async close(){
    if(closed)return;closed=true;clearInterval(health);clearInterval(poll);await source.close();await applying;await Promise.allSettled([...slots.values()].map(drop));slots.clear();await devices.close();
  }};
}
