const $=id=>document.getElementById(id);
const app=$('app'), unitsEl=$('units');
const units=new Map(), pending=new Set(), flashTimers=new Map(), directOpening=new Set();
let rows=[], online=false, inflight=false, lastContact=null, skew=0, pipKey='';
// What this viewer may do comes from the Hub (`viewer.can`), never from the address in the browser.
let viewer=null, roster=null, remoteInfo=null, rosterKey='', reachKey='', reachBusy=false;
const noteTimers=new Map();
const can=name=>viewer?.can?.[name]!==false;
// A Hub that manages several profiles says so with schemaVersion 2. Without it none of the newer controls are mounted.
let recoveryRows=[], recoveryKey='';
let v2=false, defaultProfile=null, unmanaged=false, unmanagedMessage=null, registry=null, atlas=null, dream=null, slowAt=0, shelfKey='', atlasKey='', dreamBusy=false;
const plans=new Map(), shelves=new Map(), inventories=new Map(), busyProfiles=new Set();
// The newer capabilities must be granted in so many words; a Hub that does not mention one has not granted it.
const may=name=>v2&&viewer?.can?.[name]===true;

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
    case 'STOPPED':return row.role==='escape'?'Not running. Plain DeepSeek Harness, kept for recovery.':'Not running';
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
  ref.directHint.id=`unit-${profile}-direct-hint`;
  ref.more.addEventListener('toggle',()=>{if(ref.more.open)void loadLogs(profile);});
  for(const name of ['auto','publish']){ref[`${name}Name`].id=`unit-${profile}-${name}`;ref[name].setAttribute('aria-labelledby',ref[`${name}Name`].id);}
  unitsEl.append(root);
  unit={root,ref};units.set(profile,unit);
  return unit;
}

const RUNNING=['STARTING','READY','UNHEALTHY','STOPPING'];
// publish state -> the sentence under "Open from paired devices". The switch position alone never carries it.
const PUBLISH={off:'Only this computer can open it',on:'Paired devices open it at',pending:'Applying…',unavailable:'Remote access is not available right now',conflict:'Another Tailscale rule uses its address'};
// Why Open is greyed out, for the reasons the status word does not already give.
const HINTS={NOT_PUBLISHED:'Not published to paired devices. Turn that on at the computer that runs the Hub.',UNAVAILABLE:'It cannot be opened from this device right now.'};
const DIRECT_HINTS={RESTART_REQUIRED:'Available after the next restart of this instance',NOT_READY:'This instance is not ready to open directly.'};
const hasDirectOpen=row=>viewer?.local===true&&typeof row.can?.openDirect==='boolean';
const MODELS={'hub-managed':'Set by the Hub','native-default':'DSH defaults'};
// An address is shown without the closing slash, so a long one does not wrap with a lone "/" on its own line.
const bare=url=>String(url??'').replace(/\/$/,'');

function paintUnit(row){
  const {root,ref}=unitFor(row.profile), [tone,glyph]=kind(row.status), status=row.status??'UNKNOWN';
  const locked=!online||pending.has(row.profile)||!!row.operation, tied=!online||busyProfiles.has(row.profile);
  root.dataset.status=status;root.dataset.tone=tone;root.toggleAttribute('data-stale',!online);root.toggleAttribute('data-alert',!!row.memory?.alert);
  if(ref.glyph.getAttribute('href')!==`#g-${glyph}`)ref.glyph.setAttribute('href',`#g-${glyph}`);
  const tag=row.role==='escape'?'Escape hatch':v2&&row.profile===defaultProfile?'Default':'';
  ref.tag.hidden=!tag;put(ref.tag,tag);
  put(ref.status,status);
  put(ref.line,lineFor(row));
  // The plain escape instance reads the same session list as the working profiles, so it is called out while it runs.
  ref.caution.hidden=!(v2&&row.sessionRisk&&RUNNING.includes(status));
  ref.error.hidden=!row.lastError;
  put(ref.errorLabel,status==='READY'?'Earlier error':'Last error');
  put(ref.errorText,row.lastError??'');
  ref.open.hidden=!can('open');
  for(const name of ['start','restart','stop'])ref[name].hidden=!can('lifecycle');
  if(v2){
    // The Hub decides per row what is possible now; the page does not work it out from the status.
    for(const name of ['open','start','restart','stop'])ref[name].disabled=locked||row.can?.[name]!==true;
  }else{
    ref.open.disabled=locked||status!=='READY';
    ref.start.disabled=locked||['STARTING','READY','UNHEALTHY'].includes(status);
    ref.restart.disabled=locked||status==='STOPPED';
    ref.stop.disabled=locked||status==='STOPPED';
  }
  // The reason is given only where the card otherwise looks ready to open; a stopped or failed card already says why.
  const hint=v2&&status==='READY'?HINTS[row.openUnavailableReason]??'':'';
  ref.hint.hidden=!hint;put(ref.hint,hint);
  ref.direct.hidden=!hasDirectOpen(row);
  const directHint=ref.direct.hidden||row.can.openDirect?'':DIRECT_HINTS[row.directOpenUnavailableReason]??DIRECT_HINTS.NOT_READY;
  ref.openDirect.disabled=ref.direct.hidden||locked||directOpening.has(row.profile)||row.can.openDirect!==true;
  ref.directHint.hidden=!directHint;put(ref.directHint,directHint);
  if(directHint)ref.openDirect.setAttribute('aria-describedby',ref.directHint.id);else ref.openDirect.removeAttribute('aria-describedby');
  const prefs=may('instanceSettings'), plan=prefs?plans.get(row.profile):null;
  ref.prefs.hidden=!prefs;
  if(prefs){
    const state=row.publish?.state??'off', url=state==='on'?bare(row.publish?.url):'';
    ref.auto.setAttribute('aria-checked',String(row.autoStart===true));
    ref.auto.disabled=tied||row.can?.autoStart!==true;
    put(ref.autoLine,row.autoStart===true?'Starts when the Hub starts':'Stays stopped until you start it');
    ref.publish.setAttribute('aria-checked',String(state==='on'));
    ref.publish.disabled=tied||state==='pending'||!!plan||row.can?.publish!==true;
    put(ref.publishLine,(PUBLISH[state]??PUBLISH.off)+(row.publish?.lastError&&state!=='on'?` · ${row.publish.lastError}`:''));
    ref.publishUrl.hidden=!url;put(ref.publishUrl,url);
  }
  ref.plan.hidden=!plan;
  if(plan){
    const url=bare(plan.enabled?plan.proposed?.url:plan.current?.url);
    put(ref.planText,plan.enabled?`Publish ${row.profile} to paired devices at`:`Stop publishing ${row.profile}?`);
    ref.planUrl.hidden=!url;put(ref.planUrl,url);
    put(ref.planWarn,plan.enabled?`${plan.willDisconnect?'Devices that use its current address are cut off. ':''}Any paired device can then open it. Nothing else that is published changes.`:plan.willDisconnect?'Paired devices that have it open are cut off at once.':'Paired devices can no longer open it.');
    put(ref.planGo,plan.enabled?'Publish':'Stop publishing');
    ref.planGo.classList.toggle('button-primary',!!plan.enabled);ref.planGo.classList.toggle('action-stop',!plan.enabled);
    ref.planGo.disabled=ref.planNo.disabled=tied;
  }
  const port=row.publicPort??row.backendPort;
  put(ref.desired,String(row.desired??'—'));
  put(ref.pid,String(row.pid??'—'));
  put(ref.port,String(port??'—'));
  put(ref.memory,(mib(row)??'—')+(row.memory?.alert?' · above alert threshold':''));
  ref.modelsBox.hidden=!MODELS[row.models];put(ref.models,MODELS[row.models]??'—');
  const next=Date.parse(row.retry?.nextAttemptAtUtc??'');
  put(ref.retry,row.retry?.latched?'Paused':Number.isNaN(next)?'—':clock(new Date(next)));
  put(ref.preview,[row.pid==null?'':`PID ${row.pid}`,port==null?'':`port ${port}`].filter(Boolean).join(' · '));
}

// ---------- Changes the Hub applies in the background ----------

