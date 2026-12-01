// Hub-local offline transition. This is not a DSH command or an automatic upgrade.
import {randomUUID} from 'node:crypto';
import {join,isAbsolute,resolve} from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {fingerprint,loadPartitionRecord,partitionPaths,vetPartitionPath,partitionArchivePending} from './migrate-storages.mjs';
import {isPort,isV2} from './state.mjs';
import {pathKey,ownershipSpec} from './storage-domains.mjs';

const HEX=/^[a-f0-9]{64}$/;
const validObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const keys=(x,required,optional=[])=>validObject(x)&&required.every(k=>Object.hasOwn(x,k))&&Object.keys(x).every(k=>required.includes(k)||optional.includes(k));
const fault=(code,message=code,status=409,details)=>Object.assign(Error(message),{code,status,details});
const encode=x=>JSON.stringify(x,null,2)+'\n';
const steps=['quiesce','preview','verify','storage','profile-state','serve','restart'];
const progress=(step,state='running',direction='apply',recovery=false)=>{
  const order=recovery?['quiesce','preview','verify','serve','profile-state','storage','restart']:direction==='rollback'?['quiesce','preview','verify','profile-state','storage','serve','restart']:steps;
  return order.map((id,i)=>({id,direction,state:i<order.indexOf(step)?'done':id===step?state:'pending'}));
};
const statusError=e=>({code:e.code??'CUTOVER_RECOVERY_REQUIRED',message:e.message});

// Never include a previous operation's previous link, a browser credential,
// or an in-flight worker receipt in the one predecessor needed for Cancel.
const previousOf=r=>r?(({previous,session,worker,...rest})=>rest)(r):null;
export function ownedDescendants({parents=[],ownerId,sessionId},owned){
  const ancestry=new Map(parents.map(x=>[x.pid,x]));
  return p=>{
    if(!p.creationKey||p.ownerId!==ownerId||p.sessionId!==sessionId)return false;
    let row=ancestry.get(p.pid);if(row?.creationKey!==p.creationKey)return false;
    const seen=new Set();
    while(row&&!seen.has(row.pid)){
      seen.add(row.pid);
      const parent=ancestry.get(row.parentPid);
      if(!parent?.creationKey||parent.creationKey>row.creationKey)return false;
      const root=owned.get(parent.pid);
      if(root)return root.creationKey===parent.creationKey;
      row=parent;
    }
    return false;
  };
}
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
  return {read,async save(r){await vetPartitionPath(home,file,{file:true});await writeFileAtomic(file,encode({version:1,home,...r}));},
    exclusive:fn=>withFileLock(file,fn)};
}

