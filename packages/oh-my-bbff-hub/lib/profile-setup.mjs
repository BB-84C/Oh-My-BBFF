import {createHash,randomUUID} from 'node:crypto';
import {lstat,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {isInstanceProfile,isV2} from './state.mjs';
import {keptWebLayout} from './bootstrap-topology.mjs';

const base='/api/v1/profile-setup', bbffUnavailable='Available after the next Oh-My-BBFF release';
const bUnavailable='Copy and reset is unavailable until backup and restore have been verified.';
const err=(code,message=code,status=409)=>Object.assign(Error(message),{code,status});
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const shape=(v,...keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const opaque=v=>typeof v==='string'&&v.length>0&&v.length<=128;
export const approvedBootstrapRecycleExit=76;
export async function committedBootstrapReload(paths,expected){
  const file=join(paths.run,'profile-setup.json'), st=await lstat(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>2*1024*1024)return false;
  const record=JSON.parse(await readFile(file,'utf8')), op=record?.lastOperation;
  if(record?.schema!==1||op?.state!=='succeeded'||!/^[a-f0-9-]{36}$/.test(op.id??'')||expected&&(op.id!==expected.operationId||op.kind!==expected.action))return false;
  return op.kind==='configure'?record.state==='ready'&&isInstanceProfile(record.templateProfile)&&isInstanceProfile(record.escapeProfile)&&record.templateProfile!==record.escapeProfile&&!!record.undo:
    op.kind==='undo'&&record.state==='first-run'&&record.templateProfile===null&&record.escapeProfile===null&&record.undo===null;
}
const safeCode=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_-]{1,63}$/.test(value)?value:null;
const causeDetail=e=>e?.cause?{code:safeCode(e.cause.code)??'NATIVE_READBACK_ERROR',
  detail:typeof e.cause.startDetail==='string'?e.cause.startDetail.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,180):
    typeof e.step==='string'&&/^[a-z-]{1,32}$/.test(e.step)?`Failed during ${e.step}.`:'The native verification did not complete.'}:null;
const diagnostics=e=>{const cause=causeDetail(e);return {code:e?.status?e.code:'PROFILE_UNAVAILABLE',message:e?.status?e.message:'The profile operation could not be verified.',...(Array.isArray(e?.rowIds)?{rowIds:e.rowIds}:{}),...(cause?{cause}:{})};};
const revisionState=s=>[s.schemaVersion,s.profile,s.topology,s.escapeProfile,s.defaultWorkProfile,Object.entries(s.instances).map(([k,x])=>[k,x.publicPort,x.autoStart,x.desired,x.launch?.generation??null])];

