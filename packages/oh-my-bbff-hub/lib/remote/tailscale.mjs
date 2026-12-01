import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {lstat,readFile,unlink} from 'node:fs/promises';
import {writeFileAtomic} from '../atomic.mjs';

const exec=promisify(execFile);
const cli=async args=>(await exec('tailscale',args,{windowsHide:true,timeout:7000,maxBuffer:2**20})).stdout;
const error=(code)=>Object.assign(Error(code),{code});
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const canonical=x=>Array.isArray(x)?x.map(canonical):object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const fingerprint=x=>createHash('sha256').update(JSON.stringify(canonical(x))).digest('hex');
const exact=(a,b)=>fingerprint(a)===fingerprint(b);
export function tailscaleControl(plan,{snapshotDir,run=cli,now=Date.now}={}){
  const rows=Object.entries(plan??{}).map(([role,row])=>{
    const url=`https://${row.authority}`, parsed=new URL(url), port=parsed.port||'443';
    return {role,url,authority:parsed.hostname+':'+port,port,target:row.args.at(-1),args:row.args};
  });
  const hostname=rows[0]?new URL(rows[0].url).hostname:null;
  const sample=(raw)=>{
    let collision=false;
    const mappings=rows.map(({role,url,target,authority,port})=>{
      const tcp=raw.TCP?.[port], web=Object.entries(raw.Web??{}).filter(([name])=>name.endsWith(':'+port));
      const funnel=Object.entries(raw.AllowFunnel??{}).some(([name,value])=>name.endsWith(':'+port)&&value);
      const applied=!funnel&&exact(tcp??null,{HTTPS:true})&&web.length===1&&web[0][0]===authority&&exact(web[0][1],{Handlers:{'/':{Proxy:target}}});
      if(!applied&&(tcp!==undefined||web.length||funnel))collision=true;
      return {role,url,target,applied};
    });
    const total=mappings.filter(m=>m.applied).length;
    return {configured:true,hostname,mappings,checkedAt:now(),revision:fingerprint(raw),state:collision?'conflict':total===rows.length?'on':total?'partial':'off',lastError:collision?'A configured port already has another Serve rule. Nothing was changed.':null,canApply:!collision&&total!==rows.length,canRemove:!collision&&total>0};
  };
  const offline=()=>({configured:!!plan,hostname,mappings:rows.map(({role,url,target})=>({role,url,target,applied:false})),checkedAt:now(),revision:null,state:plan?'unavailable':'off',lastError:plan?'Tailscale Serve status is unavailable. Check that Tailscale is running and signed in.':null,canApply:false,canRemove:false});
  async function read(){
    const text=await run(['serve','status','--json']);
    const raw=text.trim()?JSON.parse(text):{};
    if(!object(raw)||Object.keys(raw).some(k=>!['TCP','Web','AllowFunnel','Foreground','Services','ETag'].includes(k))||['TCP','Web','AllowFunnel'].some(k=>raw[k]!==undefined&&!object(raw[k])))throw error('REMOTE_UNAVAILABLE');
    // Foreground or tagged-service configurations can own other rules on the
    // same daemon. Avoid editing that shape until it can be attested safely.
    if(['Foreground','Services'].some(k=>raw[k]&&Object.keys(raw[k]).length))throw error('REMOTE_CONFLICT');
    return raw;
  }
  let cached,inflight,changing=false;
  return {
    async status({passive=false}={}){
      if(!plan)return offline();
      if(passive)return cached&&now()-cached.checkedAt<=30_000?cached:offline();
      if(cached&&now()-cached.checkedAt<10_000)return cached;
      inflight??=read().then(sample).catch(e=>e.code==='REMOTE_CONFLICT'?{...offline(),state:'conflict',lastError:'Another Tailscale Serve configuration is active.'}:offline()).finally(()=>{inflight=null;});
      return cached=await inflight;
    },
    async change({action,revision}={}){
      if(!['apply','remove'].includes(action)||typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision))throw error('BAD_REQUEST');
      if(!plan||!snapshotDir)throw error('REMOTE_UNAVAILABLE');
      if(changing)throw error('STALE_REMOTE_PLAN');
      changing=true;
      try{
        let raw;try{raw=await read();}catch(e){throw error(e.code==='REMOTE_CONFLICT'?e.code:'REMOTE_UNAVAILABLE');}
        const before=sample(raw);if(before.revision!==revision)throw error('STALE_REMOTE_PLAN');
        if(before.state==='conflict')throw error('REMOTE_CONFLICT');
        let backend;try{backend=JSON.parse(await run(['status','--json']));}catch{throw error('REMOTE_UNAVAILABLE');}
        if(backend?.BackendState!=='Running')throw error('REMOTE_UNAVAILABLE');
        if(backend.Self?.DNSName?.replace(/\.$/,'')!==hostname)throw error('REMOTE_CONFLICT');
        const enable=action==='apply', affected=rows.filter((_,i)=>before.mappings[i].applied!==enable);
        if(!affected.length)return before;
        // A complete privately stored plan preimage is required before any write.
        await writeFileAtomic(join(snapshotDir,`tailscale-before-${now()}-${randomUUID()}.json`),JSON.stringify(raw,null,2)+'\n');
        for(const row of affected){
          if(fingerprint(await read())!==fingerprint(raw))throw error('STALE_REMOTE_PLAN');
          await run(enable?row.args:['serve','--bg',`--https=${row.port}`,'off']);
          const expected=structuredClone(raw);
          if(enable){(expected.TCP??={})[row.port]={HTTPS:true};(expected.Web??={})[row.authority]={Handlers:{'/':{Proxy:row.target}}};}
          else{delete expected.TCP[row.port];delete expected.Web[row.authority];if(!Object.keys(expected.TCP).length)delete expected.TCP;if(!Object.keys(expected.Web).length)delete expected.Web;}
          raw=await read();
          // Optional empty sections and the backend's ETag can change on write.
          const routes=x=>({TCP:x.TCP??{},Web:x.Web??{},AllowFunnel:x.AllowFunnel??{}});
          if(!exact(routes(raw),routes(expected)))throw error('REMOTE_CHANGE_FAILED');
        }
        return cached=sample(raw);
      }catch(e){cached=undefined;throw e.code?.startsWith('REMOTE_')||['STALE_REMOTE_PLAN','BAD_REQUEST'].includes(e.code)?e:error('REMOTE_CHANGE_FAILED');}
      finally{changing=false;}
    }
  };
}

