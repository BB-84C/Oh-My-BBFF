const byId=id=>document.getElementById(id);
let active=false, request=false, actionBusy=false;
const statusText=text=>{byId('notice').textContent=text;};
async function refresh(){
  if(request||document.hidden)return;request=true;
  try{
    const response=await fetch('./api/v1/instances',{signal:AbortSignal.timeout(3500),cache:'no-store'});
    if(response.status===401){active=false;byId('instance').hidden=true;statusText('To sign in, run oh-my-bbff-hub open and open the launch link.');return;}
    if(!response.ok)throw Error('Hub unavailable');
    const {instances:[row]}=await response.json();active=true;byId('instance').hidden=false;statusText('Connected to local Hub');
    for(const id of ['status','desired','pid','backendPort'])byId(id).textContent=row[id]??'—';
    byId('memory').textContent=(row.memory.rss==null?'—':`${Math.round(row.memory.rss/1048576)} MiB`)+(row.memory.alert?' — above alert threshold':'');
    byId('retry').textContent=row.retry.latched?'Automatic restart paused':row.retry.nextAttemptAtUtc??'—';
    byId('error').hidden=!row.lastError;byId('error').textContent=row.lastError??'';
    for(const [id,disabled] of [['start',['STARTING','READY','UNHEALTHY'].includes(row.status)],['stop',row.status==='STOPPED'],['restart',row.status==='STOPPED']])byId(id).disabled=actionBusy||!!row.operation||disabled;
    byId('open').disabled=row.status!=='READY'||actionBusy||!!row.operation;
    const logs=await fetch('./api/v1/instances/web/logs',{signal:AbortSignal.timeout(3500),cache:'no-store'});
    if(logs.ok){const body=await logs.json();byId('logs').textContent=body.lines.length?body.lines.join('\n'):'No launch logs yet.';}
  }catch{active=false;statusText('Disconnected from Hub. Instance status may be stale.');for(const name of ['start','stop','restart'])byId(name).disabled=true;}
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
void refresh();setInterval(refresh,2500);document.addEventListener('visibilitychange',refresh);
