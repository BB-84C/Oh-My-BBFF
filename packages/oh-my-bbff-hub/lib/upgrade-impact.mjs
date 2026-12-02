import {createHash,randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {createGunzip} from 'node:zlib';
import {ADMIN_BUNDLE} from './admin-provision.mjs';

const fail=(code,status=409)=>Object.assign(Error(code),{code,status});
const name=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const version=/^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
const specRx=/^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([a-z0-9][a-z0-9._+-]*))?$/i;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const official=new Set(['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']);

// Read one package member without extracting anything or launching a shell.
export async function readNpmArchive(spec){
  const file=spec.slice(5);
  if(!isAbsolute(file)||!/\.tgz$/i.test(file))throw fail('INVALID_SPEC',400);
  const st=await lstat(file), physical=await realpath(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>128*1024*1024||!/^\w:[\\/]/.test(physical))throw fail('NATIVE_ARCHIVE_UNVERIFIED');
  const digest=createHash('sha256'), source=createReadStream(physical), stream=createGunzip();
  let rest=Buffer.alloc(0), entry=null, skip=0, manifest, budget=0, capture=[];
  source.on('data',b=>digest.update(b));source.on('error',e=>stream.destroy(e));source.pipe(stream);
  try{
    for await(const chunk of stream){
      if((budget+=chunk.length)>256*1024*1024)throw fail('NATIVE_ARCHIVE_UNVERIFIED');
      rest=Buffer.concat([rest,chunk]);
      while(rest.length){
        if(entry){
          const n=Math.min(rest.length,entry.remaining);if(entry.read&&n)capture.push(rest.subarray(0,n));
          rest=rest.subarray(n);entry.remaining-=n;
          if(!entry.remaining){if(entry.read){manifest=JSON.parse(Buffer.concat(capture).toString('utf8'));capture=[];}skip=entry.padding;entry=null;}
        }else if(skip){const n=Math.min(skip,rest.length);rest=rest.subarray(n);skip-=n;}
        else{
          if(rest.length<512)break;
          const header=rest.subarray(0,512);rest=rest.subarray(512);
          if(header.every(b=>b===0))continue;
          const field=(a,b)=>header.subarray(a,b).toString('ascii').replace(/\0.*$/s,'').trim();
          const size=field(124,136), path=field(0,100);
          if(!/^[0-7]{1,12}$/.test(size))throw fail('NATIVE_ARCHIVE_UNVERIFIED');
          const remaining=parseInt(size,8), isManifest=path==='package/package.json';
          if(isManifest&&(manifest||!remaining||remaining>256*1024||![0,48].includes(header[156])||field(345,500)))throw fail('NATIVE_ARCHIVE_UNVERIFIED');
          entry={remaining,padding:(512-remaining%512)%512,read:isManifest};
        }
      }
    }
    if(entry?.remaining||!manifest)return Promise.reject(fail('NATIVE_ARCHIVE_UNVERIFIED'));
    return {manifest,seal:digest.digest('hex'),spec};
  }finally{source.destroy();stream.destroy();}
}

export function targetResolver({registry='https://registry.npmjs.org/',request=fetch,archive=readNpmArchive}={}){
  async function registryManifest(id,selector){
    const root=new URL(registry);if(root.protocol!=='https:'||root.username||root.password||root.search||root.hash)throw fail('REGISTRY_UNAVAILABLE',503);
    const url=new URL(encodeURIComponent(id)+'/'+encodeURIComponent(selector),root.href.endsWith('/')?root.href:root.href+'/');
    const reply=await request(url,{headers:{Accept:'application/json','Cache-Control':'no-cache'},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(9000)});
    if(!reply.ok)throw fail(reply.status===404?'UPGRADE_TARGET_NOT_FOUND':'REGISTRY_UNAVAILABLE',reply.status===404?404:503);
    const stream=reply.body?.getReader(), chunks=[];let size=0;
    if(!stream)throw fail('REGISTRY_UNAVAILABLE',503);
    try{for(;;){const {done,value}=await stream.read();if(done)break;if((size+=value.length)>1024*1024)throw fail('REGISTRY_UNAVAILABLE',503);chunks.push(Buffer.from(value));}}finally{await stream.cancel().catch(()=>{});}
    const manifest=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(manifest?.name!==id||!version.test(manifest.version??'')||version.test(selector)&&manifest.version!==selector)throw fail('UPGRADE_TARGET_NOT_FOUND',404);
    const seal=hash([id,manifest.version,manifest.dist?.integrity??null,manifest.engines,manifest.peerDependencies,manifest.dsh]);
    return {manifest,seal,spec:`${id}@${manifest.version}`};
  }
  return async (kind,input)=>{
    if(typeof input!=='string'||!input||input.length>1024||/[\x00-\x1f\x7f]/.test(input))throw fail('INVALID_SPEC',400);
    let resolved;
    try{
      if(kind==='dsh'){
        if(!/^[a-z0-9][a-z0-9._+-]{0,100}$/i.test(input))throw fail('INVALID_SPEC',400);
        resolved=await registryManifest('@deepseek-ai/dsh',input);
      }else if(input.startsWith('file:'))resolved=await archive(input);
      else {const m=specRx.exec(input);if(!m)throw fail('INVALID_SPEC',400);resolved=await registryManifest(m[1],m[2]??'latest');}
    }catch(e){if(e.status)throw e;throw fail(input.startsWith('file:')?'NATIVE_ARCHIVE_UNVERIFIED':'REGISTRY_UNAVAILABLE',503);}
    const {manifest,seal,spec}=resolved;
    if(kind==='bundle'&&manifest?.name===ADMIN_BUNDLE)throw fail('PROTECTED_PROFILE');
    if(!name.test(manifest?.name??'')||!version.test(manifest?.version??'')||kind==='bundle'&&(!manifest.dsh?.bundle?.patch||official.has(manifest.name)))throw fail('UPGRADE_TARGET_NOT_FOUND',404);
    return {manifest,seal,spec,name:manifest.name,version:manifest.version};
  };
}

