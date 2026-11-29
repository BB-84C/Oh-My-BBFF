const $=id=>document.getElementById(id);
const app=$('app'), unitsEl=$('units');
const units=new Map(), pending=new Set(), flashTimers=new Map();
let rows=[], online=false, inflight=false, lastContact=null, skew=0, pipKey='', copyTimer=null;

// status -> [tone, glyph]. Tone picks the colour, glyph picks the shape.
const KINDS={READY:['ready','ready'],STOPPED:['stopped','stopped'],STARTING:['progress','progress'],STOPPING:['progress','progress'],BACKOFF:['warning','retry'],UNHEALTHY:['warning','alert'],FAILED:['danger','failed'],CONFLICT:['danger','blocked']};
const kind=status=>KINDS[status]??['stopped','stopped'];
const clock=date=>date.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});
const mib=row=>row.memory?.rss==null?null:`${Math.round(row.memory.rss/1048576).toLocaleString('en-US')} MiB`;
const attempts=row=>{const n=row.retry?.consecutiveFailures??0;return n?`${n} failed ${n===1?'attempt':'attempts'}`:'';};
const names=list=>list.map(row=>row.profile).join(', ');
// Write only on change: the verdict and the error box are live regions, and a rewrite is re-announced.
const put=(el,text)=>{if(el.textContent!==text)el.textContent=text;};
function secondsUntil(stamp){
  const at=Date.parse(stamp??'');
  return Number.isNaN(at)?null:Math.max(0,Math.ceil((at-Date.now()-skew)/1000));
}

function lineFor(row){
  if(row.operation)return 'Applying your request…';
  switch(row.status){
    case 'READY':{const used=mib(row);return !used?'Healthy':row.memory.alert?`Healthy, but memory is high · ${used} in use`:`Healthy · ${used} in use`;}
    case 'STOPPED':return 'Not running';
    case 'STARTING':return 'Starting DeepSeek Harness…';
    case 'STOPPING':return 'Stopping…';
    case 'BACKOFF':{
      const wait=secondsUntil(row.retry?.nextAttemptAtUtc), failed=attempts(row);
      return `Exited unexpectedly · ${wait==null?'retrying shortly':wait>0?`retrying in ${wait} s`:'retrying now'}${failed?` · ${failed}`:''}`;
    }
    case 'FAILED':return row.retry?.latched?`Automatic restart paused after ${attempts(row)||'repeated failures'}`:'Could not start';
    case 'UNHEALTHY':return 'Running, but not answering health checks';
    case 'CONFLICT':return 'Ownership could not be verified · actions are on hold';
    default:return 'Status unknown';
  }
}

// One answer for the whole page: is everything alive, and what needs you?
function verdict(){
  const view=app.dataset.view;
  if(view==='signin')return {tone:'locked',title:'Sign-in needed',lede:'This Hub opens only with a one-time launch link from the machine it runs on. Yours is missing or has expired.'};
  if(view==='offline')return {tone:'danger',title:'Hub unreachable',lede:lastContact?`Last contact at ${clock(lastContact)}. What you see may be out of date. Still trying.`:'This page cannot reach the Hub. Still trying.'};
  if(!rows.length)return view==='live'?{tone:'stopped',title:'Nothing to supervise',lede:'The Hub is running, with no processes registered.'}:{tone:'idle',title:'Checking the Hub',stop:'…',lede:''};
  const pick=(...list)=>rows.filter(row=>list.includes(row.status)), one=list=>list.length===1;
  const need=pick('FAILED','CONFLICT'), stuck=pick('UNHEALTHY'), back=pick('BACKOFF'), up=pick('READY'), down=pick('STOPPED');
  const moving=rows.filter(row=>row.operation||row.status==='STARTING'||row.status==='STOPPING');
  if(need.length)return {tone:'danger',title:'Needs you',lede:one(need)?`${need[0].profile} cannot recover on its own. Read its error, then act.`:`${need.length} processes cannot recover on their own: ${names(need)}.`};
  if(stuck.length)return {tone:'warning',title:'Not responding',lede:one(stuck)?`${stuck[0].profile} is running but not answering. Restart it if it stays stuck.`:`${stuck.length} processes are running but not answering: ${names(stuck)}.`};
  if(back.length)return {tone:'warning',title:'Recovering',lede:one(back)?`${back[0].profile} exited unexpectedly. The Hub is restarting it.`:`${back.length} processes exited unexpectedly. The Hub is restarting them.`};
  if(moving.length){
    const starting=moving.some(row=>row.status==='STARTING'), stopping=!starting&&moving.some(row=>row.status==='STOPPING');
    return {tone:'progress',stop:'…',title:starting?'Starting up':stopping?'Shutting down':'Working on it',lede:starting?`${names(moving)} will be ready in a few seconds.`:'The Hub is applying your request.'};
  }
  if(up.length===rows.length){
    const heavy=up.filter(row=>row.memory?.alert);
    return {tone:'ready',title:'Everything is up',lede:heavy.length?`${names(heavy)} ${one(heavy)?'is':'are'} running, but using a lot of memory.`:one(up)?`${up[0].profile} is running and ready to open.`:`All ${up.length} processes are running.`};
  }
  if(up.length)return {tone:'ready',title:`${up.length} of ${rows.length} up`,lede:`${names(down)} ${one(down)?'is':'are'} stopped.`};
  if(down.length===rows.length)return {tone:'stopped',title:'Nothing is running',lede:one(down)?`Start ${down[0].profile} when you are ready to work.`:'Start a process when you are ready to work.'};
  return {tone:'stopped',title:'Status unknown',lede:''};
}