const UNREACHED='Unable to reach the Hub. The change may or may not have been made. Check the state shown here before trying again.';
const UNCONFIRMED='The Hub did not confirm the result. Check the state shown here before trying again.';
const REFUSALS={
  STALE_REVISION:'This changed while you were looking. The page now shows the current state. Try again.',
  STALE_PLAN:'That preview is out of date. Review the change again.',
  ACTION_PENDING:'Another change is still being applied here. Wait for it to finish.',
  CUTOVER_IN_PROGRESS:'Profile setup is in progress. Finish it or cancel preparation before making other changes.',
  PROFILE_MUST_STOP:'This change is only available when the profile is stopped.',
  NATIVE_PROFILE_CHANGED:'The running instance changed. Reload its profile before trying again.',
  NATIVE_PLUGIN_UNAVAILABLE:'The running instance’s Plugin Manager is not available.',
  NATIVE_PLUGIN_OUTCOME_UNKNOWN:'The instance did not confirm the result. Check its Plugin Manager before trying again.',
  NATIVE_PLUGIN_REFUSED:'DeepSeek Harness refused the plugin change.',
  NATIVE_PLUGIN_SAVED_NOT_APPLIED:'DeepSeek Harness changed the saved package but could not apply it. Check the instance’s Plugin Manager before trying again.',
  NATIVE_PLUGIN_RESTART_PENDING:'Apply the saved change with Restart to apply before adding or updating another plugin.',
  NATIVE_PLUGIN_CANCELLED:'DeepSeek Harness cancelled the plugin change.',
  NATIVE_PLUGIN_OVERRIDDEN:'This plugin is controlled by the instance’s configuration and was not applied live.',
  NATIVE_PLUGIN_BUILD_APPROVAL:'This plugin requires build script approval. Review it in the instance’s Plugin Manager.',
  NATIVE_EXACT_VERSION_REQUIRED:'Enter the exact newer version, for example package@1.2.3.',
  NATIVE_ARCHIVE_UNVERIFIED:'The Hub could not verify the local plugin archive.',
  NATIVE_BBFF_ARCHIVE_REQUIRED:'Use a compatible local BBFF package archive for this running profile.',
  PROFILE_EXISTS:'A profile with that name already exists. Nothing was created.',
  BASE_UNAVAILABLE:'The base profile is not available, so nothing was created.',
  REMOTE_CONFLICT:'Another Tailscale rule uses that address. Nothing was changed.',
  PORT_ASSIGNED:'That port belongs to another address here. Nothing was changed.',
  REMOTE_UNAVAILABLE:'Tailscale is not available on this computer. Nothing was changed.',
  LOCAL_ONLY:'This can only be changed on the computer that runs the Hub.',
  NOT_READY:'It is not ready to open yet.',
  NOT_PUBLISHED:'It is not published to paired devices.',
};
const refusal=(body,fallback)=>REFUSALS[body?.code]??(typeof body?.message==='string'&&body.message?body.message:fallback);
async function call(path,body){
  const response=await fetch(`./api/v1/${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  return {ok:response.ok,status:response.status,body:await response.json().catch(()=>null)};
}
// Follows one accepted change to its end. A lost receipt is reported as unknown, never as success, and the change is not sent again.
async function settle(operationId){
  for(let turn=0;turn<150;turn++){
    await new Promise(resolve=>setTimeout(resolve,turn<4?400:1000));
    try{
      const response=await fetch(`./api/v1/operations/${encodeURIComponent(operationId)}`,{signal:AbortSignal.timeout(3500),cache:'no-store'});
      if(response.status===404)return {state:'unknown'};
      if(!response.ok)continue;
      const body=await response.json();
      if(body?.state==='succeeded'||body?.state==='failed')return body;
    }catch{}
  }
  return {state:'unknown'};
}
// Sends one change and waits for the Hub's verdict. `say` receives the sentence to show when it did not go through.
async function submit(path,body,say,onSuccess){
  try{
    const sent=await call(path,body);
    if(!sent.ok){say(refusal(sent.body,'The Hub did not accept the change.'));return false;}
    if(sent.status===202&&typeof sent.body?.operationId==='string'){
      const done=await settle(sent.body.operationId);
      if(done.state==='failed'){say(refusal(done.error,'The change did not go through.'));return false;}
      if(done.state!=='succeeded'){say(UNCONFIRMED);return false;}
      onSuccess?.(done);
    }
    return true;
  }catch{say(UNREACHED);return false;}
  finally{slowAt=0;void refresh();}
}

async function setAutoStart(profile){
  const row=rows.find(item=>item.profile===profile);
  if(!row||!online||busyProfiles.has(profile))return;
  busyProfiles.add(profile);paint();
  try{
    const sent=await call(`instances/${encodeURIComponent(profile)}/auto-start`,{enabled:row.autoStart!==true,expectedRevision:row.settingsRevision});
    // The Hub answers with the saved row, so the switch shows what was stored, not what was asked for.
    if(sent.ok&&sent.body?.instance?.profile===profile)rows=rows.map(item=>item.profile===profile?sent.body.instance:item);
    else flash(profile,refusal(sent.body,'The Hub did not save that setting.'));
  }catch{flash(profile,UNREACHED);}
  finally{busyProfiles.delete(profile);paint();void refresh();}
}
// Publishing is two steps: the Hub says exactly what it would do, and nothing is written until that is confirmed.
async function previewPublish(profile){
  const row=rows.find(item=>item.profile===profile);
  if(!row||!online||busyProfiles.has(profile)||plans.has(profile))return;
  busyProfiles.add(profile);paint();
  try{
    const sent=await call(`instances/${encodeURIComponent(profile)}/publish/preview`,{enabled:row.publish?.state!=='on',expectedRevision:row.settingsRevision});
    if(sent.ok&&typeof sent.body?.planId==='string')plans.set(profile,sent.body);
    else flash(profile,refusal(sent.body,'The Hub could not prepare that change.'));
  }catch{flash(profile,'Unable to reach the Hub. Nothing was changed.');}
  finally{
    busyProfiles.delete(profile);paint();
    // Focus lands on the way out, so Enter never publishes by accident.
    if(plans.has(profile))units.get(profile)?.ref.planNo.focus();
  }
}
async function confirmPublish(profile){
  const plan=plans.get(profile);
  if(!plan||!online||busyProfiles.has(profile))return;
  busyProfiles.add(profile);paint();
  await submit(`instances/${encodeURIComponent(profile)}/publish`,{planId:plan.planId},message=>flash(profile,message));
  plans.delete(profile);busyProfiles.delete(profile);paint();
  units.get(profile)?.ref.publish.focus();
}
function cancelPublish(profile){
  plans.delete(profile);paint();
  units.get(profile)?.ref.publish.focus();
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
  // With several profiles there is still one way in: the Hub address. Profiles are reached from it.
  const entry=v2&&state==='on'?'Paired devices come in through the Hub address and open published profiles from there.':line;
  put($('reachTitle'),title);put($('reachLine'),reachBusy?'Applying your request…':entry);
  put($('reachState'),state==='unset'?'NOT SET UP':state.toUpperCase());
  // For a conflict or a missing Tailscale the sentence above already is the error; the box is for anything else.
  const extra=['conflict','unavailable'].includes(state)?'':plan.lastError??'';
  $('reachError').hidden=!extra;put($('reachErrorText'),extra);
  const apply=can('remote')&&plan.canApply===true, remove=can('remote')&&plan.canRemove===true;
  const canCheck=can('remote')&&plan.configured!==false;
  $('reachApply').hidden=!apply;$('reachRemove').hidden=!remove;$('reachCheck').hidden=!canCheck;$('reachActions').hidden=!apply&&!remove&&!canCheck;
  $('reachApply').disabled=$('reachRemove').disabled=$('reachCheck').disabled=!online||reachBusy;
  // The Hub address is listed first; the profiles published behind it follow.
  const mappings=(Array.isArray(plan.mappings)?plan.mappings:[]).slice().sort((a,b)=>(a.role==='hub'?0:1)-(b.role==='hub'?0:1));
  const movable=v2&&can('remote')?mappings.filter(row=>row.can?.changePort===true&&Number.isInteger(row.port)):[];
  $('portHow').hidden=!movable.length;
  if(movable.length)paintPorts(plan,movable);
  const rows=mappings.map(row=>({role:nameOf(row),behind:v2&&row.role==='web',url:bare(row.url),mark:state==='unavailable'?'Not known':row.applied?'Published':'Not published',applied:!!row.applied}));
  const key=JSON.stringify(rows);
  $('reachRows').hidden=!rows.length;
  if(key===reachKey)return;
  reachKey=key;
  $('reachRows').replaceChildren(...rows.map(row=>{
    const item=$('linkTemplate').content.firstElementChild.cloneNode(true);
    for(const name of ['role','url','mark'])item.querySelector(`[data-ref=${name}]`).textContent=row[name];
    item.dataset.applied=String(row.applied);item.toggleAttribute('data-behind',row.behind);
    return item;
  }));
}

// ---------- Ports of the published addresses (local owner only) ----------
// Same two steps as publishing: the Hub lists every address that would change, and nothing moves until that is confirmed.

let portBusy=false, portPlan=null, portAsk=null, portKey='';
const nameOf=row=>row.role==='web'?(typeof row.profile==='string'&&row.profile?row.profile:'DSH'):'Hub';
const targetOf=row=>row.role==='hub'?'hub':String(row.profile);
const portRule=rules=>rules?`Choose a port from ${rules.min} to ${rules.max}${rules.reserved?.length?`, except ${rules.reserved.join(', ')}`:''}.`:'';
function sayPort(message){put($('portFlash'),message);$('portFlash').hidden=!message;}
function paintPorts(plan,movable){
  const select=$('portTarget'), key=JSON.stringify(movable.map(row=>[targetOf(row),row.port]));
  if(key!==portKey){
    portKey=key;
    const chosen=select.value;
    select.replaceChildren(...movable.map(row=>{
      const option=document.createElement('option');
      option.value=targetOf(row);option.textContent=`${nameOf(row)} · now ${row.port}`;
      return option;
    }));
    if(movable.some(row=>targetOf(row)===chosen))select.value=chosen;
  }
  put($('portLine'),`Each published address has its own port. ${portRule(plan.portRules)} Profiles keep running while a port changes.`.replace(/\s+/g,' '));
  select.disabled=$('portValue').disabled=$('portReview').disabled=!online||portBusy||!!portPlan||!!portAsk;
  $('portAsk').hidden=!portAsk;$('portPlan').hidden=!portPlan;
  if(portAsk){
    const holder=portAsk.holder?nameOf(portAsk.holder):'another address';
    put($('portAskText'),`Port ${portAsk.port} belongs to ${holder==='Hub'?'the Hub':holder}. Swap the two?`);
    $('portSwap').disabled=$('portAskNo').disabled=!online||portBusy;
  }
  if(portPlan){
    const changes=Array.isArray(portPlan.changes)?portPlan.changes:[];
    put($('portPlanText'),changes.length>1?'Change these addresses':'Change this address');
    put($('portPlanWarn'),`${portPlan.hubMoves?'The Hub address itself changes. ':''}${portPlan.willDisconnect?'Devices on a changed address are cut off and have to open the new one. ':'No device is cut off. '}Paired devices stay paired. Bookmarks to an old address stop working, and a profile opened at a new address starts with fresh browser settings on each device.`);
    put($('portGo'),changes.length>1?'Change ports':'Change port');
    $('portGo').disabled=$('portNo').disabled=!online||portBusy;
  }
}
async function previewPort(swap){
  const plan=remoteInfo?.tailscale, target=$('portTarget').value, text=swap?String(portAsk?.port??''):$('portValue').value.trim(), port=Number(text), rules=plan?.portRules;
  if(!plan||!online||portBusy)return;
  sayPort('');
  if(!/^\d{1,5}$/.test(text)||rules&&(port<rules.min||port>rules.max||rules.reserved?.includes(port))){sayPort(`That port cannot be used. ${portRule(rules)}`.trim());return;}
  if(plan.mappings?.some(row=>targetOf(row)===target&&row.port===port)){sayPort('That is already its port.');return;}
  portBusy=true;paintRemote();
  try{
    const sent=await call('remote/tailscale/ports/preview',{target,port,swap,expectedRevision:plan.settingsRevision});
    if(sent.ok&&typeof sent.body?.planId==='string'&&Array.isArray(sent.body.changes)){
      $('portPlanRows').replaceChildren(...sent.body.changes.map(change=>{
        const item=$('changeTemplate').content.firstElementChild.cloneNode(true);
        item.querySelector('[data-ref=verb]').textContent=nameOf(change);
        item.querySelector('[data-ref=what]').textContent=`${bare(change.current?.url)} → ${bare(change.proposed?.url)}`;
        return item;
      }));
      portAsk=null;portPlan=sent.body;
    }
    // A port another of the Hub's own addresses holds can be traded for; that is offered, never done unasked.
    else if(sent.body?.code==='PORT_ASSIGNED'&&!swap)portAsk={port,holder:sent.body.holder};
    else{portAsk=null;sayPort(refusal(sent.body,'The Hub could not prepare that change.'));}
  }catch{sayPort('Unable to reach the Hub. Nothing was changed.');}
  finally{
    portBusy=false;paintRemote();
    // Focus lands on the way out, so Enter never moves an address by accident.
    (portPlan?$('portNo'):portAsk?$('portAskNo'):$('portValue')).focus();
  }
}
async function confirmPort(){
  if(!portPlan||!online||portBusy)return;
  portBusy=true;paintRemote();
  const done=await submit('remote/tailscale/ports',{planId:portPlan.planId},sayPort);
  portPlan=null;portBusy=false;
  if(done)$('portValue').value='';
  paintRemote();$('portValue').focus();
}
function cancelPort(){portPlan=null;portAsk=null;paintRemote();$('portValue').focus();}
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

function deviceRow({id,name,line,revocable,local,current}){
  const item=$('deviceTemplate').content.firstElementChild.cloneNode(true), button=item.querySelector('[data-ref=action]');
  item.querySelector('[data-ref=name]').textContent=name;
  item.querySelector('[data-ref=line]').textContent=line;
  if(!revocable)button.remove();
  else{button.dataset.revoke=id;button.dataset.name=name;button.dataset.local=String(local===true);button.dataset.current=String(current===true);button.disabled=!online;button.setAttribute('aria-label',`Revoke ${name}`);}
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
  const deviceLine=row=>{
    const local=row.kind==='local-sign-in', seenLine=Number.isFinite(row.lastSeenAt)?seen(row.lastSeenAt):null;
    return {id:row.id,name:row.name,local,current:row.current===true,revocable:row.revokedAt==null,line:[local?(row.current?'This browser · local sign-in':'Local sign-in'):'Paired device',row.revokedAt==null?seenLine:`Revoked ${day(row.revokedAt)}`].filter(Boolean).join(' · ')};
  };
  const lines=active.toSorted((a,b)=>Number(b.current===true)-Number(a.current===true)).map(deviceLine), former=gone.map(deviceLine);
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
const get=name=>fetch(`./api/v1/${name}`,{signal:AbortSignal.timeout(3500),cache:'no-store'});
// A Hub may know several profiles before it serves every list about them. A list it answers 404 for is not asked for
// again until the page is reloaded, and its section stays hidden.
const absent=new Set();
async function ask(name){
  if(absent.has(name))return null;
  const response=await get(name);
  if(response.status===404)absent.add(name);
  return response;
}
async function loadManaged(){
  try{
    // Profiles and workspaces change rarely and only through this page, so they are read on arrival, after a change, and twice a minute.
    const slow=v2&&Date.now()-slowAt>30000;
    // Each list is asked for only when the Hub says this viewer may see it.
    const [remote,list,dreaming,profiles,places]=await Promise.all([get('remote'),can('devices')?get('devices'):null,v2?ask('dreaming'):null,slow&&may('profiles')?ask('profiles'):null,slow&&may('workspaces')?ask('workspaces'):null]);
    // An older Hub without these routes: the sections stay hidden.
    if(remote.ok)remoteInfo=await remote.json();
    if(!list)roster=null;
    else if(list.ok){const body=await list.json();roster=Array.isArray(body.devices)?body.devices:[];}
    if(!v2||absent.has('dreaming'))dream=null;
    else if(dreaming?.ok)dream=await dreaming.json();
    if(!may('profiles'))registry=null;
    else if(profiles?.ok){const body=await profiles.json();if(Array.isArray(body?.profiles))registry=body;}
    if(!may('workspaces'))atlas=null;
    else if(places?.ok){const body=await places.json();if(Array.isArray(body?.items))atlas=body;}
    if(slow){
      slowAt=Date.now();
      await Promise.all([...shelves].filter(([,shelf])=>shelf.root.open).map(([profile])=>loadInventory(profile)));
    }
  }catch{}
}

// ---------- One-time profile setup (the local owner, even before schema v2) ----------

const cutover={data:null,key:'',read:null,nextRead:0,readDelay:0,readFailed:false,sending:false,epoch:0,absent:false,receipt:null,unknown:null,deniedPlan:null,note:'',dialog:null};
const CUTOVER_ACTIVE=['preparing','applying','rolling-back'];
const CUTOVER_TERMINAL=['applied','rolled-back'];
const CUTOVER_PHASES={
  idle:['One-time setup','stopped',''],
  preview:['Draft','stopped',''],
  preparing:['Preparing','progress','The Hub is stopping the processes it manages and checking the final plan.'],
  ready:['Ready to review','progress',''],
  applying:['Switching','progress','The Hub is applying the switch. It may briefly go offline while it restarts.'],
  'rolling-back':['Rolling back','progress','The Hub is restoring the previous setup. It may briefly go offline while it restarts.'],
  applied:['Complete','ready','Multi-profile is on'],
  'rolled-back':['Restored','ready','Rollback complete'],
  held:['On hold','warning','The setup is on hold. Keep the backups and do not start DeepSeek Harness separately.'],
  failed:['Could not finish','danger','The Hub could not finish. Keep the backups and do not start DeepSeek Harness separately.'],
};
const CUTOVER_STEPS={quiesce:'Stop managed processes',preview:'Check the exact plan',storage:'Update workspace and task assignments',
  'profile-state':'Update profile settings and model configuration',serve:'Update remote access',verify:'Verify the changes',restart:'Restart and check the Hub'};
const CUTOVER_STEP_STATES={pending:['Waiting','stopped'],running:['Running','progress'],done:['Done','ready'],failed:['Could not finish','danger']};
const cutoverItems=value=>Array.isArray(value)?value:[];
const cutoverStopped=data=>cutoverItems(data.progress).find(step=>step.state==='failed')??cutoverItems(data.progress).find(step=>step.state==='running');
const cutoverStepLabel=step=>step?(CUTOVER_STEPS[step.id]??step.label??step.id):'Not reported';
const cutoverPlanStale=data=>data?.operation?.error?.code==='STALE_PLAN'||data?.plan?.id===cutover.deniedPlan;
const cutoverElement=(tag,text,cls)=>{
  const el=document.createElement(tag);
  if(text!=null)el.textContent=text;
  if(cls)el.className=cls;
  return el;
};
const cutoverOwn=()=>viewer?.local===true&&app.dataset.view!=='signin';
const cutoverDirection=data=>{
  if(!data)return null;
  if(!CUTOVER_TERMINAL.includes(data.phase)&&['apply','rollback'].includes(data.plan?.direction))return data.plan.direction;
  return data.topology==='partitioned'?'rollback':data.topology==='legacy'?'apply':null;
};
const cutoverSignature=data=>JSON.stringify([data?.phase,data?.topology,data?.plan?.id,data?.plan?.direction,data?.operation?.id,data?.operation?.state]);
const previewOperation=data=>data?.operation?.kind==='preview'?data.operation:null;
const cutoverPreviewChecking=data=>cutover.sending==='preview'||cutover.receipt?.choice==='preview'||previewOperation(data)?.state==='pending';
const cutoverProcess=item=>[
  item.label??item.profile??'DSH process',
  item.label&&item.profile?`${item.profile} profile`:null,
  Number.isInteger(item.pid)?`PID ${item.pid}`:null,
  item.state==='stopped'?'Stopped':null,
].filter(Boolean).join(' · ');
function cutoverList(el,lines){el.replaceChildren(...lines.map(line=>cutoverElement('li',line)));}
function cutoverGroup(title,lines,extra){
  const box=cutoverElement('section',null,'cutover-group');
  box.append(cutoverElement('h5',title));
  if(extra)box.append(cutoverElement('p',extra));
  if(lines.length){const list=cutoverElement('ul',null,'cutover-list');cutoverList(list,lines);box.append(list);}
  return box;
}
function cutoverAssignments(plan){
  const list=cutoverItems(plan.workspaces), tasks=cutoverItems(plan.schedule), teams=plan.teams;
  const groups=new Map();
  function add(profile,line){
    const target=profile??'No profile assigned';
    if(!groups.has(target))groups.set(target,[]);
    groups.get(target).push(cutoverElement('li',line));
  }
  for(const item of list)add(item.profile,`${plan.exact?'Workspace':'Workspace rule'} · ${item.path}`);
  for(const item of tasks)add(item.profile,`Scheduled task · ${item.title??item.id}${item.active===false?' · paused':item.active===true?' · active':''}`);
  const section=cutoverGroup('Workspaces, tasks and teams',[],!plan.exact?'The exact preview lists the workspaces and scheduled tasks found after the processes stop.':
    groups.size?null:'No workspace or scheduled task assignments in this plan.');
  for(const [profile,items] of groups){
    const row=cutoverElement('div',null,'cutover-destination'), badge=cutoverElement('span',profile,'cutover-profile');
    const ul=cutoverElement('ul',null,'cutover-list');ul.append(...items);row.append(badge,ul);section.append(row);
  }
  if(teams?.scope==='shared-home')section.append(cutoverElement('p',`Team bindings stay shared by the profiles. They are not moved.${teams.defaultProfile?` Default work profile: ${teams.defaultProfile}.`:''}`));
  if(plan.resident?.sessionId||plan.resident?.taskId){
    section.append(cutoverElement('p',`Dreaming keeps its saved session and task.${plan.direction==='apply'?' Its schedule needs a separate review after the switch.':''}`));
    const details=cutoverElement('details',null,'cutover-input');
    details.append(cutoverElement('summary','Saved Dreaming session and task'));
    const list=cutoverElement('ul',null,'cutover-list');
    cutoverList(list,[plan.resident.sessionId&&`Session · ${plan.resident.sessionId}`,plan.resident.taskId&&`Task · ${plan.resident.taskId}`].filter(Boolean));
    details.append(list);section.append(details);
  }
  return section;
}
function cutoverRoutes(plan){
  const label=row=>`${row.profile??'Hub entry'} · HTTPS ${row.httpsPort}${row.target?` → ${row.target.replace(/^http:\/\/127\.0\.0\.1:(\d+)$/,'local port $1')}`:''}`;
  const before=cutoverItems(plan.serve?.before), after=cutoverItems(plan.serve?.after);
  const box=cutoverGroup('Remote entry',[],!before.length&&!after.length?'No remote entry change in this plan.':null);
  if(!before.length&&!after.length)return box;
  const grid=cutoverElement('div',null,'cutover-route-pair');
  for(const [title,rows] of [['Before',plan.serve.before],['After',plan.serve.after]]){
    const part=cutoverElement('div');part.append(cutoverElement('h6',title));
    const list=cutoverElement('ul',null,'cutover-list');
    const routes=cutoverItems(rows);
    cutoverList(list,routes.length?routes.map(label):['No addresses']);part.append(list);grid.append(part);
  }
  box.append(grid);
  return box;
}
function paintCutoverPlan(plan){
  const rollback=plan.direction==='rollback';
  put($('cutoverPlanTitle'),`${plan.exact?'Exact':'Draft'} ${plan.recovery?'restore':rollback?'rollback':'switch'} preview`);
  put($('cutoverPlanLine'),plan.recovery?'Review what the Hub will restore. Managed processes stay stopped until the Hub finishes restoring the previous setup.':
    plan.exact?'Review this exact plan before confirming. The Hub will not use an older preview.':
    'A preview does not stop or move anything. Prepare when you are ready for the Hub to stop its own processes and check the exact changes.');
  const stop=cutoverItems(plan.stop);
  $('cutoverStop').hidden=(!stop.length&&plan.exact===true);
  put($('cutoverStopTitle'),plan.exact?'Stopped by the Hub':'Hub-managed processes');
  put($('cutoverStopLine'),plan.exact?'These stops have been checked.':stop.length?'Save your work in these processes. The Hub will stop them only after you confirm preparation.':'No Hub-managed processes are listed to stop. Preparation still checks that the data is safe to move.');
  cutoverList($('cutoverStopRows'),stop.map(cutoverProcess));
  const profiles=[], state=plan.profileState;
  if(state?.source&&state?.target){
    const uiCount=Array.isArray(state.uiRows)?state.uiRows.length:state.uiRows;
    const pieces=[Number.isInteger(state.inboxCount)&&`${state.inboxCount} inbox ${state.inboxCount===1?'item':'items'}`,plan.exact&&Number.isInteger(uiCount)&&`${uiCount} saved UI ${uiCount===1?'setting':'settings'}`].filter(Boolean);
    profiles.push(`${state.source} → ${state.target}${pieces.length?` · ${pieces.join(' · ')}`:''}`);
  }
  if(state?.stockReset===true)profiles.push('Reset web to stock DeepSeek Harness. Keep it as a recovery profile.');
  const instances=cutoverItems(plan.instances).map(row=>[row.profile,
    typeof row.autoStart==='boolean'?row.autoStart?'Starts automatically':'Auto-start off':null,
    Number.isInteger(row.publicPort)?`Local port ${row.publicPort}`:null,
    typeof row.publish==='boolean'?(row.publish?(Number.isInteger(row.httpsPort)?`Published on HTTPS ${row.httpsPort}`:'Published'):'Not published'):null,
  ].filter(Boolean).join(' · '));
  const overlays=cutoverItems(plan.overlays).map(row=>{
    const model=[row.model?.provider,row.model?.model].filter(Boolean).join(' / ');
    return [model||row.label,row.path].filter(Boolean).join(' · ');
  });
  $('cutoverPlanRows').replaceChildren(cutoverAssignments(plan),
    cutoverGroup('Profile changes',profiles,profiles.length?null:'No profile state moves in this plan.'),
    ...(instances.length?[cutoverGroup(rollback?'Restored instances':'Instances after the switch',instances)]:[]),
    cutoverGroup('Model configuration',overlays,overlays.length?null:'No model overlay changes in this plan.'),
    cutoverRoutes(plan));
  $('cutoverInput').hidden=plan.input==null;
  put($('cutoverInputText'),plan.input==null?'':JSON.stringify(plan.input,null,2));
}

function cutoverSummary(data){
  const input=data.summary??data.plan?.input;
  const pairs=cutoverItems(input?.workspaceRules).map(({path,profile})=>`${path} → ${profile}`);
  if(input?.defaultProfile)pairs.push(`Everything else → ${input.defaultProfile}`);
  if(input?.stockWeb)pairs.push('web becomes the clean escape hatch');
  if(input?.separateDreaming)pairs.push('Dreaming runs on its own');
  return pairs.join(' · ')||'Each workspace opens in its assigned profile.';
}
const repairUi={reading:false,next:0,checks:null,readFailed:false,launching:false,tab:null,note:''};
async function readRepairChecks(){
  if(repairUi.reading||Date.now()<repairUi.next||!online||!cutoverOwn())return;
  repairUi.reading=true;
  const operation=cutover.data?.operation?.id;
  try{
    const response=await get('cutover/checks');
    if(!response.ok)throw Error('Checks unavailable');
    const body=await response.json();
    if(cutoverOwn()&&cutover.data?.operation?.id===operation&&cutover.data?.repair?.needed===true){
      repairUi.checks=cutoverItems(body.checks);repairUi.readFailed=false;
    }
  }catch{repairUi.readFailed=true;}
  finally{repairUi.next=Date.now()+(repairUi.readFailed?8000:3000);repairUi.reading=false;paintCutover();}
}
async function openRepairAssistant(){
  const tab=repairUi.tab;
  const repair=cutover.data?.repair;
  if(!tab||tab.closed||repairUi.launching||!online||!cutoverOwn()||repair?.canStart===false||repair?.status!=='READY')return;
  repairUi.launching=true;
  try{
    const sent=await call('cutover/repair/open',{});
    if(!sent.ok)throw Error(refusal(sent.body,'Could not open the repair assistant.'));
    const url=new URL(sent.body?.url);
    if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.username||url.password)throw Error('The Hub did not return a local repair address.');
    tab.location.replace(url.href);
  }catch(e){tab.close();repairUi.note=e.message;}
  finally{repairUi.tab=null;repairUi.launching=false;paintCutover();}
}
async function startRepairAssistant(){
  const repair=cutover.data?.repair;
  if(!repair?.needed||repair.canStart===false||!online||!cutoverOwn()||repairUi.launching||!['READY','FAILED','STOPPED'].includes(repair.status))return;
  const tab=window.open('about:blank','_blank');
  if(!tab){repairUi.note='Allow pop-ups to open the repair assistant in a new tab.';paintCutover();return;}
  tab.opener=null;repairUi.tab=tab;repairUi.note='';
  if(repair.status==='READY'){void openRepairAssistant();return;}
  repairUi.launching=true;paintCutover();
  try{
    const sent=await call('cutover/repair/start',{confirm:true});
    if(!sent.ok)throw Error(refusal(sent.body,'Could not start the repair assistant.'));
    if(cutoverOwn()&&cutover.data?.repair===repair&&['STARTING','READY','FAILED'].includes(sent.body?.status)){
      cutover.data={...cutover.data,repair:{...repair,status:sent.body.status,error:sent.body.error??null}};
    }
    repairUi.note='Starting the repair assistant…';
  }catch(e){tab.close();repairUi.tab=null;repairUi.note=e.message;}
  finally{repairUi.launching=false;paintCutover();void readCutover(true);}
}
function paintRepair(repair){
  const shown=repair?.needed===true;
  $('cutoverRepair').hidden=!shown;
  $('cutoverRepairChecklist').hidden=!shown;
  if(!shown)return;
  const button=$('cutoverRepairGo'), manual=$('cutoverManual');
  manual.hidden=repair.manualUrl!=='/api/v1/cutover/manual';
  if(!manual.hidden)manual.href=repair.manualUrl;
  button.hidden=false;
  button.disabled=repair.canStart===false||!online||repairUi.launching||repair.status==='STARTING'||!!(repairUi.tab&&!repairUi.tab.closed);
  if(repair.canStart===false)button.setAttribute('aria-describedby','cutoverRepairNote');else button.removeAttribute('aria-describedby');
  put(button,repair.status==='READY'?'Open repair assistant':'Start repair assistant');
  const note=repair.error??repairUi.note;
  $('cutoverRepairNote').hidden=!note;put($('cutoverRepairNote'),note);
  const checks=repairUi.checks;
  put($('cutoverCheckNote'),repairUi.readFailed?'Could not refresh the checklist.':checks?'':'Checking which targets still need repair…');
  const list=$('cutoverChecks'), key=JSON.stringify(checks);
  if(list.dataset.key!==key){
    list.dataset.key=key;
    cutoverList(list,cutoverItems(checks).map(check=>`${check.state==='pass'?'Pass':'Needs repair'} · ${check.message||check.id}`));
  }
  if(repairUi.tab&&repair.status==='READY'){repairUi.note='';void openRepairAssistant();}
  if(repairUi.tab&&(repair.canStart===false||repair.status==='FAILED')&&!repairUi.launching){repairUi.tab.close();repairUi.tab=null;button.disabled=repair.canStart===false||!online;}
  void readRepairChecks();
}

// The operation's progress survives a Hub restart. The UI never marks a step done on its own.
function paintCutover(){
  const data=cutover.data, view=app.dataset.view, shown=cutoverOwn()&&data?.available===true&&(view==='live'||view==='offline');
  $('cutover').hidden=!shown;
  if(!shown){if($('cutoverConfirm').open)$('cutoverConfirm').close();return;}
  const {phase,plan,can:caps={}}=data, kind=cutoverDirection(data);
  paintRepair(phase==='held'?data.repair:null);
  const checkingPreview=cutoverPreviewChecking(data), preview=previewOperation(data);
  const failedPreview=!checkingPreview&&preview?.state==='failed';
  const active=CUTOVER_ACTIVE.includes(phase), waiting=checkingPreview||!!cutover.receipt||!!cutover.unknown, blocked=cutoverItems(data.blockers).length>0;
  const frozen=!online||cutover.sending||waiting;
  $('cutoverKeep').hidden=caps.keep!==true; $('cutoverKeep').disabled=frozen;
  const denied=cutoverPlanStale(data), held=phase==='held';
  const usablePlan=!checkingPreview&&!failedPreview;
  const choices={
    preview:!!kind&&caps.preview===true&&(CUTOVER_TERMINAL.includes(phase)||!plan||phase==='preview'),
    prepare:usablePlan&&!!plan&&!plan.exact&&phase==='preview'&&caps.prepare===true,
    review:usablePlan&&plan?.exact===true&&phase==='ready'&&(caps[plan.direction]===true||blocked),
    recheck:phase==='ready'&&blocked,
    cancel:!!plan&&caps.cancel===true,
  };
  // A blocked draft still shows the Prepare step, but cannot send it. A stale confirmation is invalidated immediately.
  if(usablePlan&&blocked&&plan&&!plan.exact&&phase==='preview')choices.prepare=true;
  if(cutover.dialog&&(frozen||((blocked||denied)&&cutover.dialog.choice!=='cancel')||cutover.dialog.planId!==plan?.id||cutover.dialog.phase!==phase||!choices[cutover.dialog.choice]))$('cutoverConfirm').close();
  const [,tone,summary]=CUTOVER_PHASES[phase]??['Unavailable','stopped','The setup state is not available.'];
  const progress=cutoverItems(data.progress), current=progress.findIndex(step=>step.state==='running');
  const step=current>=0?` step ${current+1} of ${progress.length}`:'';
  $('cutoverCard').dataset.tone=active||waiting?'progress':tone;
  const switchAgain=phase==='rolled-back'&&kind==='apply'&&choices.preview;
  const title=phase==='applied'?'Multi-profile is on':phase==='rolled-back'&&!switchAgain?'Rollback complete':phase==='applying'?`Switching…${step}`:phase==='rolling-back'?`Rolling back…${step}`:
    phase==='preparing'?`Preparing…${step}`:held?'Repair needed':kind==='rollback'?'Restore the previous setup':'Switch to multi-profile';
  put($('cutoverTitle'),title);
  const intro=active||held||(CUTOVER_TERMINAL.includes(phase)&&!switchAgain)?'':kind==='rollback'?'Review the previous profile and workspace setup before restoring it.':cutoverSummary(data);
  $('cutoverIntro').hidden=!intro;put($('cutoverIntro'),intro);
  const stopped=held?`Stopped at: ${cutoverStepLabel(cutoverStopped(data))}.`:'';
  const heldLine="The switch didn’t finish. Your original data is kept.";
  const status=!online?'Waiting for the Hub to reconnect. No action will be sent again.':cutover.unknown?'The Hub did not confirm the request. Do not repeat it or start DSH separately.':
    checkingPreview?'Checking…':cutover.receipt?'Waiting for the Hub to report the result…':cutover.sending?'Sending your request…':cutover.readFailed?'Could not refresh the setup status. Showing the last check.':
      held?heldLine:phase==='failed'&&caps.cancel===true?'No changes from this request were applied. Cancel preparation before making a new preview.':
        active||CUTOVER_TERMINAL.includes(phase)?'':summary;
  $('cutoverStatus').hidden=!status;put($('cutoverStatus'),status);
  const operationError=['held','failed'].includes(phase)&&data.operation?.error?refusal(data.operation.error,'Review the setup before continuing.') : '';
  $('cutoverDiagnostic').hidden=!operationError;put($('cutoverDiagnostic'),operationError);
  const error=cutover.note||(failedPreview?refusal(preview.error,'Could not prepare the preview. Nothing was approved.'):'');
  $('cutoverFlash').hidden=!error;put($('cutoverFlash'),error);
  $('cutoverRecovery').hidden=!(plan?.exact===true);
  put($('cutoverStoppedAt'),held?stopped:'');
  put($('cutoverFingerprint'),plan?.exact?plan.id:'');
  const stops=blocked?`Stop these yourself: ${cutoverItems(data.blockers).map(cutoverProcess).join(' · ')}`:
    phase==='preview'&&cutoverItems(plan?.stop).length?`The Hub will stop: ${plan.stop.map(cutoverProcess).join(' · ')}`:'';
  $('cutoverStops').hidden=!stops;put($('cutoverStops'),stops);
  $('cutoverBlock').hidden=!blocked;
  const showPlan=usablePlan&&!!plan&&['preview','ready'].includes(phase);
  $('cutoverPlan').hidden=!showPlan;
  $('cutoverProgress').hidden=!progress.length||['idle','preview'].includes(phase);
  $('cutoverDetails').hidden=!(showPlan||held||blocked||operationError||!$('cutoverProgress').hidden);
  const key=JSON.stringify([data.blockers,showPlan?plan:null,progress]);
  if(cutover.key!==key){
    cutover.key=key;
    cutoverList($('cutoverBlockRows'),cutoverItems(data.blockers).map(cutoverProcess));
    if(showPlan)paintCutoverPlan(plan);
    else {$('cutoverPlanRows').replaceChildren();put($('cutoverInputText'),'');}
    put($('cutoverStepCount'),`${progress.filter(step=>step.state==='done').length} of ${progress.length} done`);
    $('cutoverSteps').replaceChildren(...progress.map((step,i)=>{
      const [word,stepTone]=CUTOVER_STEP_STATES[step.state]??['Not reported','stopped'];
      const li=cutoverElement('li',null,'cutover-step');li.dataset.tone=stepTone;
      if(step.state==='running')li.setAttribute('aria-current','step');
      const n=cutoverElement('span',String(i+1),'cutover-step-id');n.setAttribute('aria-hidden','true');
      li.append(n,cutoverElement('span',cutoverStepLabel(step),'cutover-step-name'),cutoverElement('span',word,'cutover-step-state'));
      return li;
    }));
  }
  const names={preview:phase==='preview'?(blocked?'Check again':'Preview again'):phase==='applied'?'Undo':kind==='rollback'?'Preview rollback':'Switch',
    review:'Review confirmation',cancel:phase==='failed'?'Cancel':'Cancel preparation'};
  $('cutoverPreview').classList.toggle('cutover-undo',phase==='applied');
  for(const choice of Object.keys(choices)){
    const button=$(`cutover${choice[0].toUpperCase()}${choice.slice(1)}`);
    button.hidden=!choices[choice];
    const blockedSwitch=choice==='preview'&&kind==='apply'&&phase!=='preview'&&blocked;
    button.disabled=frozen||(active&&choice!=='cancel')||blockedSwitch||(['prepare','review'].includes(choice)&&(blocked||denied));
    if(blockedSwitch)button.setAttribute('aria-describedby','cutoverStops');else button.removeAttribute('aria-describedby');
    if(names[choice])put(button,names[choice]);
  }
  $('cutoverActions').hidden=!Object.values(choices).some(Boolean);
  $('cutoverPreview').classList.toggle('button-primary',!choices.prepare||blocked);
}

function setCutover(data){
  const prior=cutover.data, mark=cutoverSignature(data);
  if(data?.available!==true){clearCutover();return;}
  const receipt=cutover.receipt, preview=previewOperation(data);
  const previewFinished=receipt?.choice==='preview'&&preview?.id===receipt.id&&preview.direction===receipt.direction&&
    (preview.state==='failed'||preview.state==='succeeded'&&data.phase==='preview'&&data.plan?.id&&data.plan.exact===false&&data.plan.direction===receipt.direction);
  if(previewFinished||(receipt&&receipt.choice!=='preview'&&(data.operation?.id===receipt.id||mark!==receipt.before)))cutover.receipt=null;
  if(cutover.unknown&&mark!==cutover.unknown)cutover.unknown=null;
  if(data.plan?.id!==cutover.deniedPlan)cutover.deniedPlan=null;
  cutover.data=data;
  cutover.readFailed=false;
  if(prior?.topology!==data?.topology)slowAt=0;
  paintCutover();
  if(previewFinished&&(document.activeElement===document.body||document.activeElement===$('cutoverPreview')))
    ($('cutoverDetails').open&&!$('cutoverPlan').hidden?$('cutoverPlanTitle'):$('cutoverTitle')).focus();
}
function clearCutover(){
  cutover.epoch++;Object.assign(cutover,{data:null,key:'',note:'',receipt:null,unknown:null,nextRead:0,readDelay:0,readFailed:false,absent:false,deniedPlan:null});
  $('cutoverPlanRows').replaceChildren();$('cutoverBlockRows').replaceChildren();$('cutoverSteps').replaceChildren();
  for(const id of ['cutoverInputText','cutoverFlash','cutoverConfirmLine','cutoverStopRows','cutoverConfirmRows'])put($(id),'');
  paintCutover();
}
async function readCutover(force=false){
  if(!cutoverOwn()||cutover.absent||cutover.sending||cutover.read||(document.hidden&&!repairUi.tab)||(!force&&Date.now()<cutover.nextRead))return;
  const epoch=cutover.epoch, began=Date.now();
  const result=(async()=>{
    try{
      const response=await fetch('./api/v1/cutover',{cache:'no-store',signal:AbortSignal.timeout(12000)});
      if(epoch!==cutover.epoch||!cutoverOwn())return;
      if([401,403,404].includes(response.status)){
        clearCutover();cutover.absent=response.status===404;return;
      }
      if(!response.ok)throw Error('Setup unavailable');
      const data=await response.json();
      if(epoch===cutover.epoch&&cutoverOwn()){
        const elapsed=Date.now()-began;
        cutover.readDelay=elapsed>3000?Math.min(15000,2*elapsed):2500;
        cutover.nextRead=Date.now()+cutover.readDelay;
        setCutover(data);
      }
    }catch{if(epoch===cutover.epoch){
      cutover.readDelay=Math.min(30000,Math.max(5000,2*cutover.readDelay));
      cutover.nextRead=Date.now()+cutover.readDelay;
      cutover.readFailed=true;paintCutover();
    }}
  })();
  cutover.read=result;
  try{await result;}finally{if(cutover.read===result)cutover.read=null;}
}

const cutoverDialog=$('cutoverConfirm');
function reviewCutover(choice){
  const data=cutover.data, {plan,phase}=data??{};
  if(!cutoverOwn()||!plan||cutoverDialog.open)return;
  const rollback=plan.direction==='rollback', resume=phase==='held'&&choice==='review';
  const text={
    prepare:['Prepare the exact preview','The Hub will stop only the processes listed below that it manages. Save active work first. No workspace, task, or profile changes are made by this step.','Confirm preparation'],
    review:plan.recovery?['Confirm restore','Restore the previous setup as shown in the exact preview? This undoes the changes already made by the interrupted switch. The Hub may briefly go offline.','Confirm restore']:
      rollback?['Confirm rollback','Restore the setup shown in the exact rollback preview? The Hub restarts and remote access may briefly go offline.','Confirm rollback']:
        ['Confirm the switch','Apply the exact switch preview? This runs once. The Hub restarts and remote access may briefly go offline.','Confirm switch'],
    cancel:plan.recovery?['Cancel this restore preview?','The interrupted switch will remain on hold. The Hub will keep the managed processes stopped.','Confirm cancellation']:
      ['Cancel preparation?','The Hub will release the preparation hold and resume its previous start policy. It will not apply the preview.','Confirm cancellation'],
  }[choice];
  const steps=cutoverItems(plan.stop);
  put($('cutoverConfirmTitle'),resume?(rollback?'Resume the approved rollback?':'Resume the approved switch?'):text[0]);
  put($('cutoverConfirmLine'),resume?`Continue the same approved plan? It stopped at: ${cutoverStepLabel(cutoverStopped(data))}. The Hub may briefly go offline.`:
    choice==='prepare'&&!steps.length?'No managed processes are listed to stop. The Hub still checks that the data is ready before it shows the exact preview.':text[1]);
  $('cutoverConfirmFingerprint').hidden=!resume;
  put($('cutoverConfirmFingerprint'),resume?`Approved plan: ${plan.id}`:'');
  put($('cutoverConfirmGo'),resume?'Confirm resume':text[2]);
  $('cutoverConfirmRows').hidden=choice!=='prepare'||!steps.length;
  cutoverList($('cutoverConfirmRows'),choice==='prepare'?steps.map(cutoverProcess):[]);
  cutover.dialog={choice,planId:plan.id,phase};cutoverDialog.showModal();
}
async function sendCutover(choice,reviewed){
  const data=cutover.data, plan=data?.plan;
  const direction=cutoverDirection(data);
  if(!data||!cutoverOwn()||!online||cutover.sending||cutover.receipt||cutover.unknown||cutoverPreviewChecking(data)||!direction)return;
  if(['prepare','review'].includes(choice)&&previewOperation(data)?.state==='failed')return;
  if(choice==='preview'&&direction==='apply'&&data.phase!=='preview'&&cutoverItems(data.blockers).length)return;
  if(choice!=='preview'&&(!plan||plan.id!==reviewed?.planId||data.phase!==reviewed.phase))return;
  const action=choice==='review'?direction:choice;
  const capability=action;
  if(data.can?.[capability]!==true||(choice==='review'&&(plan.exact!==true||data.phase!=='ready')))return;
  if(['prepare','review'].includes(choice)&&cutoverPlanStale(data))return;
  if(!['preview','cancel'].includes(choice)&&cutoverItems(data.blockers).length)return;
  const body=choice==='preview'?{direction}:choice==='prepare'?{direction,planId:plan.id,confirm:true}:{planId:plan.id,confirm:true};
  const before=cutoverSignature(data);
  cutover.sending=choice;cutover.note='';const epoch=++cutover.epoch;paintCutover();
  try{
    const sent=await call(`cutover/${action}`,body);
    if(!cutoverOwn()||cutover.epoch!==epoch)return;
    if(!sent.ok){
      const error=sent.body?.code;
      cutover.note=error==='DSH_ALREADY_RUNNING'?'A DeepSeek Harness process is still running. Check the process list below.':
        error==='STALE_PLAN'&&plan?.exact?'This exact preview is out of date. Cancel preparation, then make a new preview.':
        refusal(sent.body,'The Hub did not accept the request.');
      if(sent.status===409&&plan&&error==='STALE_PLAN')cutover.deniedPlan=plan.id;
    }else if(sent.status===202&&typeof sent.body?.operationId==='string')cutover.receipt={id:sent.body.operationId,before,choice,direction};
    else if(sent.body?.available===true){
      if(choice==='preview')cutover.deniedPlan=null;
      setCutover(sent.body);
    }else if(choice!=='preview')cutover.unknown=before;
  }catch{
    if(cutover.epoch!==epoch)return;
    if(choice==='preview')cutover.note='Could not load the preview. Nothing was approved.';
    else cutover.unknown=before;
  }finally{
    cutover.sending=false;paintCutover();
    if(cutover.read)await cutover.read;
    await readCutover(true);
    // If the button disappeared after a deliberate action, put keyboard focus at the start of the new review.
    if(cutoverOwn()&&cutover.data&&!cutoverDialog.open&&document.activeElement===document.body)
      ($('cutoverPlan').hidden?$('cutoverTitle'):$('cutoverPlanTitle')).focus();
  }
}

// ---------- Profiles, their plugins and the workspaces that belong to them (local owner only) ----------

const SYNC={current:'Up to date',available:'Base changed'};
const BUNDLE_SOURCE={base:'from base',delta:'added here',native:'part of DSH'};
function shelfFor(profile){
  let shelf=shelves.get(profile);
  if(shelf)return shelf;
  const root=$('profileTemplate').content.firstElementChild.cloneNode(true);
  const ref=Object.fromEntries([...root.querySelectorAll('[data-ref]')].map(el=>[el.dataset.ref,el]));
  root.dataset.profile=profile;ref.name.textContent=profile;
  ref.spec.setAttribute('aria-label',`Plugin to add to ${profile}`);
  root.addEventListener('toggle',()=>{if(root.open)void loadInventory(profile).then(paint);});
  ref.addForm.addEventListener('submit',event=>{event.preventDefault();void addBundle(profile);});
  ref.deleteProfile.addEventListener('click',()=>void reviewProfileDeletion(profile));
  $('profileRows').append(root);
  shelf={root,ref,key:'',plan:null};shelves.set(profile,shelf);
  return shelf;
}
async function loadInventory(profile){
  try{
    const response=await get(`profiles/${encodeURIComponent(profile)}`);
    if(!response.ok)return;
    const body=await response.json();
    if(body?.profile===profile)inventories.set(profile,body);
  }catch{}
}
function bundleRow(profile,bundle,removable,frozen){
  const item=$('bundleTemplate').content.firstElementChild.cloneNode(true), button=item.querySelector('[data-ref=remove]');
  item.querySelector('[data-ref=id]').textContent=String(bundle.id);
  item.querySelector('[data-ref=meta]').textContent=[bundle.version,BUNDLE_SOURCE[bundle.source],bundle.enabled===false?'off':''].filter(Boolean).join(' · ');
  if(!removable)button.remove();
  else{button.dataset.remove=String(bundle.id);button.disabled=frozen;button.setAttribute('aria-label',`Remove ${bundle.id} from ${profile}`);}
  return item;
}
function paintShelf(row){
  const shelf=shelfFor(row.profile), {ref}=shelf, detail=inventories.get(row.profile), base=registry.baseProfile;
  const worker=row.role==='dreaming', tag=worker?'Private worker':bootFeature()&&row.profile===bootstrap.data.templateProfile?'Template':row.role==='escape'?'Escape hatch':row.profile===base?'Base':'';
  ref.tag.hidden=!tag;put(ref.tag,tag);
  const working=row.busy===true||busyProfiles.has(`profile:${row.profile}`);
  const drift=detail?.drift??row.drift;
  const syncLabel=working?'Working…':drift?.state?(row.sync==='available'?'Base update available':''):SYNC[row.sync]??'';
  put(ref.sync,syncLabel);ref.sync.hidden=!syncLabel;
  ref.sync.dataset.sync=working?'busy':String(row.sync);
  paintProfileDrift(ref,drift);
  const instance=rows.find(item=>item.profile===row.profile), stopped=worker?row.status==='STOPPED':!instance||instance.status==='STOPPED', frozen=!online||working;
  if(!shelf.restartButton){
    const button=document.createElement('button');button.type='button';button.className='button';button.textContent='Restart to apply';ref.flash.after(button);shelf.restartButton=button;
    button.addEventListener('click',()=>{
      const current=inventories.get(row.profile);
      if(!current?.pendingRestart||!confirm(`Restart ${row.profile} to apply the installed plugin? This disconnects sessions in this instance briefly.`))return;
      void changeProfile(row.profile,`instances/${encodeURIComponent(row.profile)}/actions`,{action:'restart',expectedRevision:current.revision,confirm:true});
    });
  }
  shelf.restartButton.hidden=!detail?.pendingRestart||instance?.status!=='READY';shelf.restartButton.disabled=frozen;
  if(worker){
    if(!shelf.workerAction){
      shelf.workerAction=document.createElement('button');shelf.workerAction.type='button';ref.line.after(shelf.workerAction);
      shelf.workerAction.addEventListener('click',()=>{const action=shelf.workerAction.dataset.action;void changeProfile(row.profile,`profiles/${encodeURIComponent(row.profile)}/actions`,{action});});
    }
    const action=row.desired==='running'?'stop':'start';
    shelf.workerAction.dataset.action=action;shelf.workerAction.textContent=action==='start'?'Start Dreaming worker':'Stop Dreaming worker';
    shelf.workerAction.disabled=frozen||['STARTING','STOPPING'].includes(row.status);
  }
  const delta=detail?.delta, count=(list,word)=>list?.length?`${list.length} ${word}`:'';
  const changes=delta?[count(delta.add,'added'),count(delta.remove,'removed'),count(delta.replace,'replaced')].filter(Boolean).join(', '):'';
  put(ref.line,worker?(row.lastError??'Stop the private worker to update Memory. Starting it does not change its schedule.'):row.role==='escape'?'Plain DeepSeek Harness. Its plugins are not changed from the Hub.':row.profile===base?'Other profiles start as a copy of this one.':row.sync==='untracked'?'This profile was not created from base in the Hub; its extra plugins are kept as they are.':row.derivedFrom?`A copy of ${row.derivedFrom}${changes?`, with ${changes}`:''}.`:'Not made from the base.');
  const canAdd=detail?.can?.editBundles===true&&(stopped||instance?.status==='READY');
  const lock=!!detail&&(row.role==='work'||worker)&&!stopped&&!canAdd, editable=canAdd||lock, own=row.profile===base||worker;
  const canRemove=detail?.can?.removeBundles===true&&stopped;
  const key=JSON.stringify([detail?.revision,detail?.bundles,canRemove,frozen,own]);
  if(key!==shelf.key){
    shelf.key=key;
    const items=Array.isArray(detail?.bundles)?detail.bundles:[], added=items.filter(item=>item.source!=='native'), native=items.filter(item=>item.source==='native');
    // Where a plugin came from only means something in a copy; in the base itself every plugin is its own.
    ref.bundles.replaceChildren(...added.map(item=>bundleRow(row.profile,own?{...item,source:null}:item,canRemove,frozen)));
    ref.bundles.hidden=!added.length;
    ref.native.hidden=!native.length;
    put(ref.nativeLabel,`Part of DeepSeek Harness (${native.length})`);
    ref.nativeRows.replaceChildren(...native.map(item=>bundleRow(row.profile,item,false,true)));
    const word=!detail?'Loading…':added.length?'':'No plugins beyond DeepSeek Harness itself.';
    ref.note.hidden=!word;put(ref.note,word);
  }
  ref.addForm.hidden=!editable;
  ref.spec.disabled=ref.add.disabled=frozen||!canAdd;
  ref.deleteActions.hidden=!may('profileEscrow')||worker||row.role==='escape';ref.deleteProfile.disabled=frozen||!detail;
  put(ref.add,may('upgradeImpact')?'Review change':stopped?'Add':'Add or update');
  ref.lock.hidden=!lock;put(ref.lock,lock?(worker?`Stop ${row.profile} to change its plugins.`:'Live changes are not available while this instance is unready.'):'');
  const plan=shelf.plan;
  ref.syncActions.hidden=!!plan||!(detail?.can?.previewSync===true&&row.sync==='available');
  ref.syncGo.disabled=frozen;
  ref.plan.hidden=!plan;
  if(plan){
    put(ref.planText,`Update ${row.profile} to the current ${row.derivedFrom??'base'}`);
    put(ref.planWarn,plan.canApply!==true?'This update cannot be applied as it stands. Nothing was changed.':!stopped?`Stop ${row.profile} first. Nothing changes until you confirm.`:`Plugins that ${row.profile} added or removed on its own are kept.`);
    put(ref.planGo,`Update ${row.profile}`);
    ref.planGo.disabled=frozen||!stopped||plan.canApply!==true;
    ref.planNo.disabled=working;
  }
}
function paintOfflineRecovery(){
  const shown=viewer?.local===true&&recoveryRows.length>0;
  $('offlineRecovery').hidden=!shown;
  const key=JSON.stringify(shown?recoveryRows:[]);if(key===recoveryKey)return;recoveryKey=key;
  const catalog=shown&&recoveryRows.find(row=>row.kind==='catalog');
  if(catalog){const item=document.createElement('li');item.textContent=catalog.reason;$('offlineRecoveryRows').replaceChildren(item);return;}
  $('offlineRecoveryRows').replaceChildren(...(shown?recoveryRows:[]).filter(row=>['workspace-move','profile-escrow'].includes(row.kind)&&/^[a-f0-9-]{36}$/.test(row.id)).map(row=>{
    const li=document.createElement('li');li.className='bundle';
    const label=document.createElement('span');label.textContent=row.kind==='workspace-move'?`${row.from} → ${row.to}`:row.profile;li.append(label);
    const button=document.createElement('button');button.type='button';button.className='button button-small';button.textContent='Check recovery';li.append(button);
    const path=`offline-recovery/${row.kind}/${row.id}`, say=message=>note('offlineRecoveryFlash',message);
    button.onclick=async()=>{
      if(!online)return;button.disabled=true;
      try{
        const res=await get(path), check=await res.json();
        if(!res.ok||check.canResolve!==true){say(check.reason??'The recovery state did not verify.');return;}
        if(!confirm('The saved files and registration now agree. Clear this recovery hold? This will not start an instance.'))return;
        const done=await submit(path,{confirm:true},say);
        if(done){say('Recovery verified. The affected profiles are still stopped.');await refresh();}
      }catch{say(UNREACHED);}finally{button.disabled=false;}
    };
    return li;
  }));
}

async function readProfileEscrow(){
  if(!online||!may('profileEscrow')||!$('profileEscrow').open)return;
  try{
    const response=await get('profile-escrow');if(!response.ok)throw Error('Escrow not available');
    const data=await response.json();
    $('profileEscrowRows').replaceChildren(...data.entries.map(entry=>{
      const row=document.createElement('li');row.className='bundle';
      const label=document.createElement('span');label.textContent=entry.profile;row.append(label);
      if(entry.canRestore){
        const action=document.createElement('button');action.type='button';action.className='button button-small';action.textContent='Restore';
        action.addEventListener('click',async()=>{
          if(!confirm(`Restore ${entry.profile} as stopped?`))return;
          action.disabled=true;
          const done=await submit(`profile-escrow/${encodeURIComponent(entry.id)}/restore`,{confirm:true},message=>note('profileEscrowFlash',message));
          if(done){note('profileEscrowFlash',`${entry.profile} restored as stopped.`);await readProfileEscrow();}
          else action.disabled=false;
        });row.append(action);
      }else{
        const manual=document.createElement('a');manual.href='./api/v1/cutover/manual';manual.textContent='Recovery needed';row.append(manual);
      }
      return row;
    }));
    if(!data.entries.length){const empty=document.createElement('li');empty.textContent='No profiles in recovery storage.';$('profileEscrowRows').append(empty);}
  }catch{note('profileEscrowFlash','The Hub could not read its recovery storage.');}
}
async function reviewProfileDeletion(profile){
  const shelf=shelves.get(profile), detail=inventories.get(profile);
  if(!online||!may('profileEscrow')||!shelf||!detail)return;
  shelf.ref.deleteProfile.disabled=true;
  try{
    const result=await call(`profiles/${encodeURIComponent(profile)}/delete/preview`,{expectedRevision:detail.revision});
    if(!result.ok){tell(profile,refusal(result.body,'Deletion could not be reviewed.'));return;}
    const plan=result.body;
    if(!plan.canApply){tell(profile,plan.blockers.map(b=>b.reason).join(' '));return;}
    if(!confirm(`Move ${profile} to recovery storage? Its files are preserved, but it will no longer appear as an active profile.`))return;
    if(await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/delete`,{planId:plan.planId,confirm:true}))await readProfileEscrow();
  }catch{tell(profile,UNREACHED);}finally{shelf.ref.deleteProfile.disabled=false;}
}
$('profileEscrow').addEventListener('toggle',()=>void readProfileEscrow());
function paintProfiles(){
  const view=app.dataset.view, shown=!!registry&&may('profiles')&&(view==='live'||view==='offline');
  $('profiles').hidden=!shown;
  $('profileEscrow').hidden=!shown||!may('profileEscrow');
  if(!shown)return;
  const base=registry.baseProfile, rank=row=>row.role==='escape'?2:row.profile===base?0:1, rowsEl=$('profileRows');
  const list=registry.profiles.filter(row=>row&&typeof row.profile==='string').sort((a,b)=>rank(a)-rank(b));
  put($('profileCount'),String(list.length));
  $('shelf').toggleAttribute('data-stale',!online);
  for(const [profile,shelf] of shelves)if(!list.some(row=>row.profile===profile)){shelf.root.remove();shelves.delete(profile);inventories.delete(profile);}
  for(const row of list)paintShelf(row);
  list.forEach((row,index)=>{const root=shelves.get(row.profile).root;if(rowsEl.children[index]!==root)rowsEl.insertBefore(root,rowsEl.children[index]??null);});
  $('profileNew').hidden=!base;
  put($('profileNewLine'),`It starts as a copy of ${base}, with the same plugins. You can add or remove plugins afterwards.`);
  $('profileName').disabled=$('profileCreate').disabled=!online||busyProfiles.has('profile:');
  paintSourceCreate();
  $('dshImpact').hidden=!may('dshUpgradeImpact');
}
// One profile's own message line. It stays until the next attempt, so a refusal is not missed.
function tell(profile,message){
  const flash=shelves.get(profile)?.ref.flash;
  if(flash){put(flash,message);flash.hidden=!message;}
}
async function changeProfile(profile,path,body){
  const key=`profile:${profile}`;
  if(!online||busyProfiles.has(key))return false;
  busyProfiles.add(key);tell(profile,'');paint();
  const done=await submit(path,body,message=>tell(profile,message),r=>{
    const shelf=shelves.get(profile), b=r.bundle;
    if(!shelf||!b)return;
    if(b.application==='restart-required')tell(profile,`${b.name} ${b.version} is saved. Restart this instance to apply it.`);
    else tell(profile,b.application==='unchanged'?`${b.name} ${b.version} is already installed.`:`DeepSeek Harness reports ${b.name} ${b.version} applied without restarting. Refresh open tabs (F5). Browser assets were not verified.`);
  });
  busyProfiles.delete(key);
  await loadInventory(profile);paint();
  return done;
}
const revisionOf=profile=>inventories.get(profile)?.revision??registry?.profiles.find(row=>row.profile===profile)?.revision;
const IMPACT={applied:'Expected to apply without restarting','restart-required':'Restart needed to apply',unknown:'Effect not verified',offline:'Applies on next start'};
let impact=null, impactBusy=false;
function paintProfileDrift(ref,drift){
  const label={clean:'Matches source',changed:'Differs from source',untracked:'No baseline'}[drift?.state]??'';
  ref.driftTag.hidden=!label;put(ref.driftTag,label);ref.driftTag.dataset.drift=drift?.state??'';
  const lines=['added','removed','changed'].flatMap(key=>cutoverItems(drift?.[key]).map(id=>`${key[0].toUpperCase()+key.slice(1)} · ${id}`));
  const key=JSON.stringify(lines);
  if(ref.driftRows.dataset.key!==key){ref.driftRows.dataset.key=key;cutoverList(ref.driftRows,lines);}
  ref.driftRows.hidden=drift?.state!=='changed'||!lines.length;
  const line=drift?.state==='changed'?'The installed composition differs from its recorded source. Nothing was changed.':drift?.state==='clean'?'The installed composition matches the recorded source.':drift?.state==='untracked'?'This profile does not have a recorded source to compare.':'';
  ref.driftLine.hidden=!line;put(ref.driftLine,line);
}
async function reviewImpact(input){
  const bundle=input.kind==='bundle', dialog=$('impactDialog'), path=bundle?`profile:${input.profile}`:null;
  const report=message=>bundle?tell(input.profile,message):note('dshImpactError',message);
  if(impactBusy||dialog.open||!online||(bundle?(!may('upgradeImpact')||!input.expectedRevision||busyProfiles.has(path)):!may('dshUpgradeImpact')))return;
  impactBusy=true;if(path)busyProfiles.add(path);report('');paint();
  const apply=$('impactApply');apply.hidden=true;apply.disabled=true;
  put($('impactTitle'),bundle?'Review plugin change':'Review DeepSeek Harness update');
  put($('impactLine'),'Checking what would change. Nothing has been changed.');
  $('impactNotice').hidden=true;$('impactRows').replaceChildren();dialog.showModal();
  try{
    const sent=await call('upgrade-impact/preview',input), data=sent.body;
    if(!dialog.open)return;
    if(!sent.ok||data?.kind!==input.kind||!data.target?.name||!data.target.version||!Array.isArray(data.profiles))throw Error(refusal(data,'Could not prepare this review. Nothing was changed.'));
    impact={input,data};
    put($('impactLine'),`${data.target.name} ${data.target.version} · No changes made`);
    $('impactRows').replaceChildren(...data.profiles.map(({profile,application,reason})=>{
      const li=document.createElement('li'), label=document.createElement('strong'), detail=document.createElement('p');
      label.textContent=profile;detail.textContent=[IMPACT[application]??IMPACT.unknown,reason].filter(Boolean).join(' · ');li.append(label,detail);return li;
    }));
    $('impactNotice').hidden=bundle&&data.canApply===true;
    put($('impactNotice'),bundle?'This change cannot be applied as reviewed.':'This is a preview only. The Hub does not install DeepSeek Harness updates.');
    apply.hidden=!bundle||data.canApply!==true||typeof data.planId!=='string';apply.disabled=apply.hidden;
  }catch(e){if(dialog.open)put($('impactLine'),e.message);}
  finally{impactBusy=false;if(path)busyProfiles.delete(path);paint();}
}
function wireImpact(){
  const dialog=$('impactDialog');
  $('impactClose').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{impact=null;});
  $('dshImpactForm').onsubmit=e=>{e.preventDefault();const version=$('dshImpactVersion').value.trim();if(version)void reviewImpact({kind:'dsh',version});};
  $('impactApply').onclick=async()=>{
    const review=impact;
    if(!review||!online||!may('upgradeImpact')||review.input.kind!=='bundle'||review.data.canApply!==true)return;
    const {profile,spec,expectedRevision}=review.input;
    if(expectedRevision!==revisionOf(profile)){dialog.close();tell(profile,'The profile changed. Review the change again.');return;}
    impact=null;dialog.close();
    if(await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/bundles`,{action:'add',spec,expectedRevision,planId:review.data.planId})){
      const field=shelves.get(profile)?.ref.spec;if(field?.value.trim()===spec)field.value='';
    }
  };
}

async function addBundle(profile){
  const input=shelves.get(profile)?.ref.spec, spec=input?.value.trim();
  if(!spec)return;
  if(may('upgradeImpact')){await reviewImpact({kind:'bundle',profile,spec,expectedRevision:revisionOf(profile)});return;}
  if(await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/bundles`,{action:'add',spec,expectedRevision:revisionOf(profile)}))input.value='';
}
async function removeBundle(profile,bundleId){
  if(!confirm(`Remove ${bundleId} from ${profile}? Sessions in ${profile} lose what that plugin provides.`))return;
  await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/bundles`,{action:'remove',bundleId,expectedRevision:revisionOf(profile)});
}
// A base update is shown in full first. Looking at it, or closing it, changes nothing.
async function previewSync(profile){
  const shelf=shelves.get(profile), key=`profile:${profile}`;
  if(!shelf||!online||busyProfiles.has(key))return;
  busyProfiles.add(key);tell(profile,'');paint();
  try{
    const sent=await call(`profiles/${encodeURIComponent(profile)}/base-sync/preview`,{expectedRevision:revisionOf(profile)});
    if(sent.ok&&typeof sent.body?.planId==='string'){
      const plan=sent.body, list=value=>Array.isArray(value)?value:[];
      const lines=[
        ...list(plan.add).map(id=>['Adds',String(id)]),
        ...list(plan.remove).map(id=>['Removes',String(id)]),
        ...list(plan.replace).map(item=>['Updates',`${item.id} ${item.fromVersion} → ${item.toVersion}`]),
        ...list(plan.conflicts).map(item=>['Cannot update',`${item.id} (${item.code})`]),
      ];
      shelf.ref.planRows.replaceChildren(...(lines.length?lines:[['No change','The plugins already match.']]).map(([verb,what])=>{
        const item=$('changeTemplate').content.firstElementChild.cloneNode(true);
        item.querySelector('[data-ref=verb]').textContent=verb;item.querySelector('[data-ref=what]').textContent=what;
        item.dataset.verb=verb==='Cannot update'?'blocked':'change';
        return item;
      }));
      shelf.plan=plan;
    }else tell(profile,refusal(sent.body,'The Hub could not prepare that update.'));
  }catch{tell(profile,'Unable to reach the Hub. Nothing was changed.');}
  finally{busyProfiles.delete(key);paint();if(shelf.plan)shelf.ref.planNo.focus();}
}
async function applySync(profile){
  const shelf=shelves.get(profile), plan=shelf?.plan;
  if(!plan)return;
  await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/base-sync`,{planId:plan.planId});
  // Whatever the outcome, that preview is spent: the next look asks the Hub again.
  shelf.plan=null;paint();
}
async function createProfile(){
  const input=$('profileName'), name=input.value.trim();
  if(!name||!registry?.baseProfile||!online||busyProfiles.has('profile:'))return;
  busyProfiles.add('profile:');$('profileFlash').hidden=true;paint();
  const done=await submit('profiles',{profile:name,fromBase:registry.baseProfile,expectedRevision:registry.revision},message=>{put($('profileFlash'),message);$('profileFlash').hidden=false;});
  busyProfiles.delete('profile:');
  if(done){input.value='';$('profileNew').open=false;}
  paint();
}

