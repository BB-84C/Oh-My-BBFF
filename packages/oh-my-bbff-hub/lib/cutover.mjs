// Hub-local offline transition. This is not a DSH command or an automatic upgrade.
import {randomUUID} from 'node:crypto';
import {join,isAbsolute,resolve} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {fingerprint,loadPartitionRecord,partitionPaths,vetPartitionPath} from './migrate-storages.mjs';
import {isPort,isV2} from './state.mjs';
import {pathKey,ownershipSpec} from './storage-domains.mjs';

const HEX=/^[a-f0-9]{64}$/;
const validObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const keys=(x,required,optional=[])=>validObject(x)&&required.every(k=>Object.hasOwn(x,k))&&Object.keys(x).every(k=>required.includes(k)||optional.includes(k));
const fault=(code,message=code,status=409,details)=>Object.assign(Error(message),{code,status,details});
const encode=x=>JSON.stringify(x,null,2)+'\n';
const steps=['quiesce','preview','storage','profile-state','serve','restart'];
const progress=(step,state='running',direction='apply')=>{
  const order=direction==='rollback'?['quiesce','preview','profile-state','storage','serve','restart']:steps;
  return order.map((id,i)=>({id,state:i<order.indexOf(step)?'done':id===step?state:'pending'}));
};
const phases=['preparing','ready','applying','rolling-back','applied','rolled-back','held','failed'];
const fences=new Set(['preparing','ready','applying','rolling-back','held','failed']);
export const cutoverTopology=s=>isV2(s)?s.topology.phase:'legacy';
export const cutoverFrozen=r=>fences.has(r?.phase);
const offWork=r=>['applying','rolling-back'].includes(r?.phase)||r?.phase==='held'&&!!r.accepted;

export function validateCutoverInput(raw,home,hubPort){
  if(!keys(raw,['workProfiles','defaultProfile','workspaceRules','memory','overlayFiles','instances'],['escapePort','hubHttpsPort'])||
    !keys(raw.memory,['tarball','sha256','patchSha256'])||!keys(raw.memory.patchSha256,['interactive','dreaming'])||
    ![raw.memory.sha256,raw.memory.patchSha256.interactive,raw.memory.patchSha256.dreaming].every(x=>HEX.test(x??'')))throw Error('Invalid multiProfile configuration');
  const p=ownershipSpec({...raw,residentSessionId:'validation',residentTaskId:'validation',residentPresetId:'oh-my-bbff-memory-dreaming',dreamingCwd:join(home,'dreaming'),sessionCwds:{validation:join(home,'dreaming')}});
  if(raw.workspaceRules.some(r=>!keys(r,['path','profile']))||p.workspaceRules.length!==raw.workspaceRules.length)throw Error('Invalid or duplicate multiProfile workspace rules');
  const file=x=>typeof x==='string'&&x.length>0&&x.length<=2048&&!/[\x00-\x1f]/.test(x)&&isAbsolute(resolve(home,x));
  if(!file(raw.memory.tarball)||!Array.isArray(raw.overlayFiles)||!raw.overlayFiles.length||raw.overlayFiles.length>16||raw.overlayFiles.some(x=>!file(x))||new Set(raw.overlayFiles.map(x=>pathKey(resolve(home,x)))).size!==raw.overlayFiles.length)throw Error('Invalid multiProfile overlay or Memory paths');
  const escapePort=raw.escapePort??3080;
  if(!isPort(escapePort)||escapePort===hubPort||raw.hubHttpsPort!==undefined&&(!isPort(raw.hubHttpsPort)||raw.hubHttpsPort<443))throw Error('Invalid multiProfile Hub or escape port');
  const ports=new Set([hubPort,escapePort,3080]), https=new Set(raw.hubHttpsPort===undefined?[]:[raw.hubHttpsPort]);
  if(!validObject(raw.instances)||Object.keys(raw.instances).some(k=>k!=='web'&&!p.workProfiles.includes(k)))throw Error('Unknown multiProfile instance');
  const instances={};
  for(const profile of ['web',...p.workProfiles]){
    const r=Object.hasOwn(raw.instances,profile)?raw.instances[profile]:{};
    if(!keys(r,[],['autoStart','publicPort','httpsPort','publish'])||['autoStart','publish'].some(k=>r[k]!==undefined&&typeof r[k]!=='boolean')||profile==='web'&&r.publicPort!==undefined)throw Error('Invalid multiProfile instance policy');
    const publicPort=profile==='web'?escapePort:r.publicPort??null, httpsPort=r.httpsPort??null;
    if(profile!=='web'&&publicPort!==null&&(!isPort(publicPort)||ports.has(publicPort))||httpsPort!==null&&(!isPort(httpsPort)||httpsPort<443||https.has(httpsPort))||r.publish===true&&(raw.hubHttpsPort===undefined||httpsPort===null||publicPort===null))throw Error('Conflicting or incomplete multiProfile port assignment');
    if(publicPort!==null)ports.add(publicPort);
    if(httpsPort!==null)https.add(httpsPort);
    instances[profile]={autoStart:r.autoStart??(profile===p.defaultProfile),publicPort,httpsPort,publish:r.publish??false};
  }
  return {workProfiles:p.workProfiles,defaultProfile:p.defaultProfile,workspaceRules:raw.workspaceRules.map(r=>({path:resolve(r.path),profile:r.profile})),memory:{tarball:resolve(home,raw.memory.tarball),sha256:raw.memory.sha256,patchSha256:raw.memory.patchSha256},overlayFiles:raw.overlayFiles.map(x=>resolve(home,x)),instances,escapePort,hubHttpsPort:raw.hubHttpsPort??null};
}
export async function readCutoverInput(home,hubPort){
  const file=join(home,'hub.config.json');await vetPartitionPath(home,file,{file:true});
  try{const st=await lstat(file);if(st.size>65536)throw Error('Hub configuration exceeds its bound');const raw=JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));return raw.multiProfile===undefined?null:validateCutoverInput(raw.multiProfile,home,hubPort);}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
