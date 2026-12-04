import {randomUUID} from 'node:crypto';
import {zeroRetry} from './state.mjs';

const startCauses={
  CONFLICT:'A competing DSH writer could not be ruled out.',PORT_CONFLICT:'The assigned listening port is unavailable.',
  DOOR_ROUTE_PENDING:'The Door has not verified this listening port yet. Try again when it is ready.',
  PROFILE_ISOLATION_REQUIRED:'Use a verified multi-profile setup, or copy the kept Web profile instead.',
  WORKSPACE_MOVE_ROUTING_UNVERIFIED:'The saved workspace routing could not be verified.',
  KEEP_WEB_CUSTOM_STORAGE:'Kept Web uses a custom storage root. Remove that override to let Hub start Web on its native default root.',
  COPY_STORAGE_UNVERIFIED:'Hub could not verify the copy’s own native storage patch.',
  COPY_STORAGE_OVERRIDE_CONFLICT:'This copy declares a different storage root. Review its profile patch before starting it.',
  COPY_STORAGE_REPAIR_STOP_REQUIRED:'Stop this copy and any unverified DSH writers before Hub can repair its native storage patch.',
  START_CENSUS_UNAVAILABLE:'Windows could not verify the current DSH writers.',
  GENERATION_UNVERIFIED:'The saved DSH identity could not be verified.',
  PARTITION_UNVERIFIED:'The profile storage root could not be verified.',PARTITION_RECOVERY_REQUIRED:'Finish storage recovery before starting the profile.',
  SHARED_STORAGE_BUSY:'Another managed instance may be writing this storage root. Stop that instance or use an isolated root.',
  RECOVERY_CATALOG_UNVERIFIED:'A recovery receipt could not be verified.',PROFILE_ESCROW_REPAIR_REQUIRED:'Finish profile recovery before starting it.',WORKSPACE_MOVE_REPAIR_REQUIRED:'Finish workspace recovery before starting it.',
  SHARED_HOME_UNVERIFIED:'The installed bundles could not be checked for shared-home compatibility.',SHARED_HOME_UNSAFE:'An installed bundle does not support safe shared-home use.',
  MEMORY_ROLE_INCOMPATIBLE:'The installed Memory role could not be verified.',UNSUPPORTED:'This machine cannot verify the native DSH process.',
  ACTION_PENDING:'Another profile action has not finished.',START_PROFILE_UNAVAILABLE:'The profile directory could not be verified.',
  START_RUNTIME_UNSUPPORTED:'The installed DSH version could not be verified.',START_LAUNCH_UNVERIFIED:'The new generation is awaiting exact identity verification.',
  START_ENDPOINT_UNVERIFIED:'The process is present but its endpoint did not become ready.',
  LAUNCHD_START_UNVERIFIED:'The macOS LaunchAgent is not yet verified. Check dsh bbff-hub status.',
  LAUNCHD_START_REFUSED:'macOS did not start the LaunchAgent. Check System Settings → General → Login Items & Extensions (Allow in Background), then retry.',
  LAUNCHD_CLEANUP_UNVERIFIED:'The macOS LaunchAgent cleanup could not be verified. Check dsh bbff-hub status.',
  START_UNVERIFIED:'Hub could not verify this instance start.',
  MODEL_PROVIDER_UNAVAILABLE:'A required model provider is missing from this profile.',
  MODEL_OVERLAY_DUPLICATE:'A user overlay replaces a provider configuration in the same file.',
  MODEL_COMPOSITION_UNVERIFIED:'The next model configuration could not be verified.'
};
const transient=new Set(['CONFLICT','PORT_CONFLICT','START_CENSUS_UNAVAILABLE','GENERATION_UNVERIFIED','ACTION_PENDING']);
const waits=[2000,5000,10000];
const exitCodes=new Set(['PROCESS_EXITED','PROCESS_BIRTH_MISMATCH','LAUNCH_NOT_OBSERVED']);

