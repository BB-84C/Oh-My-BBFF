const $=id=>document.getElementById(id);
const app=$('app'), unitsEl=$('units');
const units=new Map(), pending=new Set(), flashTimers=new Map();
let rows=[], online=false, inflight=false, lastContact=null, skew=0, pipKey='';
// What this viewer may do comes from the Hub (`viewer.can`), never from the address in the browser.
let viewer=null, roster=null, remoteInfo=null, rosterKey='', reachKey='', reachBusy=false;
const noteTimers=new Map();
const can=name=>viewer?.can?.[name]!==false;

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

const day=ms=>new Date(ms).toLocaleDateString([], {day:'numeric',month:'short'});
const relative=new Intl.RelativeTimeFormat('en',{numeric:'always'});
// The Hub records activity at most once every five minutes, so anything fresher is "in the last 5 minutes".
function seen(ms){
  const s=Math.max(0,(Date.now()+skew-ms)/1000);
  if(s<360)return 'Active in the last 5 minutes';
  return `Last seen ${s<3600?relative.format(-Math.round(s/60),'minute'):s<86400?relative.format(-Math.round(s/3600),'hour'):relative.format(-Math.round(s/86400),'day')}`;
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
  if(view==='signin')return {tone:'locked',title:'Sign-in needed',lede:'You are on the computer that runs this Hub. Continue to manage it from this browser.'};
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
  ref.open.hidden=!can('open');
  for(const name of ['start','restart','stop'])ref[name].hidden=!can('lifecycle');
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

// ---------- Remote access and paired devices ----------
// Every signed-in viewer sees whether remote access is on; only the local owner gets the controls and the device list.

function note(id,message){
  put($(id),message);$(id).hidden=false;
  clearTimeout(noteTimers.get(id));noteTimers.set(id,setTimeout(()=>{$(id).hidden=true;},8000));
}
// state -> [tone, title, sentence]. The state word is always printed beside it.
const REACH={
  on:['ready','Remote access is on','Paired devices can reach this machine through Tailscale.'],
  off:['stopped','Remote access is off','Nothing on this machine is published to other devices.'],
  partial:['warning','Remote access is partly on','Only some of the addresses below are published.'],
  conflict:['danger','Remote access is blocked','Another Tailscale rule already uses these addresses. The Hub will not overwrite it.'],
  unavailable:['stopped','Tailscale is not available','Tailscale is not installed or not signed in on this computer.'],
  unset:['stopped','Remote access is not set up','No Tailscale address is configured for this Hub.'],
};
const REACH_ERRORS={STALE_REMOTE_PLAN:'The addresses changed while you were looking. Check them and try again.',REMOTE_CONFLICT:'Another Tailscale rule uses these addresses. Nothing was changed.',REMOTE_UNAVAILABLE:'Tailscale is not available on this computer. Nothing was changed.',REMOTE_CHANGE_FAILED:'Tailscale did not accept the change.'};
function paintRemote(){
  const view=app.dataset.view, plan=remoteInfo?.tailscale, shown=!!plan&&(view==='live'||view==='offline');
  $('remote').hidden=!shown;
  if(!shown)return;
  const state=plan.configured===false?'unset':Object.hasOwn(REACH,plan.state)?plan.state:'off', [tone,title,line]=REACH[state], card=$('reach');
  card.dataset.state=state;card.dataset.tone=tone;card.toggleAttribute('data-stale',!online);
  put($('reachTitle'),title);put($('reachLine'),reachBusy?'Applying your request…':line);
  put($('reachState'),state==='unset'?'NOT SET UP':state.toUpperCase());
  // For a conflict or a missing Tailscale the sentence above already is the error; the box is for anything else.
  const extra=['conflict','unavailable'].includes(state)?'':plan.lastError??'';
  $('reachError').hidden=!extra;put($('reachErrorText'),extra);
  const apply=can('remote')&&plan.canApply===true, remove=can('remote')&&plan.canRemove===true;
  $('reachApply').hidden=!apply;$('reachRemove').hidden=!remove;$('reachActions').hidden=!apply&&!remove;
  $('reachApply').disabled=$('reachRemove').disabled=!online||reachBusy;
  const rows=(Array.isArray(plan.mappings)?plan.mappings:[]).map(row=>({role:row.role==='web'?'DSH':'Hub',url:String(row.url??''),mark:state==='unavailable'?'Not known':row.applied?'Published':'Not published',applied:!!row.applied}));
  const key=JSON.stringify(rows);
  $('reachRows').hidden=!rows.length;
  if(key===reachKey)return;
  reachKey=key;
  $('reachRows').replaceChildren(...rows.map(row=>{
    const item=$('linkTemplate').content.firstElementChild.cloneNode(true);
    for(const name of ['role','url','mark'])item.querySelector(`[data-ref=${name}]`).textContent=row[name];
    item.dataset.applied=String(row.applied);
    return item;
  }));
}
async function changeRemote(action){
  const plan=remoteInfo?.tailscale;
  if(!online||reachBusy||!plan)return;
  if(action==='remove'&&!confirm('Turn off remote access? Paired devices cannot reach this machine until you turn it on again.'))return;
  reachBusy=true;$('reachFlash').hidden=true;paintRemote();
  try{
    const response=await fetch('./api/v1/remote/tailscale',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,revision:plan.revision}),signal:AbortSignal.timeout(20000)});
    const body=await response.json().catch(()=>null);
    if(response.ok&&body&&typeof body==='object')remoteInfo={...remoteInfo,tailscale:body.tailscale??body};
    else note('reachFlash',REACH_ERRORS[body?.code]??'The Hub did not change remote access. Try again.');
  }catch{note('reachFlash','Unable to reach the Hub. Remote access may or may not have changed; the state above will update.');}
  finally{reachBusy=false;paintRemote();void refresh();}
}