// Workspace reassignment: the Hub supplies the plan and owns all process changes.
const moveWorkspace={choices:[],busy:false,plan:null,epoch:0};
const workspaceMoveAllowed=()=>viewer?.local===true&&may('moveWorkspaces');
const workspaceMoveTargets=from=>rows.filter(row=>row.role==='work'&&row.profile!==from).map(row=>row.profile);
function workspaceMoveChoices(){
  return (atlas?.items??[]).filter(row=>typeof row.workspaceId==='string'&&rows.some(instance=>instance.profile===row.profile&&instance.role==='work')&&workspaceMoveTargets(row.profile).length);
}
function paintWorkspaceMove(){
  const button=$('workspaceMoveGo'), dialog=$('workspaceMoveDialog');
  button.hidden=!workspaceMoveAllowed()||!atlas?.revision||!workspaceMoveChoices().length;
  button.disabled=!online||moveWorkspace.busy;
  const review=moveWorkspace.plan;
  if(dialog.open&&(!workspaceMoveAllowed()||!atlas))dialog.close();
  if(dialog.open&&review&&!moveWorkspace.busy&&review.revision!==atlas?.revision){
    moveWorkspace.plan=null;$('workspaceMoveApply').hidden=true;
    workspaceMoveNote('The workspace assignments changed. Cancel and review again.');
  }
}
function workspaceMoveNote(text){const p=$('workspaceMoveNotice');p.hidden=!text;put(p,text);}
function openWorkspaceMove(){
  if(!workspaceMoveAllowed()||!online||moveWorkspace.busy||!atlas?.revision)return;
  const dialog=$('workspaceMoveDialog'), source=$('workspaceMoveSource');
  moveWorkspace.choices=workspaceMoveChoices();
  const counts=new Map();for(const row of moveWorkspace.choices){const key=row.name??row.path;counts.set(key,(counts.get(key)??0)+1);}
  source.replaceChildren(new Option('Choose a workspace',''),...moveWorkspace.choices.map(row=>{
    const name=row.name??row.path;
    return new Option(counts.get(name)>1&&row.path!==name?`${name} · ${row.path} (${row.profile})`:`${name} (${row.profile})`,row.workspaceId);
  }));
  moveWorkspace.plan=null;
  $('workspaceMoveForm').hidden=false;$('workspaceMoveReview').hidden=false;$('workspaceMoveApply').hidden=true;
  $('workspaceMoveBlockers').hidden=true;workspaceMoveNote('');
  put($('workspaceMoveTitle'),'Move a workspace');put($('workspaceMoveLine'),'Choose a workspace and the profile it should open in.');
  chooseWorkspace();dialog.showModal();
}
function chooseWorkspace(){
  const row=moveWorkspace.choices.find(item=>item.workspaceId===$('workspaceMoveSource').value);
  const targets=row?workspaceMoveTargets(row.profile):[], select=$('workspaceMoveTarget');
  select.replaceChildren(new Option('Choose a profile',''),...targets.map(profile=>new Option(profile,profile)));select.disabled=!targets.length;
  $('workspaceMoveReview').disabled=true;
  const path=$('workspaceMovePath');path.hidden=!row?.path;put(path,row?.path??'');
}
async function previewWorkspaceMove(){
  const dialog=$('workspaceMoveDialog'), row=moveWorkspace.choices.find(item=>item.workspaceId===$('workspaceMoveSource').value), to=$('workspaceMoveTarget').value;
  const current=atlas?.items?.find(item=>item.workspaceId===row?.workspaceId);
  if(!workspaceMoveAllowed()||!online||moveWorkspace.busy||!row||!atlas?.revision||current?.profile!==row.profile||!workspaceMoveTargets(row.profile).includes(to)){
    workspaceMoveNote('The workspace assignments changed. Cancel and review again.');return;
  }
  const revision=atlas.revision, epoch=++moveWorkspace.epoch;
  moveWorkspace.busy=true;paintWorkspaceMove();$('workspaceMoveReview').disabled=true;$('workspaceMoveSource').disabled=$('workspaceMoveTarget').disabled=true;
  workspaceMoveNote('Checking this move. Nothing has changed.');
  try{
    const sent=await call('workspaces/move/preview',{workspaceId:row.workspaceId,from:row.profile,to,expectedRevision:revision}), plan=sent.body;
    if(epoch!==moveWorkspace.epoch||!dialog.open)return;
    if(!sent.ok||plan?.from!==row.profile||plan?.to!==to||typeof plan.planId!=='string'||typeof plan.path!=='string'||!plan.path)throw Error(refusal(plan,'Could not review this move. Nothing was changed.'));
    if(revision!==atlas?.revision)throw Error('The workspace assignments changed. Cancel and review again.');
    moveWorkspace.plan={id:plan.planId,revision,workspaceId:row.workspaceId,name:row.name??row.path,to};
    put($('workspaceMoveTitle'),'Review workspace move');
    put($('workspaceMoveLine'),`${row.name??plan.path} · ${plan.from} → ${plan.to}`);
    put($('workspaceMovePath'),plan.path);$('workspaceMovePath').hidden=false;
    $('workspaceMoveForm').hidden=true;$('workspaceMoveReview').hidden=true;
    const blockers=Array.isArray(plan.blockers)?plan.blockers:[], stopped=Array.isArray(plan.profilesToStop)?plan.profilesToStop:[];
    const stopNames=stopped.filter(id=>typeof id==='string').join(' and '), canApply=plan.canApply===true&&!blockers.length;
    cutoverList($('workspaceMoveBlockers'),blockers.map(item=>item.reason??'The Hub could not verify this move.'));
    $('workspaceMoveBlockers').hidden=!blockers.length;
    workspaceMoveNote(canApply?(stopNames?`The Hub will stop ${stopNames} for this move. Only previously running profiles restart.`:'No instance needs to stop for this move.'):'This workspace cannot be moved as shown. Nothing has changed.');
    $('workspaceMoveApply').hidden=!canApply;
    if(!canApply)moveWorkspace.plan=null;
    $('workspaceMoveBack').focus();
  }catch(e){if(epoch===moveWorkspace.epoch&&dialog.open)workspaceMoveNote(e.message);}
  finally{
    moveWorkspace.busy=false;paintWorkspaceMove();$('workspaceMoveSource').disabled=false;
    $('workspaceMoveTarget').disabled=!row;$('workspaceMoveReview').disabled=!row||!to;
  }
}
async function applyWorkspaceMove(){
  const plan=moveWorkspace.plan;
  if(!plan||moveWorkspace.busy||!online||!workspaceMoveAllowed()||plan.revision!==atlas?.revision)return;
  moveWorkspace.plan=null;moveWorkspace.busy=true;$('workspaceMoveDialog').close();paintWorkspaceMove();
  note('atlasFlash','Moving the workspace…');
  try{
    const done=await submit('workspaces/move',{planId:plan.id,confirm:true},message=>note('atlasFlash',message));
    if(!done)return;
    const fresh=await get('workspaces'), current=fresh.ok?await fresh.json():null;
    if(Array.isArray(current?.items)&&current.items.some(item=>item.workspaceId===plan.workspaceId&&item.profile===plan.to)){
      atlas=current;paintAtlas();note('atlasFlash',`${plan.name} now opens in ${plan.to}.`);
    }else note('atlasFlash','The Hub finished the move, but the new assignment could not be read back. Refresh the page before trying again.');
  }catch{note('atlasFlash','Could not verify the result. Check the current profile before trying again.');}
  finally{moveWorkspace.busy=false;paintWorkspaceMove();}
}
function wireWorkspaceMove(){
  const dialog=$('workspaceMoveDialog');
  $('workspaceMoveGo').onclick=openWorkspaceMove;
  $('workspaceMoveSource').onchange=chooseWorkspace;
  $('workspaceMoveTarget').onchange=()=>{$('workspaceMoveReview').disabled=!$('workspaceMoveTarget').value;};
  $('workspaceMoveForm').onsubmit=e=>{e.preventDefault();void previewWorkspaceMove();};
  $('workspaceMoveBack').onclick=()=>dialog.close();
  $('workspaceMoveApply').onclick=()=>void applyWorkspaceMove();
  dialog.addEventListener('close',()=>{moveWorkspace.epoch++;moveWorkspace.plan=null;});
}