export function makeSupervisor({store,ops,profile='web',exclusive=fn=>fn(),now=Date.now,memoryLimit=0,startupMs=45_000,stableMs=60_000}={}) {
  const row=()=>store.snapshot().instances[profile];
  let status='STOPPED', lastError=null, pending=null, busy=false, closed=false, firstProbe=null, healthySince=null, failures=0, over=0, rss=null, memoryAlert=false, verificationFailures=0, competingPids=[],lastStop=null;
  const iso=n=>new Date(n).toISOString();
  const update=fn=>store.update(fn,profile);
  const resetObservations=()=>{firstProbe=now();healthySince=null;failures=0;over=0;rss=null;memoryAlert=false;verificationFailures=0;competingPids=[];};
  const clear=(r)=>{r.launch=null;r.process=null;r.operation=null;};
  const retire=async r=>{if(r.launch)await ops.retire?.(r);};
  const conflict=message=>{status='CONFLICT';lastError=message;};
  let blocked=null, awaitingEndpoint=null;
  async function issue(raw,phase,{recheck=false,detail}={}){
    const code=Object.hasOwn(startCauses,raw)?raw:'START_UNVERIFIED', r=row(), generation=r.launch?.generation??null;
    const attempts=blocked?.generation===generation?blocked.attempts+1:1;
    const wait=recheck&&transient.has(code)?waits[attempts-1]:undefined, at=now();
    const explanation=(code==='CONFLICT'||code.startsWith('MODEL_'))&&typeof detail==='string'&&detail.length<270?detail.replace('. Stop the competing process','; stop the competing process'):startCauses[code];
    const record={code,phase,atUtc:iso(at),generation,message:`${wait!==undefined?'Start deferred':'Start not verified'}: ${explanation}`,...(wait!==undefined?{retryAtUtc:iso(at+wait)}:{})};
    if(recheck)blocked={generation,attempts,next:wait===undefined?Infinity:at+wait};
    await update(x=>{x.startIssue=record;});lastError=record.message;return record;
  }
  function view(){const r=row();return {profile,desired:r.desired,status,pid:r.process?.pid??null,backendPort:r.backendPort,publicPort:r.publicPort,health:status==='READY'?'healthy':status==='UNHEALTHY'?'unhealthy':'unknown',verificationPending:verificationFailures>0,memory:{rss,alert:memoryAlert},retry:r.retry,lastError:lastError??lastStop?.warning??(competingPids.length?`WARNING: possible second DSH writer (PID ${competingPids.join(', ')}). Stop the competing launch. Do not start DSH another way.`:r.lastFailure),competingPids,operation:pending??r.operation,lastStop,...(r.startIssue?{startIssue:r.startIssue}:{}),...(r.lastExit?{lastExit:r.lastExit}:{})};}
  async function fail(msg,exit){
    const prior=row();await retire(prior);
    await update(r=>{if(exit)r.lastExit={code:exitCodes.has(exit.code)?exit.code:'PROCESS_EXITED',generation:prior.launch.generation,pid:prior.process?.pid??null,atUtc:iso(now())};clear(r);r.lastFailure=msg; const n=++r.retry.consecutiveFailures;r.retry.latched=n>=6;r.retry.nextAttemptAtUtc=n>=6?null:iso(now()+Math.min(30000,1000*2**(n-1)));});
    resetObservations();status=row().retry.latched?'FAILED':'BACKOFF';lastError=msg;
  }
  const startGeneration=()=>exclusive(async()=>{
    const gen=randomUUID();
    try {await ops.preflight(row());} catch(e) {
      await issue(e.code,'preflight',{recheck:true,detail:e.startDetail});status=e.code==='UNSUPPORTED'?'FAILED':'BLOCKED';return false;
    }
    try{
      const spec=await ops.prepare(gen,row());
      await update(r=>{r.backendPort=spec.port;r.launch={generation:gen,preparedAtUtc:iso(now()),specDigest:spec.digest,...(Array.isArray(spec.providerIds)?{modelProviderIds:spec.providerIds}:{}),...(spec.activationDigest?{activationDigest:spec.activationDigest,storageRoot:spec.storageRoot}:{})};r.retry.nextAttemptAtUtc=null;delete r.startIssue;});
      blocked=null;status='STARTING';lastError=null;resetObservations();
      const observed=await ops.spawn(spec);
      if(observed){
        await update(r=>{r.process=observed;});
        if(ops.abortStartup)awaitingEndpoint={gen,deadline:now()+startupMs};
      }
      return true;
    }catch(e){
      // Preserve the intent until an exact later check identifies this actor
      // or proves it exited. A timeout alone does not permit a replacement.
      if(row().launch){await issue(e.code?.startsWith('LAUNCHD_')?e.code:'START_LAUNCH_UNVERIFIED','reconcile');status='STARTING';}
      else if(e.code?.startsWith('MODEL_')){await issue(e.code,'prepare',{recheck:true,detail:e.startDetail});status='BLOCKED';}
      else{const r=await issue(e.code,'prepare');await fail(r.message);}
      return false;
    }
  });
  async function reconcile(r){
    try{return await ops.reconcile(r);}catch(e){return {state:'unknown',code:e.code??'GENERATION_UNVERIFIED'};}
  }
  const stopGeneration=async kind=>{
    let r=row();
    await update(x=>{x.desired='stopped';x.retry=zeroRetry();if(x.launch)x.operation={id:randomUUID(),kind,phase:'stopping',targetGeneration:x.launch.generation};});
    status='STOPPING';lastError=null;lastStop=null;
    if(r.launch){
      const result=await reconcile(r);
      if(!['gone','owned'].includes(result.state)){conflict(result.reason??'Cannot verify DSH ownership');return false;}
      lastStop={mode:'gone'};
      if(result.state==='owned'){
        if(!r.process){await update(x=>{x.process=result.identity;});r=row();}
        try{lastStop=await ops.terminate(result.identity,r)??{mode:'legacy-forced'};if((await reconcile(row())).state!=='gone')throw Error('STOP_UNVERIFIED: DSH identity has not disappeared');}
        catch(e){conflict(e.message);return false;}
      }
    }
    await retire(r);
    await update(x=>{clear(x);x.lastFailure=null;delete x.startIssue;});status='STOPPED';resetObservations();return true;
  };
  async function tickInner(){
    let r=row();
    if(blocked){if(blocked.generation!==(r.launch?.generation??null)||r.operation)blocked=null;else if(now()<blocked.next)return;}
    if(!r.launch){if(r.desired==='stopped'){status='STOPPED';lastError=null;competingPids=[];return;} if(r.retry.latched){status='FAILED';return;}if(r.retry.nextAttemptAtUtc&&now()<Date.parse(r.retry.nextAttemptAtUtc)){status='BACKOFF';return;}await startGeneration();return;}
    if(r.operation && status!=='CONFLICT'){await stopGeneration(r.operation.kind);return;}
    if(r.operation)return; // failed stop: manual retry only
    const found=await reconcile(r);
    competingPids=found.competingPids??[];
    if(found.state==='unknown'){
      verificationFailures=1;await issue(found.code??'GENERATION_UNVERIFIED','reconcile',{recheck:true});status='BLOCKED';return;
    }
    verificationFailures=0;
    if(found.state==='conflict'){await issue(found.code??'CONFLICT','reconcile',{recheck:true});status='CONFLICT';return;}
    if(found.state==='gone'){if(r.desired==='running')await fail('DSH generation exited before or during service',found);else{await retire(r);await update(clear);status='STOPPED';}return;}
    blocked=null;
    if(!r.process){await update(x=>{x.process=found.identity;});r=row();}
    if(r.desired==='stopped'){await stopGeneration('stop');return;}
    firstProbe??=now();
    let sample;try{sample=await ops.probe(r,found.identity);}catch{sample={healthy:false,rss:null};}
    if(awaitingEndpoint?.gen===r.launch.generation){
      if(!sample.healthy&&now()>=awaitingEndpoint.deadline){
        const issueCode='LAUNCHD_START_UNVERIFIED';
        try{await ops.abortStartup(r);}
        catch{await issue('LAUNCHD_CLEANUP_UNVERIFIED','endpoint',{recheck:true});status='BLOCKED';return;}
        awaitingEndpoint=null;
        const result=await issue(issueCode,'endpoint');await fail(result.message);return;
      }
      if(sample.healthy)awaitingEndpoint=null;
    }
    rss=sample.rss??null;
    if(memoryLimit&&rss!==null){if(rss>memoryLimit){if(++over>=3)memoryAlert=true;}else if(rss<memoryLimit*0.9){over=0;memoryAlert=false;}}
    if(sample.healthy){
      const modelIds=r.launch?.modelProviderIds, gen=r.launch?.generation;
      const persist=Array.isArray(modelIds)&&r.lastModelProviders?.generation!==gen;
      if(r.startIssue||persist)await update(x=>{
        delete x.startIssue;
        if(persist&&x.launch?.generation===gen)x.lastModelProviders={generation:gen,ids:modelIds};
      });
      failures=0;healthySince??=now();status='READY';lastError=null;if(r.retry.consecutiveFailures&&now()-healthySince>=stableMs)await update(x=>{x.retry=zeroRetry();x.lastFailure=null;});
    }
    else{healthySince=null;failures++;const booting=(status==='STARTING'||status==='STOPPED')&&now()-firstProbe<startupMs;
      status=booting?'STARTING':sample.outageConfirmed||failures>=3||status==='UNHEALTHY'?'UNHEALTHY':status;
      if(status==='UNHEALTHY')lastError='DSH is alive but the native web probe is not responding';}
  }
  let probeWork=null, actionWork=null;
  const tick=()=>{
    if(busy||pending||closed)return Promise.resolve();
    busy=true;
    probeWork=tickInner().finally(()=>{busy=false;probeWork=null;});
    return probeWork;
  };
  const action=async name=>{
    if(pending||closed)throw Object.assign(Error('Another Hub operation is pending'),{code:'BUSY'});
    pending=name;blocked=null;ops.allowRecovery?.();
    actionWork=(async()=>{
      if(probeWork)await probeWork.catch(()=>{});
      if(name==='stop')return await stopGeneration('stop');
      if(!['start','restart'].includes(name))throw Error('Unknown action');
      if(name==='start'&&row().launch){await tickInner();return !['BLOCKED','CONFLICT','FAILED','BACKOFF'].includes(status);}
      if(name==='restart'){
        await ops.verifyNextLaunch?.(row());
        if(!(await stopGeneration('restart')))return false;
      }
      await update(r=>{r.desired='running';r.retry=zeroRetry();r.lastFailure=null;delete r.startIssue;});return await startGeneration();
    })().finally(()=>{pending=null;actionWork=null;});
    return actionWork;
  };
  return {view,tick,action,recordStartIssue:(code,phase='preflight')=>issue(code,phase),isBusy:()=>busy||!!pending,isActionPending:()=>!!pending,logs:(n)=>ops.log(row(),n),async close(){closed=true;await Promise.allSettled([probeWork,actionWork]);await ops.close?.();}};
}