function deviceRow({id,name,line,revocable}){
  const item=$('deviceTemplate').content.firstElementChild.cloneNode(true), button=item.querySelector('[data-ref=action]');
  item.querySelector('[data-ref=name]').textContent=name;
  item.querySelector('[data-ref=line]').textContent=line;
  if(!revocable)button.remove();
  else{button.dataset.revoke=id;button.dataset.name=name;button.disabled=!online;button.setAttribute('aria-label',`Revoke ${name}`);}
  return item;
}
function paintDevices(){
  const view=app.dataset.view, shown=!!roster&&can('devices')&&(view==='live'||view==='offline');
  $('devices').hidden=!shown;
  if(!shown)return;
  const active=roster.filter(row=>row.revokedAt==null), gone=roster.filter(row=>row.revokedAt!=null);
  const reachable=remoteInfo?.tailscale?.state==='on'||remoteInfo?.modeStates?.relay==='connected';
  put($('deviceCount'),String(active.length));
  $('roster').toggleAttribute('data-stale',!online);
  $('rosterEmpty').hidden=active.length>0;
  // Pairing has no end date on the Hub. The one limit is the browser's own: it drops a sign-in it has not used for about 400 days.
  put($('pairHowLine'),`${reachable?'':'Turn on remote access first. '}The command prints a one-time code and the address to open on the device. A paired device stays paired until you revoke it here. If its browser data is cleared, or it does not open this Hub for more than 400 days, pair it again.`);
  const lines=active.map(row=>({id:row.id,name:row.name,line:seen(row.lastSeenAt)+(typeof row.createdAt==='number'?` · paired ${day(row.createdAt)}`:''),revocable:true}));
  const former=gone.map(row=>({id:row.id,name:row.name,line:`Revoked ${day(row.revokedAt)}`}));
  const key=JSON.stringify([online,lines,former]);
  if(key===rosterKey)return;
  // With nothing paired, the way to pair is the answer, so it starts open.
  if(rosterKey===''&&!active.length)$('pairHow').open=true;
  rosterKey=key;
  $('deviceRows').replaceChildren(...lines.map(deviceRow));
  $('deviceRows').hidden=!lines.length;
  $('revoked').hidden=!former.length;
  put($('revokedLabel'),`Revoked (${former.length})`);
  $('revokedRows').replaceChildren(...former.map(deviceRow));
}
async function loadManaged(){
  const get=name=>fetch(`./api/v1/${name}`,{signal:AbortSignal.timeout(3500),cache:'no-store'});
  try{
    // The device list is asked for only when the Hub says this viewer may manage devices.
    const [remote,list]=await Promise.all([get('remote'),can('devices')?get('devices'):null]);
    // An older Hub without these routes: the sections stay hidden.
    if(remote.ok)remoteInfo=await remote.json();
    if(!list)roster=null;
    else if(list.ok){const body=await list.json();roster=Array.isArray(body.devices)?body.devices:[];}
  }catch{}
}
async function revokeDevice(id,name){
  if(!confirm(`Revoke ${name}? It is signed out at once and has to be paired again.`))return;
  try{
    const response=await fetch(`./api/v1/devices/${encodeURIComponent(id)}/revoke`,{method:'POST',signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error('Not revoked');
  }catch{note('deviceFlash',`Unable to revoke ${name}. Try again.`);}
  void refresh();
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
  paintRemote();
  paintDevices();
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
    if(response.status===401){
      // A paired device whose session ended goes back to pairing. Signing in with one click is for the machine itself.
      if(!['127.0.0.1','localhost','[::1]'].includes(location.hostname)){location.replace('/_bbff/pair');return;}
      online=false;rows=[];pipKey='';roster=null;remoteInfo=null;show('signin');return;
    }
    if(!response.ok)throw Error('Hub unavailable');
    const body=await response.json(), stamp=Date.parse(response.headers.get('date')??''), drift=stamp-Date.now();
    // Retry countdowns follow the Hub clock when this device's clock disagrees with it.
    skew=Number.isNaN(stamp)||Math.abs(drift)<2000?0:drift;
    rows=Array.isArray(body.instances)?body.instances.filter(row=>row&&typeof row.profile==='string'):[];
    viewer=body.viewer??null;
    online=true;lastContact=new Date();
    await loadManaged();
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

// The Hub accepts this only from a browser on its own loopback address; a published address is refused.
$('signinGo').onclick=async()=>{
  const button=$('signinGo'), note=$('signinFlash');
  button.disabled=true;note.hidden=true;
  try{
    const response=await fetch('./api/v1/local-session',{method:'POST',signal:AbortSignal.timeout(5000)});
    if(response.status!==204)throw Error('Refused');
    await refresh();
  }catch{put(note,'The Hub did not sign this browser in. Reload the page and try again.');note.hidden=false;}
  finally{button.disabled=false;}
};

$('reachApply').onclick=()=>void changeRemote('apply');
$('reachRemove').onclick=()=>void changeRemote('remove');
$('pairCopy').onclick=async()=>{
  const button=$('pairCopy');
  try{await navigator.clipboard.writeText($('pairCmd').textContent);button.textContent='Copied';}
  catch{button.textContent='Select and copy';}
  setTimeout(()=>{button.textContent='Copy';},1800);
};
$('deviceRows').addEventListener('click',event=>{
  const button=event.target.closest('button[data-revoke]');
  if(button&&!button.disabled)void revokeDevice(button.dataset.revoke,button.dataset.name);
});

$('hubHost').textContent=location.host;
void refresh();
setInterval(refresh,2500);
setInterval(()=>{if(online&&rows.some(row=>row.status==='BACKOFF'))paint();},1000);
document.addEventListener('visibilitychange',refresh);
