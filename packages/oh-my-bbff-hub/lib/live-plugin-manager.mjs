import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {memoryRoleEntries,verifyMemoryRole} from './partition-launch.mjs';

const exec=promisify(execFile);
const fail=(code,status=409)=>Object.assign(Error(code),{code,status});
const bundleName=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const exactVersion=/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const pin=/^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([^\s]+))?$/;
const official=new Set(['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']);
const methods=new Set(['listBundles','listPlugins','inspect','installBundle','updateBundle','removeBundle','waitForInstall']);
const parserLimit=2*1024*1024;
async function readReply(response){
  const reader=response.body?.getReader();if(!reader)throw fail('NATIVE_PLUGIN_UNAVAILABLE');
  const chunks=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;if((size+=value.length)>parserLimit)throw fail('NATIVE_PLUGIN_UNAVAILABLE');chunks.push(Buffer.from(value));}}
  finally{await reader.cancel().catch(()=>{});}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Hub-only, fixed Remote method surface on an admitted private backend. */
export function nativePluginManager({port,cookie,current,request=fetch}){
  if(!Number.isInteger(port)||port<1||port>65535||!/^dsh-auth-[\w-]+=v1\.[\w-]+\.[\w-]+$/.test(cookie??''))throw fail('NATIVE_PLUGIN_UNAVAILABLE');
  const origin=`http://127.0.0.1:${port}`;
  async function call(method,args={},timeout=8000){
    if(!methods.has(method))throw fail('NATIVE_PLUGIN_UNAVAILABLE');
    if(!current())throw fail('NATIVE_PROFILE_CHANGED');
    const rpcId=randomUUID(), endpoint=`pluginManager/${method}`;
    let response, wire;
    try{
      response=await request(`${origin}/api/${endpoint}`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeout),
        headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId,method:endpoint,payload:{args}})});
      if(!response.ok){await response.body?.cancel();throw fail('NATIVE_PLUGIN_UNAVAILABLE');}
      wire=await readReply(response);
    }catch{throw fail('NATIVE_PLUGIN_UNAVAILABLE');}
    if(!current())throw fail('NATIVE_PROFILE_CHANGED');
    if(wire?.type!=='server-response'||wire.rpcId!==rpcId||wire.result?.ok!==true)throw fail('NATIVE_PLUGIN_UNAVAILABLE');
    return wire.result.value;
  }
  return {call};
}

async function manifestFromArchive(spec,{memoryRole}={}){
  const file=spec.slice(5);if(!isAbsolute(file)||!/\.tgz$/i.test(file))throw fail('INVALID_SPEC',400);
  try{
    const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.size>128*1024*1024||st.nlink!==1)throw Error('archive');
    const physical=await realpath(file), systemRoot=process.env.SystemRoot;
    if(!systemRoot||!isAbsolute(systemRoot)||!/^\w:[\\/]/.test(physical))throw Error('archive path');
    const tar=join(systemRoot,'System32','tar.exe');
    const extracted=async member=>(await exec(tar,['-xOf',physical,member],{windowsHide:true,timeout:8000,maxBuffer:256*1024})).stdout;
    const m=JSON.parse(await extracted('package/package.json'));
    if(!m?.dsh?.bundle?.patch||!bundleName.test(m.name??'')||!exactVersion.test(m.version??''))throw Error('manifest');
    if(memoryRole&&m.name==='oh-my-bbff-memory')verifyMemoryRole({name:memoryRole,role:'interactive'},
      {sharedHome:m['oh-my-bbff']?.sharedHome===1,abi:m['oh-my-bbff']?.memoryRoleContract,patch:await extracted('package/interactive.patch.yml')});
    return {name:m.name,version:m.version,sharedHome:m['oh-my-bbff']?.sharedHome===1};
  }catch(e){if(e.code==='MEMORY_ROLE_INCOMPATIBLE')throw e;throw fail('NATIVE_ARCHIVE_UNVERIFIED');}
}

