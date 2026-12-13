import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,realpath,rename} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {writeFileAtomic} from './atomic.mjs';
import {isInstanceProfile,newInstance} from './state.mjs';
import {readStorages,WORKSPACE_FILE,SCHEDULE_FILE} from './storage-domains.mjs';

const fail=(code,message=code,status=409)=>Object.assign(Error(message),{code,status});
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pathKey=x=>process.platform==='win32'?resolve(x).toLowerCase():resolve(x);
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const same=(a,b)=>digest(a)===digest(b);
const maybe=async p=>{try{return await lstat(p,{bigint:true});}catch(e){if(e.code==='ENOENT')return null;throw e;}};
const exists=async p=>!!await maybe(p);
const partial=(s,key)=>!Object.hasOwn(s.instances,key)&&s.profiles[key]?.unverified===true;
function stopped(r){return !!r&&!r.launch&&!r.process&&!r.operation&&r.desired==='stopped';}
async function physical(path,{file=false}={}){
  const st=await maybe(path);
  if(!st||st.isSymbolicLink()||pathKey(await realpath(path))!==pathKey(path)||(file?!st.isFile()||st.nlink!==1n:!st.isDirectory()))throw fail('PROFILE_ESCROW_UNVERIFIED','Could not verify the physical profile and recovery directories.');
  return st;
}
const birth=st=>[String(st.dev),String(st.ino)];
async function readBounded(file,limit){const s=await physical(file,{file:true});if(s.size>BigInt(limit))throw fail('PROFILE_ESCROW_UNVERIFIED');return readFile(file);}
const blocker=(code,reason)=>({code,reason});
const PINNED='Choose Keep this setup before deleting this profile, if you no longer need switch Undo.';
const activeEntry=r=>r.state==='archived'||r.state==='resolved'&&r.resolution==='archived';
const interrupted=r=>['removing','restoring'].includes(r.state);

async function storageBlocker(dir){
  const root=join(dir,'storages');if(!await exists(root))return null;
  try{
    await physical(root);
    const names=await readdir(root);
    if(names.some(n=>![WORKSPACE_FILE,SCHEDULE_FILE,'session_projcache'].includes(n)))throw Error('unrecognized storage');
    const files={
      [WORKSPACE_FILE]:Buffer.from(JSON.stringify({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:[]},tables:{workspaces:{}}})),
      [SCHEDULE_FILE]:Buffer.from(JSON.stringify({unit:{name:'schedule',version:2},global:null,tables:{tasks:{}}})),
    };
    for(const name of [WORKSPACE_FILE,SCHEDULE_FILE])if(names.includes(name))files[name]=await readBounded(join(root,name),8*1024*1024);
    const {ws,ts,pins,archives}=readStorages(files);
    if(Object.keys(ws).length||pins.length||archives.length)return blocker('PROFILE_STORAGE_ASSIGNED','Move the saved workspace or clear its pinned and archived session references first.');
    if(Object.keys(ts).length)return blocker('PROFILE_SCHEDULE_ASSIGNED','Move or remove this profile’s scheduled tasks first.');
    return null;
  }catch{return blocker('PROFILE_STORAGE_UNVERIFIED','Verify this profile’s native storage before deleting it.');}
}

