import {isWorkspaceReview,workspaceReviewIssue} from './workspace-review.mjs';

const $=id=>document.getElementById(id);
const modelList=new Intl.ListFormat('en');
const tierName=({role,index})=>`${role} #${index}`;
let teamModelHints=[];
const app=$('app'), unitsEl=$('units');
const units=new Map(), pending=new Set(), flashTimers=new Map(), directOpening=new Set();
let rows=[], online=false, inflight=false, lastContact=null, skew=0, pipKey='';
// What this viewer may do comes from the Hub (`viewer.can`), never from the address in the browser.
let viewer=null, roster=null, remoteInfo=null, rosterKey='';
const noteTimers=new Map();
const can=name=>viewer?.can?.[name]!==false;
// A Hub that manages several profiles says so with schemaVersion 2. Without it none of the newer controls are mounted.
let recoveryRows=[], recoveryKey='';
let v2=false, defaultProfile=null, unmanaged=false, unmanagedMessage=null, registry=null, atlas=null, dream=null, slowAt=0, shelfKey='', atlasKey='', dreamBusy=false;
const shelves=new Map(), inventories=new Map(), busyProfiles=new Set();
// The newer capabilities must be granted in so many words; a Hub that does not mention one has not granted it.
const may=name=>v2&&viewer?.can?.[name]===true;

// status -> [tone, glyph]. Tone picks the colour, glyph picks the shape.
const KINDS={READY:['ready','ready'],STOPPED:['stopped','stopped'],STARTING:['progress','progress'],STOPPING:['progress','progress'],BACKOFF:['warning','retry'],UNHEALTHY:['warning','alert'],BLOCKED:['warning','blocked'],FAILED:['danger','failed'],CONFLICT:['danger','blocked']};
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
    case 'STOPPED':return row.role==='escape'?'Not running. Kept separate for recovery.':'Not running';
    case 'STARTING':return 'Starting DeepSeek Harness…';
    case 'STOPPING':return 'Stopping…';
    case 'BACKOFF':{
      const wait=secondsUntil(row.retry?.nextAttemptAtUtc), failed=attempts(row);
      return `Exited unexpectedly · ${wait==null?'retrying shortly':wait>0?`retrying in ${wait} s`:'retrying now'}${failed?` · ${failed}`:''}`;
    }
    case 'FAILED':return row.retry?.latched?`Automatic restart paused after ${attempts(row)||'repeated failures'}`:'Could not start';
    case 'UNHEALTHY':return 'Running, but not answering health checks';
    case 'CONFLICT':return 'Ownership could not be verified · actions are on hold';
    case 'BLOCKED':return 'Start is on hold.';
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
  const need=pick('FAILED','CONFLICT','BLOCKED'), stuck=pick('UNHEALTHY'), back=pick('BACKOFF'), up=pick('READY'), down=pick('STOPPED');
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
  ref.autoName.id=`unit-${profile}-auto`;ref.auto.setAttribute('aria-labelledby',ref.autoName.id);
  ref.publishName.id=`unit-${profile}-publish`;ref.publish.setAttribute('aria-labelledby',ref.publishName.id);
  unitsEl.append(root);
  unit={root,ref};units.set(profile,unit);
  return unit;
}

const RUNNING=['STARTING','READY','UNHEALTHY','STOPPING'];
// publish state -> the sentence under "Open from paired devices". The switch position alone never carries it.
// Why Open is greyed out, for the reasons the status word does not already give.
const HINTS={NOT_PUBLISHED:'On the Hub page of the computer running the Hub, turn on Open from paired devices in this card.',PUBLISH_RESTART_REQUIRED:'Restart this instance from the local Hub to apply paired-device access.',UNAVAILABLE:'It cannot be opened from this device right now.'};
const DIRECT_HINTS={RESTART_REQUIRED:'Available after the next restart of this instance',NOT_READY:'This instance is not ready to open directly.'};
const hasDirectOpen=row=>viewer?.local===true&&typeof row.can?.openDirect==='boolean';
const MODELS={'hub-managed':'Set by the Hub','native-default':'DSH defaults'};
// An address is shown without the closing slash, so a long one does not wrap with a lone "/" on its own line.
const bare=url=>String(url??'').replace(/\/$/,'');

function paintUnit(row){
  const {root,ref}=unitFor(row.profile), [tone,glyph]=kind(row.status), status=row.status??'UNKNOWN';
  put(ref.name,displayProfile(row));
  const locked=!online||pending.has(row.profile)||!!row.operation, tied=!online||busyProfiles.has(row.profile);
  root.dataset.status=status;root.dataset.tone=tone;root.toggleAttribute('data-stale',!online);root.toggleAttribute('data-alert',!!row.memory?.alert);
  if(ref.glyph.getAttribute('href')!==`#g-${glyph}`)ref.glyph.setAttribute('href',`#g-${glyph}`);
  const tag=row.role==='escape'?'Escape hatch':v2&&row.profile===defaultProfile?'Default':'';
  ref.tag.hidden=!tag;put(ref.tag,tag);
  put(ref.status,status);
  put(ref.line,row.dreamingOwner?`${lineFor(row)} · Dreaming stays with ${profileDisplay(row.dreamingOwner)}`:lineFor(row));
  // The plain escape instance reads the same session list as the working profiles, so it is called out while it runs.
  ref.caution.hidden=!(v2&&row.sessionRisk&&RUNNING.includes(status));
  const blockers=row.modelBlockers??[];
  const issue=blockers.length&&row.startIssue?.code?.startsWith('MODEL_')?'':status==='BLOCKED'?row.startIssue?.message??row.lastError:row.lastError;
  ref.error.hidden=!issue;
  put(ref.errorLabel,status==='BLOCKED'||row.isolationRequired?'Why this instance can’t start':status==='READY'?'Earlier error':'Status details');
  ref.error.classList.toggle('unit-caution',status==='BLOCKED');
  put(ref.errorText,issue??'');
  paintModelBlockers(ref.modelNotice,ref.modelLabel,ref.modelRows,blockers);
  paintCurrentModel(ref.currentModel,row.currentModelFinding,'Default model');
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
  const prefs=may('instanceSettings'), hasPublish=v2&&!!row.publish;
  ref.prefs.hidden=!prefs&&!hasPublish;ref.autoPref.hidden=!prefs;ref.publishPref.hidden=!hasPublish;
  if(hasPublish){
    const local=viewer?.local===true, enabled=row.publish.state==='on', https=row.publish.httpsPort, port=row.publicPort;
    const forwarding=local&&Number.isInteger(https)&&Number.isInteger(port);
    ref.publish.hidden=!local;ref.publish.disabled=tied||row.can?.publish!==true;
    ref.publish.setAttribute('aria-checked',String(enabled));ref.publishExample.hidden=!forwarding;
    put(ref.publishLine,forwarding?(enabled?`Remote access tool must forward HTTPS ${https} → local port ${port}.`:`Off. You can remove the HTTPS ${https} → local port ${port} forwarding.`):enabled?(https?`On · HTTPS ${https}`:'On'):'Off');
    if(row.publish.restartRequired&&local)put(ref.publishLine,`${ref.publishLine.textContent} Restart this instance from the Hub to apply paired-device access.`);
    put(ref.publishCommand,forwarding?(enabled?`tailscale serve --bg --https=${https} http://127.0.0.1:${port}`:`tailscale serve --https=${https} off`):'');
  }
  if(prefs){
    ref.auto.setAttribute('aria-checked',String(row.autoStart===true));
    ref.auto.disabled=tied||row.can?.autoStart!==true;
    put(ref.autoLine,row.autoStart===true?'Starts when the Hub starts':'Stays stopped until you start it');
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
  PORT_ASSIGNED:'That port belongs to another address here. Nothing was changed.',
  LOCAL_ONLY:'This can only be changed on the computer that runs the Hub.',
  NOT_READY:'It is not ready to open yet.',
  NOT_PUBLISHED:'It is not published to paired devices.',
};
const refusal=(body,fallback)=>{
  const reason=body?.error??body;
  if(typeof reason?.message==='string'&&reason.message.trim())return reason.message;
  return REFUSALS[reason?.code]??(typeof reason?.code==='string'&&reason.code?`The Hub refused this change (${reason.code}).`:fallback);
};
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
    if(!sent.ok){say(refusal(sent.body,'The Hub did not accept the change.'),sent.body);return false;}
    if(sent.status===202&&typeof sent.body?.operationId==='string'){
      const done=await settle(sent.body.operationId);
      if(done.state==='failed'){say(refusal(done.error,'The change did not go through.'),done.error);return false;}
      if(done.state!=='succeeded'){say(UNCONFIRMED);return false;}
      onSuccess?.(done);
    }
    return true;
  }catch{say(UNREACHED);return false;}
  finally{slowAt=0;void refresh();}
}