/** NPM add/update only. Native application status, not HTTP, decides whether
 * to verify a live readback or to return a fresh explicit restart receipt. */
export async function installLiveBundle(client,spec,{sharedHome=false,memoryRole,onSaved,settleMs,readArchive=manifestFromArchive}={}){
  const before=await client.call('listBundles');if(!Array.isArray(before))throw fail('NATIVE_PLUGIN_UNAVAILABLE');
  const file=spec.startsWith('file:');let target;
  if(file)target=await readArchive(spec,{memoryRole});
  else{
    const match=pin.exec(spec);if(!match)throw fail('INVALID_SPEC',400);
    const [,name,version]=match, installed=before.find(b=>b.name===name&&b.installed===true);
    if(installed){if(!exactVersion.test(version??''))throw fail('NATIVE_EXACT_VERSION_REQUIRED');target={name,version};}
    else{
      const scan=await client.call('inspect',{spec});
      if(scan?.status!=='accepted'||scan.bundle!==true||scan.name!==name||!exactVersion.test(scan.version??''))throw fail('NATIVE_PLUGIN_REFUSED');
      target={name,version:scan.version};
    }
  }
  if(official.has(target.name))throw fail('PROTECTED_PROFILE');
  const old=before.find(b=>b.name===target.name&&b.installed===true);
  if(old?.version===target.version)return {application:'unchanged',bundle:target.name,version:target.version};
  // There is no verified live registry preimage for BBFF's shared-home and
  // split-role gates; require a local archive that can be checked before write.
  if(/^oh-my-bbff(?:-|$)/.test(target.name)&&((sharedHome&&(!file||!target.sharedHome))||(memoryRole&&target.name==='oh-my-bbff-memory'&&!file)))throw fail('NATIVE_BBFF_ARCHIVE_REQUIRED');
  if(!file&&old&&old.update!=='registry')throw fail('NATIVE_PLUGIN_REFUSED');
  const requestId=randomUUID(), options={requestId};let result;
  try{
    if(!file&&old){const updated=await client.call('updateBundle',{name:target.name,version:target.version,options},180000);result=updated?.result;}
    else result=await client.call('installBundle',{spec,options:{...options,expected:{name:target.name,version:target.version}}},180000);
  }catch{
    try{result=await client.call('waitForInstall',{requestId},30000);}catch{}
    if(!result)throw fail('NATIVE_PLUGIN_OUTCOME_UNKNOWN');
  }
  if(!result||typeof result.application!=='string')throw fail('NATIVE_PLUGIN_OUTCOME_UNKNOWN');
  if(result.application==='cancelled')throw fail('NATIVE_PLUGIN_CANCELLED');
  if(result.application==='overridden')throw fail('NATIVE_PLUGIN_OVERRIDDEN');
  if(result.pendingBuilds?.length)throw fail('NATIVE_PLUGIN_BUILD_APPROVAL');
  const saved={application:result.application,bundle:target.name,version:target.version};
  if(result.changed===true&&['applied','restart-required','failed'].includes(result.application)){
    // A failure may still commit the package to disk. Track that change only
    // when the native inventory and the Hub's independent disk read agree.
    if(result.application==='failed'){
      let persisted=false;try{await verifyLiveBundle(client,target,{active:false});persisted=true;}catch{}
      if(persisted)await onSaved?.(saved);
      throw fail('NATIVE_PLUGIN_SAVED_NOT_APPLIED');
    }
    const installed=await verifyLiveBundle(client,target,{active:false});
    if(result.application==='applied'&&file&&before.some(b=>b.name===target.name&&(b.installed||b.enabled))){
      // Native HMR can retain a previous activation when an in-place archive
      // changes assets but no loaded module. Active rows alone cannot tell.
      try{await verifyLiveBundle(client,target,{memoryRole,settleMs,installed});}
      catch(error){await onSaved?.(saved);throw error;}
      saved.application='restart-required';
      await onSaved?.(saved);
      return saved;
    }
    await onSaved?.(saved);
    if(result.application==='applied')await verifyLiveBundle(client,target,{memoryRole,settleMs,installed});
    return saved;
  }
  throw fail('NATIVE_PLUGIN_REFUSED');
}

