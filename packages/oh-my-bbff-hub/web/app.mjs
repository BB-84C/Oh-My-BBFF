const byId=id=>document.getElementById(id);
let active=false, request=false, actionBusy=false, copyTimer=null;

const setConnection=(state,text)=>{
  byId('app').dataset.connection=state;
  byId('notice').textContent=text;
};
const statusText=text=>setConnection(active?'warning':'disconnected',text);

function toneFor(status){
  if(status==='READY')return 'ready';
  if(status==='STARTING'||status==='STOPPING')return 'progress';
  if(status==='BACKOFF'||status==='UNHEALTHY')return 'warning';
  if(status==='FAILED'||status==='CONFLICT')return 'danger';
  return 'stopped';
}

function formatUtcClock(stamp){
  if(!stamp)return null;
  const d=new Date(stamp);
  return Number.isNaN(d.getTime())?stamp:d.toISOString().slice(11,19)+' UTC';
}

function summaryFor(row){
  if(row.operation)return 'Applying requested lifecycle action…';
  switch(row.status){
    case 'READY':
      return row.memory?.alert
        ?'Instance is ready, with memory usage above the alert threshold.'
        :'Instance is healthy and ready — open DeepSeek Harness in a new tab.';
    case 'STOPPED':
      return 'Instance is stopped — start this profile when you are ready to work.';
    case 'STARTING':
      return 'Starting DeepSeek Harness and waiting for the local health probe…';
    case 'STOPPING':
      return 'Stopping the verified DeepSeek Harness process…';
    case 'BACKOFF':{
      const n=row.retry?.consecutiveFailures??1, next=formatUtcClock(row.retry?.nextAttemptAtUtc);
      return next
        ?`Exited unexpectedly (attempt #${n}) — automatic retry scheduled for ${next}.`
        :'Exited unexpectedly — automatic retry is scheduled.';
    }
    case 'FAILED':
      return 'Automatic restart paused after repeated failures — review the error below, then Start to retry.';
    case 'UNHEALTHY':
      return 'Process is alive but not responding to health probes — Restart if the interface is stuck.';
    case 'CONFLICT':
      return 'Process ownership could not be verified — lifecycle actions paused to protect shared storage.';
    default:
      return 'Inspecting supervised instance status…';
  }
}

function previewFor(row,mib){
  if(row.pid!=null){
    const parts=[];
    if(mib)parts.push(mib);
    parts.push(`PID ${row.pid}`);
    if(row.backendPort!=null)parts.push(`:${row.backendPort}`);
    return parts.join(' · ');
  }
  if(row.status==='BACKOFF'&&row.retry?.consecutiveFailures){
    return `Attempt #${row.retry.consecutiveFailures} of 6`;
  }
  if(row.status==='FAILED'&&row.retry?.consecutiveFailures){
    return `Paused (${row.retry.consecutiveFailures} attempts)`;
  }
  return '';
}

async function refresh(){
  if(request||document.hidden)return;request=true;
  try{
    const response=await fetch('./api/v1/instances',{signal:AbortSignal.timeout(3500),cache:'no-store'});
    if(response.status===401){
      active=false;
      byId('instance').hidden=true;
      byId('signin').hidden=false;
      setConnection('signin','Sign-in required');
      return;
    }
    if(!response.ok)throw Error('Hub unavailable');
    const {instances:[row]}=await response.json();
    active=true;
    byId('signin').hidden=true;
    const card=byId('instance');
    card.hidden=false;
    card.dataset.status=row.status??'UNKNOWN';
    card.dataset.tone=toneFor(row.status);
    setConnection('connected','Connected to local Hub');
    for(const id of ['status','desired','pid','backendPort'])byId(id).textContent=row[id]??'—';
    const mib=row.memory.rss==null?null:`${Math.round(row.memory.rss/1048576)} MiB`;
    byId('memory').textContent=(mib??'—')+(row.memory.alert?' — above alert threshold':'');
    const chip=byId('headlineMetric');
    const memAlert=!!(mib&&row.memory.alert);
    chip.hidden=!memAlert;
    chip.dataset.alert=memAlert?'true':'false';
    chip.textContent=memAlert?`${mib} · high memory`:'';
    byId('retry').textContent=row.retry.latched?'Automatic restart paused':row.retry.nextAttemptAtUtc??'—';
    byId('summary').textContent=summaryFor(row);
    byId('diagPreview').textContent=previewFor(row,mib);
    byId('error').hidden=!row.lastError;byId('error').textContent=row.lastError??'';
    for(const [id,disabled] of [['start',['STARTING','READY','UNHEALTHY'].includes(row.status)],['stop',row.status==='STOPPED'],['restart',row.status==='STOPPED']])byId(id).disabled=actionBusy||!!row.operation||disabled;
    byId('open').disabled=row.status!=='READY'||actionBusy||!!row.operation;
    const logs=await fetch('./api/v1/instances/web/logs',{signal:AbortSignal.timeout(3500),cache:'no-store'});
    if(logs.ok){const body=await logs.json();byId('logs').textContent=body.lines.length?body.lines.join('\n'):'No launch logs yet.';}
  }catch{
    active=false;
    setConnection('disconnected','Disconnected from Hub. Instance status may be stale.');
    for(const name of ['open','start','stop','restart'])byId(name).disabled=true;
  }
  finally{request=false;}
}

for(const name of ['start','stop','restart'])byId(name).onclick=async()=>{
  if(!active||actionBusy)return;
  if(name!=='start'&&!confirm(`${name==='stop'?'Stop':'Restart'} the DSH web profile? Active work may be interrupted.`))return;
  actionBusy=true;
  try{const r=await fetch('./api/v1/instances/web/actions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:name}),signal:AbortSignal.timeout(5000)});if(!r.ok)statusText('The Hub did not accept the requested action.');}
  catch{statusText('Unable to reach the Hub for the requested action.');}
  finally{actionBusy=false;void refresh();}
};

byId('open').onclick=async()=>{
  if(!active||byId('open').disabled)return;
  const tab=window.open('about:blank','_blank');
  if(!tab){statusText('Allow pop-ups to open DSH in a new tab.');return;}
  tab.opener=null;
  try{
    const res=await fetch('./api/v1/instances/web/open',{method:'POST',signal:AbortSignal.timeout(5000)});
    if(!res.ok)throw Error('Instance not ready');
    const {url}=await res.json();
    if(!/^\/api\/v1\/launch\/[\w-]+$/.test(url))throw Error('Invalid launch ticket');
    tab.location.replace(new URL(url,location.origin).href);
  }catch{tab.close();statusText('Unable to open DSH. Check the instance status and try again.');}
};

byId('copyCmd').onclick=async()=>{
  try{
    await navigator.clipboard.writeText('oh-my-bbff-hub open');
    byId('copyCmd').textContent='Copied';
    clearTimeout(copyTimer);
    copyTimer=setTimeout(()=>{byId('copyCmd').textContent='Copy';},1800);
  }catch{
    statusText('Copy oh-my-bbff-hub open and run it in your terminal.');
  }
};

void refresh();setInterval(refresh,2500);document.addEventListener('visibilitychange',refresh);