function placeRow(item){
  const row=$('placeTemplate').content.firstElementChild.cloneNode(true), path=row.querySelector('[data-ref=path]');
  row.querySelector('[data-ref=name]').textContent=String(item.name??item.path??'');
  path.textContent=String(item.path??'');path.title=String(item.path??'');
  row.querySelector('[data-ref=profile]').textContent=String(item.profile??'');
  if(may('openIntent')){const button=document.createElement('button');button.type='button';button.className='button button-small';button.textContent='Open';button.addEventListener('click',()=>void openInstance(item.profile,{v:1,kind:'workspace',workspaceId:item.workspaceId}));row.append(button);}
  return row;
}
function paintAtlas(){
  const view=app.dataset.view, shown=!!atlas&&may('workspaces')&&(view==='live'||view==='offline');
  $('workspaces').hidden=!shown;
  paintWorkspaceMove();
  if($('laterWorkspaceMove'))$('laterWorkspaceMove').hidden=workspaceMoveAllowed();
  if(!shown)return;
  const fallback=atlas.defaultProfile, own=atlas.items.filter(item=>item.source==='explicit'), rest=atlas.items.filter(item=>item.source!=='explicit');
  put($('atlasCount'),String(atlas.items.length));
  $('atlas').toggleAttribute('data-stale',!online);
  put($('atlasLine'),`Each workspace belongs to one profile, where its sessions and scheduled tasks run.${fallback?` A workspace with no profile of its own belongs to ${fallback}.`:''}`);
  const key=JSON.stringify([own,rest,fallback]);
  if(key===atlasKey)return;
  atlasKey=key;
  $('atlasRows').replaceChildren(...own.map(placeRow));
  $('atlasRows').hidden=!own.length;
  $('atlasRest').hidden=!rest.length;
  put($('atlasRestLabel'),`In ${fallback??'the default profile'} by default (${rest.length})`);
  $('atlasRestRows').replaceChildren(...rest.map(placeRow));
}