export function cutoverJournal(home){
  const paths=partitionPaths(home), file=join(home,'hub','cutover.json');
  const read=async()=>{
    const r=await loadPartitionRecord(paths,file);
    if(!r)return null;
    if(r.version!==1||r.home!==home||!phases.includes(r.phase)||!['apply','rollback'].includes(r.direction)||!r.plan?.id||r.plan.direction!==r.direction||r.accepted&&(!r.exact||fingerprint(r.exact)!==r.plan.id))throw Error('Invalid Hub cutover journal');
    return r;
  };
  return {read,async save(r){await vetPartitionPath(home,file,{file:true});await writeFileAtomic(file,encode({version:1,home,...r}));},exclusive:fn=>withFileLock(file,fn)};
}

/** `inspect` proves processes; no browser-supplied pid/argv is ever consumed. */
export async function createCutover({home,topology,config,inspect,draft,exact,quiesce,resume,recycle,onError=()=>{}}){
  const j=cutoverJournal(home);
  let current=await j.read(), preview=null, busy=false;
  const save=async next=>{await j.save(next);current=next;};
  const direction=()=>topology()==='legacy'?'apply':topology()==='partitioned'?'rollback':null;
  const available=()=>!!config||!!current;
  const frozen=()=>busy||cutoverFrozen(current);
  const publicBlockers=x=>x.blockers.map(({pid,profile,label})=>({pid,profile:profile??null,label,manual:true}));
  async function view(observed){
    const phase=cutoverFrozen(current)||!preview?current?.phase??'idle':'preview', t=topology();
    const live=observed??(available()&&(preview||cutoverFrozen(current))&&!busy?await inspect().catch(e=>({blockers:[{pid:null,label:e.message}]})):{blockers:[]});
    const plan=cutoverFrozen(current)?current.plan:preview?.plan??current?.plan??null;
    return {available:available(),phase,topology:t,plan,blockers:publicBlockers(live),progress:current?.progress??progress('quiesce','pending'),operation:current?.operation??null,
      can:{preview:available()&&!!direction()&&!frozen(),prepare:!!preview&&!frozen()&&!live.blockers.length,apply:!busy&&(phase==='ready'||phase==='held'&&current.accepted)&&current.direction==='apply'&&!live.blockers.length,
        rollback:!busy&&(phase==='ready'||phase==='held'&&current.accepted)&&current.direction==='rollback'&&!live.blockers.length,cancel:!busy&&frozen()&&!current?.accepted&&['ready','failed','preparing'].includes(phase)}};
  }
  const validateConfirm=x=>keys(x,['planId','confirm'])&&typeof x.planId==='string'&&HEX.test(x.planId)&&x.confirm===true;
  const refuse=live=>{if(live.blockers.length)throw fault('DSH_ALREADY_RUNNING','Stop the listed DSH processes first.',409,{blockers:publicBlockers(live)});};
  const abort=async(next,e)=>{
    onError(e);
    await save({...next,phase:'failed',progress:progress('preview','failed'),operation:{...next.operation,state:'failed',error:{code:e.code??'CUTOVER_PREPARE_FAILED',message:e.message}}});
  };
  async function call({method,path,session,body}){
    if(method==='GET'&&path==='/api/v1/cutover')return [200,await view()];
    if(method!=='POST'||!available())return [404,{code:'NOT_FOUND'}];
    const route=path.slice('/api/v1/cutover/'.length), input=await body();
    if(!['preview','prepare','apply','rollback','cancel'].includes(route))return [404,{code:'NOT_FOUND'}];
    try{return await j.exclusive(async()=>{
      if(busy)throw fault('ACTION_PENDING');
      current=await j.read();
      if(route==='preview'){
        if(!keys(input,['direction'])||input.direction!==direction()||cutoverFrozen(current))throw fault('CUTOVER_PHASE');
        const observed=await inspect(), d=await draft(input.direction,observed,current), plan={...d,direction:input.direction,exact:false,stop:observed.stop.map(x=>({...x,state:'will-stop'}))};
        plan.id=fingerprint(plan);preview={session,observed,plan};return [200,await view(observed)];
      }
      if(route==='prepare'){
        if(!keys(input,['direction','planId','confirm'])||!validateConfirm({planId:input.planId,confirm:input.confirm}))throw fault('BAD_REQUEST','Explicit confirmation required.',400);
        if(cutoverFrozen(current)||!preview||preview.session!==session||preview.plan.id!==input.planId||input.direction!==direction()||input.direction!==preview.plan.direction)throw fault('STALE_PLAN');
        const observed=await inspect();refuse(observed);
        if(observed.stamp!==preview.observed.stamp||fingerprint(await draft(input.direction,observed,current))!==fingerprint((({id,direction,exact,stop,...d})=>d)(preview.plan)))throw fault('STALE_PLAN');
        const next={phase:'preparing',direction:input.direction,plan:preview.plan,prior:observed.prior,previous:current,progress:progress('quiesce'),operation:{id:randomUUID(),direction:input.direction,state:'pending',error:null}};
        await save(next);preview=null;busy=true;
        // Deliver 202 before long child shutdown and composition reads.
        setImmediate(()=>void j.exclusive(async()=>{
          try{
            await quiesce(observed);const after=await inspect();refuse(after);
            if(after.stop.length)throw fault('DSH_ALREADY_RUNNING');
            const approved=await exact(next.direction,next), plan={...approved.public,id:fingerprint(approved.binding),direction:next.direction,exact:true,stop:next.plan.stop.map(x=>({...x,state:'stopped'}))};
            await save({...next,phase:'ready',session,plan,exact:approved.binding,progress:progress('preview','done'),operation:{...next.operation,state:'succeeded'}});
          }catch(e){await abort(next,e);}
        }).catch(onError).finally(()=>{busy=false;}));
        return [202,{operationId:next.operation.id}];
      }
      if(!validateConfirm(input))throw fault('BAD_REQUEST','Explicit confirmation required.',400);
      if(!current||current.plan.id!==input.planId||current.session&&current.session!==session)throw fault('STALE_PLAN');
      if(route==='cancel'){
        if(!['preparing','ready','failed'].includes(current.phase)||current.accepted)throw fault('CUTOVER_PHASE');
        await resume(current.prior);
        const previous=current.previous;
        // Keep the last committed cutover receipt on a cancelled reverse preview.
        if(previous)await save(previous);
        else {await vetPartitionPath(home,join(home,'hub','cutover.json'),{file:true,required:true});const {unlink}=await import('node:fs/promises');await unlink(join(home,'hub','cutover.json'));current=null;}
        return [200,await view({blockers:[]})];
      }
      if(current.phase==='held'&&current.accepted&&current.direction===route){
        const live=await inspect();refuse(live);if(live.stop.length)throw fault('DSH_ALREADY_RUNNING');
        const next={...current,phase:route==='apply'?'applying':'rolling-back',operation:{...current.operation,state:'pending',error:null}};
        await save(next);setImmediate(()=>void recycle().catch(onError));return [202,{operationId:next.operation.id}];
      }
      if(current.phase!=='ready'||current.direction!==route||current.accepted)throw fault('CUTOVER_PHASE');
      const observed=await inspect();refuse(observed);if(observed.stop.length)throw fault('DSH_ALREADY_RUNNING');
      const latest=await exact(route,current);if(fingerprint(latest.binding)!==current.plan.id)throw fault('STALE_PLAN');
      const next={...current,accepted:new Date().toISOString(),phase:route==='apply'?'applying':'rolling-back',progress:progress(route==='rollback'?'profile-state':'storage','running',route),operation:{id:randomUUID(),direction:route,state:'pending',error:null}};
      await save(next);setImmediate(()=>void recycle().catch(onError));return [202,{operationId:next.operation.id}];
    });}catch(e){if(e.status)return [e.status,{code:e.code,...e.details}];throw e;}
  }
  return {call,frozen};
}

/** Called only by the managed cold boot, before binding its listener. */
export async function executeCutover({home,apply,rollback,onError=()=>{}}){
  const j=cutoverJournal(home);
  return j.exclusive(async()=>{
    let record=await j.read();if(!offWork(record))return record;
    // Held operations need an explicit confirmed retry; normal service trigger
    // repetition is not permission to retry an unknown mutation.
    if(record.phase==='held')return record;
    const save=async next=>{await j.save(next);record=next;};
    const step=async id=>save({...record,progress:progress(id,'running',record.direction)});
    try{
      await (record.direction==='apply'?apply:rollback)(record,step);
      await save({...record,phase:record.direction==='apply'?'applied':'rolled-back',progress:progress('restart','done'),operation:{...record.operation,state:'succeeded',error:null}});
    }catch(e){
      onError(e);const stage=record.progress.find(x=>x.state==='running')?.id??'storage';
      await save({...record,phase:'held',progress:progress(stage,'failed'),operation:{...record.operation,state:'held',error:{code:e.code??'CUTOVER_RECOVERY_REQUIRED',message:e.message}}});
    }
    return record;
  });
}