/** `inspect` proves processes; no browser-supplied pid/argv is ever consumed. */
export async function createCutover({home,topology,config,inspect,draft,exact,quiesce,resume,recycle,repair,checks,terminalUndo,onError=()=>{},now=Date.now}){
  const j=cutoverJournal(home);
  let current=await j.read(), preview=null, busy=false, cached=null, sampling=null, armingRepair=false;
  const save=async next=>{await j.save(next);current=next;};
  const direction=()=>topology()==='legacy'&&config&&(current?.phase!=='rolled-back'||terminalUndo)?'apply':topology()==='partitioned'?'rollback':null;
  const available=()=>!!config||!!current;
  const frozen=()=>busy||cutoverFrozen(current);
  const publicBlockers=x=>x.blockers.map(({pid,profile,label})=>({pid,profile:profile??null,label,manual:true}));
  const observe=()=>{
    if(!sampling&&(!cached||now()-cached.at>=5000)){
      const record=current;
      sampling=Promise.resolve().then(inspect).then(async result=>{
        if(record?.phase==='rolled-back'&&terminalUndo)try{await terminalUndo(record);return {...result,undoId:record.plan.id};}
        catch(e){return {...result,undoId:record.plan.id,undoError:e.message};}
        return result;
      }).catch(e=>({blockers:[{pid:null,label:e.message}]})).then(result=>{cached={result,at:now()};}).finally(()=>{sampling=null;});
    }
    return cached?.result??{blockers:[]};
  };
  function view(observed){
    let phase=cutoverFrozen(current)||!preview?current?.phase??'idle':'preview';const t=topology();
    const live=observed??(available()&&typeof inspect==='function'&&!busy?observe():{blockers:[]});
    const replan=current?.phase==='rolled-back', undoObserved=!replan||live.undoId===current.plan.id;
    const undoError=replan&&undoObserved&&live.undoError;
    if(undoError)phase='held';
    const readyToAct=!!(observed??cached?.result)&&!busy;
    const plan=cutoverFrozen(current)?current.plan:preview?.plan??current?.plan??null;
    const confirm=readyToAct&&phase==='ready'&&!live.blockers.length;
    const summary=config?.workspaceRules?{workspaceRules:config.workspaceRules,defaultProfile:config.defaultProfile,stockWeb:true,separateDreaming:true}:null;
    const repairBlock=undoError&&live.blockers.length?live.blockers.map(p=>p.pid?`${p.label} (PID ${p.pid})`:p.label).join('; '):null;
    const repairView=phase==='held'?{needed:true,manualUrl:'/api/v1/cutover/manual',status:armingRepair?'STARTING':undoError?'FAILED':'STOPPED',error:repairBlock?`${undoError} Stop ${repairBlock}, then try again.`:undoError||null,...(undoError?{canStart:!repairBlock}:repair?.view())}:null;
    return {available:available(),phase,topology:t,summary,plan,blockers:publicBlockers(live),checking:!!sampling,progress:current?.progress??progress('quiesce','pending',plan?.direction),operation:current?.operation??null,repair:repairView,
      can:{preview:readyToAct&&available()&&!!direction()&&!frozen()&&undoObserved&&!undoError,prepare:readyToAct&&!!preview&&!frozen()&&!live.blockers.length&&undoObserved&&!undoError,
        apply:confirm&&current.direction==='apply',rollback:confirm&&current.direction==='rollback',cancel:readyToAct&&frozen()&&!current?.accepted&&['ready','failed','preparing'].includes(phase)}};
  }
  const validateConfirm=x=>keys(x,['planId','confirm'])&&typeof x.planId==='string'&&HEX.test(x.planId)&&x.confirm===true;
  const refuse=live=>{if(live.blockers.length)throw fault('DSH_ALREADY_RUNNING','Stop the listed DSH processes first.',409,{blockers:publicBlockers(live)});};
  const requireObservation=()=>{
    if(!cached){observe();throw fault('CUTOVER_CHECKING','Waiting for the first local process check.');}
    refuse(cached.result);
  };
  const abort=async(next,e)=>{
    onError(e);
    if(next.previous?.phase==='rolled-back'&&await partitionArchivePending(partitionPaths(home)).catch(()=>true)){
      await save(interruptedCutover(next.previous,fault('UNDO_ARCHIVE_INCOMPLETE','Terminal Undo archive was interrupted. The legacy root was not moved.')));
      setImmediate(()=>void recycle().catch(onError));
      return;
    }
    await save({...next,phase:'failed',progress:progress('preview','failed',next.direction,!!next.plan.recovery),operation:{...next.operation,state:'failed',error:{code:e.code??'CUTOVER_PREPARE_FAILED',message:e.message}}});
  };
  let checkingTarget;
  async function call({method,path,session,body}){
    if(method==='GET'&&path==='/api/v1/cutover')return [200,await view()];
    if(method==='GET'&&path==='/api/v1/cutover/checks'&&checks){
      checkingTarget??=Promise.resolve().then(checks).finally(()=>{checkingTarget=null;});
      return [200,await checkingTarget];
    }
    if(method!=='POST'||!available())return [404,{code:'NOT_FOUND'}];
    const route=path.slice('/api/v1/cutover/'.length), input=await body();
    if(route.startsWith('repair/')){
      if(route==='repair/start'&&current?.phase==='rolled-back'&&terminalUndo){
        if(!keys(input,['confirm'])||input.confirm!==true)return [400,{code:'BAD_REQUEST'}];
        return j.exclusive(async()=>{
          if(busy)return [409,{code:'ACTION_PENDING'}];
          current=await j.read();if(current?.phase!=='rolled-back')return [409,{code:'CUTOVER_PHASE'}];
          let mismatch;try{await terminalUndo(current);}catch(e){mismatch=e;}
          if(!mismatch)return [409,{code:'CUTOVER_PHASE'}];
          const before=await inspect(), previous=current;
          if(before.blockers.length){cached={result:{...before,undoId:previous.plan.id,undoError:mismatch.message},at:now()};return [409,{code:'DSH_ALREADY_RUNNING',blockers:publicBlockers(before)}];}
          busy=armingRepair=true;
          setImmediate(()=>void j.exclusive(async()=>{
            try{
              await quiesce(before);const after=await inspect();refuse(after);
              if(after.stop.length)throw fault('ACTION_PENDING','Stop the remaining managed instance before retrying.');
              await save({...interruptedCutover(previous,fault('UNDO_CUSTODY_UNVERIFIED',mismatch.message)),repairRequested:true});
              setImmediate(()=>void recycle().catch(onError));
            }catch(e){onError(e);cached=null;}
            finally{busy=armingRepair=false;}
          }).catch(onError));
          return [202,{status:'STARTING',error:null}];
        });
      }
      if(current?.phase!=='held'||!repair)return [409,{code:'CUTOVER_PHASE'}];
      try{
        if(route==='repair/open'&&keys(input,[])){
          const {url,cookie}=await repair.open();return [201,{url},{'Set-Cookie':cookie}];
        }
        if(route==='repair/start'&&keys(input,['confirm'])&&input.confirm===true)return [repair.start()?202:200,repair.view()];
        if(route==='repair/stop'&&keys(input,['confirm'])&&input.confirm===true)return [await repair.stop()?200:409,repair.view()];
        return [400,{code:'BAD_REQUEST'}];
      }catch(e){if(e.status)return [e.status,{code:e.code,message:e.message}];throw e;}
    }
    if(!['preview','prepare','apply','rollback','cancel'].includes(route))return [404,{code:'NOT_FOUND'}];
    try{return await j.exclusive(async()=>{
      if(busy)throw fault('ACTION_PENDING');
      current=await j.read();
      if(route==='preview'){
        if(!keys(input,['direction']))throw fault('BAD_REQUEST','Choose apply or rollback.',400);
        if(input.direction!==direction()||cutoverFrozen(current))throw fault('CUTOVER_PHASE');
        const observed=await inspect();
        if(current?.phase==='rolled-back')try{await terminalUndo(current);observed.undoId=current.plan.id;}catch(e){cached={result:{...observed,undoId:current.plan.id,undoError:e.message},at:now()};throw fault('UNDO_CUSTODY_UNVERIFIED',e.message);}
        const d=await draft(input.direction,observed,current), plan={...d,direction:input.direction,exact:false,stop:observed.stop.map(x=>({...x,state:'will-stop'}))};
        plan.id=fingerprint(plan);preview={sessionHash:fingerprint(session),observed,plan};cached={result:observed,at:now()};return [200,view(observed)];
      }
      if(route==='prepare'){
        if(!keys(input,['direction','planId','confirm'])||!validateConfirm({planId:input.planId,confirm:input.confirm}))throw fault('BAD_REQUEST','Explicit confirmation required.',400);
        if(cutoverFrozen(current)||!preview||preview.sessionHash!==fingerprint(session)||preview.plan.id!==input.planId||input.direction!==direction()||input.direction!==preview.plan.direction)throw fault('STALE_PLAN');
        const observed=await inspect();refuse(observed);
        if(observed.stamp!==preview.observed.stamp||fingerprint(await draft(input.direction,observed,current))!==fingerprint((({id,direction,exact,stop,archivesPrevious,...d})=>d)(preview.plan)))throw fault('STALE_PLAN');
        let next={phase:'preparing',direction:input.direction,plan:preview.plan,prior:observed.prior,previous:previousOf(current),progress:progress('quiesce','running',input.direction),operation:{id:randomUUID(),direction:input.direction,state:'pending',error:null}};
        await save(next);preview=null;busy=true;
        // Deliver 202 before long child shutdown and composition reads.
        setImmediate(()=>void j.exclusive(async()=>{
          try{
            await quiesce(observed);const after=await inspect();refuse(after);
            if(after.stop.length)throw fault('DSH_ALREADY_RUNNING');
            cached={result:after,at:now()};
            const approved=await exact(next.direction,next), plan={...approved.public,id:fingerprint(approved.binding),direction:next.direction,exact:true,stop:next.plan.stop.map(x=>({...x,state:'stopped'}))};
            await save({...next,phase:'ready',plan,exact:approved.binding,progress:progress('preview','done',next.direction),operation:{...next.operation,state:'succeeded'}});
          }catch(e){await abort(next,e);}
        }).catch(onError).finally(()=>{busy=false;}));
        return [202,{operationId:next.operation.id}];
      }
      if(!validateConfirm(input))throw fault('BAD_REQUEST','Explicit confirmation required.',400);
      if(!current||current.plan.id!==input.planId)throw fault('STALE_PLAN');
      if(route==='cancel'){
        if(!['preparing','ready','failed'].includes(current.phase)||current.accepted)throw fault('CUTOVER_PHASE');
        const previous=current.previous;
        if(!current.plan.recovery)await resume(current.prior);
        // Keep the last committed cutover receipt on a cancelled reverse preview.
        if(previous)await save(previous);
        else {await vetPartitionPath(home,join(home,'hub','cutover.json'),{file:true,required:true});const {unlink}=await import('node:fs/promises');await unlink(join(home,'hub','cutover.json'));current=null;}
        return [200,await view({blockers:[]})];
      }
      if(current.direction!==route||current.phase!=='ready'||current.accepted)throw fault('CUTOVER_PHASE');
      requireObservation();
      // Keep Confirm independent of slow full native reads. The worker repeats
      // every exact check before its mutation marker or any authoritative write.
      const {worker,session:legacySession,recoveryError,...prior}=current;
      const next={...prior,accepted:new Date().toISOString(),phase:route==='apply'?'applying':'rolling-back',progress:progress('verify','running',route,!!current.plan.recovery),operation:{id:randomUUID(),direction:route,state:'pending',error:null}};
      await save(next);setImmediate(()=>void recycle().catch(onError));return [202,{operationId:next.operation.id}];
    });}catch(e){if(e.status)return [e.status,{code:e.code,...e.details}];throw e;}
  }
  return {call,frozen};
}