function unitFor(profile){
  let unit=units.get(profile);
  if(unit)return unit;
  const root=$('unitTemplate').content.firstElementChild.cloneNode(true);
  const ref=Object.fromEntries([...root.querySelectorAll('[data-ref]')].map(el=>[el.dataset.ref,el]));
  root.id=`unit-${profile}`;root.dataset.profile=profile;
  ref.name.id=`unit-${profile}-name`;ref.name.textContent=profile;root.setAttribute('aria-labelledby',ref.name.id);
  ref.more.addEventListener('toggle',()=>{if(ref.more.open)void loadLogs(profile);});
  unitsEl.append(root);
  unit={root,ref};units.set(profile,unit);
  return unit;
}

function paintUnit(row){
  const {root,ref}=unitFor(row.profile), [tone,glyph]=kind(row.status), status=row.status??'UNKNOWN';
  const locked=!online||pending.has(row.profile)||!!row.operation;
  root.dataset.status=status;root.dataset.tone=tone;root.toggleAttribute('data-stale',!online);root.toggleAttribute('data-alert',!!row.memory?.alert);
  if(ref.glyph.getAttribute('href')!==`#g-${glyph}`)ref.glyph.setAttribute('href',`#g-${glyph}`);
  put(ref.status,status);
  put(ref.line,lineFor(row));
  ref.error.hidden=!row.lastError;
  put(ref.errorLabel,status==='READY'?'Earlier error':'Last error');
  put(ref.errorText,row.lastError??'');
  ref.open.disabled=locked||status!=='READY';
  ref.start.disabled=locked||['STARTING','READY','UNHEALTHY'].includes(status);
  ref.restart.disabled=locked||status==='STOPPED';
  ref.stop.disabled=locked||status==='STOPPED';
  put(ref.desired,String(row.desired??'—'));
  put(ref.pid,String(row.pid??'—'));
  put(ref.port,String(row.backendPort??'—'));
  put(ref.memory,(mib(row)??'—')+(row.memory?.alert?' · above alert threshold':''));
  const next=Date.parse(row.retry?.nextAttemptAtUtc??'');
  put(ref.retry,row.retry?.latched?'Paused':Number.isNaN(next)?'—':clock(new Date(next)));
  put(ref.preview,row.pid==null?'':`PID ${row.pid}${row.backendPort==null?'':` · port ${row.backendPort}`}`);
}

function paintPips(){
  const key=rows.map(row=>`${row.profile}:${row.status}`).join('|');
  if(key===pipKey)return;
  pipKey=key;
  $('pips').replaceChildren(...rows.map(row=>{
    const item=$('pipTemplate').content.firstElementChild.cloneNode(true), link=item.querySelector('a'), [tone,glyph]=kind(row.status);
    link.href=`#${encodeURIComponent(`unit-${row.profile}`)}`;link.dataset.tone=tone;link.title=`${row.profile} · ${row.status}`;
    item.querySelector('use').setAttribute('href',`#g-${glyph}`);
    item.querySelector('.sr-only').textContent=`${row.profile}: ${row.status}`;
    return item;
  }));
}