/** The optional UI workflow never falls through to a legacy mutation route. */
export function makeProfileSetup({paths,run,snapshot,preflightEscape,configure,undo,created,reservePort=()=>null,adopt,adoptionBlocker=()=>null,canCopyReset=()=>false,provisionRecovery,failedCreate=()=>{},reload=()=>{},exclusive=fn=>fn(),selectPackages=async()=>null,now=Date.now}){
  const file=join(paths.run,'profile-setup.json'), plans=new Map(), sources=new Map();
  let pending=null, newest=null;
  async function read(){
    try{
      const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>2*1024*1024)throw err('PROFILE_SETUP_REPAIR_REQUIRED');
      const r=JSON.parse(await readFile(file,'utf8'));if(r.schema!==1||!['first-run','ready','repair-needed'].includes(r.state))throw err('PROFILE_SETUP_REPAIR_REQUIRED');return r;
    }catch(e){if(e.code==='ENOENT')return {schema:1,state:'first-run',templateProfile:null,escapeProfile:null,undo:null,lastOperation:null};if(e.status)throw e;throw err('PROFILE_SETUP_REPAIR_REQUIRED');}
  }
  const save=r=>writeFileAtomic(file,JSON.stringify(r)+'\n');
  async function source(name,{force=false}={}){
    let stamp;try{stamp=await run(['profiles','bootstrap-source-stamp',name]);}catch{}
    const cached=sources.get(name);
    if(!force&&cached&&stamp!==undefined&&stamp===cached.stamp)return cached.value;
    let value;
    try{const x=JSON.parse(await run(['profiles','bootstrap-source',name]));if(typeof x.seal!=='string')throw Error('Missing preimage');value={seal:x.seal};}
    catch(e){value={reason:e.status?e.message:'The source profile could not be verified.',rowIds:e.rowIds??[]};}
    sources.set(name,{stamp,value});return value;
  }
  async function facts({force=false}={}){
    const record=await read(), s=snapshot(), inv=JSON.parse(await run(['profiles','list'])), packages=await selectPackages({refresh:force}).catch(()=>null), bbffVersion=packages?.umbrella??null;
    if(!Array.isArray(inv.names)||!Array.isArray(inv.profiles))throw err('PROFILE_UNAVAILABLE','Native profiles are unavailable.',503);
    const discovered=inv.profiles.filter(p=>p?.isWeb&&isInstanceProfile(p.name)), registered=isV2(s)&&s.topology.phase==='partitioned';
    const state=record.state==='repair-needed'||['configure','undo'].includes(record.lastOperation?.kind)&&record.lastOperation.state==='pending'&&!pending?'repair-needed':registered?'ready':record.state;
    const escape=registered?s.escapeProfile:record.escapeProfile, template=record.templateProfile??(registered?s.defaultWorkProfile:null);
    const available=[...discovered,...inv.names.filter(name=>isInstanceProfile(name)&&s.profiles?.[name]?.unverified&&!discovered.some(p=>p.name===name)).map(name=>({name}))].filter(p=>p.name!==escape);
    const profiles=await Promise.all(available.map(async p=>{
      const interrupted=record.lastOperation?.kind==='create'&&record.lastOperation.state==='pending'&&pending?.kind!=='create'&&record.lastOperation.profile===p.name;
      const verified=s.profiles?.[p.name]?.unverified||interrupted?{reason:'This profile was not fully created. Inspect or repair its files before using it.',rowIds:[]}:await source(p.name,{force});
      return {name:p.name,canAdopt:!!adopt&&!adoptionBlocker(p.name)&&!s.instances[p.name]&&(s.profiles?.[p.name]?.unverified===true||interrupted),canUseAsSource:!!verified.seal,canMarkTemplate:!!verified.seal,...(verified.reason?{unavailableReason:verified.reason,rowIds:verified.rowIds}:{}),seal:verified.seal??null};
    }));
    const existingWeb=available.some(p=>p.name==='web')?'web':null;
    const used=new Set([...inv.names,...Object.keys(s.instances)].map(x=>x.toLowerCase()));
    const reserve=name=>{for(let i=1;i<=100;i++){const n=i===1?name:`${name}-${i}`;if(!used.has(n)){used.add(n);return n;}}throw err('PROFILE_NAME_UNAVAILABLE');};
    const recovery=state==='first-run'?reserve('recovery'):null, clean=state==='first-run'?reserve('work-template'):null;
    const revision=hash([record.state,template,escape,record.undo?.receiptId??null,revisionState(s),inv.names.slice().sort(),profiles.map(x=>[x.name,x.seal,x.canAdopt,x.unavailableReason,x.rowIds]),packages]);
    const choices=state!=='first-run'?[]:[
      ...(existingWeb?[{id:'keep-web',template:existingWeb,escape:recovery,canPreview:!pending},{id:'copy-reset-web',template:'work-template',escape:existingWeb,canPreview:canCopyReset(s)&&!pending,unavailableReason:bUnavailable}]:[]),
      {id:'clean-bbff',template:clean,escape:recovery,canPreview:!!bbffVersion&&!pending,bbffVersion,...(!bbffVersion?{unavailableReason:bbffUnavailable}:{})}
    ];
    return {record,s,inv,revision,state,existingWeb,templateProfile:template,escapeProfile:escape,profiles,choices,packages,bbffVersion,
      recommendedChoice:existingWeb?'keep-web':'clean-bbff'};
  }
  async function get(){
    const f=await facts(), ready=f.state==='ready'&&!pending, available=f.choices.some(c=>c.canPreview), receipt=f.record.undo;
    return {revision:f.revision,state:f.state,multiProfile:f.s.topology?.phase==='partitioned',keptWebCopies:keptWebLayout(f.s),moveNewProfileRequiresKeep:f.s.topology?.phase==='partitioned'&&f.s.topology.kept!==true,existingWeb:f.existingWeb,templateProfile:f.templateProfile,escapeProfile:f.escapeProfile,recommendedChoice:f.recommendedChoice,choices:f.choices,
      profiles:f.profiles.map(({seal,...p})=>p),cleanSources:{dsh:true,'dsh-bbff':!!f.bbffVersion,bbffVersion:f.bbffVersion},
      can:{preview:available,create:ready,setTemplate:ready},undo:receipt?{receiptId:receipt.receiptId,backupVerified:true,canPreview:ready}:null,
      lastOperation:pending??newest??f.record.lastOperation};
  }
  const stale=(f,expected)=>{if(f.revision!==expected)throw err('STALE_REVISION','Profile setup changed. Reopen the review.');};
  function eligible(f,name){
    const p=f.profiles.find(x=>x.name===name);
    if(!p)throw err('SOURCE_UNAVAILABLE','Choose an existing eligible Web profile.');
    if(!p.canUseAsSource)throw Object.assign(err('SOURCE_BLOCKED',p.unavailableReason),{rowIds:p.rowIds});
    return p;
  }
  async function preview(input,viewer){
    if(!(shape(input,'action','choice','expectedRevision')&&input.action==='configure'||shape(input,'action','receiptId','expectedRevision')&&input.action==='undo')||!opaque(input.expectedRevision))throw err('BAD_REQUEST','Invalid profile setup preview.',400);
    if(pending)throw err('ACTION_PENDING');
    const f=await facts({force:true});stale(f,input.expectedRevision);
    let p, blocks=[];
    if(input.action==='configure'){
      p=f.choices.find(x=>x.id===input.choice);
      if(!p||f.state!=='first-run')throw err('CHOICE_UNAVAILABLE','This setup choice is unavailable.');
      if(p.id==='copy-reset-web')throw err('USE_SWITCH_REVIEW','Use the switch review to copy and reset Web.');
      if(!p.canPreview)blocks.push({label:'Unavailable',message:p.unavailableReason});
      if(p.canPreview){const why=await preflightEscape(f.s);if(why)blocks.push({label:'Current instance',message:why});}
    }else{
      const stored=f.record.undo;
      if(f.state!=='ready'||!stored||stored.receiptId!==input.receiptId)throw err('UNDO_CONFLICT','There is no verified setup to undo.');
      p={template:f.templateProfile,escape:f.escapeProfile};
      const why=await preflightEscape(f.s,stored);if(why)blocks.push({label:'Current instance',message:why});
    }
    const planId=randomUUID(), expiresAt=now()+120_000;
    for(const [id,old] of plans)if(old.expiresAt<=now())plans.delete(id);
    if(plans.size>=128)throw err('ACTION_PENDING');
    const canApply=blocks.length===0;
    if(canApply)plans.set(planId,{action:input.action,choice:p,revision:f.revision,session:hash(viewer.session),expiresAt});
    return {planId,action:input.action,...(p.id?{choice:p.id}:{}),template:p.template,escape:p.escape,existingWeb:f.existingWeb,
      disposition:input.action==='undo'?'restore-backup':'unchanged',backups:input.action==='undo'?[{purpose:'undo-setup',profile:p.escape,verified:true}]:[],
      changes:input.action==='undo'?[{label:'Previous setup',text:'Restore the earlier Hub profile markings and escrow the new unused profiles.'}]:[{label:'Existing Web',text:'Web stays on its current address; start it when ready. Its profile and data are unchanged.'},{label:'Recovery',text:'Create a separate clean recovery profile.'}],
      blockers:blocks,canApply,expiresAtUtc:new Date(expiresAt).toISOString()};
  }
  function queue(kind,fn,profile,source){
    if(pending)throw err('ACTION_PENDING');
    const value={id:randomUUID(),kind,state:'pending',error:null,...(profile?{profile}:{}),...(source?{source}:{})};pending=value;
    void Promise.resolve().then(()=>exclusive(()=>withFileLock(file,async()=>{
      const record=await read();
      try{
        const {reload:restart,...next}=await fn(record,value), completed={...value,state:'succeeded'};
        sources.clear();
        await save({...next,lastOperation:completed});newest=completed;
        if(restart)setImmediate(()=>reload({operationId:value.id,action:kind}));
      }catch(error){
        value.state='failed';value.error=diagnostics(error);newest={...value};
        if(kind==='create'&&error.partial)await failedCreate(profile,source);
        await save({...await read(),...(error.partial&&kind!=='create'?{state:'repair-needed'}:{}),lastOperation:newest});
      }
    }))).catch(error=>{newest={...value,state:'failed',error:diagnostics(error)};}).finally(()=>{pending=null;});
    return {operationId:value.id};
  }
  async function apply(input,viewer){
    if(!shape(input,'planId','confirm')||input.confirm!==true||!opaque(input.planId))throw err('BAD_REQUEST','Explicit setup confirmation is required.',400);
    if(pending)throw err('ACTION_PENDING');
    const plan=plans.get(input.planId);if(!plan||plan.session!==hash(viewer.session)||plan.expiresAt<=now())throw err('STALE_PLAN','Review the profile setup again.');
    plans.delete(input.planId);
    return queue(plan.action,async(record,value)=>{
      const f=await facts({force:true});if(f.revision!==plan.revision||plan.expiresAt<=now())throw err('STALE_PLAN','The profile setup changed. Review it again.');
      const why=await preflightEscape(f.s,plan.action==='undo'?record.undo:null);if(why)throw err('PROFILE_BUSY',why);
      if(plan.action==='undo'){
        await undo(record.undo,()=>save({...record,lastOperation:value}));
        return {schema:1,state:'first-run',templateProfile:null,escapeProfile:null,undo:null,reload:true};
      }
      const p=plan.choice, dest=[];
      async function create(name,kind){
        const x=JSON.parse(await run(['profiles','bootstrap-create',name,kind,'','',f.bbffVersion??'']));
        if(x.name!==name||!opaque(x.seal))throw Object.assign(err('PROFILE_READBACK_FAILED'),{partial:true});dest.push(x);
      }
      await save({...record,lastOperation:value,prepared:{before:f.s,choice:p}});
      try{
        if(p.id==='clean-bbff')await create(p.template,'clean-dsh-bbff');
        await create(p.escape,'recovery');
        if(await provisionRecovery?.(p.escape,f.packages?.release))dest.at(-1).seal=await run(['profiles','bootstrap-escrow-seal',p.escape]);
        const stamp=await configure(p,f.s);
        return {...record,state:'ready',templateProfile:p.template,escapeProfile:p.escape,undo:{receiptId:randomUUID(),before:f.s,after:stamp,created:dest},reload:true};
      }catch(error){if(dest.length)error.partial=true;throw error;}
    });
  }
  async function template(input){
    if(!shape(input,'profile','expectedRevision')||!isInstanceProfile(input.profile)||!opaque(input.expectedRevision))throw err('BAD_REQUEST','Invalid template selection.',400);
    const first=await facts();stale(first,input.expectedRevision);if(first.state!=='ready')throw err('SETUP_REQUIRED');eligible(first,input.profile);
    return queue('template',async record=>{const live=await facts({force:true});stale(live,input.expectedRevision);eligible(live,input.profile);return {...record,templateProfile:input.profile};});
  }
  async function create(input){
    if(!shape(input,'profile','source','expectedRevision')||!isInstanceProfile(input.profile)||!opaque(input.expectedRevision)||!(shape(input.source,'kind','profile')&&input.source.kind==='profile'&&isInstanceProfile(input.source.profile)||shape(input.source,'kind')&&['clean-dsh','clean-dsh-bbff'].includes(input.source.kind)))throw err('BAD_REQUEST','Invalid profile creation request.',400);
    const first=await facts({force:true});if(first.state!=='ready')throw err('SETUP_REQUIRED');
    if(input.source.kind==='clean-dsh-bbff'&&!first.bbffVersion)throw err('BBFF_NOT_AVAILABLE',bbffUnavailable);
    if(input.source.kind==='profile')eligible(first,input.source.profile);
    stale(first,input.expectedRevision);
    const available=f=>{if([...f.inv.names,...Object.keys(f.s.instances)].some(x=>x.toLowerCase()===input.profile.toLowerCase()))throw err('PROFILE_EXISTS','That profile name is already in use.');};
    available(first);
    return queue('create',async(record,value)=>{
      const live=await facts({force:true});available(live);
      // A source changed since the page opened: surface a concrete hazard first.
      const original=input.source.kind==='profile'?eligible(live,input.source.profile):null;stale(live,input.expectedRevision);
      await save({...record,lastOperation:value});
      const kind=original&&keptWebLayout(live.s)?'isolated-copy':input.source.kind;
      const allocation=await reservePort(input.profile,input.source);
      const result=JSON.parse(await run(['profiles','bootstrap-create',input.profile,kind,input.source.profile??'',original?.seal??'',live.bbffVersion??'']));
      try{if(result.name!==input.profile)throw err('PROFILE_READBACK_FAILED');await created(input.profile,input.source,allocation?.port);if(allocation?.dynamic)value.dynamicPort=allocation.port;if(result.drift)value.warning={code:'SOURCE_COMPOSITION_DRIFT',message:'The new profile resolved a different plugin set or version than the source.',...result.drift};}
      catch(error){error.partial=true;throw error;}
      return record;
    },input.profile,input.source);
  }
  async function adoptCreate(input){
    if(!adopt||!shape(input,'profile','expectedRevision')||!isInstanceProfile(input.profile)||!opaque(input.expectedRevision))throw err('BAD_REQUEST','Review the incomplete profile first.',400);
    const block=()=>{const code=adoptionBlocker(input.profile);if(code)throw err(code,'Finish recovering this profile or its workspace move before adopting it.');};
    block();const first=await facts({force:true});block();stale(first,input.expectedRevision);
    if(!first.profiles.some(p=>p.name===input.profile&&p.canAdopt))throw err('NOT_FOUND','This profile is not pending verification.',404);
    return queue('adopt',async(record,value)=>{
      const live=await facts({force:true});block();stale(live,input.expectedRevision);
      const key=input.profile, interrupted=record.lastOperation?.kind==='create'&&record.lastOperation.profile===key&&record.lastOperation.state==='pending';
      if(live.s.instances[key]||!(live.s.profiles?.[key]?.unverified||interrupted)||!live.inv.names.includes(key))throw err('NOT_FOUND','This profile is not pending verification.',404);
      const source=live.s.profiles?.[key]?.bootstrapSource??(interrupted?record.lastOperation.source:undefined);
      if(interrupted)await failedCreate(key,source);
      const allocation=await adopt(key,source);if(allocation?.dynamic)value.dynamicPort=allocation.port;
      return record;
    },input.profile);
  }
  return {async recoverInterrupted(){
    const r=await read(), op=r.lastOperation;
    if(op?.kind!=='create'||op.state!=='pending'||!isInstanceProfile(op.profile)||snapshot().instances[op.profile])return;
    const inv=JSON.parse(await run(['profiles','list']));
    if(inv.names.includes(op.profile))await failedCreate(op.profile,op.source);
  },templateProfile:async()=>((await read()).templateProfile??snapshot().defaultWorkProfile??null),isTopologyCommit:()=>pending?.kind==='configure'||pending?.kind==='undo',async call({method,path,viewer,body}){
    const adding=path==='/api/v1/profiles'&&method==='POST';
    if(!adding&&path!==base&&!path.startsWith(base+'/'))return null;
    if(!viewer.local)return adding?null:[403,{code:'LOCAL_ONLY'}];
    try{
      if(method==='GET'&&path===base)return [200,await get()];
      if(method!=='POST')return [404,{code:'NOT_FOUND'}];
      const input=await body();
      if(adding)return input&&Object.hasOwn(input,'source')?[202,await create(input)]:null;
      if(path===base+'/adopt'){if(viewer.managementGrant)throw err('LOCAL_ONLY','Use the local Hub browser.',403);return [202,await adoptCreate(input)];}
      if(path===base+'/preview')return [200,await preview(input,viewer)];
      if(path===base+'/apply')return [202,await apply(input,viewer)];
      if(path===base+'/template')return [202,await template(input)];
      return [404,{code:'NOT_FOUND'}];
    }catch(error){return [error.status??503,diagnostics(error)];}
  }};
}