/** Called only by the managed cold boot, before binding its listener. */
export function interruptedCutover(record,error){
  const phase=record.mutated?'held':'failed', stage=record.progress.find(x=>x.state==='running')?.id??'verify';
  return {...record,phase,accepted:record.mutated?record.accepted:null,worker:null,progress:progress(stage,'failed',record.direction,!!record.plan.recovery),operation:{...record.operation,state:phase,error:statusError(error)}};
}
/** Cold boot alone may clear the hold, and only after a read-only proof of
 * the target with no repair process or ordinary writer remaining. */
export async function consumeRepairRequest(home){
  const j=cutoverJournal(home);
  return j.exclusive(async()=>{
    const r=await j.read();
    if(r?.phase!=='held'||r.repairRequested!==true)return false;
    const {repairRequested,...rest}=r;await j.save(rest);return true;
  });
}
export async function finishRepairedCutover({home,check}){
  const j=cutoverJournal(home);
  return j.exclusive(async()=>{
    const r=await j.read();
    if(r?.phase!=='held'||!r.accepted||!r.mutated)return r;
    if(!(await check()).ok)return r;
    const result={...r,phase:r.direction==='apply'?'applied':'rolled-back',previous:null,worker:null,
      progress:progress('restart','done',r.direction),operation:{...r.operation,state:'succeeded',error:null}};
    await j.save(result);return result;
  });
}
export async function executeCutover({home,apply,rollback,onError=()=>{}}){
  const j=cutoverJournal(home);
  return j.exclusive(async()=>{
    let record=await j.read();if(!offWork(record))return record;
    // Held operations need an explicit confirmed retry; normal service trigger
    // repetition is not permission to retry an unknown mutation.
    if(record.phase==='held')return record;
    const save=async next=>{await j.save(next);record=next;};
    const step=async id=>save({...record,progress:progress(id,'running',record.direction,!!record.plan.recovery)});
    const mark=async()=>{if(!record.mutated)await save({...record,mutated:true});};
    try{
      await (record.direction==='apply'?apply:rollback)(record,step,mark);
      await save({...record,phase:record.direction==='apply'?'applied':'rolled-back',previous:null,worker:null,progress:progress('restart','done',record.direction,!!record.plan.recovery),operation:{...record.operation,state:'succeeded',error:null}});
    }catch(e){
      onError(e);await save(interruptedCutover(record,e));
    }
    return record;
  });
}
