import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {writeFileAtomic} from './atomic.mjs';
import {vetPartitionPath} from './migrate-storages.mjs';
import {WORKSPACE_FILE,SCHEDULE_FILE,readStorages} from './storage-domains.mjs';
import {isInstanceProfile} from './state.mjs';
import {planWorkspaceMove} from './workspace-move.mjs';
import {pathKey} from './workspace-routing.js';

const names=[WORKSPACE_FILE,SCHEDULE_FILE];
const fail=(code,message=code,status=409)=>Object.assign(Error(message),{code,status});
const guid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest=b=>createHash('sha256').update(b).digest('hex');
const shape=x=>digest(JSON.stringify(x));
const ruleShape=rules=>shape(rules.map(({path,profile})=>({path:pathKey(path),profile})).sort((a,b)=>b.path.length-a.path.length||a.path.localeCompare(b.path)));
const absent=async file=>{try{await lstat(file);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}};
const applied=r=>r.phase==='committed'||r.phase==='resolved'&&r.resolution==='after';
const runtime=(s,keys)=>keys.map(k=>[s.instances[k]?.desired,s.instances[k]?.launch?.generation??null]);
const ended=r=>!!r&&!r.launch&&!r.process&&!r.operation&&r.desired==='stopped';
const hashPair=(a,b)=>[...names.map(n=>digest(a[n])),...names.map(n=>digest(b[n]))];
async function bytes(home,file,limit=16*1024*1024){
  await vetPartitionPath(home,file,{file:true,required:true});const st=await lstat(file);
  if(!st.isFile()||st.size>limit)throw fail('WORKSPACE_MOVE_UNVERIFIED');
  return readFile(file);
}
async function save(home,file,content){await vetPartitionPath(home,file,{file:true});await writeFileAtomic(file,content);}

export async function proveWorkspaceMoveChain(paths,{homeId,activationId,before,after,onRules=()=>{}}){
  const root=join(paths.run,'workspace-moves');
  if(await absent(root))return ruleShape(before)===ruleShape(after);
  await vetPartitionPath(paths.home,root,{required:true});
  const rows=[];
  for(const id of await readdir(root))if(guid.test(id)){
    const f=join(root,id,'receipt.json');if(await absent(f))continue;
    const r=JSON.parse(await bytes(paths.home,f,256*1024));
    if(r?.id!==id||r.version!==1||r.homeId!==homeId)throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED');
    if(r.activationId!==activationId)continue;
    if(r.phase==='resolved'&&r.resolution==='before')continue;
    if(!applied(r)||!Number.isSafeInteger(r.finishedRevision)||r.rulesAfter!==ruleShape(r.workspaceRules))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED');
    rows.push(r);
  }
  let current=ruleShape(before), last=-1;
  const admitted=[];
  for(const row of rows.sort((a,b)=>a.finishedRevision-b.finishedRevision)){
    if(row.rulesBefore!==current||row.finishedRevision<=last)return false;
    current=row.rulesAfter;last=row.finishedRevision;admitted.push(row.workspaceRules);
  }
  if(current!==ruleShape(after))return false;
  for(const rules of admitted)onRules(rules);return true;
}

/** One confirmed move, one preserved receipt. Interrupted writes are held
 * for the recovery manual, never replayed automatically. */