/** Preview never executes install/apply. A short-lived plan binds the caller,
 * exact version, source fact, profile revision and ready generation. */
export function upgradeImpact({profile,profiles,resolve,describeBundle,describeDsh,generation,resolveLocalBundle,now=Date.now}){
  const plans=new Map();
  async function preview(input,session){
    if(!input||!session)throw fail('BAD_REQUEST',400);
    if(input.kind==='dsh'&&Object.keys(input).length===2&&typeof input.version==='string'){
      const t=await resolve('dsh',input.version);
      return {planId:null,kind:'dsh',target:{name:t.name,version:t.version},profiles:await describeDsh(t,await profiles()),canApply:false};
    }
    const local=Object.hasOwn(input,'sourceId');
    if(input.kind!=='bundle'||Object.keys(input).length!==4||(local?Object.hasOwn(input,'spec')||!resolveLocalBundle:!Object.hasOwn(input,'spec'))||typeof input.profile!=='string'||typeof input.expectedRevision!=='string')throw fail('BAD_REQUEST',400);
    const spec=local?await resolveLocalBundle(input.sourceId):input.spec;
    const p=await profile(input.profile);
    if(p.revision!==input.expectedRevision)throw fail('STALE_REVISION');
    if(p.role==='escape')throw fail('PROTECTED_PROFILE');
    const gen=generation(input.profile), t=await resolve('bundle',spec), info=await describeBundle(p,t,gen);
    const canApply=!!p.can.editBundles&&!info.blocked;
    const planId=canApply?randomUUID():null;
    for(const [id,r] of plans)if(now()>=r.expires)plans.delete(id);
    if(canApply){
      if(plans.size>=128)throw fail('ACTION_PENDING');
      plans.set(planId,{input,spec,session:hash(session),gen,t,expires:now()+120_000});
    }
    return {planId,kind:'bundle',target:{name:t.name,version:t.version},profiles:[{profile:input.profile,application:info.application,reason:info.reason}],canApply};
  }
  async function consume(key,{spec,sourceId,expectedRevision,planId},session){
    const plan=plans.get(planId);
    if(!plan||plan.session!==hash(session)||plan.input.profile!==key||plan.input.spec!==spec||plan.input.sourceId!==sourceId||plan.input.expectedRevision!==expectedRevision||plan.expires<=now()||plan.gen!==generation(key))throw fail('STALE_PLAN');
    plans.delete(planId);
    // Registry tags were resolved live at review. Apply the pinned version,
    // not the moving tag. A local archive must still be the reviewed bytes.
    if(sourceId!==undefined)try{if(await resolveLocalBundle(sourceId)!==plan.spec)throw fail('STALE_PLAN');}catch{throw fail('STALE_PLAN');}
    spec=plan.spec;
    if(spec.startsWith('file:')&&(await resolve('bundle',spec)).seal!==plan.t.seal)throw fail('STALE_PLAN');
    const p=await profile(key);
    if(p.revision!==expectedRevision||plan.gen!==generation(key))throw fail('STALE_PLAN');
    return plan.t.spec;
  }
  return {preview,consume};
}