const routeFields=raw=>({TCP:raw.TCP??{},Web:raw.Web??{},AllowFunnel:raw.AllowFunnel??{}});
const authority=(hostname,port)=>hostname+(port===443?'':`:${port}`);
const url=(hostname,port)=>`https://${authority(hostname,port)}/`;
const pathMatches=(raw,hostname,p)=>Object.keys(raw.Web??{}).filter(k=>k.endsWith(`:${p}`));
function occupiedPort(raw,p){return raw.TCP?.[p]!==undefined||Object.keys(raw.Web??{}).some(k=>k.endsWith(`:${p}`))||Object.entries(raw.AllowFunnel??{}).some(([k,v])=>k.endsWith(`:${p}`)&&v);}
function matchesPort(raw,hostname,p,target){
  const key=`${hostname}:${p}`, hosts=pathMatches(raw,hostname,p);
  return !Object.entries(raw.AllowFunnel??{}).some(([k,v])=>k.endsWith(`:${p}`)&&v)&&hosts.length===1&&hosts[0]===key&&exact(raw.TCP?.[p]??null,{HTTPS:true})&&exact(raw.Web[key],{Handlers:{'/':{Proxy:target}}});
}
function patchPort(raw,hostname,p,target){
  const next=structuredClone(routeFields(raw)), key=`${hostname}:${p}`;
  if(target){next.TCP[p]={HTTPS:true};next.Web[key]={Handlers:{'/':{Proxy:target}}};}
  else{delete next.TCP[p];delete next.Web[key];}
  return next;
}
const remoteError=(code,status=409,details)=>Object.assign(Error(code),{code,status,details});
const knownRemote=e=>e?.status&&e?.code;

/** Exact v2 Serve transaction. The journal names only Hub-validated old/new
 * rows; absent/owned exact rules are the only ports eligible for mutation. */