/** A bounded owner action. Escrow never deletes data or opens another writer. */
export async function openProfileEscrow({paths,store,inspect,template=async()=>null,pinned=()=>false,busy=()=>false,verifyOffline,detach,attach,move=rename,now=Date.now}){
  const dir=join(paths.run,'profile-escrow'), profiles=join(paths.home,'profiles'), receipts=new Map(), plans=new Map();
  const profileDir=key=>join(profiles,key), slot=id=>join(dir,id), receiptFile=id=>join(slot(id),'receipt.json'), contents=id=>join(slot(id),'profile');
  const save=async r=>{await physical(paths.run);await physical(dir);await physical(slot(r.id));
    if(await exists(receiptFile(r.id)))await physical(receiptFile(r.id),{file:true});
    await writeFileAtomic(receiptFile(r.id),JSON.stringify(r)+'\n');receipts.set(r.id,r);};
  if(await exists(dir)){
    await physical(paths.run);await physical(dir);
    for(const id of await readdir(dir)){
      if(!uuid.test(id))continue;
      const f=receiptFile(id);await physical(slot(id));
      if(!await exists(f))continue; // reserved empty directory; no rename yet
      const r=JSON.parse(await readBounded(f,128*1024));
      if(r?.schema!==1||r.id!==id||!isInstanceProfile(r.profile)||!['removing','archived','restoring','restored','resolved'].includes(r.state)||r.state==='resolved'&&!['archived','active'].includes(r.resolution)||r.homeId!==store.snapshot().homeId||!Array.isArray(r.birth)||r.birth.length!==2)throw fail('PROFILE_ESCROW_UNVERIFIED','An escrow receipt could not be verified.');
      receipts.set(id,r);
    }
  }
  const holds=key=>[...receipts.values()].some(x=>x.profile===key&&interrupted(x));
  function dependencies(state,key,currentTemplate){
    const r=state.instances[key], out=[];
    if(key===state.escapeProfile||key===state.profile)out.push(blocker('PROTECTED_PROFILE','The escape and command profiles cannot be deleted.'));
    if(key===state.defaultWorkProfile||key===currentTemplate)out.push(blocker('PROFILE_TEMPLATE','Choose another default or template before deleting this profile.'));
    if(state.workspaceRules.some(x=>x.profile===key))out.push(blocker('PROFILE_MAPPED','Move its mapped workspaces to another profile first.'));
    if(pinned(key))out.push(blocker('PROFILE_PINNED',PINNED));
    if(!partial(state,key)&&!stopped(r))out.push(blocker('PROFILE_RUNNING','Stop this profile before deleting it.'));
    if(busy(key))out.push(blocker('PROFILE_PENDING','Wait until the current profile action finishes.'));
    if(holds(key))out.push(blocker('PROFILE_ESCROW_REPAIR_REQUIRED','Finish recovering its previous escrow operation first.'));
    return out;
  }
  async function facts(profile,expected){
    if(!isInstanceProfile(profile))throw fail('PROTECTED_PROFILE');
    if(!Object.hasOwn(store.snapshot().instances,profile)&&!partial(store.snapshot(),profile))throw fail('NOT_FOUND','Profile is not managed by Hub.',404);
    const current=await inspect(profile);if(current.revision!==expected)throw fail('STALE_REVISION','Review the current profile again.');
    const pre=store.snapshot(), selected=await template(), blocks=dependencies(pre,profile,selected);
    let id=null;
    try{await physical(profiles);id=birth(await physical(profileDir(profile)));const b=await storageBlocker(profileDir(profile));if(b)blocks.push(b);}
    catch{blocks.push(blocker('PROFILE_ESCROW_UNVERIFIED','Verify the physical profile directory before deleting it.'));}
    return {pre,selected,blocks,id};
  }
  function remember(plan){
    for(const [id,p] of plans)if(p.until<=now())plans.delete(id);
    if(plans.size>=64)throw fail('ACTION_PENDING');
    const id=randomUUID();plans.set(id,plan);return id;
  }
  async function verifyFreeName(key,state){
    await physical(profiles);
    if(Object.keys(state.instances).some(n=>n.toLowerCase()===key.toLowerCase())||Object.keys(state.profiles).some(n=>n.toLowerCase()===key.toLowerCase())||
      (await readdir(profiles)).some(n=>n.toLowerCase()===key.toLowerCase()))throw fail('PROFILE_NAME_OCCUPIED','That profile name is already in use.');
  }
  async function check(id){
    const entry=receipts.get(id), key=entry?.profile, base={id,kind:'profile-escrow',profile:key,manualUrl:'/api/v1/cutover/manual'}, failed=reason=>({...base,canResolve:false,reason});
    if(!entry||!interrupted(entry))return failed('This profile is not held.');
    try{
      const s=store.snapshot(), row=s.instances[key];
      if(s.homeId!==entry.homeId||s.profile===key||s.escapeProfile===key||key===s.defaultWorkProfile||s.workspaceRules.some(r=>r.profile===key)||row&&!stopped(row))return failed('The profile still has a registered dependency or writer.');
      if(!await verifyOffline(key))return failed('A possible writer has not been ruled out.');
      await physical(profiles);await physical(slot(id));
      const live=await exists(profileDir(key)), escrow=await exists(contents(id));
      if(live===escrow)return failed('The original directory must exist at exactly one of its two saved paths.');
      const existing=live?profileDir(key):contents(id);
      if(!same(birth(await physical(existing)),entry.birth))return failed('The physical directory does not match the original birth.');
      const current=store.snapshot();
      if(!same(s.instances[key]??null,current.instances[key]??null)||!same(s.profiles[key]??null,current.profiles[key]??null))return failed('Profile registration changed during this check.');
      if(escrow&&(row||Object.hasOwn(s.profiles,key))||live&&(!(stopped(row)||partial(s,key)&&entry.instance===null)||!same(s.profiles[key]??{},entry.meta??{})))return failed('The physical directory and stopped profile registration do not agree.');
      return {...base,canResolve:true,outcome:escrow?'archived':'active'};
    }catch{return failed('Could not verify the physical profile and escrow paths.');}
  }
  return {
    holds,check,
    repairs:()=>[...receipts.values()].filter(interrupted).map(r=>({id:r.id,profile:r.profile})),
    async resolve(id){
      const entry=receipts.get(id), verdict=await check(id);
      if(!verdict.canResolve||entry!==receipts.get(id))throw fail('REPAIR_NOT_VERIFIED',verdict.reason);
      if(verdict.outcome==='active'){if(store.snapshot().instances[entry.profile])await attach(entry.profile);}else await detach(entry.profile);
      await save({...entry,state:'resolved',resolution:verdict.outcome});return verdict;
    },
    async list(){return {entries:[...receipts.values()].filter(r=>interrupted(r)||activeEntry(r)).map(r=>({id:r.id,profile:r.profile,state:activeEntry(r)?'archived':'repair-needed',canRestore:activeEntry(r)}))};},
    async preview({profile,expectedRevision},actor){
      if(typeof expectedRevision!=='string'||!actor)throw fail('BAD_REQUEST','Review a profile first.',400);
      const p=await facts(profile,expectedRevision), canApply=!p.blocks.length;
      const planId=canApply?remember({profile,expectedRevision,actor,disk:p.id,until:now()+120_000}):null;
      return {profile,planId,canApply,blockers:p.blocks};
    },
    async remove(profile,{planId,confirm},actor){
      if(confirm!==true||typeof planId!=='string')throw fail('CONFIRMATION_REQUIRED');
      const plan=plans.get(planId);
      if(!plan||plan.profile!==profile||plan.actor!==actor||plan.until<=now())throw fail('STALE_PLAN');
      plans.delete(planId);
      const review=await facts(profile,plan.expectedRevision);
      if(review.blocks.length)throw fail(review.blocks[0].code,review.blocks[0].reason);
      if(!same(review.id,plan.disk))throw fail('STALE_PLAN');
      if(!await verifyOffline(profile))throw fail('PROFILE_WRITER_UNVERIFIED','Could not verify that this profile has no other writer.');
      const final=await facts(profile,plan.expectedRevision), s=final.pre;
      if(final.blocks.length)throw fail(final.blocks[0].code,final.blocks[0].reason);
      if(!same(final.id,plan.disk))throw fail('STALE_PLAN');
      await physical(paths.run);await mkdir(dir,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
      if(String((await physical(dir)).dev)!==final.id[0])throw fail('PROFILE_ESCROW_UNVERIFIED','Recovery storage must be on the same volume.');
      const id=randomUUID(), entry={schema:1,homeId:s.homeId,profile,id,birth:final.id,state:'removing',instance:s.instances[profile]??null,meta:s.profiles[profile]??null};
      await mkdir(slot(id),{mode:0o700});await save(entry);
      try{
        if(!same(birth(await physical(profileDir(profile))),entry.birth)||await exists(contents(id)))throw fail('STALE_PLAN');
        await move(profileDir(profile),contents(id));
        if(!same(birth(await physical(contents(id))),entry.birth))throw fail('PROFILE_ESCROW_UNVERIFIED');
        await store.mutate(next=>{
          if(next.homeId!==s.homeId||next.defaultWorkProfile===profile||next.escapeProfile===profile||next.workspaceRules.some(r=>r.profile===profile)||!same(next.instances[profile]??null,entry.instance)||!same(next.profiles[profile]??null,entry.meta))throw fail('STALE_PLAN');
          delete next.instances[profile];delete next.profiles[profile];
        });
        await detach(profile);
        await save({...entry,state:'archived'});return {id,profile};
      }catch{throw fail('PROFILE_ESCROW_REPAIR_REQUIRED','The profile is held for recovery. Its original files were not overwritten.');}
    },
    async restore({id,confirm}){
      if(confirm!==true||!uuid.test(id??''))throw fail('CONFIRMATION_REQUIRED');
      const entry=receipts.get(id);if(!entry||!activeEntry(entry))throw fail('NOT_FOUND','No restorable profile with that ID.',404);
      const key=entry.profile, s=store.snapshot();
      await verifyFreeName(key,s);
      if(!await verifyOffline(key))throw fail('PROFILE_WRITER_UNVERIFIED','Could not verify that the profile name has no writer.');
      if(!same(birth(await physical(contents(id))),entry.birth)||String((await physical(profiles)).dev)!==entry.birth[0])throw fail('PROFILE_ESCROW_UNVERIFIED');
      await save({...entry,state:'restoring'});
      try{
        await verifyFreeName(key,store.snapshot());await move(contents(id),profileDir(key));
        if(!same(birth(await physical(profileDir(key))),entry.birth))throw fail('PROFILE_ESCROW_UNVERIFIED');
        await store.mutate(next=>{
          if(next.homeId!==s.homeId||next.instances[key]||next.profiles[key])throw fail('PROFILE_NAME_OCCUPIED');
          if(entry.instance!==null)next.instances[key]=newInstance();next.profiles[key]=entry.meta??{};
        });
        if(entry.instance!==null)await attach(key);
        await save({...entry,state:'restored'});return {profile:key};
      }catch{throw fail('PROFILE_ESCROW_REPAIR_REQUIRED','Restore stopped. The profile is held for recovery; no later name was overwritten.');}
    },
  };
}