// ---------- Dreaming: status for everyone signed in, pause and resume for the local owner ----------

const when=ms=>new Date(ms).toLocaleString([], {weekday:'short',hour:'numeric',minute:'2-digit'});
const DREAM_HEALTH={
  'writer-held':'Another DeepSeek Harness has the Dreaming session open. Dreaming cannot run a review until that session is released.',
  'state-unavailable':'The Hub could not read Dreaming’s state.',
  'schedule-unavailable':'The Hub could not read the review schedule.',
  'commissioning-required':'Waiting for setup to finish.',
  'commissioning-recovery-required':'A previous setup attempt was interrupted. Finish commissioning to recover it.',
};
// -> [tone, state word, title, sentence]
function dreamAnswer(){
  const status=dream.processStatus, schedule=dream.schedule?.state, due=dream.schedule?.nextDueAt;
  if(status==='FAILED'||status==='CONFLICT')return ['danger',status,'Dreaming needs attention',status==='CONFLICT'?'The Hub could not verify the Dreaming process, so it is on hold.':'The Dreaming process could not start. No memory review will run.'];
  if(status==='UNHEALTHY')return ['warning',status,'Dreaming is not responding','The Dreaming process is running but not answering.'];
  if(status==='STARTING')return ['progress',status,'Dreaming is starting','It will report its schedule in a moment.'];
  if(status!=='READY')return ['stopped','STOPPED','Dreaming is not running','No memory review will run until its process is started.'];
  if(dream.commissioning?.armed===false)return ['stopped','SETUP','Dreaming is not switched on yet','It was moved to its own process and is held until you finish setting it up.'];
  if(schedule==='active')return ['ready','ACTIVE','Dreaming is on',typeof due==='number'?`It reviews recent sessions and updates memory. Next review ${when(due)}.`:'It reviews recent sessions and updates memory on its schedule.'];
  if(schedule==='paused')return ['stopped','PAUSED','Dreaming is paused','No memory review will run until you resume it.'];
  return ['warning','UNKNOWN','Dreaming schedule unknown','The Hub could not read its schedule.'];
}
const lastRunClock=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
function paintLastRun(run){
  const line=$('dreamLastRun'), at=$('dreamLastAt'), outcome=$('dreamLastOutcome'), reason=$('dreamLastReason');
  line.hidden=run===undefined;
  const date=new Date(run?.startedAt), recorded=Number.isFinite(run?.startedAt)&&!Number.isNaN(date.valueOf())&&['ok','failed'].includes(run.outcome);
  line.firstElementChild.hidden=!recorded;
  at.hidden=!recorded;
  if(recorded){at.dateTime=date.toISOString();put(at,lastRunClock.format(date));}else{at.removeAttribute('datetime');put(at,'');}
  put(outcome,recorded?(run.outcome==='ok'?' · OK':' · Failed'):'No completed review recorded yet.');
  outcome.dataset.result=recorded?run.outcome:'';
  put(reason,recorded&&run.outcome==='failed'?` — ${run.reason||'No reason reported.'}`:'');
}