export function multiTailscaleControl({hostname,snapshotDir,run=cli,getPolicy,settingsSave,portRules,checkPublish=async()=>{},onMove=()=>{},now=Date.now}){
  const journal=join(snapshotDir,'tailscale-transaction.json'), plans=new Map();
  let cached=null, inflight=null, changing=false, fenced=false;
  const enabled=row=>row.enabled&&row.target;
  const publicRow=row=>({role:row.role,...(row.profile?{profile:row.profile}:{})});
  const publicId=r=>r.role==='hub'?'hub':r.profile;
  const revision=p=>fingerprint(p);
  async function read(){
    let raw;
    try{const text=await run(['serve','status','--json']);raw=text.trim()?JSON.parse(text):{};}catch{throw remoteError('REMOTE_UNAVAILABLE',503);}
    if(!object(raw)||Object.keys(raw).some(k=>!['TCP','Web','AllowFunnel','Foreground','Services','ETag'].includes(k))||Object.keys(raw).some(k=>!['ETag'].includes(k)&&!object(raw[k])))throw remoteError('REMOTE_UNAVAILABLE',503);
    if(['Foreground','Services'].some(k=>raw[k]&&Object.keys(raw[k]).length))throw remoteError('REMOTE_CONFLICT');
    return raw;
  }
  const format=(raw,viewer,policy=getPolicy())=>{
    let collision=false;
    const mappings=policy.filter(r=>r.role==='hub'||r.enabled).map(r=>{
      const applied=!!enabled(r)&&!!raw&&matchesPort(raw,hostname,r.port,r.target);
      if(raw&&occupiedPort(raw,r.port)&&!applied)collision=true;
      return {...publicRow(r),url:url(hostname,r.port),port:r.port,applied,can:{changePort:!!viewer?.local&&!!raw&&!fenced}};
    });
    const applied=mappings.filter(x=>x.applied).length;
    return {configured:true,hostname,mappings,portRules:portRules(),settingsRevision:revision(policy),revision:raw?fingerprint(routeFields(raw)):null,checkedAt:now(),state:fenced?'conflict':!raw?'unavailable':collision?'conflict':applied===mappings.length?'on':applied?'partial':'off',lastError:fenced?'An interrupted Serve change needs reconciliation.':null,canApply:!!viewer?.local&&!!raw&&!collision&&!fenced&&applied!==mappings.length,canRemove:!!viewer?.local&&!!raw&&!collision&&!fenced&&applied>0};
  };
  async function fresh(){
    if(fenced)throw remoteError('REMOTE_RECOVERY_REQUIRED');
    return read();
  }
  function status(viewer){
    if(fenced||changing)return format(null,viewer);
    if(viewer?.passive)return format(cached&&now()-cached.time<=10_000?cached.raw:null,viewer);
    if(cached&&now()-cached.time<3000)return format(cached.raw,viewer);
    inflight??=read().then(raw=>cached={raw,time:now()}).catch(()=>null).finally(()=>{inflight=null;});
    return inflight.then(x=>format(x?.raw??null,viewer));
  }
  function route(role,key){
    if(fenced||changing||!cached||now()-cached.time>10_000)return null;
    const found=getPolicy().find(r=>r.role===role&&(role==='hub'||r.profile===key));
    return found&&enabled(found)&&matchesPort(cached.raw,hostname,found.port,found.target)?{authority:authority(hostname,found.port),scheme:'https',origin:url(hostname,found.port).slice(0,-1)}:null;
  }
  const backend=async()=>{
    let result;try{result=JSON.parse(await run(['status','--json']));}catch{throw remoteError('REMOTE_UNAVAILABLE',503);}
    if(result?.BackendState!=='Running')throw remoteError('REMOTE_UNAVAILABLE',503);
    if(result.Self?.DNSName?.replace(/\.$/,'')!==hostname)throw remoteError('REMOTE_CONFLICT');
  };
  function transitions(raw,before,after,repair){
    const a=new Map(before.filter(r=>r.port!==null).map(r=>[r.port,r])), b=new Map(after.filter(r=>r.port!==null).map(r=>[r.port,r]));
    const touched=[...new Set([...a.keys(),...b.keys()])].filter(p=>{
      const x=a.get(p), y=b.get(p);return x?.target!==y?.target||x?.enabled!==y?.enabled||x?.role!==y?.role||x?.profile!==y?.profile||repair?.has(publicId(y??x));
    });
    const retire=[], activate=[];
    for(const p of touched){
      const old=a.get(p), next=b.get(p), oldApplied=old&&enabled(old)&&matchesPort(raw,hostname,p,old.target);
      if(occupiedPort(raw,p)&&!oldApplied)throw remoteError('REMOTE_CONFLICT');
      if(oldApplied&&(!next||!enabled(next)||old.target!==next.target))retire.push({port:p,target:null,prior:old.target});
      if(next&&enabled(next)&&(!oldApplied||old.target!==next.target))activate.push({port:p,target:next.target,prior:null});
    }
    return [...retire,...activate];
  }
  function remember(raw,before,after,requester,fields,kind,target,repair){
    const planId=randomUUID(), expiresAt=now()+120_000;
    for(const [id,p] of plans)if(p.expiresAt<=now())plans.delete(id);
    if(plans.size>=128)throw remoteError('ACTION_PENDING');
    transitions(raw,before,after,repair);
    plans.set(planId,{planId,expiresAt,raw:routeFields(raw),before,after,requester,kind,target,repair});return {planId,expiresAt,...fields};
  }
  function nextPort(policy,raw){
    const rules=portRules(), used=new Set([...rules.reserved,...policy.map(r=>r.port)]);
    for(let p=Math.max(rules.min,8443);p<=rules.max;p++)if(!used.has(p)&&!occupiedPort(raw,p))return p;
    throw remoteError('REMOTE_UNAVAILABLE',503);
  }
  async function previewPublish(key,{enabled:want,expectedRevision},viewer){
    const before=getPolicy(), old=before.find(r=>r.role==='web'&&r.profile===key);
    if(!old)throw remoteError('NOT_FOUND',404);
    if(old.settingsRevision!==expectedRevision)throw remoteError('STALE_REVISION');
    if(want&&!old.target)throw remoteError('PORT_CONFLICT');
    if(want)await checkPublish(key);
    const raw=await fresh(), hub=before[0];
    if(want&&(!hub.enabled||!matchesPort(raw,hostname,hub.port,hub.target)))throw remoteError('REMOTE_UNAVAILABLE',503);
    const port=want?(old.port??nextPort(before,raw)):old.port;
    const after=before.map(r=>r===old?{...r,port,requested:want,enabled:want&&hub.enabled,settingsRevision:r.requested===want&&r.port===port?r.settingsRevision:randomUUID()}:r);
    const current=old.port&&enabled(old)&&matchesPort(raw,hostname,old.port,old.target)?{url:url(hostname,old.port)}:null;
    return remember(raw,before,after,viewer.session,{profile:key,enabled:want,current,proposed:want?{url:url(hostname,port)}:null,willDisconnect:!!current&&!want},'publish',key,want?new Set([key]):null);
  }
  async function previewMove({target,port,swap,expectedRevision},viewer){
    const rules=portRules();if(!Number.isInteger(port)||port<rules.min||port>rules.max||rules.reserved.includes(port))throw remoteError('INVALID_PORT',400);
    const before=getPolicy();if(revision(before)!==expectedRevision)throw remoteError('STALE_REVISION');
    const first=before.find(r=>publicId(r)===target&&(r.role==='hub'||r.enabled));if(!first)throw remoteError('NOT_FOUND',404);
    const other=before.find(r=>r!==first&&r.port===port);
    if(other&&!swap)throw remoteError('PORT_ASSIGNED',409,{holder:publicRow(other)});
    if(other&&other.role==='web'&&!other.enabled)throw remoteError('REMOTE_CONFLICT');
    const raw=await fresh(), after=before.map(r=>{
      const next=r===first?port:r===other?first.port:r.port;
      return next===r.port?r:{...r,port:next,...(r.role==='web'?{settingsRevision:randomUUID()}:{})};
    });
    const changes=after.flatMap((r,i)=>r.port===before[i].port?[]:[{...publicRow(r),current:{url:url(hostname,before[i].port)},proposed:{url:url(hostname,r.port)},willDisconnect:!!enabled(before[i])&&matchesPort(raw,hostname,before[i].port,before[i].target)}]);
    return remember(raw,before,after,viewer.session,{changes,willDisconnect:changes.some(r=>r.willDisconnect),hubMoves:changes.some(r=>r.role==='hub')},'change-https-port',target);
  }
  async function reconcileJournal(){
    try{
      const st=await lstat(journal);if(!st.isFile()||st.isSymbolicLink()||st.size>4**20){fenced=true;return;}
      const v=JSON.parse(await readFile(journal,'utf8')), raw=routeFields(await read());
      const current=revision(getPolicy());
      // Fully attested commit or fully attested preimage is safe to close.
      if(v.schema===1&&(exact(raw,v.before)&&current===v.beforePolicy||exact(raw,v.after)&&current===v.afterPolicy))await unlink(journal);
      else fenced=true;
    }catch(e){if(e.code!=='ENOENT')fenced=true;}
  }
  async function apply(plan){
    if(changing)throw remoteError('ACTION_PENDING');
    if(fenced)throw remoteError('REMOTE_RECOVERY_REQUIRED');
    changing=true;cached=null;
    try{
      if(plan.expiresAt<=now()||revision(getPolicy())!==revision(plan.before))throw remoteError('STALE_PLAN');
      const before=routeFields(await fresh());if(!exact(before,plan.raw))throw remoteError('STALE_PLAN');
      const steps=transitions(before,plan.before,plan.after,plan.repair);
      if(plan.after.some((r,i)=>r.role==='web'&&enabled(r)&&(!enabled(plan.before[i])||plan.before[i].port!==r.port)))for(const r of plan.after.filter((r,i)=>r.role==='web'&&enabled(r)&&(!enabled(plan.before[i])||plan.before[i].port!==r.port)))await checkPublish(r.profile);
      await backend();
      const final=steps.reduce((state,s)=>patchPort(state,hostname,s.port,s.target),before);
      const expectedPolicy=plan.after;
      await writeFileAtomic(join(snapshotDir,`tailscale-before-${now()}-${plan.planId}.json`),JSON.stringify(before,null,2)+'\n');
      await writeFileAtomic(journal,JSON.stringify({schema:1,before,after:final,beforePolicy:revision(plan.before),afterPolicy:revision(expectedPolicy)})+'\n');
      let current=before, committed=false;
      const applied=[];
      async function move(port,target){
        if(!exact(routeFields(await read()),current))throw remoteError('STALE_PLAN');
        const expected=patchPort(current,hostname,port,target);
        try{await run(['serve','--bg',`--https=${port}`,target??'off']);}catch{
          const observed=routeFields(await read());if(!exact(observed,expected))throw remoteError('REMOTE_CHANGE_FAILED',502);
        }
        if(!exact(routeFields(await read()),expected))throw remoteError('REMOTE_CHANGE_FAILED',502);
        current=expected;
      }
      try{
        for(const step of steps){await move(step.port,step.target);applied.push(step);}
        await settingsSave(plan.before,plan.after);committed=true;
        if(!exact(routeFields(await read()),final))throw remoteError('REMOTE_RECOVERY_REQUIRED');
        await unlink(journal);
        onMove(plan.before,plan.after);
      }catch(e){
        if(!committed){
          try{for(const step of applied.reverse())await move(step.port,step.prior);if(!exact(routeFields(await read()),before))throw Error('Serve preimage lost');await unlink(journal);}
          catch{fenced=true;throw remoteError('REMOTE_RECOVERY_REQUIRED');}
        }else{fenced=true;throw remoteError('REMOTE_RECOVERY_REQUIRED');}
        throw knownRemote(e)?e:remoteError('REMOTE_CHANGE_FAILED',502);
      }
      cached={raw:final,time:now()};return format(final,{local:true});
    }finally{changing=false;}
  }
  return {status,route,reconcileJournal,previewPublish,previewMove,
    prepare(planId,viewer,kind,target){const p=plans.get(planId);if(!p||p.expiresAt<=now()||p.requester!==viewer.session||p.kind!==kind||target!==undefined&&target!==p.target)throw remoteError('STALE_PLAN');
      return async()=>{if(plans.get(planId)!==p)throw remoteError('STALE_PLAN');plans.delete(planId);return await apply(p);};},
    async change({action,revision:expected}){
      if(!['apply','remove'].includes(action)||typeof expected!=='string')throw remoteError('BAD_REQUEST',400);
      const raw=await fresh();if(fingerprint(routeFields(raw))!==expected)throw remoteError('STALE_REMOTE_PLAN');
      const before=getPolicy(), on=action==='apply';
      const after=before.map(r=>({...r,enabled:on&&(r.role==='hub'||r.requested)}));
      return await apply({expiresAt:now()+30_000,raw:routeFields(raw),before,after,planId:randomUUID(),repair:on?new Set(after.filter(r=>r.enabled).map(publicId)):null});
    }
  };
}