export async function removeLiveBundle(client,id){
  if(!bundleName.test(id)||official.has(id)||id==='oh-my-bbff-hub-admin'||id==='oh-my-bbff-memory')throw fail('PROTECTED_PROFILE');
  const before=await client.call('listBundles');
  if(!Array.isArray(before)||!before.some(b=>b.name===id&&(b.installed||b.enabled)))throw fail('NATIVE_PROFILE_CHANGED');
  await client.call('removeBundle',{name:id},180000);const after=await client.call('listBundles');
  if(!Array.isArray(after)||after.some(b=>b.name===id&&(b.installed||b.enabled)))throw fail('PROFILE_READBACK_FAILED');
  const runtime=await client.call('listPlugins');
  if(!Array.isArray(runtime)||runtime.some(r=>r.enabled&&(r.moduleName===id||r.moduleName?.startsWith(id+'/'))))throw fail('NATIVE_PLUGIN_SAVED_NOT_APPLIED');
  return {application:'applied',bundle:id,version:before.find(b=>b.name===id)?.version??null};
}

const diagnostic=(entry,phase,detail)=>Object.assign(fail('NATIVE_PLUGIN_FIBER_FAILED'),{
  message:`${entry}: ${phase}${typeof detail==='string'&&detail?'. '+detail.replace(/[\x00-\x1f\x7f]/g,' ').replace(/(?:[?&](?:token|key|secret|password)=|Bearer\s+)[^\s&]+/gi,'[redacted]').slice(0,200):''}.`});
export async function verifyLiveBundle(client,target,{active=true,memoryRole,settleMs=3200,installed}={}){
  if(!installed){
    try{installed=(await client.call('listBundles')).find(b=>b.name===target.name&&b.installed===true);}catch{throw fail('NATIVE_PLUGIN_OUTCOME_UNKNOWN');}
  }
  if(installed?.version!==target.version)throw fail('PROFILE_READBACK_FAILED');
  if(!active)return installed;
  if(installed.error||installed.enabled!==true)throw diagnostic(target.name,'bundle did not load',installed.error?.diagnostic);
  const interactiveMemory=!!memoryRole&&target.name==='oh-my-bbff-memory';
  const required=new Set(interactiveMemory?memoryRoleEntries('interactive'):[]);
  const expected=new Set((installed.rows??[]).map(r=>r.entryId).filter(Boolean));
  const belongs=r=>r.moduleName===target.name||r.moduleName?.startsWith(target.name+'/');
  const until=Date.now()+settleMs;
  for(;;){
    let runtime;
    try{runtime=await client.call('listPlugins',{},3000);}catch{throw fail('NATIVE_PLUGIN_OUTCOME_UNKNOWN');}
    if(!Array.isArray(runtime))throw fail('PROFILE_READBACK_FAILED');
    const rows=new Map(runtime.map(r=>[r.entryId,r]));
    for(const r of runtime)if(belongs(r))expected.add(r.entryId);
    const unsettled=[];
    for(const id of new Set([...expected,...required])){
      const r=rows.get(id);
      if(r?.enabled&&r.fiberPhase==='failed')throw diagnostic(id,'failed',r.diagnostic);
      if(r?.fiberPhase==='active'&&r.enabled)continue;
      // The split role deliberately disables the combined legacy Memory row.
      if(interactiveMemory&&id===target.name&&r?.enabled===false)continue;
      unsettled.push([id,r]);
    }
    if(!unsettled.length)return installed;
    if(Date.now()>=until){const [id,r]=unsettled[0];throw diagnostic(id,r?.fiberPhase??'inactive or missing',r?.diagnostic);}
    await delay(Math.min(160,Math.max(1,until-Date.now())));
  }
}