async function setInstancePreference(profile,pref){
  const row=rows.find(item=>item.profile===profile);
  if(!row||!online||busyProfiles.has(profile)||pref==='publish'&&row.can?.publish!==true)return;
  busyProfiles.add(profile);paint();
  try{
    const publish=pref==='publish';
    const sent=await call(`instances/${encodeURIComponent(profile)}/${publish?'publish':'auto-start'}`,{enabled:publish?row.publish.state!=='on':row.autoStart!==true,expectedRevision:row.settingsRevision});
    // The Hub answers with the saved row, so the switch shows what was stored, not what was asked for.
    if(sent.ok&&sent.body?.instance?.profile===profile)rows=rows.map(item=>item.profile===profile?sent.body.instance:item);
    else flash(profile,refusal(sent.body,'The Hub did not save that setting.'));
  }catch{flash(profile,UNREACHED);}
  finally{busyProfiles.delete(profile);paint();void refresh();}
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
let connectionPlan=null, connectionBefore=null, connectionBusy=false, connectionApplying=false, connectionEpoch=0, connectionKey='';
const connectionLine=message=>{const el=$('connectionReviewLine');el.hidden=!message;put(el,message);};
const listenScope=listen=>listen==='lan'?'Local network':'This computer only';
function connectionRows(id,rows,interactive){
  const list=$(id), data=rows.toSorted((a,b)=>(a.role==='hub'?0:1)-(b.role==='hub'?0:1));
  list.hidden=!data.length;
  list.replaceChildren(...data.map(row=>{
    const line=document.createElement('li'), name=document.createElement('span'), address=document.createElement(interactive?'a':'code');
    const label=row.role==='hub'?'Hub':row.profile;
    line.className='link-row';line.dataset.behind=String(row.role!=='hub');if(row.role==='hub')delete line.dataset.behind;
    name.className='link-role';name.textContent=label;
    address.className='link-url';address.textContent=row.origin;
    if(interactive){
      const url=new URL(row.origin);
      if(['http:','https:'].includes(url.protocol)&&!url.username&&!url.password){
        address.href=url.origin+'/';address.target='_blank';address.rel='noopener noreferrer';
        address.setAttribute('aria-label',`Open ${label} at ${row.origin} in a new tab`);
      }
    }
    line.append(name,address);return line;
  }));
}
function paintRemote(){
  const plan=remoteInfo?.connections, shown=!!plan&&['live','offline'].includes(app.dataset.view);
  $('remote').hidden=!shown;
  if(!shown){if($('connectionDialog').open&&!connectionApplying)$('connectionDialog').close();return;}
  const addresses=plan.public??[], count=addresses.length;
  put($('connectionSummary'),plan.listen==='lan'?'Listening on your local network.':
    `Listening on this computer.${count?` Remote access uses ${count===1?'the address':`the ${count} addresses`} below.`:''}`);
  $('connectionCard').toggleAttribute('data-stale',!online);
  const key=JSON.stringify(addresses);
  if(key!==connectionKey){connectionKey=key;connectionRows('connectionRows',addresses,true);}
  $('connectionActions').hidden=!can('remote')||plan.canChange!==true;
  $('connectionChange').disabled=!online||connectionBusy;
  if(connectionPlan&&!connectionBusy&&connectionBefore?.revision!==plan.revision){
    setConnectionStep(false);connectionLine('The connection settings changed. Review your edits again.');
  }
}
function setConnectionStep(review){
  if(!review)connectionPlan=null;
  $('connectionForm').hidden=review;$('connectionReviewBody').hidden=!review;
  $('connectionReview').hidden=review;$('connectionApply').hidden=!review;
  put($('connectionBack'),review?'Back to edit':'Cancel');
  put($('connectionTitle'),review?'Review connection changes':'Change connections');
  $('connectionHttpConsent').checked=false;
  $('connectionReview').disabled=connectionBusy;
  $('connectionApply').disabled=connectionBusy||!!connectionPlan?.unencrypted;
}
const dynamicPortNote=ports=>Array.isArray(ports)&&ports.length?`Port${ports.length===1?'':'s'} ${ports.join(', ')} ${ports.length===1?'is':'are'} in the OS dynamic TCP range. A connection can occupy ${ports.length===1?'it':'them'} before Hub binds after a restart.`:'';
function editConnections(){
  const data=remoteInfo?.connections;if(!data||data.canChange!==true||!can('remote')||connectionBusy||!online)return;
  connectionBefore=data;connectionEpoch++;connectionLine('');setConnectionStep(false);
  put($('connectionIntro'),'Choose where the Hub listens and which addresses browsers can use.');
  $('connectionListen').value=data.listen;$('connectionBrowserPort').value=String(data.ports.hub);
  $('connectionAddresses').value=data.public.map(r=>`${r.role==='hub'?'hub':r.profile} ${r.origin}`).join('\n');
  $('connectionInstancePorts').replaceChildren(...data.ports.instances.map(r=>{
    const label=document.createElement('label'), input=document.createElement('input');label.className='bootstrap-field';
    input.className='field field-port';input.type='number';input.min=1;input.max=65535;input.required=true;input.dataset.profile=r.profile;
    input.value=String(r.port??'');label.append(document.createTextNode(r.profile),input);return label;
  }));
  $('connectionDialog').showModal();$('connectionListen').focus();
}
async function reviewConnections(){
  if(connectionBusy||!online||!connectionBefore)return;
  let selected;
  try{
    const list=$('connectionAddresses').value.trim();
    const publicRows=list?list.split(/\r?\n/).map(line=>{const m=/^([a-z0-9.-]+)\s+(https?:\/\/\S+)$/i.exec(line.trim());if(!m)throw Error('Enter one address per line, after hub or the profile name.');return m[1]==='hub'?{role:'hub',origin:m[2]}:{role:'instance',profile:m[1],origin:m[2]};}):[];
    selected={connections:{listen:$('connectionListen').value,browserPort:Number($('connectionBrowserPort').value),public:publicRows},ports:[...$('connectionInstancePorts').querySelectorAll('input')].map(input=>({profile:input.dataset.profile,port:Number(input.value)})),expectedRevision:connectionBefore.revision};
  }catch(e){connectionLine(e.message);return;}
  const epoch=++connectionEpoch, before=connectionBefore;
  connectionBusy=true;$('connectionReview').disabled=true;$('connectionForm').inert=true;connectionLine('Checking the new settings. Nothing has changed.');
  try{
    const reply=await call('connections/preview',selected);
    if(epoch!==connectionEpoch||!$('connectionDialog').open)return;
    if(!reply.ok){connectionLine(refusal(reply.body,'The connection change could not be prepared.'));return;}
    const p=reply.body, next=p?.connections;
    if(typeof p?.planId!=='string'||!Array.isArray(next?.public)||!Array.isArray(p?.dropped))throw Error('The Hub did not return a reviewable plan.');
    if(before.revision!==remoteInfo?.connections?.revision){connectionLine('Connection settings changed while you were editing. Close and review again.');return;}
    connectionPlan=p;
    put($('connectionIntro'),`After the change: ${listenScope(next.listen)}${next.browserPort?` · Hub port ${next.browserPort}`:''}.`);
    connectionRows('connectionReviewRows',next.public,false);
    const oldPorts=Object.fromEntries(before.ports.instances.map(row=>[row.profile,row.port]));
    const effects=[];
    if(p.changedBrowser)effects.push(`Hub listener: ${listenScope(before.listen)} · ${before.ports.hub} → ${listenScope(next.listen)} · ${next.browserPort??before.ports.hub}. The current Hub tab may disconnect; update your forwarding if you use it remotely.`);
    if(p.recycleDoor)effects.push('Browser connections to the Hub restart once.');
    for(const name of p.dropped)effects.push(`${name}: port ${oldPorts[name]} → ${p.ports?.[name]??'not reported'}. Its open connections will drop. A new address has separate browser storage.`);
    const warning=dynamicPortNote(p.dynamicPorts);if(warning)effects.push(warning);
    effects.push('Running DeepSeek Harness processes will not restart.');
    cutoverList($('connectionConsequences'),effects);
    $('connectionHttp').hidden=!p.unencrypted;connectionLine('');setConnectionStep(true);$('connectionBack').focus();
  }catch(e){if(epoch===connectionEpoch)connectionLine(e.status?UNREACHED:'Could not prepare the connection review. Nothing has changed.');}
  finally{
    connectionBusy=false;$('connectionForm').inert=false;$('connectionReview').disabled=false;
    $('connectionApply').disabled=!!connectionPlan?.unencrypted;paintRemote();
  }
}
async function applyConnections(){
  if(connectionBusy||!online||!can('remote')||!connectionPlan)return;
  const p=connectionPlan;
  if(connectionBefore.revision!==remoteInfo?.connections?.revision){setConnectionStep(false);connectionLine('Connection settings changed. Review your edits again.');return;}
  if(p.unencrypted&&!$('connectionHttpConsent').checked)return;
  connectionPlan=null;connectionBusy=connectionApplying=true;$('connectionApply').disabled=$('connectionBack').disabled=true;
  connectionLine('Applying the reviewed changes…');
  try{
    const applied=await submit('connections',{planId:p.planId,confirm:true,...(p.unencrypted?{confirmUnencrypted:true}:{})},connectionLine);
    if(applied){$('connectionDialog').close();note('connectionFlash','Connections updated.');void refresh();}
    else setConnectionStep(false);
  }finally{connectionBusy=connectionApplying=false;$('connectionApply').disabled=$('connectionBack').disabled=$('connectionReview').disabled=false;paintRemote();}
}
function wireConnections(){
  const dialog=$('connectionDialog');
  $('connectionChange').onclick=editConnections;
  $('connectionForm').onsubmit=event=>{event.preventDefault();void reviewConnections();};
  $('connectionHttpConsent').onchange=()=>{$('connectionApply').disabled=connectionBusy||!connectionPlan||connectionPlan.unencrypted&&!$('connectionHttpConsent').checked;};
  $('connectionApply').onclick=()=>void applyConnections();
  $('connectionBack').onclick=()=>{
    if(connectionPlan){setConnectionStep(false);put($('connectionIntro'),'Choose where the Hub listens and which addresses browsers can use.');$('connectionListen').focus();}
    else dialog.close();
  };
  dialog.addEventListener('cancel',e=>{if(connectionApplying)e.preventDefault();});
  dialog.addEventListener('close',()=>{connectionEpoch++;connectionPlan=null;});
}

function deviceRow({id,name,line,revocable,local,current}){
  const item=$('deviceTemplate').content.firstElementChild.cloneNode(true), button=item.querySelector('[data-ref=action]');
  if(local)item.querySelector('use').setAttribute('href','#g-lock');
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
  const reachable=!!remoteInfo?.pairingUrl;
  put($('deviceCount'),String(active.length));
  $('roster').toggleAttribute('data-stale',!online);
  $('rosterEmpty').hidden=active.length>0;
  // Pairing has no end date on the Hub. The one limit is the browser's own: it drops a sign-in it has not used for about 400 days.
  put($('pairHowLine'),`${reachable?'':'Declare a public Hub address first. '}The command prints a one-time code and the address to open on the device. A paired device stays paired until you revoke it here. If its browser data is cleared, or it does not open this Hub for more than 400 days, pair it again.`);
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
const switchRestartNotice='After you confirm, the Hub restarts and this tab reconnects automatically. For a small setup, allow about 20 seconds. A larger switch or delayed restart can take longer.';
function paintCutoverPlan(plan){
  const rollback=plan.direction==='rollback';
  put($('cutoverPlanTitle'),`${plan.exact?'Exact':'Draft'} ${plan.recovery?'restore':rollback?'rollback':'switch'} preview`);
  put($('cutoverPlanLine'),plan.recovery?'Review what the Hub will restore. Managed processes stay stopped until the Hub finishes restoring the previous setup.':
    plan.exact?`Review this exact plan before confirming. The Hub will not use an older preview. ${switchRestartNotice}`:
    `A preview does not stop or move anything. Prepare when you are ready for the Hub to stop its own processes and check the exact changes. ${switchRestartNotice}`);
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
  if(plan.origins)profiles.push(`Web escape: ${plan.origins.escape}`,`Work template: ${plan.origins.template}`);
  if(plan.providerOnly)profiles.push('Web-only model settings follow the template. The stock escape needs a model available through native DSH defaults.');
  for(const row of cutoverItems(plan.profileEntries))profiles.push(`${row.name} · ${row.action}`);
  const instances=cutoverItems(plan.instances).map(row=>[row.profile,
    typeof row.autoStart==='boolean'?row.autoStart?'Starts automatically':'Auto-start off':null,
    Number.isInteger(row.publicPort)?`Local port ${row.publicPort}`:null,
    typeof row.publish==='boolean'?(row.publish?(Number.isInteger(row.httpsPort)?`Published on HTTPS ${row.httpsPort}`:'Published'):'Not published'):null,
  ].filter(Boolean).join(' · '));
  const portWarning=dynamicPortNote(plan.dynamicPorts);if(portWarning)instances.push(portWarning);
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
  const intro=data.switchUnavailable?.message??(active||held||(CUTOVER_TERMINAL.includes(phase)&&!switchAgain)?'':kind==='rollback'?'Review the previous profile and workspace setup before restoring it.':cutoverSummary(data));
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
  $('cutoverActions').hidden=caps.keep!==true&&!Object.values(choices).some(Boolean);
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
    prepare:['Prepare the exact preview',plan.bootstrap?'The Hub stops its own Web process and stages the verified template. It does not reset Web or move workspace data until you confirm the exact switch.':'The Hub will stop only the processes listed below that it manages. Save active work first. No workspace, task, or profile changes are made by this step.','Confirm preparation'],
    review:plan.recovery?['Confirm restore','Restore the previous setup as shown in the exact preview? This undoes the changes already made by the interrupted switch. The Hub may briefly go offline.','Confirm restore']:
      rollback?['Confirm rollback',`Restore the setup shown in the exact rollback preview? ${switchRestartNotice}`,'Confirm rollback']:
        ['Confirm the switch',`Apply the exact switch preview? ${switchRestartNotice}`,'Confirm switch'],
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
async function sendCutover(choice,reviewed,bootstrapChoice){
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
  const body=choice==='preview'?{direction,...(bootstrapChoice?{bootstrap:bootstrapChoice}:{})}:choice==='prepare'?{direction,planId:plan.id,confirm:true}:{planId:plan.id,confirm:true};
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
  shelf={root,ref,key:'',plan:null};shelves.set(profile,shelf);wireProfileShelf(shelf,profile);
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
  put(ref.name,displayProfile(detail?.label===undefined?row:detail));
  const drift=detail?.drift??row.drift, exactSync=detail?.sync??row.sync;
  const checkedEmpty=shelf.emptyCheck?.revision===detail?.revision&&shelf.emptyCheck?.registry===registry.revision;
  const syncLabel=working?'Working…':checkedEmpty?'Matches base':drift?.state?(exactSync==='available'?'Base update available':''):SYNC[exactSync]??'';
  put(ref.sync,row.incomplete?'Needs verification':syncLabel);ref.sync.hidden=!row.incomplete&&!syncLabel;
  ref.sync.dataset.sync=working?'busy':String(row.sync);
  paintProfileDrift(ref,row.incomplete?null:drift);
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
  put(ref.line,row.incomplete?'Creation did not finish. Verify the installed profile or move it to recovery storage.':worker?(row.lastError??'Stop the private worker to update Memory. Starting it does not change its schedule.'):row.role==='escape'?'Kept separate for recovery. Manage this profile’s plugins in DeepSeek Harness.':row.profile===base?'Other profiles start as a copy of this one.':row.sync==='untracked'?'This profile was not created from base in the Hub; its extra plugins are kept as they are.':row.derivedFrom?`A copy of ${row.derivedFrom}${changes?`, with ${changes}`:''}.`:'Not made from the base.');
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
  paintProfileTool(ref,row,detail,frozen);
  const recover=bootstrap.data?.profiles?.find(x=>x.name===row.profile)?.canAdopt===true;
  ref.recoverProfile.hidden=!row.incomplete||!recover;ref.adoptProfile.disabled=frozen||bootLocked();
  ref.adoptProfile.onclick=()=>void changeSetup('profile-setup/adopt',{profile:row.profile,expectedRevision:bootstrap.data?.revision},'adopt',row.profile);
  ref.deleteActions.hidden=!may('profileEscrow')||worker||row.role==='escape';ref.deleteProfile.disabled=frozen||!detail;
  put(ref.add,may('upgradeImpact')?'Review change':stopped?'Add':'Add or update');
  ref.lock.hidden=!lock;put(ref.lock,lock?(worker?`Stop ${row.profile} to change its plugins.`:'Live changes are not available while this instance is unready.'):'');
  const plan=shelf.plan;
  ref.syncActions.hidden=!!plan||checkedEmpty||!(detail?.can?.previewSync===true&&(exactSync==='available'||exactSync==='review'));
  ref.syncGo.disabled=frozen;
  ref.plan.hidden=!plan;
  if(plan){
    put(ref.planText,`Update ${row.profile} to the current ${row.derivedFrom??'base'}`);
    const sentence=[plan.notice,plan.empty?'No base-supplied plugins need changing.':plan.canApply!==true?'This review cannot be applied as shown.':!stopped?`Stop ${displayProfile(row)} first.`:'', 'Plugins added or changed in this profile are kept.'].filter(Boolean).join(' ');
    put(ref.planWarn,sentence);
    put(ref.planGo,`Update ${row.profile}`);
    ref.planGo.hidden=!!plan.empty;ref.planGo.disabled=frozen||!stopped||plan.canApply!==true;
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
    const li=document.createElement('li');li.className='row';
    const label=document.createElement('strong');label.textContent=row.kind==='workspace-move'?`${row.from} → ${row.to}`:row.profile;li.append(label);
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
      const row=document.createElement('li');row.className='row';
      const label=document.createElement('strong');label.textContent=entry.profile;row.append(label);
      if(entry.canRestore){
        const action=document.createElement('button');action.type='button';action.className='button button-small';action.textContent='Restore';
        action.addEventListener('click',async()=>{
          if(!await reviewSensitive('Restore profile',`${entry.profile} returns to Profiles but stays stopped.`,'Restore profile'))return;
          action.disabled=true;
          const done=await submit(`profile-escrow/${encodeURIComponent(entry.id)}/restore`,{confirm:true},message=>note('profileEscrowFlash',message));
          if(done){note('profileEscrowFlash',`${entry.profile} restored as stopped.`);await readProfileEscrow();}
          else action.disabled=false;
        });row.append(action);
      }else{
        const manual=document.createElement('a');manual.href='./api/v1/cutover/manual';manual.className='cutover-manual';manual.textContent='Read recovery guide';row.append(manual);
      }
      return row;
    }));
    if(!data.entries.length){const empty=document.createElement('li');empty.textContent='No profiles in recovery storage.';$('profileEscrowRows').append(empty);}
  }catch{note('profileEscrowFlash','The Hub could not read its recovery storage.');}
}
function reviewSensitive(title,line,action,blockers=[]){
  const dialog=$('sensitiveReview'), back=$('sensitiveBack'), go=$('sensitiveConfirm');
  if(dialog.open)return Promise.resolve(false);
  put($('sensitiveTitle'),title);put($('sensitiveLine'),line);put(go,action??'');
  $('sensitiveBlockers').hidden=!blockers.length;cutoverList($('sensitiveBlockers'),blockers);
  go.hidden=!action;put(back,action?'Cancel':'Close');
  return new Promise(resolve=>{
    dialog.returnValue='';back.onclick=()=>dialog.close();go.onclick=()=>dialog.close('confirm');
    dialog.addEventListener('close',()=>resolve(dialog.returnValue==='confirm'),{once:true});dialog.showModal();
  });
}
const removalReviews=new Set();
async function reviewProfileDeletion(profile){
  const shelf=shelves.get(profile), detail=inventories.get(profile);
  if(!online||!may('profileEscrow')||!shelf||!detail||removalReviews.has(profile))return;
  removalReviews.add(profile);shelf.ref.deleteProfile.disabled=true;
  try{
    const result=await call(`profiles/${encodeURIComponent(profile)}/delete/preview`,{expectedRevision:detail.revision});
    if(!result.ok){tell(profile,refusal(result.body,'The Hub could not review removal.'));return;}
    const plan=result.body;
    if(plan.canApply!==true){await reviewSensitive(`Cannot remove ${profile}`,'Nothing changed.',null,(plan.blockers??[]).map(row=>row.reason).filter(Boolean));return;}
    if(!await reviewSensitive(`Move ${profile} to recovery storage?`,'Its files are kept, but the profile disappears from the active list. You can restore it from Profiles.','Move to recovery storage'))return;
    if(!online||!may('profileEscrow')||inventories.get(profile)?.revision!==detail.revision){tell(profile,'The profile changed. Review removal again.');return;}
    if(await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/delete`,{planId:plan.planId,confirm:true}))await readProfileEscrow();
  }catch{tell(profile,UNREACHED);}finally{removalReviews.delete(profile);paintProfiles();}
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
    const {profile,spec,sourceId,expectedRevision}=review.input;
    if(expectedRevision!==revisionOf(profile)){dialog.close();tell(profile,'The profile changed. Review the change again.');return;}
    impact=null;dialog.close();
    if(await changeProfile(profile,`profiles/${encodeURIComponent(profile)}/bundles`,{action:'add',...(sourceId?{sourceId}:{spec}),expectedRevision,planId:review.data.planId})){
      const field=shelves.get(profile)?.ref.spec;if(spec&&field?.value.trim()===spec)field.value='';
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
      const plan=sent.body, array=value=>Array.isArray(value)?value:[];
      const details=Array.isArray(plan.details)?plan.details:[
        ...array(plan.add).map(id=>({action:'add',id})),...array(plan.replace).map(row=>({...row,action:'update'})),...array(plan.remove).map(id=>({action:'remove',id})),
      ];
      const changes=details.filter(row=>['add','update','remove'].includes(row.action));
      const conflicts=array(plan.conflicts);
      const headings={add:'Add',update:'Update',remove:'Removed from base'};
      const groups=[...['add','update','remove'].map(action=>[headings[action],changes.filter(row=>row.action===action).map(row=>{
        const version=action==='update'?[row.fromVersion,row.toVersion].filter(Boolean).join(' → '):action==='add'?row.toVersion:row.fromVersion;
        return [row.id,version].filter(Boolean).join(' · ');
      })]),['Needs review',conflicts.map(row=>`${row.id} — ${refusal(row,'This change needs review.')}`)]];
      shelf.ref.planRows.replaceChildren(...groups.filter(([,items])=>items.length).map(([verb,items])=>{
        const li=document.createElement('li'), label=document.createElement('strong'), list=document.createElement('ul');
        li.className='profile-sync-group';label.textContent=verb;list.className='cutover-list';cutoverList(list,items);li.append(label,list);return li;
      }));
      if(!changes.length&&!conflicts.length)shelf.emptyCheck={revision:revisionOf(profile),registry:registry.revision};
      shelf.plan={...plan,empty:!changes.length&&!conflicts.length};
    }else tell(profile,refusal(sent.body,'The Hub could not prepare that update.'));
  }catch{tell(profile,'Unable to reach the Hub. Nothing was changed.');}
  finally{busyProfiles.delete(key);paint();if(shelf.plan)shelf.ref.planNo.focus();}
}
async function applySync(profile){
  const shelf=shelves.get(profile), plan=shelf?.plan;
  if(!plan||plan.empty||plan.canApply!==true)return;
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
  moveWorkspace.plan=null;$('workspaceMoveKeep').hidden=true;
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
    if(workspaceKeepRequired(plan)||(Array.isArray(plan?.blockers)&&plan.blockers.some(workspaceKeepRequired))){offerGlobalMoveKeep(row.workspaceId,to);return;}
    if(!sent.ok){workspaceMoveNote(workspaceReviewIssue(plan,'WORKSPACE_REVIEW_UNREACHABLE'));return;}
    if(!isWorkspaceReview(plan)||plan.from!==row.profile||plan.to!==to){workspaceMoveNote(workspaceReviewIssue(null,'WORKSPACE_REVIEW_RESPONSE_INVALID'));return;}
    if(revision!==atlas?.revision)throw Error(workspaceReviewIssue(null,'STALE_REVISION'));
    moveWorkspace.plan={id:plan.planId,revision,workspaceId:row.workspaceId,name:row.name??row.path,to};
    put($('workspaceMoveTitle'),'Review workspace move');
    put($('workspaceMoveLine'),`${row.name??plan.path} · ${plan.from} → ${plan.to}`);
    put($('workspaceMovePath'),plan.path);$('workspaceMovePath').hidden=false;
    $('workspaceMoveForm').hidden=true;$('workspaceMoveReview').hidden=true;
    const blockers=Array.isArray(plan.blockers)?plan.blockers:[], stopped=Array.isArray(plan.profilesToStop)?plan.profilesToStop:[];
    const stopNames=stopped.filter(id=>typeof id==='string').join(' and '), canApply=plan.canApply===true&&!blockers.length;
    cutoverList($('workspaceMoveBlockers'),blockers.map(item=>workspaceReviewIssue(item)));
    $('workspaceMoveBlockers').hidden=!blockers.length;
    workspaceMoveNote(canApply?(stopNames?`The Hub will stop ${stopNames} for this move. Only previously running profiles restart.`:'No instance needs to stop for this move.'):'This workspace cannot be moved as shown. Nothing has changed.');
    $('workspaceMoveApply').hidden=!canApply;
    if(!canApply)moveWorkspace.plan=null;
    $('workspaceMoveBack').focus();
  }catch(e){if(epoch===moveWorkspace.epoch&&dialog.open)workspaceMoveNote(e.message===workspaceReviewIssue(null,'STALE_REVISION')?e.message:workspaceReviewIssue(null,'WORKSPACE_REVIEW_UNREACHABLE'));}
  finally{
    moveWorkspace.busy=false;paintWorkspaceMove();$('workspaceMoveSource').disabled=false;
    $('workspaceMoveTarget').disabled=!row;$('workspaceMoveReview').disabled=!row||!to;
  }
}
async function applyWorkspaceMove(){
  const plan=moveWorkspace.plan;
  if(!plan||moveWorkspace.busy||!online||!workspaceMoveAllowed()||plan.revision!==atlas?.revision)return;
  moveWorkspace.plan=null;moveWorkspace.busy=true;$('workspaceMoveApply').hidden=true;paintWorkspaceMove();
  note('atlasFlash','Moving the workspace…');
  try{
    const done=await submit('workspaces/move',{planId:plan.id,confirm:true},(message,reason)=>{
      if(workspaceKeepRequired(reason)&&$('workspaceMoveDialog').open){$('atlasFlash').hidden=true;offerGlobalMoveKeep(plan.workspaceId,plan.to);}
      else{note('atlasFlash',message);if($('workspaceMoveDialog').open)workspaceMoveNote(message);}
    });
    if(!done)return;
    $('workspaceMoveDialog').close();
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

const workspaceOpenOffered=item=>may('openIntent')&&typeof item.workspaceId==='string'&&item.workspaceId.length>0;
function placeRow(item){
  const row=$('placeTemplate').content.firstElementChild.cloneNode(true), path=row.querySelector('[data-ref=path]');
  row.querySelector('[data-ref=name]').textContent=String(item.name??item.path??'');
  path.textContent=String(item.path??'');path.title=String(item.path??'');
  row.querySelector('[data-ref=profile]').textContent=String(item.profile??'');
  if(workspaceOpenOffered(item)){
    const button=document.createElement('button');button.type='button';button.className='button button-small';button.textContent='Open';button.disabled=!online;
    button.setAttribute('aria-label',`Open ${item.name??item.path} workspace`);
    button.addEventListener('click',()=>void openInstance(item.profile,{v:1,kind:'workspace',workspaceId:item.workspaceId},message=>note('atlasFlash',message)));
    row.append(button);
  }
  return row;
}
function paintAtlas(){
  const view=app.dataset.view, shown=!!atlas&&may('workspaces')&&(view==='live'||view==='offline');
  $('workspaces').hidden=!shown;
  paintWorkspaceMove();
  if(!shown)return;
  const fallback=atlas.defaultProfile, own=atlas.items.filter(item=>item.source==='explicit'), rest=atlas.items.filter(item=>item.source!=='explicit');
  put($('atlasCount'),String(atlas.items.length));
  $('atlas').toggleAttribute('data-stale',!online);
  put($('atlasLine'),`Each workspace belongs to one profile, where its sessions and scheduled tasks run.${fallback?` A workspace with no profile of its own belongs to ${fallback}.`:''}`);
  const key=JSON.stringify([own,rest,fallback,may('openIntent'),online]);
  paintCreateWorkspace();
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
  'archive-policy-unavailable':'Dreaming skipped its review because the archived sessions could not be verified.',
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
  paintModelBlockers($('dreamModelNotice'),$('dreamModelLabel'),$('dreamModelRows'),dream.modelBlockers??[]);
  paintCurrentModel($('dreamCurrentModel'),dream.currentModelFinding,'Dreaming model');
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

function paintModelList(node,items){
  if(items.length===node.children.length&&items.every((item,i)=>node.children[i].textContent===item))return;
  node.replaceChildren(...items.map(item=>{const li=document.createElement('li');li.textContent=item;return li;}));
}
function paintModelBlockers(root,label,items,blockers){
  root.hidden=!blockers.length;
  put(label,'Before the next launch');
  paintModelList(items,blockers.map(x=>x.kind==='default'?`Restore the default model provider “${x.provider}” or select an available default model.`:
    x.kind==='dreaming'?`Restore the Dreaming model provider “${x.provider}” or select an available Dreaming model.`:
    x.message??'Hub could not verify the next model configuration. Check the profile and its model overlays before starting it.'));
}
function paintCurrentModel(node,finding,label){
  node.hidden=!finding;
  put(node,finding?`${label} “${finding.model}” isn’t listed by provider “${finding.provider}” in this running instance.`:'');
}
function paintTeamModelNotice(shown){
  const notice=$('teamModelNotice');notice.hidden=!shown||!teamModelHints.length;
  if(notice.hidden){$('teamModelDetails').open=false;return;}
  const n=teamModelHints.length, tiers=modelList.format(teamModelHints.map(tierName));
  put($('teamModelSummary'),`${n} Team role ${n===1?'tier has an unlisted model route':'tiers have unlisted model routes'}: ${tiers}. Dispatch ${n===1?'on that tier':'on those tiers'} is unavailable in the affected profiles.`);
  put($('teamModelDetailsLabel'),'Provider and model details');
  put($('teamModelSettings'),'Checked against the global Team roles. To make changes, open BBFF Team settings → Roles.');
  paintModelList($('teamModelRows'),teamModelHints.map(x=>[
    `${tierName(x)} — ${x.provider} · ${x.model}`,
    x.missingProvider.length?`Provider ${x.provider} isn’t enabled for: ${modelList.format(x.missingProvider)}.`:'',
    x.missingModel.length?`Model ${x.model} isn’t listed by provider ${x.provider} for: ${modelList.format(x.missingModel)}.`:''
  ].filter(Boolean).join(' ')));
}

function paint(){
  const view=app.dataset.view, listed=rows.length>0&&(view==='live'||view==='offline');
  for(const [profile,unit] of units)if(!rows.some(row=>row.profile===profile)){unit.root.remove();units.delete(profile);}
  for(const row of rows)paintUnit(row);
  rows.forEach((row,index)=>{const root=units.get(row.profile).root;if(unitsEl.children[index]!==root)unitsEl.insertBefore(root,unitsEl.children[index]??null);});
  paintTeamModelNotice(view==='live');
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
      online=false;rows=[];pipKey='';roster=null;remoteInfo=null;registry=null;atlas=null;dream=null;slowAt=0;viewer=null;recoveryRows=[];paintOfflineRecovery();clearCutover();show('signin');return;
    }
    if(!response.ok)throw Error('Hub unavailable');
    const body=await response.json(), stamp=Date.parse(response.headers.get('date')??''), drift=stamp-Date.now();
    // Retry countdowns follow the Hub clock when this device's clock disagrees with it.
    skew=Number.isNaN(stamp)||Math.abs(drift)<2000?0:drift;
    const previous=new Map(rows.map(row=>[row.profile,row.status]));
    rows=Array.isArray(body.instances)?body.instances.filter(row=>row&&typeof row.profile==='string'):[];
    teamModelHints=Array.isArray(body.teamModelHints)?body.teamModelHints:[];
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

async function openInstance(profile,intent,showError=message=>flash(profile,message)){
  if(!online)return;
  const tab=window.open('about:blank','_blank');
  if(!tab){showError('Allow pop-ups to open DSH in a new tab.');return;}
  tab.opener=null;
  try{
    const response=await fetch(intent?'./api/v1/open-intent':`./api/v1/instances/${encodeURIComponent(profile)}/open`,{method:'POST',signal:AbortSignal.timeout(6000),...(intent?{headers:{'Content-Type':'application/json'},body:JSON.stringify(intent)}:{})});
    const body=await response.json().catch(()=>null);
    if(!response.ok){tab.close();showError(intent?.kind==='workspace'&&body?.code==='NOT_READY'?
      `Open ${profileDisplay(profile)} from Processes and choose the folder there.`:
      refusal(body,'Unable to open DSH. Check the status and try again.'));return;}
    if(!/^\/api\/v1\/launch\/[\w-]+$/.test(body?.url))throw Error('Invalid launch ticket');
    tab.location.replace(new URL(body.url,location.origin).href);
  }catch{tab.close();showError('Unable to open DSH. Check the status and try again.');}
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
  const {action,pref}=button.dataset;
  if(action==='open-direct')void openDirectInstance(profile);
  else if(action)void (action==='open'?openInstance(profile):act(profile,action));
  else if(pref==='auto'||pref==='publish')void setInstancePreference(profile,pref);
  else if(pref==='copy-publish')void (async()=>{
    const command=units.get(profile)?.ref.publishCommand.textContent;
    if(!command||viewer?.local!==true)return;
    try{await navigator.clipboard.writeText(command);flash(profile,'Example copied. The Hub has not run it.');}
    catch{flash(profile,'Could not copy. Select the example and copy it manually.');}
  })();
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
wireConnections();
$('dreamPause').onclick=()=>void changeDream('pause');
$('dreamResume').onclick=()=>void changeDream('resume');
$('cutoverPreview').onclick=()=>void sendCutover('preview');
$('cutoverKeep').onclick=()=>void keepCurrentSetup(message=>{cutover.note=message;paintCutover();});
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
      'No Web profile is configured and none of the setup choices are available on this installation.');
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
      if(option.canPreview===false){const why=document.createElement('span');why.className='bootstrap-unavailable';why.dataset.setupUnavailable=option.id;why.textContent=busy?'Wait for the current setup request.':option.unavailableReason??'This setup choice is unavailable on this installation.';text.append(why);}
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
         const portWarning=dynamicPortNote(data.lastOperation.dynamicPort?[data.lastOperation.dynamicPort]:[]);
        const hold=data.multiProfile===false&&!(data.keptWebCopies&&receipt.source?.kind==='profile')?' This profile stays stopped until it has isolated storage.':'';
        bootText($('profileFlash'),`${receipt.name} was created.${hold}${drift}${portWarning?' '+portWarning:''}`);
        if(receipt.workspaceIntent)void openCreatedWorkspace(receipt.name,receipt.workspaceIntent);
      }
      if(receipt.kind==='adopt'){
        const detail=data.lastOperation.error?.cause;
        tell(receipt.name,bootstrap.error?(detail?`${bootstrap.error} ${detail.code}: ${detail.detail}`:bootstrap.error):['Profile verified and registered. It remains stopped.',dynamicPortNote(data.lastOperation.dynamicPort?[data.lastOperation.dynamicPort]:[])].filter(Boolean).join(' '));
      }
      if(bootstrap.error&&receipt.kind==='create'){rememberSourceError(data.lastOperation.error,receipt.source);bootText($('profileFlash'),sourceIds(data.lastOperation.error).length?'':bootstrap.error+(data.lastOperation.error?.cause?` ${data.lastOperation.error.cause.code}: ${data.lastOperation.error.cause.detail}`:''));}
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
  if(!undo&&bootstrap.selected==='copy-reset-web'){
    await readCutover(true);
    await sendCutover('preview',null,'copy-reset-web');
    $('cutoverCard')?.scrollIntoView({block:'nearest'});
    return;
  }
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
  const workspaceIntent=kind==='create'?createWorkspaceIntent():null;
  bootstrap.busy=true;bootstrap.error='';paint();
  try{
    const result=await call(path,body);
    if(!bootLocal())return;
    if(!result.ok){bootstrap.error=refusal(result.body,'The Hub refused the change. Review the current setup before trying again.');
      if(kind==='create'){rememberSourceError(result.body,body.source);bootText($('profileFlash'),sourceIds(result.body).length?'':bootstrap.error);}
      if(kind==='template')bootText($('templateStatus'),bootstrap.error);
      if(kind==='adopt')tell(name,bootstrap.error);
    }else if(result.status===202&&typeof result.body?.operationId==='string')bootstrap.receipt={id:result.body.operationId,kind,name,source:body.source,workspaceIntent};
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
  paintCreateWorkspace();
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
  put($('profileNewLine'),data.multiProfile===false&&!(data.keptWebCopies&&source.value.startsWith('profile:'))?'This profile stays stopped until it has isolated storage.':'Choose a starting setup and, optionally, a workspace.');
  const chosen=sourceState(data,source.value), late=bootstrap.sourceError?.key===source.value?bootstrap.sourceError.error:null;
  const issues=[...new Set([...chosen.ids,...sourceIds(late)])];
  const showIssue=!!source.value&&(!chosen.allowed||issues.length);
  $('profileSourceIssue').hidden=!showIssue;
  put($('profileSourceReason'),late?.message??chosen.reason??'This source cannot be copied as it is.');
  cutoverList($('profileSourceRows'),issues);
  if(showIssue)source.setAttribute('aria-describedby','profileSourceIssue');else source.removeAttribute('aria-describedby');
  const disabled=bootLocked()||data.can?.create!==true;
  $('profileName').disabled=source.disabled=disabled;$('profileCreate').disabled=disabled||!source.value||showIssue||!!createFolderConflict();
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
  if(!bootFeature()||!data.can?.create||!profile||!value||bootLocked()||!sourceState(data,value).allowed||bootstrap.sourceError?.key===value||createFolderConflict())return;
  const source=value.startsWith('profile:')?{kind:'profile',profile:value.slice(8)}:{kind:value};
  bootText($('profileFlash'),'');
  void changeSetup('profiles',{profile,source,expectedRevision:data.revision},'create',profile);
}

const WORKSPACE_KEEP_REQUIRED='WORKSPACE_KEEP_REQUIRED';
const workspaceKeepReason='To give workspaces to new profiles, first keep the current setup. This ends Undo of the switch to multi-profile.';
const workspaceKeepRequired=value=>(value?.error??value)?.code===WORKSPACE_KEEP_REQUIRED;
async function keepCurrentSetup(say){
  if(!online||!cutoverOwn()||cutover.sending||$('sensitiveReview').open)return false;
  try{
    const response=await get('cutover'), data=response.ok?await response.json():null;
    if(data?.phase==='kept')return true;
    if(data?.can?.keep!==true||typeof data.plan?.id!=='string'){say('The Hub cannot confirm that this setup can be kept. Check Profile setup.');return false;}
    if(!await reviewSensitive('Keep this setup?', 'Undo for this profile switch will no longer be available. No instance will restart.', 'Keep this setup'))return false;
    if(!online||!cutoverOwn()||cutover.sending)return false;
    cutover.sending=true;paintCutover();
    try{
      const answer=await call('cutover/keep',{planId:data.plan.id,confirm:true});
      if(!answer.ok){say(refusal(answer.body,'The Hub did not keep this setup.'));return false;}
      const verified=await get('cutover'), final=verified.ok?await verified.json():null;
      if(!cutoverOwn()||final?.phase!=='kept')throw Error('Unknown keep outcome');
      setCutover(final);return true;
    }finally{cutover.sending=false;paintCutover();void refresh();}
  }catch{say('The Hub could not confirm that the current setup was kept. Check Profile setup before trying again.');return false;}
}
async function refreshKeptWorkspaces(){
  const result=await get('workspaces'), fresh=result.ok?await result.json():null;
  if(!cutoverOwn()||!Array.isArray(fresh?.items)||typeof fresh.revision!=='string')throw Error('The current workspace list could not be read. Refresh and review again.');
  atlas=fresh;paintAtlas();
}
function showWorkspaceKeep(button,dialog,say,reviewAgain){
  button.hidden=false;say(workspaceKeepReason);
  button.onclick=async()=>{
    if(button.disabled||!dialog.open)return;
    button.disabled=true;
    try{
      if(!await keepCurrentSetup(say)||!dialog.open)return;
      await refreshKeptWorkspaces();if(!dialog.open)return;
      button.hidden=true;await reviewAgain();
    }catch(e){say(e.message);}
    finally{button.disabled=false;}
  };
}
function offerGlobalMoveKeep(workspaceId,to){
  const dialog=$('workspaceMoveDialog');moveWorkspace.plan=null;
  $('workspaceMoveApply').hidden=$('workspaceMoveReview').hidden=true;
  showWorkspaceKeep($('workspaceMoveKeep'),dialog,workspaceMoveNote,async()=>{
    moveWorkspace.choices=workspaceMoveChoices();
    const row=moveWorkspace.choices.find(item=>item.workspaceId===workspaceId);
    if(!row||!workspaceMoveTargets(row.profile).includes(to))throw Error('This workspace or destination has changed. Cancel and choose it again.');
    $('workspaceMoveSource').value=workspaceId;chooseWorkspace();$('workspaceMoveTarget').value=to;
    $('workspaceMoveForm').hidden=false;$('workspaceMoveReview').hidden=false;
    $('workspaceMoveBlockers').hidden=true;
    await previewWorkspaceMove();
  });
}

const profileTools={draft:null,plan:null,busy:false,epoch:0};
const displayProfile=row=>row?.label||row?.profile||'';
const profileRow=id=>registry?.profiles.find(row=>row.profile===id)??rows.find(row=>row.profile===id);
const profileDisplay=id=>displayProfile(profileRow(id))||id;
const profileToolsAllowed=()=>online&&viewer?.local===true&&may('profiles');
const bringChoices=target=>(atlas?.items??[]).filter(row=>typeof row.workspaceId==='string'&&row.profile!==target);
function placeOptions(select,target){
  const selected=select.value, choices=bringChoices(target), key=JSON.stringify(choices.map(row=>[row.name,row.path,row.profile,row.workspaceId]));
  if(select.dataset.key===key)return;
  select.dataset.key=key;
  select.replaceChildren(new Option('Choose a workspace',''),...choices.map(row=>new Option(`${row.name??row.path} — currently in ${profileDisplay(row.profile)}`,row.workspaceId)));
  if(choices.some(row=>row.workspaceId===selected))select.value=selected;
}
function profileToolError(text=''){const el=$('profileToolsError');el.hidden=!text;put(el,text);}
function paintProfileTool(ref,row,detail,frozen){
  const allowed=viewer?.local===true&&may('profiles')&&row.role==='work';
  ref.profileWorkspaceTools.hidden=!allowed||detail?.can?.addWorkspace!==true&&!may('moveWorkspaces');
  ref.workspaceAdd.hidden=detail?.can?.addWorkspace!==true;ref.workspaceBring.hidden=!may('moveWorkspaces');
  ref.workspaceAdd.disabled=frozen||!atlas?.revision;ref.workspaceBring.disabled=frozen||!atlas?.revision||!bringChoices(row.profile).length;
  ref.renameLabel.hidden=!allowed||detail?.can?.renameLabel!==true;ref.renameLabel.disabled=frozen;
  const shelf=shelves.get(row.profile);
  ref.localPluginPanel.hidden=!allowed||detail?.can?.reuseLocalBundle!==true||detail.can.editBundles!==true||shelf?.localUnavailable===true;
  if(!ref.localPluginPanel.hidden&&ref.localPluginPanel.open&&shelf?.localItems)paintLocalBundles(row.profile,shelf,detail);
}
function paintLocalBundles(profile,shelf,detail){
  const {ref}=shelf, own=Array.isArray(detail?.bundles)?detail.bundles:[];
  const options=shelf.localItems.filter(item=>typeof item.sourceId==='string'&&!own.some(row=>row.id===item.id&&row.version===item.version));
  const groups=options.map(item=>({item,here:own.find(row=>row.id===item.id)?.version,profiles:(item.profiles??[]).filter(id=>id!==profile).map(profileDisplay)}));
  const key=JSON.stringify(groups);if(shelf.localKey===key)return;shelf.localKey=key;
  put(ref.localPluginStatus,groups.length?'Choose a version to review before changing this profile.':'No other local versions to review. You can still enter an npm package or file.');
  ref.localPluginRows.replaceChildren(...groups.map(({item,here,profiles})=>{
    const row=document.createElement('li'), main=document.createElement('div'), title=document.createElement('p'), where=document.createElement('p'), button=document.createElement('button');
    row.className='row';main.className='row-id';title.className='row-name';where.className='row-line';title.textContent=here?item.id:`${item.id} ${item.version}`;
    where.textContent=here?`${here} here · ${item.version} ${profiles.length?`in ${profiles.join(', ')}`:'available locally'}`:
      profiles.length?`Installed in ${profiles.join(', ')}`:'Available locally';
    button.type='button';button.className='button button-small';button.textContent=here?'Review update':'Review';
    button.setAttribute('aria-label',`${button.textContent} ${item.id} ${item.version}`);
    button.onclick=()=>{
      const live=inventories.get(profile);
      if(profileToolsAllowed()&&may('upgradeImpact')&&live?.can?.editBundles&&!live.bundles?.some(row=>row.id===item.id&&row.version===item.version))
        void reviewImpact({kind:'bundle',profile,sourceId:item.sourceId,expectedRevision:revisionOf(profile)});
    };
    main.append(title,where);row.append(main,button);return row;
  }));
}
async function localBundles(profile){
  const shelf=shelves.get(profile), {ref}=shelf??{};
  if(!profileToolsAllowed()||!shelf||!ref.localPluginPanel.open||shelf.localLoading)return;
  shelf.localLoading=true;shelf.localItems=null;shelf.localKey=null;
  put(ref.localPluginStatus,'Reading locally available plugins…');ref.localPluginRows.replaceChildren();
  try{
    const r=await get(`profiles/${encodeURIComponent(profile)}/local-bundles`), body=await r.json();
    if(shelves.get(profile)!==shelf||!profileToolsAllowed())return;
    if(r.status===403||r.status===404){shelf.localUnavailable=true;ref.localPluginPanel.open=false;ref.localPluginPanel.hidden=true;return;}
    if(!r.ok||!Array.isArray(body?.items))throw Error(refusal(body,'The Hub could not read local plugins.'));
    shelf.localItems=body.items;paintLocalBundles(profile,shelf,inventories.get(profile));
  }catch(e){put(ref.localPluginStatus,e.message);}finally{shelf.localLoading=false;}
}
function wireProfileShelf(shelf,profile){
  const {ref}=shelf;
  ref.workspaceAdd.onclick=()=>openProfileTools('add',profile);
  ref.workspaceBring.onclick=()=>openProfileTools('bring',profile);
  ref.renameLabel.onclick=()=>openProfileTools('rename',profile);
  ref.localPluginPanel.addEventListener('toggle',()=>{if(ref.localPluginPanel.open)void localBundles(profile);});
}
// This is a UX hint only. Server review still validates canonical paths,
// ownership, exact revisions, and the profiles that must stop.
const sameWorkspacePath=(a,b)=>{
  const clean=s=>s.trim().replace(/[\\/]+$/,'');
  const win=/^(?:[a-z]:|\\\\)/i.test(a)&&/^(?:[a-z]:|\\\\)/i.test(b);
  return win?clean(a).replaceAll('\\','/').toLowerCase()===clean(b).replaceAll('\\','/').toLowerCase():clean(a)===clean(b);
};
const existingWorkspace=(path,data=atlas)=>path&&(data?.items??[]).find(row=>typeof row.path==='string'&&sameWorkspacePath(row.path,path));
const createFolderConflict=()=>$('createWorkspaceMode').value==='add'&&existingWorkspace($('createWorkspaceFolder').value);
function paintCreateWorkspace(){
  const box=$('createWorkspace'), allowed=viewer?.local===true&&(may('addWorkspace')||may('moveWorkspaces'));
  box.hidden=!allowed;
  if(!allowed)return;
  $('createWorkAddOption').disabled=!may('addWorkspace');$('createWorkBringOption').disabled=!may('moveWorkspaces')||!bringChoices(null).length;
  const mode=$('createWorkspaceMode').value, conflict=createFolderConflict(), useMove=$('createWorkspaceUseMove');
  useMove.hidden=!conflict||!may('moveWorkspaces');
  useMove.onclick=()=>{if(!conflict||!may('moveWorkspaces'))return;$('createWorkspaceMode').value='bring';placeOptions($('createWorkspaceChoice'),null);$('createWorkspaceChoice').value=conflict.workspaceId;paintSourceCreate();};
  $('createWorkspaceFolder').oninput=paintSourceCreate;
  $('createWorkspaceFolderWrap').hidden=mode!=='add';$('createWorkspaceChoiceWrap').hidden=mode!=='bring';
  $('createWorkspaceFolder').required=mode==='add';$('createWorkspaceChoice').required=mode==='bring';
  const keep=(conflict||mode==='bring')&&bootstrap.data?.moveNewProfileRequiresKeep===true?' Move to a new profile first requires “Keep this setup”, which ends Undo of the multi-profile switch.':'';
  put($('createWorkspaceNote'),(conflict?`Already a workspace in ${profileDisplay(conflict.profile)}. Use Move instead; the current instance briefly restarts if it is running.`:mode==='bring'?'Move an existing workspace. Its current instance briefly restarts if it is running. Review the move after creating the profile.':
    mode==='add'?'Adds a new folder without moving an existing workspace. Review it after creating the profile.':'Optional. You can assign a workspace after creating the profile.')+keep);
  if(mode==='bring')placeOptions($('createWorkspaceChoice'),null);
}
function createWorkspaceIntent(){
  if($('createWorkspace').hidden)return null;
  const mode=$('createWorkspaceMode').value;
  return mode==='add'&&may('addWorkspace')?{mode,path:$('createWorkspaceFolder').value.trim()}:
    mode==='bring'&&may('moveWorkspaces')?{mode,workspaceId:$('createWorkspaceChoice').value}:null;
}
async function openCreatedWorkspace(profile,intent){
  if(!intent)return;
  try{
    const result=await get('profiles'), data=result.ok?await result.json():null;
    const spaces=await get('workspaces'), fresh=spaces.ok?await spaces.json():null;
    if(!profileToolsAllowed()||!data?.profiles?.some(row=>row.profile===profile)||!Array.isArray(fresh?.items))throw Error('The new profile or workspace list could not be read back. Assign the workspace from Profiles after refreshing.');
    registry=data;atlas=fresh;paint();const found=intent.mode==='add'?existingWorkspace(intent.path,fresh):null;
    if(found){if(!may('moveWorkspaces'))throw Error(`This workspace belongs to ${profileDisplay(found.profile)}; use Move when available.`);openProfileTools('bring',profile,{workspaceId:found.workspaceId});}
    else openProfileTools(intent.mode,profile,intent);
  }catch(e){bootText($('profileFlash'),`Profile created. ${e.message}`);}
}
function openProfileTools(mode,profile,seed={}){
  const dialog=$('profileToolsDialog'), detail=inventories.get(profile), rename=mode==='rename', bring=mode==='bring';
  if(!profileToolsAllowed()||dialog.open||profileTools.busy||profileRow(profile)?.role!=='work')return;
  if(rename?detail?.can?.renameLabel!==true:!atlas?.revision||!(bring?may('moveWorkspaces'):may('addWorkspace')||detail?.can?.addWorkspace===true))return;
  profileTools.draft={mode,profile,revision:rename?detail.revision:null};profileTools.plan=null;profileToolError();$('profileToolsKeep').hidden=true;
  const input=$('profileToolsText'), select=$('profileToolsPlace'), title=profileDisplay(profile);
  $('profileToolsForm').hidden=false;$('profileToolsReview').hidden=true;
  $('profileToolsTextWrap').hidden=bring;$('profileToolsPlaceWrap').hidden=!bring;
  input.required=!rename&&!bring;select.required=bring;input.maxLength=rename?64:2000;
  put($('profileToolsTitle'),rename?'Change display name':bring?'Bring an existing workspace':'Add a folder');
  put($('profileToolsIntro'),rename?`Only the name shown in Hub changes. The profile ID stays ${profile}.`:bring?`Move an existing workspace into ${title}.`:`Add a folder to ${title} without moving one from another profile.`);
  put($('profileToolsTextLabel'),rename?'Display name':'Folder path');input.value=rename?detail.label??'':seed.path??'';
  input.placeholder=rename?profile:'Full folder path';
  if(bring){placeOptions(select,profile);select.value=seed.workspaceId??'';}
  const next=$('profileToolsNext');put(next,rename?'Save name':'Review');next.disabled=false;next.hidden=false;
  dialog.showModal();(bring?select:input).focus();
}
async function applyProfileToolsReview(){
  const d=profileTools.draft,p=profileTools.plan;
  if(!p||!d)return;
  if(p.revision!==atlas?.revision){profileToolError('Workspace assignments changed. Close this review and try again.');return;}
  const to=d.profile;profileTools.plan=null;$('profileToolsNext').disabled=true;
  const say=message=>profileToolError(message);
  const done=await submit(d.mode==='bring'?'workspaces/move':'workspaces/add',{planId:p.id,confirm:true},(message,reason)=>{
    if(workspaceKeepRequired(reason)&&$('profileToolsDialog').open)offerProfileWorkspaceKeep(d,p.workspaceId,p.path);
    else say(message);
  });
  if(!done)return;
  try{
    const r=await get('workspaces'), fresh=r.ok?await r.json():null;
    if(!Array.isArray(fresh?.items)||!fresh.items.some(item=>item.profile===to&&(p.workspaceId?item.workspaceId===p.workspaceId:item.path===p.path)))throw Error();
    atlas=fresh;paintAtlas();$('profileToolsDialog').close();
    const routing=d.mode==='add'&&bootstrap.data?.keptWebCopies?' Web hides this folder’s sessions after Web restarts.':'';
    tell(to,`Workspace now opens in ${profileDisplay(to)}.${routing}`);
    $('createWorkspaceMode').value='';$('createWorkspaceFolder').value='';$('createWorkspaceChoice').value='';paintCreateWorkspace();
  }catch{say('The Hub finished the change, but the new workspace assignment could not be verified. Refresh before trying again.');}
}
async function profileToolsSubmit(){
  const d=profileTools.draft, dialog=$('profileToolsDialog'), next=$('profileToolsNext');
  if(!d||!profileToolsAllowed()||profileTools.busy)return;
  profileTools.busy=true;next.disabled=true;profileToolError();
  const epoch=profileTools.epoch;
  try{
    if(profileTools.plan){await applyProfileToolsReview();return;}
    const to=d.profile, text=$('profileToolsText').value.trim();
    if(d.mode==='rename'){
      if(!d.revision||inventories.get(to)?.can?.renameLabel!==true)return;
      if(revisionOf(to)!==d.revision)throw Error('The profile changed. Close this form and review its display name again.');
      const r=await call(`profiles/${encodeURIComponent(to)}/label`,{label:text||null,expectedRevision:d.revision});
      if(!r.ok)throw Error(refusal(r.body,'The display name could not be saved.'));
      if(r.body?.profile?.profile!==to)throw Error('The Hub did not confirm the display name.');
      inventories.set(to,r.body.profile);slowAt=0;dialog.close();void refresh();return;
    }
    const bring=d.mode==='bring', prior=bring?bringChoices(to).find(item=>item.workspaceId===$('profileToolsPlace').value):null, revision=atlas?.revision;
    if(!revision||bring&&!prior||!bring&&!text)return;
    const response=await call(bring?'workspaces/move/preview':'workspaces/add/preview',bring?{workspaceId:prior.workspaceId,from:prior.profile,to,expectedRevision:revision}:{profile:to,path:text,expectedRevision:revision}),p=response.body;
    if(epoch!==profileTools.epoch||!dialog.open)return;
    if(workspaceKeepRequired(p)||(Array.isArray(p?.blockers)&&p.blockers.some(workspaceKeepRequired))){offerProfileWorkspaceKeep(d,prior?.workspaceId,text);return;}
    if(!response.ok){profileToolError(workspaceReviewIssue(p,'WORKSPACE_REVIEW_UNREACHABLE'));return;}
    if(revision!==atlas?.revision){profileToolError(workspaceReviewIssue(null,'STALE_REVISION'));return;}
    if(!isWorkspaceReview(p)||(bring?(p.from!==prior.profile||p.to!==to):p.profile!==to)){profileToolError(workspaceReviewIssue(null,'WORKSPACE_REVIEW_RESPONSE_INVALID'));return;}
    const blockers=p.blockers.map(x=>workspaceReviewIssue(x));
    $('profileToolsForm').hidden=true;$('profileToolsReview').hidden=false;
    put($('profileToolsTitle'),bring?'Review workspace move':'Review folder assignment');
    put($('profileToolsIntro'),bring?`${profileDisplay(prior.profile)} → ${profileDisplay(to)}`:`Add a new workspace to ${profileDisplay(to)}.`);
    cutoverList($('profileToolsReview'),[p.path,...(p.profilesToStop?.length?[`The Hub will briefly stop ${p.profilesToStop.map(profileDisplay).join(' and ')}.`]:[]),...(!bring&&!p.profilesToStop?.length&&p.requiresStop===true?[`The Hub will briefly stop ${profileDisplay(to)}.`]:[]),...blockers]);
    next.hidden=p.canApply!==true||!!blockers.length;
    if(!next.hidden){profileTools.plan={id:p.planId,path:p.path,workspaceId:prior?.workspaceId,revision};put(next,bring?'Move workspace':'Add folder');}
    $('profileToolsBack').focus();
  }catch(e){if(epoch===profileTools.epoch&&dialog.open)profileToolError(d.mode==='rename'?e.message:workspaceReviewIssue(null,'WORKSPACE_REVIEW_UNREACHABLE'));}
  finally{profileTools.busy=false;next.disabled=$('profileToolsForm').hidden&&!profileTools.plan;}
}
function offerProfileWorkspaceKeep(draft,workspaceId,path){
  const dialog=$('profileToolsDialog');profileTools.plan=null;
  $('profileToolsForm').hidden=$('profileToolsReview').hidden=$('profileToolsNext').hidden=true;
  showWorkspaceKeep($('profileToolsKeep'),dialog,profileToolError,async()=>{
    if(profileTools.draft!==draft)return;
    if(workspaceId){
      placeOptions($('profileToolsPlace'),draft.profile);
      $('profileToolsPlace').value=workspaceId;
      if(!$('profileToolsPlace').value)throw Error('This workspace is no longer available to move. Refresh and choose another workspace.');
    }else $('profileToolsText').value=path;
    $('profileToolsForm').hidden=$('profileToolsNext').hidden=false;
    put($('profileToolsNext'),'Review');
    await profileToolsSubmit();
  });
}
function wireProfileTools(){
  const dialog=$('profileToolsDialog');
  $('profileToolsForm').onsubmit=e=>{e.preventDefault();void profileToolsSubmit();};
  $('profileToolsNext').onclick=e=>{if(profileTools.plan){e.preventDefault();void profileToolsSubmit();}};
  $('profileToolsBack').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{profileTools.epoch++;profileTools.draft=null;profileTools.plan=null;});
  $('createWorkspaceMode').onchange=paintCreateWorkspace;
}

wireProfileTools();
wireProfileSetup();
wireImpact();
wireWorkspaceMove();
wireDreamOwner();
$('hubHost').textContent=location.host;
void refresh();
setInterval(refresh,2500);
setInterval(()=>{if(online&&rows.some(row=>row.status==='BACKOFF'))paint();},1000);
document.addEventListener('visibilitychange',refresh);