function paint(){
  const view=app.dataset.view, listed=rows.length>0&&(view==='live'||view==='offline');
  for(const [profile,unit] of units)if(!rows.some(row=>row.profile===profile)){unit.root.remove();units.delete(profile);}
  for(const row of rows)paintUnit(row);
  const answer=verdict();
  app.dataset.tone=answer.tone;
  put($('verdictText'),answer.title);
  put($('verdictStop'),answer.stop??'.');
  put($('lede'),answer.lede);
  document.title=`${answer.title} · Oh-My-BBFF Hub`;
  $('signin').hidden=view!=='signin';
  $('processes').hidden=!listed;
  $('tally').hidden=!listed;
  if(listed){
    const up=rows.filter(row=>row.status==='READY').length;
    put($('tallyText'),`${up} of ${rows.length} up`);
    put($('processCount'),String(rows.length));
    paintPips();
  }
  put($('notice'),view==='live'?'Live':view==='signin'?'Locked':view==='offline'?'Offline':'Connecting…');
}

function show(view){app.dataset.view=view;paint();}

function flash(profile,message){
  const unit=units.get(profile);
  if(!unit)return;
  unit.ref.flash.textContent=message;unit.ref.flash.hidden=false;
  clearTimeout(flashTimers.get(profile));
  flashTimers.set(profile,setTimeout(()=>{unit.ref.flash.hidden=true;},8000));
}

async function loadLogs(profile){
  const unit=units.get(profile);
  if(!unit)return;
  try{
    const response=await fetch(`./api/v1/instances/${encodeURIComponent(profile)}/logs`,{signal:AbortSignal.timeout(3500),cache:'no-store'});
    if(!response.ok)return;
    const body=await response.json();
    put(unit.ref.logs,body.lines.length?body.lines.join('\n'):'No launch logs yet.');
  }catch{}
}

async function refresh(){
  if(inflight||document.hidden)return;inflight=true;
  try{
    const response=await fetch('./api/v1/instances',{signal:AbortSignal.timeout(3500),cache:'no-store'});
    if(response.status===401){online=false;rows=[];pipKey='';show('signin');return;}
    if(!response.ok)throw Error('Hub unavailable');
    const body=await response.json(), stamp=Date.parse(response.headers.get('date')??''), drift=stamp-Date.now();
    // Retry countdowns follow the Hub clock when this device's clock disagrees with it.
    skew=Number.isNaN(stamp)||Math.abs(drift)<2000?0:drift;
    rows=Array.isArray(body.instances)?body.instances.filter(row=>row&&typeof row.profile==='string'):[];
    online=true;lastContact=new Date();
    show('live');
    await Promise.all(rows.filter(row=>units.get(row.profile)?.ref.more.open).map(row=>loadLogs(row.profile)));
  }catch{
    online=false;
    show(app.dataset.view==='signin'?'signin':'offline');
  }finally{inflight=false;}
}

async function act(profile,name){
  if(!online||pending.has(profile))return;
  if(name!=='start'&&!confirm(`${name==='stop'?'Stop':'Restart'} the DSH ${profile} profile? Active work may be interrupted.`))return;
  pending.add(profile);paint();
  try{
    const response=await fetch(`./api/v1/instances/${encodeURIComponent(profile)}/actions`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:name}),signal:AbortSignal.timeout(5000)});
    if(!response.ok)flash(profile,'The Hub did not accept the requested action.');
  }catch{flash(profile,'Unable to reach the Hub for the requested action.');}
  finally{pending.delete(profile);paint();void refresh();}
}

async function openInstance(profile){
  if(!online)return;
  const tab=window.open('about:blank','_blank');
  if(!tab){flash(profile,'Allow pop-ups to open DSH in a new tab.');return;}
  tab.opener=null;
  try{
    const response=await fetch(`./api/v1/instances/${encodeURIComponent(profile)}/open`,{method:'POST',signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error('Instance not ready');
    const {url}=await response.json();
    if(!/^\/api\/v1\/launch\/[\w-]+$/.test(url))throw Error('Invalid launch ticket');
    tab.location.replace(new URL(url,location.origin).href);
  }catch{tab.close();flash(profile,'Unable to open DSH. Check the status and try again.');}
}

unitsEl.addEventListener('click',event=>{
  const button=event.target.closest('button[data-action]'), profile=button?.closest('.unit')?.dataset.profile;
  if(!button||button.disabled||!profile)return;
  void (button.dataset.action==='open'?openInstance(profile):act(profile,button.dataset.action));
});

$('copyCmd').onclick=async()=>{
  const button=$('copyCmd');
  try{await navigator.clipboard.writeText('oh-my-bbff-hub open');button.textContent='Copied';}
  catch{button.textContent='Select and copy';}
  clearTimeout(copyTimer);copyTimer=setTimeout(()=>{button.textContent='Copy';},1800);
};

$('hubHost').textContent=location.host;
void refresh();
setInterval(refresh,2500);
setInterval(()=>{if(online&&rows.some(row=>row.status==='BACKOFF'))paint();},1000);
document.addEventListener('visibilitychange',refresh);
