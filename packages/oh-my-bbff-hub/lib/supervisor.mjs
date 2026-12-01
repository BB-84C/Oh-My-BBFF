import {randomUUID} from 'node:crypto';
import {zeroRetry} from './state.mjs';

export function makeSupervisor({store,ops,profile='web',exclusive=fn=>fn(),fresh=fn=>fn(),now=Date.now,memoryLimit=0,startupMs=45_000,stableMs=60_000}={}) {
  const row=()=>store.snapshot().instances[profile];
  let status='STOPPED', lastError=null, pending=null, busy=false, closed=false, firstProbe=null, healthySince=null, failures=0, over=0, rss=null, memoryAlert=false, verificationFailures=0, competingPids=[],lastStop=null;
  const iso=n=>new Date(n).toISOString();
  const update=fn=>store.update(fn,profile);
  const resetObservations=()=>{firstProbe=now();healthySince=null;failures=0;over=0;rss=null;memoryAlert=false;verificationFailures=0;competingPids=[];};
  const clear=(r)=>{r.launch=null;r.process=null;r.operation=null;};
  const retire=async r=>{if(r.launch)await ops.retire?.(r);};
  const conflict=message=>{status='CONFLICT';lastError=message;};
  let blocked=null;
  const block=message=>{blocked={generation:row().launch?.generation??null,at:now()};status='BLOCKED';lastError=message;};
  function view(){const r=row();return {profile,desired:r.desired,status,pid:r.process?.pid??null,backendPort:r.backendPort,publicPort:r.publicPort,health:status==='READY'?'healthy':status==='UNHEALTHY'?'unhealthy':'unknown',verificationPending:verificationFailures>0,memory:{rss,alert:memoryAlert},retry:r.retry,lastError:lastError??(competingPids.length?`WARNING: possible second DSH writer (PID ${competingPids.join(', ')}). Stop the competing launch. Do not start DSH another way.`:r.lastFailure),competingPids,operation:pending??r.operation,lastStop};}
  async function fail(msg){
    await retire(row());
    await update(r=>{clear(r);r.lastFailure=msg; const n=++r.retry.consecutiveFailures;r.retry.latched=n>=6;r.retry.nextAttemptAtUtc=n>=6?null:iso(now()+Math.min(30000,1000*2**(n-1)));});
    resetObservations();status=row().retry.latched?'FAILED':'BACKOFF';lastError=msg;
  }
  const startGeneration=()=>fresh(()=>exclusive(async()=>{
    const gen=randomUUID();
    try {await ops.preflight();} catch(e) {if(e.code==='UNSUPPORTED'){status='FAILED';lastError=e.message;}else if(ops.usesNativeHandles)block(e.message);else conflict(e.message);return;}
    try{
      const spec=await ops.prepare(gen,row());
      await update(r=>{r.backendPort=spec.port;r.launch={generation:gen,preparedAtUtc:iso(now()),specDigest:spec.digest,...(spec.activationDigest?{activationDigest:spec.activationDigest,storageRoot:spec.storageRoot}:{})};r.retry.nextAttemptAtUtc=null;});
      status='STARTING';lastError=null;resetObservations();
      const observed=await ops.spawn(spec);
      if(observed)await update(r=>{r.process=observed;});
    }catch(e){
      // A published launch intent survives any uncertain spawn/result; never retry until inventoried.
      if(row().launch){status='STARTING';lastError='Child launch needs reconciliation';}
      else await fail(e.message);
    }
  }));
  async function reconcile(r){
    try{return await ops.reconcile(r);}catch(e){return {state:'unknown',reason:e.message};}
  }
  const stopGeneration=kind=>fresh(async()=>{
    const r=row();
    await update(x=>{x.desired='stopped';x.retry=zeroRetry();if(x.launch)x.operation={id:randomUUID(),kind,phase:'stopping',targetGeneration:x.launch.generation};});
    status='STOPPING';lastError=null;lastStop=null;
    if(r.launch){
      const result=await reconcile(r);
      if(!['gone','owned'].includes(result.state)){conflict(result.reason??'Cannot verify DSH ownership');return false;}
      lastStop={mode:'gone'};
      if(result.state==='owned'){
        try{lastStop=await ops.terminate(result.identity,r)??{mode:'legacy-forced'};if((await reconcile(row())).state!=='gone')throw Error('STOP_UNVERIFIED: DSH identity has not disappeared');}
        catch(e){conflict(e.message);return false;}
      }
    }
    await retire(r);
    await update(x=>{clear(x);x.lastFailure=null;});status='STOPPED';resetObservations();return true;
  });
  async function tickInner(){
    let r=row();
    if(blocked){if(blocked.generation===(r.launch?.generation??null)&&now()-blocked.at<300000&&!r.operation)return;blocked=null;}
    if(!r.launch){if(r.desired==='stopped'){status='STOPPED';lastError=null;competingPids=[];return;} if(r.retry.latched){status='FAILED';return;}if(r.retry.nextAttemptAtUtc&&now()<Date.parse(r.retry.nextAttemptAtUtc)){status='BACKOFF';return;}await startGeneration();return;}
    if(r.operation && status!=='CONFLICT'){await stopGeneration(r.operation.kind);return;}
    if(r.operation)return; // failed stop: manual retry only
    const found=await reconcile(r);
    competingPids=found.competingPids??[];
    if(found.state==='unknown'){
      if(ops.usesNativeHandles){verificationFailures=1;block(found.reason??'Cannot verify DSH ownership');return;}
      if(++verificationFailures>=3)conflict(found.reason??'Cannot verify DSH ownership');
      else if(status==='STOPPED'&&r.desired==='running')status='STARTING';
      return;
    }
    verificationFailures=0;
    if(found.state==='conflict'){conflict(found.reason??'Cannot verify DSH ownership');return;}
    if(found.state==='gone'){if(r.desired==='running')await fail('DSH generation exited before or during service');else{await retire(r);await update(clear);status='STOPPED';}return;}
    if(!r.process){await update(x=>{x.process=found.identity;});r=row();}
    if(r.desired==='stopped'){await stopGeneration('stop');return;}
    firstProbe??=now();
    let sample;try{sample=await ops.probe(r,found.identity);}catch{sample={healthy:false,rss:null};}
    rss=sample.rss??null;
    if(memoryLimit&&rss!==null){if(rss>memoryLimit){if(++over>=3)memoryAlert=true;}else if(rss<memoryLimit*0.9){over=0;memoryAlert=false;}}
    if(sample.healthy){failures=0;healthySince??=now();status='READY';lastError=null;if(r.retry.consecutiveFailures&&now()-healthySince>=stableMs)await update(x=>{x.retry=zeroRetry();x.lastFailure=null;});}
    else{healthySince=null;failures++;const booting=(status==='STARTING'||status==='STOPPED')&&now()-firstProbe<startupMs;
      status=booting?'STARTING':failures>=3||status==='UNHEALTHY'?'UNHEALTHY':status;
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
      if(name==='start'&&row().launch){await tickInner();return;}
      if(name==='restart'&&!(await stopGeneration('restart')))return false;
      await update(r=>{r.desired='running';r.retry=zeroRetry();r.lastFailure=null;});await startGeneration();return true;
    })().finally(()=>{pending=null;actionWork=null;});
    return actionWork;
  };
  return {view,tick,action,isBusy:()=>busy||!!pending,isActionPending:()=>!!pending,logs:(n)=>ops.log(row(),n),async close(){closed=true;await Promise.allSettled([probeWork,actionWork]);await ops.close?.();}};
}