export async function openWorkspaceMoves({paths,store,catalog,binding,stop,verifyOffline,start,readSessionCwds,busy=()=>false,writeNative=save,now=Date.now}){
  const root=join(paths.run,'workspace-moves'), plans=new Map(), receipts=new Map();
  const receiptFile=id=>join(root,id,'receipt.json');
  const writeReceipt=async record=>{await save(paths.home,receiptFile(record.id),JSON.stringify(record)+'\n');receipts.set(record.id,record);};
  if(!await absent(root)){
    await vetPartitionPath(paths.home,root,{required:true});
    for(const name of await readdir(root))if(guid.test(name)){
      const file=receiptFile(name);if(await absent(file))continue;
      const r=JSON.parse(await bytes(paths.home,file,256*1024));
      if(r?.version!==1||r.id!==name||r.homeId!==store.snapshot().homeId||!isInstanceProfile(r.from)||!isInstanceProfile(r.to)||r.from===r.to||!['prepared','committed','resolved'].includes(r.phase)||r.phase==='resolved'&&!['before','after'].includes(r.resolution))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','A workspace move receipt is unreadable.');
      receipts.set(name,r);
    }
  }
  const held=key=>[...receipts.values()].some(r=>r.phase==='prepared'&&(r.from===key||r.to===key));
  function verifiedRoot(key,state){
    const p=binding(key);
    if(!isInstanceProfile(key)||key===state.escapeProfile||!state.instances[key]||p?.role!=='interactive'||p.storageRoot!==join(paths.home,'profiles',key,'storages'))throw fail('WORKSPACE_MOVE_UNVERIFIED','Choose two verified work storage roots.');
    return p.storageRoot;
  }
  async function readPair(from,to,state,{recovery=false}={}){
    // A held receipt identifies only these two canonical registered roots.
    const root=key=>recovery&&state.instances[key]&&key!==state.escapeProfile?join(paths.home,'profiles',key,'storages'):verifiedRoot(key,state);
    const roots=[root(from),root(to)];
    if(pathKey(roots[0])===pathKey(roots[1]))throw fail('WORKSPACE_MOVE_UNVERIFIED');
    for(const r of roots)await vetPartitionPath(paths.home,r,{required:true});
    const inputs=await Promise.all(roots.map(async r=>Object.fromEntries(await Promise.all(names.map(async n=>[n,await bytes(paths.home,join(r,n))])))));
    return {roots,inputs};
  }
  function guard(s,p){
    if(s.topology?.phase!=='partitioned'||s.homeId!==p.homeId||s.topology.activationId!==p.activationId||ruleShape(s.workspaceRules)!==p.rulesBefore)throw fail('STALE_PLAN','Workspace ownership changed. Review the move again.');
  }
  async function planFor(p,s){
    const {roots,inputs:[source,target]}=await readPair(p.from,p.to,s), cwd=await readSessionCwds?.(p.path,source,target)??{};
    const result=planWorkspaceMove({from:p.from,to:p.to,workspacePath:p.path,workspaceRules:s.workspaceRules,defaultProfile:s.defaultWorkProfile,source,target,...cwd});
    return {roots,source,target,result,before:hashPair(source,target)};
  }
  async function check(id){
    const r=receipts.get(id), failed=reason=>({id,kind:'workspace-move',from:r?.from,to:r?.to,canResolve:false,reason,manualUrl:'/api/v1/cutover/manual'});
    if(r?.phase!=='prepared')return failed('This move is not held.');
    const s=store.snapshot(), keys=[r.from,r.to], stamp=ruleShape(s.workspaceRules);
    try{
      if(s.topology?.phase!=='partitioned'||s.topology.activationId!==r.activationId||keys.some(k=>!ended(s.instances[k])))return failed('Both affected profiles must be verified stopped.');
      for(const k of keys)if(!await verifyOffline(k))return failed('A possible writer has not been ruled out.');
      const {inputs}=await readPair(r.from,r.to,s,{recovery:true}), current=hashPair(...inputs);
      const outcome=shape(current)===shape(r.before)&&stamp===r.rulesBefore?'before':shape(current)===shape(r.after)&&stamp===r.rulesAfter?'after':null;
      if(!outcome)return failed('The two native roots and the workspace rule do not match one complete saved side.');
      const target=outcome==='before'?0:1, docs=inputs.map(readStorages), ws=r.workspaceId;
      const ids=r.taskIds;
      if(typeof ws!=='string'||!Array.isArray(ids)||!Object.hasOwn(docs[target].ws,ws)||Object.hasOwn(docs[1-target].ws,ws)||pathKey(docs[target].ws[ws].path)!==pathKey(r.path)||
        docs.flatMap(d=>Object.values(d.ws)).filter(w=>pathKey(w.path)===pathKey(r.path)).length!==1||
        ids.some(id=>!Object.hasOwn(docs[target].ts,id)||Object.hasOwn(docs[1-target].ts,id)))return failed('The saved workspace or tasks do not have exactly one verified owner.');
      const now=store.snapshot();if(now.topology.activationId!==r.activationId||ruleShape(now.workspaceRules)!==stamp||keys.some(k=>!ended(now.instances[k])))return failed('The registered state changed during this check.');
      return {id,kind:'workspace-move',from:r.from,to:r.to,canResolve:true,outcome,manualUrl:'/api/v1/cutover/manual'};
    }catch{return failed('Could not verify both physical storage roots and their receipt.');}
  }
  async function resolveRepair(id){
      const r=receipts.get(id), verdict=await check(id);
      if(!verdict.canResolve||r!==receipts.get(id))throw fail('REPAIR_NOT_VERIFIED',verdict.reason);
      await writeReceipt({...r,phase:'resolved',resolution:verdict.outcome,finishedRevision:store.snapshot().revision});
      return verdict;
  }
  return {
    held,check,resolve:resolveRepair,
    repairs:()=>[...receipts.values()].filter(r=>r.phase==='prepared').map(r=>({id:r.id,from:r.from,to:r.to})),
    committedRules(s){
      const newest=[...receipts.values()].filter(r=>applied(r)&&r.homeId===s.homeId&&r.activationId===s.topology?.activationId).sort((a,b)=>b.finishedRevision-a.finishedRevision)[0];
      const stamp=ruleShape(s.workspaceRules);
      // A crash after config commit but before the terminal receipt must
      // not block unaffected profiles. The two writer holds still apply.
      if([...receipts.values()].some(r=>r.phase==='prepared'&&r.activationId===s.topology?.activationId&&r.rulesAfter===stamp))return s.workspaceRules;
      if(!newest)return null;
      if(newest.rulesAfter!==stamp)throw fail('WORKSPACE_MOVE_ROUTING_UNVERIFIED','The current workspace routing does not match the last committed move.');
      return s.workspaceRules;
    },
    async preview({workspaceId,from,to,expectedRevision},actor){
      if(typeof actor!=='string'||!isInstanceProfile(from)||!isInstanceProfile(to)||from===to||typeof workspaceId!=='string'||typeof expectedRevision!=='string')throw fail('BAD_REQUEST','Choose a workspace and a different profile.',400);
      const observed=await catalog(), s=store.snapshot(), item=observed.items.find(x=>x.workspaceId===workspaceId&&x.profile===from);
      if(observed.revision!==expectedRevision||!item)throw fail('STALE_REVISION','Workspace ownership changed. Review it again.');
      const keys=[from,to], profilesToStop=keys.filter(k=>!ended(s.instances[k]));
      const p={from,to,path:item.path,workspaceId,actor,priorRuntime:runtime(s,keys),homeId:s.homeId,activationId:s.topology?.activationId,rulesBefore:ruleShape(s.workspaceRules),until:now()+120_000};
      let plan;try{
        guard(s,p);
        if([...receipts.values()].some(r=>r.phase==='prepared'))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','Resolve the held workspace move first.');
        if([from,to].some(busy))throw fail('ACTION_PENDING','Wait for both profiles to finish their current actions.');
        plan=await planFor(p,s);
      }catch(e){return {planId:null,from,to,path:item.path,profilesToStop,canApply:false,blockers:[{code:e.status?e.code:'WORKSPACE_MOVE_UNVERIFIED',reason:e.status?e.message:'The native storage could not be verified.'}]};}
      for(const [id,value] of plans)if(value.until<=now())plans.delete(id);
      if(plans.size>=64)throw fail('ACTION_PENDING');
      const planId=randomUUID();plans.set(planId,{...p,before:plan.before,roots:plan.roots});
      return {planId,from,to,path:item.path,profilesToStop,canApply:true,blockers:[]};
    },
    prepare({planId,confirm},actor){
      if(confirm!==true||typeof planId!=='string')throw fail('CONFIRMATION_REQUIRED');
      const p=plans.get(planId);
      if(!p||p.actor!==actor||p.until<=now())throw fail('STALE_PLAN','Review the move again.');
      plans.delete(planId);
      return {from:p.from,to:p.to,run:async()=>{
        const keys=[p.from,p.to], prior=store.snapshot();guard(prior,p);
        if(shape(runtime(prior,keys))!==shape(p.priorRuntime))throw fail('STALE_PLAN','Instance state changed. Review the move again.');
        const resumeKeys=keys.filter(k=>prior.instances[k]?.desired==='running');
        if([...receipts.values()].some(r=>r.phase==='prepared'))throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','An earlier move still needs recovery.');
        const initial=await planFor(p,store.snapshot());
        if(shape(initial.before)!==shape(p.before)||shape(initial.roots)!==shape(p.roots))throw fail('STALE_PLAN','Workspace or schedules changed. Review the move again.');
        const stoppedHere=[];let record, touchedNative=false;
        try{
        for(const key of keys)if(!ended(store.snapshot().instances[key])){stoppedHere.push(key);await stop(key);}
        for(const key of keys)if(!await verifyOffline(key))throw fail('WORKSPACE_WRITER_UNVERIFIED','Could not verify both profile writers stopped.');
        const s=store.snapshot();guard(s,p);
        if(keys.some(key=>!ended(s.instances[key])))throw fail('WORKSPACE_WRITER_UNVERIFIED');
        const final=await planFor(p,s);
        if(shape(final.before)!==shape(p.before)||shape(final.roots)!==shape(p.roots))throw fail('STALE_PLAN','Storage changed while stopping the profiles. Review the move again.');
        await vetPartitionPath(paths.home,paths.run,{required:true});await mkdir(root,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
        await vetPartitionPath(paths.home,root,{required:true});
        const id=randomUUID(), slot=join(root,id);await mkdir(slot,{mode:0o700});
        const backups=[final.source,final.target], outputs=[final.result.source,final.result.target];
        for(let i=0;i<2;i++)for(const name of names){await save(paths.home,join(slot,`${i}-before-${name}`),backups[i][name]);await save(paths.home,join(slot,`${i}-after-${name}`),outputs[i][name]);}
        for(const key of keys)if(!await verifyOffline(key))throw fail('WORKSPACE_WRITER_UNVERIFIED','A writer appeared during workspace move preparation.');
        record={version:1,id,homeId:p.homeId,activationId:p.activationId,from:p.from,to:p.to,path:p.path,workspaceId:p.workspaceId,taskIds:final.result.taskIds,phase:'prepared',before:p.before,after:hashPair(...outputs),rulesBefore:p.rulesBefore,rulesAfter:ruleShape(final.result.workspaceRules),workspaceRules:final.result.workspaceRules};
        await writeReceipt(record);
        let revision;
          for(let i=0;i<2;i++)for(const name of names){
            const dest=join(final.roots[i],name);
            if(digest(await bytes(paths.home,dest))!==digest(backups[i][name]))throw fail('STALE_PLAN');
            touchedNative=true;await writeNative(paths.home,dest,outputs[i][name]);
            if(digest(await bytes(paths.home,dest))!==digest(outputs[i][name]))throw fail('WORKSPACE_MOVE_UNVERIFIED');
          }
          await store.mutate(next=>{
            guard(next,p);if(keys.some(k=>!ended(next.instances[k])))throw fail('WORKSPACE_WRITER_UNVERIFIED');
            next.workspaceRules=final.result.workspaceRules;revision=next.revision+1;
          });
          await writeReceipt({...record,phase:'committed',finishedRevision:revision});
        }catch(e){
          if(!touchedNative){
            if(record&&receipts.get(record.id)?.phase==='prepared')try{await resolveRepair(record.id);}catch{throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','The prepared move is held until the saved preimages verify.');}
            // No native bytes were issued. Restore the prior intent for only
            // those profiles successfully stopped; leave uncertain stops held.
            await store.mutate(s=>{for(const key of stoppedHere)if(ended(s.instances[key]))s.instances[key].desired=prior.instances[key].desired;});
            throw e;
          }
          throw fail('WORKSPACE_MOVE_REPAIR_REQUIRED','The move needs repair. Both original storage preimages were preserved and both profiles are held stopped.');
        }
        const results=await Promise.allSettled(resumeKeys.map(start));
        if(results.some(r=>r.status==='rejected'))throw fail('WORKSPACE_MOVED_START_FAILED','The workspace moved. One or both instances need to be started from Hub.');
        return {workspaceId:p.workspaceId,from:p.from,to:p.to};
      }};
    },
  };
}