// Owner commands use only the versioned private Worker bridge.
const dreamOwner={view:null,busy:false,epoch:0,catalogEpoch:0,viewEpoch:0,listEpoch:0,detailEpoch:0,candidate:null,cursor:null,timer:null,uncertain:false};
const dreamOwnerAllowed=()=>v2&&viewer?.local===true&&dream?.can?.manage===true;
const dreamArmed=()=>dream?.commissioning?.armed===true;
const dreamOwnerError=(text='')=>{const el=$('dreamManageError');put(el,text);el.hidden=!text;};
const dreamOwnerResult=(text='')=>{const el=$('dreamManageResult');put(el,text);el.hidden=!text;};
const dreamOwnerMessage={
  'stale-revision':'Dreaming changed since you opened this. Review the latest settings before trying again.',
  'commissioning-required':'Finish commissioning before applying or reviewing candidates.',
  'worker-busy':'Dreaming is busy. Wait for the current action to finish.',
  'catalog-unavailable':'The model catalog is unavailable right now.',
  'candidate-already-decided':'This proposal has already been decided.',
  'candidate-not-found':'This proposal is no longer available.',
  'model-route-unavailable':'This model route is not available. Read the catalog again.',
  'invalid-manage-command':'The Worker rejected these settings. Check the values and try again.',
  LOCAL_ONLY:'Dreaming management is only available on this computer.',
  DREAMING_OUTCOME_UNKNOWN:'The Hub could not confirm the change. Read settings again before retrying.',
};
const dreamRouteText=route=>route?.provider&&route.model?[route.provider,route.model,route.reasoningEffort].filter(Boolean).join(' / '):'Not reported yet';
async function dreamOwnerCall(command,fields={}){
  if(!online||!dreamOwnerAllowed())throw Error('Dreaming management is not available from this browser.');
  const result=await call('dreaming/manage',{version:1,command,...fields});
  if(!result.ok||result.body?.ok!==true){
    const code=result.body?.code;
    throw Object.assign(Error(dreamOwnerMessage[code]??'The Worker could not complete this request.'),{code,status:result.status});
  }
  return result.body.result;
}
function paintDreamOwner(){
  const box=$('dreamManage'), shown=dreamOwnerAllowed();
  box.hidden=!shown;
  if(!shown){
    if(box.open||dreamOwner.view){box.open=false;resetDreamOwner();}
    return;
  }
  if(!box.open)return;
  const view=dreamOwner.view, armed=dreamArmed(), blocked=!online||dreamOwner.busy||dreamOwner.uncertain, pending=view?.pending??[];
  $('dreamManageForm').hidden=!view;
  $('dreamManageReload').hidden=!!view&&!dreamOwner.uncertain;$('dreamManageReload').disabled=!online||dreamOwner.busy;
  const note=pending.length?(pending.includes('commissioning')?'Saved, not applied yet. Finish commissioning before settings can take effect.':'Saved, not applied yet.'):
    !view?'Loading Dreaming settings…':'Changes only apply after you confirm.';
  put($('dreamManageNote'),note);
  if(view){
    put($('dreamSavedRoute'),view.settings.modelRoute?dreamRouteText(view.settings.modelRoute):'Uses the Resident session’s selection');
    put($('dreamSelectedRoute'),dreamRouteText(view.effective?.modelRoute));
    put($('dreamLastRoute'),dreamRouteText(view.effective?.lastRequestRoute));
    put($('dreamCurrentCadence'),Number.isFinite(view.effective?.wakeIntervalHours)?`Current schedule: every ${view.effective.wakeIntervalHours} hours.`:'Current schedule not reported yet.');
  }
  $('dreamCandidatePanel').hidden=!armed;
  $('dreamRotatePanel').hidden=!armed||!view;
  $('dreamRotate').disabled=blocked;
  $('dreamRetryApply').hidden=!armed||!pending.some(item=>item==='model'||item==='cadence');
  $('dreamRetryApply').disabled=blocked;
  $('dreamManageSave').disabled=blocked||!view||!Object.keys(dreamOwnerPatch()).length;
  $('dreamCadence').disabled=blocked;
  $('dreamCandidateReviewed').disabled=$('dreamCandidateReject').disabled=blocked||!$('dreamCandidateReason').value.trim();
  $('dreamCandidateMore').disabled=blocked;
}
function resetDreamOwner(){
  clearTimeout(dreamOwner.timer);dreamOwner.epoch++;dreamOwner.catalogEpoch++;dreamOwner.listEpoch++;dreamOwner.detailEpoch++;
  Object.assign(dreamOwner,{view:null,uncertain:false,candidate:null,cursor:null,effortReady:false});
  for(const id of ['dreamRouteEdit','dreamCandidatePanel','dreamRotatePanel'])$(id).open=false;
  $('dreamCandidateRows').replaceChildren();$('dreamCandidateView').hidden=true;put($('dreamCandidateText'),'');
  $('dreamCandidateReason').value='';$('dreamEffortWrap').hidden=true;
  dreamOwnerError();dreamOwnerResult();
}
const dreamSelect=(id,items,placeholder)=>{const el=$(id);el.replaceChildren(new Option(placeholder,''),...(items??[]).filter(x=>typeof x.id==='string').map(item=>new Option(item.name||item.id,item.id)));el.disabled=!items?.length;};
function dreamOwnerPatch(){
  const view=dreamOwner.view;if(!view)return {};
  const input=$('dreamCadence'), interval=Number(input.value), provider=$('dreamProvider').value, model=$('dreamModel').value, effort=$('dreamEffort').value, patch={};
  if(input.value&&input.validity.valid&&Number.isFinite(interval)&&interval!==view.settings.wakeIntervalHours)patch.wakeIntervalHours=interval;
  if(provider&&model&&dreamOwner.effortReady){
    const prior=view.settings.modelRoute;
    if(provider!==prior?.provider||model!==prior?.model||effort!==(prior?.reasoningEffort??''))patch.modelRoute={provider,model,...(effort?{reasoningEffort:effort}:{})};
  }
  return patch;
}
function useDreamOwnerView(view,reset=true){
  if(typeof view?.revision!=='string'||!view.settings)throw Error('The Worker did not return settings.');
  dreamOwner.view=view;
  if(reset){
    $('dreamCadence').value=String(view.settings.wakeIntervalHours??'');
    $('dreamRouteEdit').open=false;dreamOwner.catalogEpoch++;dreamOwner.effortReady=false;
    dreamSelect('dreamProvider',[],'Choose a provider');dreamSelect('dreamModel',[],'Choose a model');dreamSelect('dreamEffort',[],'Use model default');$('dreamEffortWrap').hidden=true;
  }
  paintDreamOwner();
}
async function readDreamOwner(reset=true){
  const epoch=dreamOwner.epoch, seq=++dreamOwner.viewEpoch;
  try{
    const data=await dreamOwnerCall('view');
    if(epoch!==dreamOwner.epoch||seq!==dreamOwner.viewEpoch)return;
    dreamOwner.uncertain=false;useDreamOwnerView(data,reset);
  }catch(e){if(epoch===dreamOwner.epoch&&seq===dreamOwner.viewEpoch){dreamOwnerError(e.message);paintDreamOwner();}}
}
function waitForDreamReadback(){
  clearTimeout(dreamOwner.timer);const epoch=dreamOwner.epoch;let remaining=5;
  const next=()=>{
    if(!dreamArmed()||!$('dreamManage').open||!dreamOwner.view?.pending?.length||remaining--<=0||epoch!==dreamOwner.epoch)return;
    dreamOwner.timer=setTimeout(async()=>{if(!dreamOwner.busy)await readDreamOwner(false);next();},2500);
  };next();
}
async function loadDreamCatalog(level){
  const epoch=dreamOwner.epoch, seq=++dreamOwner.catalogEpoch, fields={}, provider=$('dreamProvider').value, model=$('dreamModel').value;
  dreamOwner.effortReady=false;
  if(level!=='provider')fields.provider=provider;
  if(level==='effort')fields.model=model;
  if(level!=='effort')dreamSelect('dreamModel',[],'Choose a model');
  dreamSelect('dreamEffort',[],'Use model default');$('dreamEffortWrap').hidden=true;
  if(level!=='provider'&&!provider||level==='effort'&&!model){paintDreamOwner();return;}
  dreamOwnerError('');paintDreamOwner();
  try{
    const data=await dreamOwnerCall('models',fields);
    if(epoch!==dreamOwner.epoch||seq!==dreamOwner.catalogEpoch||!$('dreamRouteEdit').open)return;
    if(level==='provider')dreamSelect('dreamProvider',data.providers,'Choose a provider');
    else if(level==='model')dreamSelect('dreamModel',data.models,'Choose a model');
    else{
      dreamSelect('dreamEffort',data.reasoningEfforts,data.defaultEffort?`Use model default (${data.defaultEffort})`:'Use model default');
      $('dreamEffortWrap').hidden=!data.reasoningEfforts?.length;dreamOwner.effortReady=true;
    }
  }catch(e){if(epoch===dreamOwner.epoch&&seq===dreamOwner.catalogEpoch)dreamOwnerError(e.message);}
  finally{paintDreamOwner();}
}
async function writeDreamOwner(command,fields,question){
  if(!dreamOwnerAllowed()||!online||dreamOwner.busy||dreamOwner.uncertain||!confirm(question))return;
  dreamOwner.busy=true;dreamOwner.viewEpoch++;dreamOwnerError();dreamOwnerResult();paintDreamOwner();
  const epoch=dreamOwner.epoch;
  try{
    const data=await dreamOwnerCall(command,{...fields,confirm:true});
    if(epoch!==dreamOwner.epoch)return;
    if(command==='candidate-decision'){showDreamProposal(data);void listDreamProposals();}
    else{
      if(command==='rotate'&&(!data?.from||!data.to||data.from===data.to))throw Error('The Worker did not confirm a new Resident session.');
      useDreamOwnerView(command==='rotate'?data.view:data);waitForDreamReadback();
      if(command==='rotate')dreamOwnerResult('Resident session rotated. The previous session was kept.');
    }
  }catch(e){
    if(epoch!==dreamOwner.epoch)return;
    dreamOwnerError(e.message);
    if(e.code==='stale-revision'||e.code==='candidate-already-decided'){
      if(command==='candidate-decision'){$('dreamCandidateDecide').hidden=true;void readDreamProposal(fields.id);}
      else{dreamOwner.uncertain=true;void readDreamOwner();}
    }
    else if(e.code==='DREAMING_OUTCOME_UNKNOWN'||!e.status){dreamOwner.uncertain=true;dreamOwnerError('The Hub could not confirm the change. Read settings again before retrying.');}
  }finally{dreamOwner.busy=false;paintDreamOwner();}
}
async function listDreamProposals(cursor){
  if(!dreamArmed()||!$('dreamCandidatePanel').open)return;
  const epoch=dreamOwner.epoch, seq=++dreamOwner.listEpoch, list=$('dreamCandidateRows'), note=$('dreamCandidatesNote');
  note.hidden=false;put(note,'Loading proposals…');$('dreamCandidateMore').hidden=true;
  try{
    const data=await dreamOwnerCall('candidates',cursor===undefined?{}:{cursor});
    if(epoch!==dreamOwner.epoch||seq!==dreamOwner.listEpoch)return;
    if(cursor===undefined)list.replaceChildren();
    for(const item of data.items??[]){
      const row=document.createElement('li'), button=document.createElement('button'), text=document.createElement('span');row.className='row';
      text.className='row-id';text.textContent=`${item.file} · ${item.status}`;button.className='button button-small';button.type='button';button.textContent='Read';
      button.setAttribute('aria-label',`Read ${item.file}`);button.onclick=()=>void readDreamProposal(item.id);row.append(text,button);list.append(row);
    }
    dreamOwner.cursor=data.nextCursor;$('dreamCandidateMore').hidden=!Number.isSafeInteger(data.nextCursor);
    note.hidden=!!list.children.length;put(note,list.children.length?'':'No proposals to review.');
  }catch(e){if(epoch===dreamOwner.epoch&&seq===dreamOwner.listEpoch)put(note,e.message);}
}
function showDreamProposal(detail){
  if(detail?.trusted!==false||typeof detail.item?.revision!=='string'||typeof detail.content!=='string')throw Error('The Worker did not return a valid proposal.');
  dreamOwner.candidate=detail.item;put($('dreamCandidateTitle'),detail.item.file);
  put($('dreamCandidateMeta'),`Untrusted text · ${detail.item.status}${detail.truncated?` · Preview only (${detail.includedBytes} bytes)`:''}`);
  put($('dreamCandidateText'),detail.content);$('dreamCandidateView').hidden=false;
  $('dreamCandidateReason').value='';$('dreamCandidateDecide').hidden=detail.item.status!=='proposed';
  $('dreamCandidateTitle').focus();paintDreamOwner();
}
async function readDreamProposal(id){
  if(dreamOwner.busy)return;
  const epoch=dreamOwner.epoch, seq=++dreamOwner.detailEpoch;
  $('dreamCandidateDecide').hidden=true;
  try{const detail=await dreamOwnerCall('candidate',{id});if(epoch===dreamOwner.epoch&&seq===dreamOwner.detailEpoch)showDreamProposal(detail);}
  catch(e){if(epoch===dreamOwner.epoch&&seq===dreamOwner.detailEpoch)dreamOwnerError(e.message);}
}
function wireDreamOwner(){
  const box=$('dreamManage');
  box.addEventListener('toggle',()=>{
    if(box.open&&dreamOwnerAllowed()){paintDreamOwner();void readDreamOwner();}
    else resetDreamOwner();
  });
  $('dreamManageReload').onclick=()=>void readDreamOwner();
  $('dreamRouteEdit').addEventListener('toggle',()=>{if($('dreamRouteEdit').open&&!$('dreamProvider').value)void loadDreamCatalog('provider');});
  $('dreamProvider').onchange=()=>void loadDreamCatalog('model');$('dreamModel').onchange=()=>void loadDreamCatalog('effort');
  $('dreamEffort').onchange=$('dreamCadence').oninput=$('dreamCandidateReason').oninput=paintDreamOwner;
  $('dreamManageForm').onsubmit=e=>{
    e.preventDefault();const settings=dreamOwnerPatch();if(!Object.keys(settings).length||!dreamOwner.view)return;
    const parts=[settings.modelRoute?`Model: ${dreamRouteText(settings.modelRoute)}`:'',settings.wakeIntervalHours?`Review every ${settings.wakeIntervalHours} hours`:'' ].filter(Boolean);
    const hold=dreamArmed()?'':' These settings will not apply until commissioning.';
    void writeDreamOwner('configure',{settings,expectedRevision:dreamOwner.view.revision},`Save these Dreaming settings? ${parts.join('. ')}.${hold}`);
  };
  $('dreamRetryApply').onclick=()=>{if(dreamOwner.view&&dreamArmed())void writeDreamOwner('retry-apply',{expectedRevision:dreamOwner.view.revision},'Retry applying the saved Dreaming settings?');};
  $('dreamRotate').onclick=()=>{if(dreamOwner.view&&dreamArmed())void writeDreamOwner('rotate',{expectedRevision:dreamOwner.view.revision},'Start a fresh Resident session? The current session will be kept.');};
  $('dreamCandidatePanel').addEventListener('toggle',()=>{if($('dreamCandidatePanel').open)void listDreamProposals();});
  $('dreamCandidateMore').onclick=()=>{if(Number.isSafeInteger(dreamOwner.cursor))void listDreamProposals(dreamOwner.cursor);};
  function decide(status){
    const item=dreamOwner.candidate, reason=$('dreamCandidateReason').value.trim();
    if(item?.status!=='proposed'||!reason||!dreamArmed())return;
    void writeDreamOwner('candidate-decision',{id:item.id,status,reason,expectedRevision:item.revision},`${status==='reviewed'?'Mark as reviewed':'Reject'} ${item.file}? This will not write it to memory.`);
  }
  $('dreamCandidateReviewed').onclick=()=>decide('reviewed');$('dreamCandidateReject').onclick=()=>decide('rejected');
}

function paintDream(){
  const view=app.dataset.view, shown=!!dream&&v2&&(view==='live'||view==='offline');
  $('dreaming').hidden=!shown;
  paintDreamOwner();
  if(!shown)return;
  const [tone,word,title,line]=dreamAnswer(), card=$('dream'), health=dream.health;
  card.dataset.tone=tone;card.toggleAttribute('data-stale',!online);
  put($('dreamTitle'),title);put($('dreamLine'),dreamBusy?'Applying your request…':line);put($('dreamState'),word);
  paintLastRun(dream.lastRun);
  const trouble=health?DREAM_HEALTH[health.code]??'The Hub could not verify Dreaming’s health.':'';
  $('dreamHealth').hidden=!trouble;put($('dreamHealthText'),trouble);
  const owner=may('dreamingControl'), pause=owner&&dream.can?.pause===true, resume=owner&&dream.can?.resume===true;
  $('dreamDetails').hidden=!(owner&&health?.code);put($('dreamHealthCode'),owner?health?.code??'':'');
  // Until the owner has switched it on once, resuming is the last step of setting it up, and is named that way.
  put($('dreamResume'),dream.commissioning?.armed===false?'Finish commissioning':'Resume');
  $('dreamPause').hidden=!pause;$('dreamResume').hidden=!resume;$('dreamActions').hidden=!pause&&!resume;
  $('dreamPause').disabled=$('dreamResume').disabled=!online||dreamBusy;
}
async function changeDream(action){
  if(!online||dreamBusy||!dream)return;
  const first=dream.commissioning?.armed===false;
  if(action==='resume'&&!confirm(first?'Finish setting up Dreaming? It goes back to the schedule it had before the move. If that schedule was paused, it stays paused.':'Resume Dreaming? At its next scheduled time it reviews recent sessions and may rewrite memory.'))return;
  dreamBusy=true;$('dreamFlash').hidden=true;paint();
  await submit('dreaming/schedule',{action,expectedRevision:dream.revision,...(action==='resume'&&first?{confirm:true}:{})},message=>note('dreamFlash',message));
  dreamBusy=false;paint();
}
async function revokeDevice(id,name,local,current){
  const consequence=local?(current?'This browser will be signed out. Continue on this computer to sign in again.':'That browser will be signed out and can sign in again from this computer.'):'That device will be signed out and must pair again.';
  if(!confirm(`Revoke ${name}? ${consequence}`))return;
  try{
    const response=await fetch(`./api/v1/devices/${encodeURIComponent(id)}/revoke`,{method:'POST',signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error('Not revoked');
  }catch{note('deviceFlash',`Unable to revoke ${name}. Try again.`);}
  void refresh();
}

function paint(){
  const view=app.dataset.view, listed=rows.length>0&&(view==='live'||view==='offline');
  for(const [profile,unit] of units)if(!rows.some(row=>row.profile===profile)){unit.root.remove();units.delete(profile);plans.delete(profile);}
  for(const row of rows)paintUnit(row);
  rows.forEach((row,index)=>{const root=units.get(row.profile).root;if(unitsEl.children[index]!==root)unitsEl.insertBefore(root,unitsEl.children[index]??null);});
  $('unmanaged').hidden=!(unmanaged&&listed);
  put($('unmanagedDetail'),unmanagedMessage??'A DSH process outside Hub may hold sessions or storage that these profiles need. Check it on the local Hub before starting another instance.');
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
  paintProfiles();
  paintProfileSetup();
  paintAtlas();
  paintDream();
  paintCutover();
  // What the Hub cannot do yet is listed for the person who would look for it: the local owner.
  $('later').hidden=!(v2&&viewer?.local===true&&(view==='live'||view==='offline'));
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
      online=false;rows=[];pipKey='';roster=null;remoteInfo=null;registry=null;atlas=null;dream=null;slowAt=0;plans.clear();viewer=null;recoveryRows=[];paintOfflineRecovery();clearCutover();show('signin');return;
    }
    if(!response.ok)throw Error('Hub unavailable');
    const body=await response.json(), stamp=Date.parse(response.headers.get('date')??''), drift=stamp-Date.now();
    // Retry countdowns follow the Hub clock when this device's clock disagrees with it.
    skew=Number.isNaN(stamp)||Math.abs(drift)<2000?0:drift;
    const previous=new Map(rows.map(row=>[row.profile,row.status]));
    rows=Array.isArray(body.instances)?body.instances.filter(row=>row&&typeof row.profile==='string'):[];
    recoveryRows=Array.isArray(body.offlineRecovery)?body.offlineRecovery:[];
    if(viewer?.local===true&&body.viewer?.local!==true){viewer=null;clearCutover();}
    viewer=body.viewer??null;paintOfflineRecovery();
    v2=body.schemaVersion===2;
    // The profile API grants bundle edits only once a stop is verified. Refresh open inventories at that transition.
    if(v2&&rows.some(row=>shelves.get(row.profile)?.root.open&&(row.status==='STOPPED')!==(previous.get(row.profile)==='STOPPED')))slowAt=0;
    // The profile you work in comes first and the recovery instance last, whatever order the Hub lists them in.
    if(v2){const rank=row=>row.role==='escape'?2:row.profile===body.defaultWorkProfile?0:1;rows.sort((a,b)=>rank(a)-rank(b));}
    defaultProfile=v2&&typeof body.defaultWorkProfile==='string'?body.defaultWorkProfile:null;
    unmanaged=v2&&body.unmanaged?.detected===true;
    unmanagedMessage=typeof body.unmanaged?.message==='string'?body.unmanaged.message:null;
    online=true;lastContact=new Date();
    await loadManaged();
    show('live');
    await Promise.all(rows.filter(row=>units.get(row.profile)?.ref.more.open).map(row=>loadLogs(row.profile)));
  }catch{
    online=false;
    show(app.dataset.view==='signin'?'signin':'offline');
  }finally{inflight=false;void readCutover();void readProfileSetup();}
}

async function act(profile,name){
  if(!online||pending.has(profile))return;
  if(name!=='start'&&!confirm(`${name==='stop'?'Stop':'Restart'} the DSH ${profile} profile? Active work may be interrupted.`))return;
  pending.add(profile);paint();
  try{
    const response=await fetch(`./api/v1/instances/${encodeURIComponent(profile)}/actions`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:name}),signal:AbortSignal.timeout(5000)});
    const body=await response.json().catch(()=>null);
    if(!response.ok)flash(profile,refusal(body,'The Hub did not accept the requested action.'));
    // An accepted action can still fail later; the card says so when it does.
    else if(v2&&response.status===202&&typeof body?.operationId==='string')void settle(body.operationId).then(done=>{
      if(done.state==='failed')flash(profile,refusal(done.error,`The Hub could not ${name} ${profile}.`));
      void refresh();
    });
  }catch{flash(profile,'Unable to reach the Hub for the requested action.');}
  finally{pending.delete(profile);paint();void refresh();}
}

async function openInstance(profile,intent){
  if(!online)return;
  const tab=window.open('about:blank','_blank');
  if(!tab){flash(profile,'Allow pop-ups to open DSH in a new tab.');return;}
  tab.opener=null;
  try{
    const response=await fetch(intent?'./api/v1/open-intent':`./api/v1/instances/${encodeURIComponent(profile)}/open`,{method:'POST',signal:AbortSignal.timeout(6000),...(intent?{headers:{'Content-Type':'application/json'},body:JSON.stringify(intent)}:{})});
    const body=await response.json().catch(()=>null);
    if(!response.ok){tab.close();flash(profile,refusal(body,'Unable to open DSH. Check the status and try again.'));return;}
    if(!/^\/api\/v1\/launch\/[\w-]+$/.test(body?.url))throw Error('Invalid launch ticket');
    tab.location.replace(new URL(body.url,location.origin).href);
  }catch{tab.close();flash(profile,'Unable to open DSH. Check the status and try again.');}
}

async function openDirectInstance(profile){
  const row=rows.find(item=>item.profile===profile);
  if(!online||!row||!hasDirectOpen(row)||row.can.openDirect!==true||pending.has(profile)||row.operation||directOpening.has(profile))return;
  const tab=window.open('about:blank','_blank');
  if(!tab){flash(profile,'Allow pop-ups to open DSH in a new tab.');return;}
  directOpening.add(profile);paint();
  try{
    tab.opener=null;
    const policy=tab.document.createElement('meta');policy.name='referrer';policy.content='no-referrer';tab.document.head.append(policy);
    const response=await fetch(`./api/v1/instances/${encodeURIComponent(profile)}/open-direct`,{method:'POST',cache:'no-store',signal:AbortSignal.timeout(5000)});
    const body=await response.json().catch(()=>null);
    if(!response.ok){
      tab.close();
      flash(profile,body?.code==='DIRECT_OPEN_RESTART_REQUIRED'?DIRECT_HINTS.RESTART_REQUIRED:body?.code==='NOT_READY'?DIRECT_HINTS.NOT_READY:
        body?.code==='LOCAL_ONLY'?'Direct Open is only available on the computer that runs the Hub.':'Could not open this instance directly.');
      return;
    }
    if(viewer?.local!==true||typeof body?.url!=='string'||!/^http:\/\/127\.0\.0\.1:\d+\/\?token=/.test(body.url))throw Error('Invalid local launch');
    const url=new URL(body.url);
    if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||url.pathname!=='/'||url.username||url.password||url.hash||
       url.searchParams.size!==1||!url.searchParams.get('token'))throw Error('Invalid local launch');
    tab.location.replace(url.href);
  }catch{tab.close();flash(profile,'Could not open this instance directly.');}
  finally{directOpening.delete(profile);paint();void refresh();}
}

unitsEl.addEventListener('click',event=>{
  const button=event.target.closest('button'), profile=button?.closest('.unit')?.dataset.profile;
  if(!button||button.disabled||!profile)return;
  const {action,pref,plan}=button.dataset;
  if(action==='open-direct')void openDirectInstance(profile);
  else if(action)void (action==='open'?openInstance(profile):act(profile,action));
  else if(pref)void (pref==='auto'?setAutoStart(profile):previewPublish(profile));
  else if(plan==='confirm')void confirmPublish(profile);
  else if(plan==='cancel')cancelPublish(profile);
});
$('profileRows').addEventListener('click',event=>{
  const button=event.target.closest('button'), profile=button?.closest('[data-profile]')?.dataset.profile, shelf=shelves.get(profile);
  if(!button||button.disabled||!shelf)return;
  if(button.dataset.remove)void removeBundle(profile,button.dataset.remove);
  else if(button===shelf.ref.syncGo)void previewSync(profile);
  else if(button===shelf.ref.planGo)void applySync(profile);
  else if(button===shelf.ref.planNo){shelf.plan=null;paint();shelf.ref.syncGo.focus();}
});
$('profileForm').addEventListener('submit',event=>{event.preventDefault();if(bootFeature())createFromSource();else void createProfile();});
$('portForm').addEventListener('submit',event=>{event.preventDefault();void previewPort(false);});
$('portSwap').onclick=()=>void previewPort(true);
$('portGo').onclick=()=>void confirmPort();
$('portNo').onclick=$('portAskNo').onclick=cancelPort;
$('dreamPause').onclick=()=>void changeDream('pause');
$('dreamResume').onclick=()=>void changeDream('resume');
$('cutoverPreview').onclick=()=>void sendCutover('preview');
$('cutoverKeep').onclick=async()=>{
  const data=cutover.data;
  if(!online||cutover.sending||data?.can?.keep!==true||!data.plan?.id||!confirm('Keep this setup? You will no longer be able to undo the profile switch. Nothing will restart.'))return;
  cutover.sending=true;paintCutover();
  try{
    const answer=await call('cutover/keep',{planId:data.plan.id,confirm:true});
    if(!answer.ok)cutover.note=refusal(answer.body,'The Hub did not keep this setup.');
    await readCutover(true);
  }catch{cutover.note=UNCONFIRMED;}
  finally{cutover.sending=false;paintCutover();void refresh();}
};
$('cutoverRecheck').onclick=()=>void readCutover(true);
$('cutoverRepairGo').onclick=()=>void startRepairAssistant();
setInterval(()=>{if(repairUi.tab&&!repairUi.tab.closed)void readCutover(true);},2500);
for(const choice of ['prepare','review','cancel'])
  $(`cutover${choice[0].toUpperCase()}${choice.slice(1)}`).onclick=()=>reviewCutover(choice);
$('cutoverBack').onclick=()=>cutoverDialog.close();
cutoverDialog.addEventListener('close',()=>{if(!cutoverDialog.open)cutover.dialog=null;});
$('cutoverConfirmGo').onclick=()=>{
  const reviewed=cutover.dialog;
  cutoverDialog.close();
  if(reviewed)void sendCutover(reviewed.choice,reviewed);
};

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

$('reachCheck').onclick=()=>void (async()=>{
  if(!online||reachBusy||!can('remote'))return;
  reachBusy=true;paintRemote();
  try{const r=await get('remote?diagnostics=1');if(!r.ok)throw Error('Serve status unavailable');remoteInfo=await r.json();}
  catch{$('reachFlash').hidden=false;put($('reachFlash'),'Could not check Serve status.');}
  finally{reachBusy=false;paintRemote();}
})();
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
  if(button&&!button.disabled)void revokeDevice(button.dataset.revoke,button.dataset.name,button.dataset.local==='true',button.dataset.current==='true');
});

// Candidate for the proposed post-0.4 profile-setup API. Older Hubs retain their existing form.
const bootstrap={data:null, selected:null, read:false, absent:false, next:0, busy:false, receipt:null, uncertain:false, preview:null, error:'', optionsKey:'', catalogKey:''};
const BOOT_CHOICES={
  'keep-web':['Keep my current Web','Mark it as the template and add a separate clean escape hatch.'],
  'copy-reset-web':['Copy my Web, then reset it','Copy the current setup into a template. Back up Web before making it the clean escape hatch.'],
  'clean-bbff':['Start with clean DSH + BBFF','Make a new template and a separate clean escape hatch. Leave my current Web alone.'],
};
const bootLocal=()=>viewer?.local===true&&app.dataset.view!=='signin';
const bootFeature=()=>bootLocal()&&!!bootstrap.data;
const bootLocked=()=>!online||bootstrap.busy||!!bootstrap.receipt||bootstrap.uncertain||bootstrap.data?.lastOperation?.state==='pending';
function bootText(node,text){node.hidden=!text;put(node,text);}
function bootChoice(){return bootstrap.data?.choices?.find(choice=>choice.id===bootstrap.selected)??null;}
function cleanBBFF(version){return `Clean DSH + BBFF${typeof version==='string'&&version?` ${version}`:''}`;}
function setupSummary(choice,web){
  const name=web||'Your existing Web';
  if(!choice)return web?'No setup option is available right now. Your Web profile is unchanged.':
    (bootstrap.data?.choices?.some(option=>option.id==='clean-bbff'&&!option.canPreview)?
      `No Web profile is configured. ${bootstrap.data.choices.find(option=>option.id==='clean-bbff').unavailableReason??'Clean DSH + BBFF is not available yet.'}`:
      'No Web profile is configured. The Hub does not have a setup option for this installation yet.');
  if(choice.id==='keep-web')return `Your ${name} profile stays as it is and becomes your template. The Hub adds a separate clean escape hatch.`;
  if(choice.id==='copy-reset-web')return `The Hub copies ${name} to ${choice.template}, verifies a backup, then resets ${name} to clean DSH. You can undo from this card.`;
  return `${web?`Your ${name} profile stays as it is. `:''}The Hub adds ${cleanBBFF(choice.bbffVersion??bootstrap.data?.cleanSources?.bbffVersion)} as the template and a separate clean escape hatch.`;
}
function paintProfileSetup(){
  const data=bootstrap.data, shown=bootFeature()&&(data.state!=='ready'||data.undo||data.lastOperation?.kind==='configure');
  $('bootstrapSetup').hidden=!shown;
  if(!shown){if($('bootstrapDialog').open)$('bootstrapDialog').close();return;}
  const first=data.state==='first-run', ready=data.state==='ready', busy=bootLocked();
  put($('bootstrapTitle'),first?'Set up profiles':ready?'Profiles are ready':'Profile setup needs attention');
  put($('bootstrapSummary'),first?setupSummary(bootChoice(),data.existingWeb):ready?
    `${data.templateProfile?`${data.templateProfile} is your template. `:''}${data.undo?.backupVerified?'Undo setup is available until first use.':'Create a profile, then assign it a workspace.'}`:
    'The Hub could not verify the finished setup. Keep your backup and review the error before continuing.');
  const action=$('bootstrapReview');action.hidden=!(first&&data.can?.preview||ready&&data.undo?.canPreview);
  action.disabled=busy||(first&&!bootChoice()?.canPreview);put(action,ready?'Undo setup':'Review setup');
  action.classList.toggle('button-primary',first);
  $('bootstrapOptions').hidden=!first||((data.choices?.length??0)<2);
  const key=JSON.stringify([data.choices,bootstrap.selected,busy]);
  if(bootstrap.optionsKey!==key){
    bootstrap.optionsKey=key;
    const rows=$('bootstrapChoiceRows');
    const focused=rows.contains(document.activeElement);
    rows.replaceChildren(...(data.choices??[]).filter(option=>BOOT_CHOICES[option.id]).map(option=>{
      const label=document.createElement('label'), radio=document.createElement('input'), text=document.createElement('span');
      label.className='bootstrap-choice';radio.type='radio';radio.name='bootstrap-choice';radio.value=option.id;
      radio.checked=option.id===bootstrap.selected;radio.disabled=busy||!option.canPreview;
      const heading=document.createElement('strong');heading.textContent=option.id==='clean-bbff'?`Start with ${cleanBBFF(option.bbffVersion??data.cleanSources?.bbffVersion)}`:BOOT_CHOICES[option.id][0];
      const body=document.createElement('span');body.textContent=BOOT_CHOICES[option.id][1];
      text.append(heading,body);
      if(!option.canPreview){const why=document.createElement('span');why.className='bootstrap-unavailable';why.textContent=option.id==='copy-reset-web'?'Not available yet':option.unavailableReason??'Not available yet';text.append(why);}
      label.append(radio,text);return label;
    }));
    if(focused)rows.querySelector(':checked')?.focus();
  }
  bootText($('bootstrapStatus'),bootstrap.uncertain?'The Hub did not confirm the request. Check its state before trying anything again.':
    bootstrap.busy||bootstrap.receipt||data.lastOperation?.state==='pending'?'Checking with the Hub…':ready&&!data.undo?.canPreview?data.undo?.unavailableReason??'':'');
  bootText($('bootstrapError'),bootstrap.error);
  if(bootstrap.preview&&bootstrap.preview.revision!==data.revision){bootstrap.preview=null;$('bootstrapDialog').close();}
}
function setupFailure(op){return op?.state==='failed'?refusal(op.error,'The Hub could not complete the change.'):'';}
async function readProfileSetup(force=false){
  if(!bootLocal()){
    bootstrap.data=null;bootstrap.preview=null;bootstrap.receipt=null;bootstrap.uncertain=false;bootstrap.error='';bootstrap.absent=false;
    paintProfileSetup();return;
  }
  if(bootstrap.read||bootstrap.absent||bootstrap.busy||(!force&&Date.now()<bootstrap.next))return;
  bootstrap.read=true;
  try{
    const r=await get('profile-setup');
    if(r.status===404){bootstrap.absent=true;return;}
    if(r.status===401||r.status===403){bootstrap.data=null;paint();return;}
    if(!r.ok)return;
    const data=await r.json();
    if(!bootLocal()||typeof data.revision!=='string')return;
    const usable=(data.choices??[]).filter(choice=>choice.canPreview===true);
    if(!usable.some(choice=>choice.id===bootstrap.selected))bootstrap.selected=usable.find(choice=>choice.id===data.recommendedChoice)?.id??usable[0]?.id??null;
    if(bootstrap.receipt&&bootstrap.receipt.id===data.lastOperation?.id&&data.lastOperation.state!=='pending'){
      const receipt=bootstrap.receipt;bootstrap.receipt=null;bootstrap.error=setupFailure(data.lastOperation);
      if(receipt.kind==='create'&&!bootstrap.error){
        $('profileName').value='';
        const drift=data.lastOperation.warning?.code==='SOURCE_COMPOSITION_DRIFT'?` ${data.lastOperation.warning.message}`:'';
        bootText($('profileFlash'),`${receipt.name} was created with no workspaces assigned. Copies stay stopped until storage isolation is available.${drift}`);
      }
      if(bootstrap.error&&receipt.kind==='create'){rememberSourceError(data.lastOperation.error,receipt.source);bootText($('profileFlash'),sourceIds(data.lastOperation.error).length?'':bootstrap.error);}
      slowAt=0;
    }
    bootstrap.data=data;paint();
  }catch{}finally{bootstrap.read=false;bootstrap.next=Date.now()+2500;}
}
async function requestSetupReview(){
  const data=bootstrap.data;
  if(!bootLocal()||!data||bootLocked())return;
  const undo=data.state==='ready'&&data.undo?.canPreview;
  if(!undo&&(data.state!=='first-run'||!data.can?.preview||!bootChoice()?.canPreview))return;
  bootstrap.busy=true;bootstrap.error='';paintProfileSetup();
  const ask=undo?{action:'undo',receiptId:data.undo.receiptId,expectedRevision:data.revision}:
    {action:'configure',choice:bootstrap.selected,expectedRevision:data.revision};
  try{
    const result=await call('profile-setup/preview',ask), plan=result.body;
    if(!bootLocal()||bootstrap.data?.revision!==data.revision)return;
    if(!result.ok||!plan?.planId||plan.action!==ask.action||!undo&&plan.choice!==ask.choice)throw Error(refusal(plan,'Could not load this preview. Nothing changed.'));
    bootstrap.preview={plan,revision:data.revision};
    put($('bootstrapReviewTitle'),undo?'Review Undo setup':'Review setup');
    put($('bootstrapReviewIntro'),plan.disposition==='reset-to-clean'?`Only after a verified backup, ${plan.existingWeb} will be reset to clean DSH. You can undo from this card.`:
      undo?'The Hub will restore only the setup changes shown below.':'Your current plugins and workspace data stay as they are.');
    cutoverList($('bootstrapChanges'),(plan.changes??[]).map(row=>`${row.label}: ${row.text}`));
    const blockers=plan.blockers??[];
    bootText($('bootstrapBlockers'),blockers.map(row=>`${row.label}: ${row.message}`).join(' · '));
    const button=$('bootstrapConfirm');put(button,undo?'Confirm undo':'Set up Hub');button.disabled=plan.canApply!==true||!!blockers.length;
    $('bootstrapDialog').showModal();
  }catch(e){bootstrap.error=e.message;}
  finally{bootstrap.busy=false;paintProfileSetup();}
}
async function changeSetup(path,body,kind,name){
  if(!bootLocal()||bootLocked())return;
  bootstrap.busy=true;bootstrap.error='';paint();
  try{
    const result=await call(path,body);
    if(!bootLocal())return;
    if(!result.ok){bootstrap.error=refusal(result.body,'The Hub refused the change. Review the current setup before trying again.');
      if(kind==='create'){rememberSourceError(result.body,body.source);bootText($('profileFlash'),sourceIds(result.body).length?'':bootstrap.error);}
      if(kind==='template')bootText($('templateStatus'),bootstrap.error);
    }else if(result.status===202&&typeof result.body?.operationId==='string')bootstrap.receipt={id:result.body.operationId,kind,name,source:body.source};
    else{bootstrap.uncertain=true;bootstrap.error='The Hub did not confirm the change.';}
  }catch{bootstrap.uncertain=true;bootstrap.error='The Hub did not confirm the change.';}
  finally{bootstrap.busy=false;paint();void readProfileSetup(true);}
}
const sourceIds=row=>Array.isArray(row?.rowIds)?row.rowIds.filter(id=>typeof id==='string'&&id):[];
const sourceKey=source=>source?.kind==='profile'?`profile:${source.profile}`:source?.kind;
function rememberSourceError(error,source){if(sourceIds(error).length)bootstrap.sourceError={key:sourceKey(source),error};}
function sourceState(data,value){
  if(value.startsWith('profile:')){const row=data.profiles?.find(item=>item.name===value.slice(8));return {allowed:row?.canUseAsSource===true,reason:row?.unavailableReason,ids:sourceIds(row)};}
  if(value==='clean-dsh')return {allowed:data.cleanSources?.dsh===true,ids:[]};
  if(value==='clean-dsh-bbff')return {allowed:data.cleanSources?.['dsh-bbff']===true,ids:[]};
  return {allowed:false,ids:[]};
}
function paintSourceCreate(){
  const data=bootstrap.data, source=$('profileSource'), template=$('templateChoice');
  $('profileSourceWrap').hidden=!bootFeature();$('templateSettings').hidden=!bootFeature();
  if(!bootFeature())return;
  $('profileNew').hidden=data.state!=='ready'||data.can?.create!==true&&!bootstrap.receipt;
  $('templateSettings').hidden=data.state!=='ready';
  const sources=(data.profiles??[]).filter(row=>row.canUseAsSource||row.unavailableReason||sourceIds(row).length), marks=(data.profiles??[]).filter(row=>row.canMarkTemplate);
  const key=JSON.stringify([sources,marks,data.cleanSources,data.templateProfile]);
  if(key!==bootstrap.catalogKey){
    const prior=source.value, mark=template.value, tr=data.templateProfile;
    const options=sources.map(row=>[`profile:${row.name}`,`${row.name}${row.name===tr?' · Template':''}${row.canUseAsSource?'':' · Needs fixes'}`]);
    if(data.cleanSources?.dsh)options.push(['clean-dsh','Clean DSH']);
    if(data.cleanSources?.['dsh-bbff'])options.push(['clean-dsh-bbff',cleanBBFF(data.cleanSources.bbffVersion)]);
    source.replaceChildren(...options.map(([value,label])=>new Option(label,value)));
    const previousTemplate=bootstrap.defaultSource;bootstrap.defaultSource=tr;
    if(prior&&prior!==`profile:${previousTemplate}`&&options.some(([value])=>value===prior))source.value=prior;
    else if(sources.some(row=>row.name===tr&&row.canUseAsSource))source.value=`profile:${tr}`;
    template.replaceChildren(...marks.map(row=>new Option(row.name,row.name)));
    if(marks.some(row=>row.name===tr))template.value=tr;
    else if(marks.some(row=>row.name===mark))template.value=mark;
    bootstrap.catalogKey=key;
  }
  put($('profileNewLine'),'Copies stay stopped until storage isolation is available. Copy an existing profile or start clean. No workspaces move.');
  const chosen=sourceState(data,source.value), late=bootstrap.sourceError?.key===source.value?bootstrap.sourceError.error:null;
  const issues=[...new Set([...chosen.ids,...sourceIds(late)])];
  const showIssue=!!source.value&&(!chosen.allowed||issues.length);
  $('profileSourceIssue').hidden=!showIssue;
  put($('profileSourceReason'),late?.message??chosen.reason??'This source cannot be copied as it is.');
  cutoverList($('profileSourceRows'),issues);
  if(showIssue)source.setAttribute('aria-describedby','profileSourceIssue');else source.removeAttribute('aria-describedby');
  const disabled=bootLocked()||data.can?.create!==true;
  $('profileName').disabled=source.disabled=disabled;$('profileCreate').disabled=disabled||!source.value||showIssue;
  template.disabled=bootLocked()||data.can?.setTemplate!==true;
  $('templateSet').disabled=template.disabled||!template.value||template.value===data.templateProfile;
  put($('templateLine'),`${data.templateProfile?`Current template: ${data.templateProfile}. `:''}This changes the default source, not the profiles you already created.`);
}
function wireProfileSetup(){
  $('bootstrapChoiceRows').onchange=event=>{if(event.target.name==='bootstrap-choice'){bootstrap.selected=event.target.value;paintProfileSetup();}};
  $('bootstrapReview').onclick=()=>void requestSetupReview();
  $('bootstrapBack').onclick=()=>$('bootstrapDialog').close();
  $('bootstrapConfirm').onclick=()=>{
    const review=bootstrap.preview;
    if(!review||review.plan.canApply!==true||review.plan.blockers?.length||review.revision!==bootstrap.data?.revision||bootLocked())return;
    $('bootstrapDialog').close();bootstrap.preview=null;
    void changeSetup('profile-setup/apply',{planId:review.plan.planId,confirm:true},review.plan.action);
  };
  $('profileSource').onchange=()=>{bootstrap.sourceError=null;bootText($('profileFlash'),'');paintSourceCreate();};
  $('templateChoice').onchange=paintSourceCreate;
  $('templateForm').onsubmit=event=>{
    event.preventDefault();const data=bootstrap.data, profile=$('templateChoice').value;
    if(!bootFeature()||!data.can?.setTemplate||profile===data.templateProfile||!data.profiles?.some(row=>row.name===profile&&row.canMarkTemplate))return;
    void changeSetup('profile-setup/template',{profile,expectedRevision:data.revision},'template');
  };
}
function createFromSource(){
  const data=bootstrap.data, profile=$('profileName').value.trim(), value=$('profileSource').value;
  if(!bootFeature()||!data.can?.create||!profile||!value||bootLocked()||!sourceState(data,value).allowed||bootstrap.sourceError?.key===value)return;
  const source=value.startsWith('profile:')?{kind:'profile',profile:value.slice(8)}:{kind:value};
  bootText($('profileFlash'),'');
  void changeSetup('profiles',{profile,source,expectedRevision:data.revision},'create',profile);
}

wireProfileSetup();
wireImpact();
wireWorkspaceMove();
wireDreamOwner();
$('hubHost').textContent=location.host;
void refresh();
setInterval(refresh,2500);
setInterval(()=>{if(online&&rows.some(row=>row.status==='BACKOFF'))paint();},1000);
document.addEventListener('visibilitychange',refresh);
