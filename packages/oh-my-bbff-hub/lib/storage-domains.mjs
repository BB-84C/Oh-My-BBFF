// Versioned offline format adapter; no DSH imports and no scheduler side effects.
import {pathKey,containsPath,workspaceOwner} from './workspace-routing.js';
export {pathKey,containsPath};

export const WORKER_PROFILE='bbff-dreaming';
export const WORKSPACE_FILE='workspace.json', SCHEDULE_FILE='schedule.json';
const CACHE=/^session_projcache\/sessions\/([a-zA-Z0-9][\w-]{0,180})\.json$/;
const reserved=new Set(['web','bbff-hub',WORKER_PROFILE]);
const has=(o,k)=>Object.hasOwn(o,k);
const dict=()=>Object.create(null);
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const identity=v=>typeof v==='string'&&v.length>0&&v.trim()===v;
const bytes=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const profileName=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(v)&&!reserved.has(v)&&!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(v);
function sequence(value,label){
  if(!Array.isArray(value)||value.some(v=>!identity(v))||new Set(value).size!==value.length)throw Error(`Invalid ${label} sequence`);
  return value;
}
function envelope(files,file,name,versions){
  let doc;try{doc=JSON.parse(files[file]);}catch(cause){throw Error(`Invalid/missing ${file}`,{cause});}
  if(doc?.unit?.name!==name||!versions.includes(doc.unit.version)||!object(doc.tables))throw Error(`Unsupported ${name} domain version or shape`);
  return doc;
}
export function readStorages(files){
  if(!object(files))throw Error('Invalid storage file inventory');
  const cache=dict();
  for(const [name,b] of Object.entries(files)){
    if(!Buffer.isBuffer(b)||name!==WORKSPACE_FILE&&name!==SCHEDULE_FILE&&!CACHE.test(name))throw Error(`Unknown native storage input: ${name}`);
    if(CACHE.test(name))cache[name]=b;
  }
  const w=envelope(files,WORKSPACE_FILE,'workspace',[2]), s=envelope(files,SCHEDULE_FILE,'schedule',[1,2]);
  const g=w.global, ws=w.tables.workspaces, ts=s.tables.tasks;
  if(!object(g)||g.initialized!==true||Object.keys(g).some(k=>!['initialized','workspaceIds','defaultWorkspaceId','pinnedSessionIds','archivedSessionIds','pendingMutation'].includes(k))||!object(ws)||!object(ts)||Object.keys(w.tables).length!==1||Object.keys(s.tables).length!==1||s.global!==null)throw Error('Invalid native domain shape (initialized v2 workspace and native task table required)');
  if(g.pendingMutation!=null)throw Error('Pending workspace mutation must be recovered before migration');
  const ids=sequence(g.workspaceIds,'workspace IDs');
  if(ids.length!==Object.keys(ws).length||ids.some(id=>!has(ws,id))||(g.defaultWorkspaceId!==undefined&&!has(ws,g.defaultWorkspaceId)))throw Error('Unknown or dangling workspace ID');
  const pins=sequence(g.pinnedSessionIds??[],'pinned IDs'), archives=sequence(g.archivedSessionIds??[],'archived IDs');
  const markers=new Set(pins);
  if(archives.some(id=>markers.has(id)))throw Error('One session is both pinned and archived');
  for(const row of Object.values(ws)){
    if(!object(row))throw Error('Invalid workspace row');pathKey(row.path);sequence(row.sessionIds,'workspace sessions');
  }
  for(const [id,row] of Object.entries(ts))if(!identity(id)||!object(row?.record)||row.record.id!==id||!['active','paused','ended','inactive'].includes(row.status??'active')||!Number.isFinite(Date.parse(row.record.scheduledAt)))throw Error('Invalid native schedule row');
  return {w,s,g,ws,ts,pins,archives,cache};
}
// An absent field belongs to the original production switch contract.
export function usesPrivateWorker(policy){
  if(policy?.worker===undefined||policy.worker==='required')return true;
  if(policy.worker==='inline')return false;
  throw Error('Unknown switch worker policy');
}
export const partitionOwners=spec=>usesPrivateWorker(spec.policy)?[...spec.workProfiles,WORKER_PROFILE]:spec.workProfiles;
export function ownershipSpec(spec){
  if(!object(spec))throw Error('Verified ownership is required');
  if(!usesPrivateWorker(spec.policy)){
    const workProfiles=sequence(spec.workProfiles,'work profiles');
    if(workProfiles.length!==1||workProfiles[0]!==spec.defaultProfile||!profileName(spec.defaultProfile)||!Array.isArray(spec.workspaceRules)||spec.workspaceRules.length>4096||!object(spec.sessionCwds))throw Error('Inline switch requires one work owner');
    const routes=new Set();const workspaceRules=spec.workspaceRules.map(row=>{
      const path=pathKey(row?.path);
      if(row.profile!==spec.defaultProfile||routes.has(path))throw Error('Invalid inline workspace assignment');routes.add(path);return {path,profile:row.profile};
    }).sort((a,b)=>b.path.length-a.path.length||a.path.localeCompare(b.path));
    const hasResident=spec.residentTaskId!=null||spec.residentSessionId!=null;
    if(hasResident&&(!identity(spec.residentTaskId)||!identity(spec.residentSessionId)))throw Error('Invalid inline Resident identity');
    const sessionCwds=dict();
    for(const [id,path] of Object.entries(spec.sessionCwds)){if(!identity(id))throw Error('Invalid session identity');if(path)sessionCwds[id]=pathKey(path);}
    return {policy:{worker:'inline'},workProfiles,defaultProfile:spec.defaultProfile,workspaceRules,
      residentTaskId:spec.residentTaskId??null,residentSessionId:spec.residentSessionId??null,previousResidentSessionIds:[],sessionCwds};
  }
  if(!object(spec)||!identity(spec.residentSessionId)||!identity(spec.residentTaskId)||!object(spec.sessionCwds)||spec.residentPresetId!=='oh-my-bbff-memory-dreaming')throw Error('Verified Resident identity, private preset, and schedule are required');
  const workProfiles=sequence(spec.workProfiles,'work profiles').slice().sort();
  if(!workProfiles.length||workProfiles.length>64||workProfiles.some(p=>!profileName(p))||!workProfiles.includes(spec.defaultProfile)||!Array.isArray(spec.workspaceRules)||spec.workspaceRules.length>4096)throw Error('Invalid work profile mapping');
  const dreamingCwd=pathKey(spec.dreamingCwd), routes=new Map();
  for(const row of spec.workspaceRules){
    if(!object(row)||!workProfiles.includes(row.profile))throw Error('Unknown workspace routing profile');
    const path=pathKey(row.path);
    if(containsPath(dreamingCwd,path)||routes.has(path)&&routes.get(path)!==row.profile)throw Error('Conflicting workspace routing rules');
    routes.set(path,row.profile);
  }
  const resident=spec.residentSessionId, previous=sequence(spec.previousResidentSessionIds??[],'retired Resident IDs');
  if(previous.includes(resident))throw Error('Current Resident is also marked retired');
  const sessionCwds=dict();
  for(const [id,path] of Object.entries(spec.sessionCwds)){
    if(!identity(id))throw Error('Invalid Session header identity');
    // A header without a cwd is an unknown ordinary owner, not a contradiction.
    if(path!==undefined&&path!==null&&path!=='')sessionCwds[id]=pathKey(path);
  }
  if(sessionCwds[resident]!==dreamingCwd||previous.some(id=>has(sessionCwds,id)&&sessionCwds[id]!==dreamingCwd))throw Error('Verified Resident header does not match private workspace');
  return {
    workProfiles:[spec.defaultProfile,...workProfiles.filter(profile=>profile!==spec.defaultProfile)],defaultProfile:spec.defaultProfile,
    workspaceRules:[...routes].sort(([a],[b])=>b.length-a.length||a.localeCompare(b)).map(([path,profile])=>({path,profile})),
    dreamingCwd,residentSessionId:resident,residentTaskId:spec.residentTaskId,residentPresetId:spec.residentPresetId,
    previousResidentSessionIds:previous,sessionCwds,
  };
}
function owners(spec,workspaces){
  const p=ownershipSpec(spec), inline=!usesPrivateWorker(p.policy), memberships=new Map(), seenPaths=new Set(), reservedIds=new Set([p.residentSessionId,...p.previousResidentSessionIds]);
  const policy=inline?p:{...p,privateWorkspace:{path:p.dreamingCwd,profile:WORKER_PROFILE}};
  const byCwd=path=>workspaceOwner(policy,pathKey(path));
  for(const row of Object.values(workspaces)){
    const key=pathKey(row.path), owner=byCwd(key);
    if(seenPaths.has(key))throw Error('Duplicate workspace path');seenPaths.add(key);
    for(const id of row.sessionIds){
      if(memberships.has(id))throw Error(`Conflicting workspace membership: ${id}`);
      if(!inline&&reservedIds.has(id)&&owner!==WORKER_PROFILE)throw Error('Resident membership conflicts with private workspace');
      memberships.set(id,owner);
    }
  }
  const known=id=>!inline&&reservedIds.has(id)?WORKER_PROFILE:memberships.get(id)??(has(p.sessionCwds,id)?byCwd(p.sessionCwds[id]):null);
  const session=id=>known(id)??p.defaultProfile;
  function task(id,row){
    const t=row.target, pending=row.pendingDelivery;
    if(t!==undefined&&(!object(t)||!['session','new','new_once'].includes(t.kind)||t.kind==='session'&&!identity(t.sessionId)||t.kind==='new'&&has(t,'sessionId')||t.kind==='new_once'&&has(t,'sessionId')&&!identity(t.sessionId)||t.create!==undefined&&!object(t.create)))throw Error('Invalid schedule target');
    if(!t&&has(row,'sessionId')&&!identity(row.sessionId))throw Error('Invalid legacy schedule binding');
    if(pending!==undefined&&(!object(pending)||!identity(pending.targetSessionId)))throw Error('Invalid native pending delivery');
    const sid=t?t.sessionId:row.sessionId, reservedTarget=pending?.targetSessionId;
    if(id===p.residentTaskId){
      if(sid!==p.residentSessionId||t&&t.kind!=='session'||reservedTarget!==undefined&&reservedTarget!==sid)throw Error('Resident schedule target does not match its saved session');
      return inline?p.defaultProfile:WORKER_PROFILE;
    }
    if(sid!==undefined&&reservedTarget!==undefined&&sid!==reservedTarget)throw Error(`Conflicting schedule destination and pending delivery: ${id}`);
    const facts=[sid===undefined?null:known(sid),reservedTarget===undefined?null:known(reservedTarget),t?.create?.cwd===undefined?null:byCwd(t.create.cwd)].filter(v=>v!==null);
    if(new Set(facts).size>1)throw Error(`Conflicting schedule ownership: ${id}`);
    const owner=facts[0]??p.defaultProfile;
    if(owner===WORKER_PROFILE)throw Error(`Unexpected non-Resident schedule in Dreaming: ${id}`);
    return owner;
  }
  return {profiles:partitionOwners(p),p,session,task,workspace:row=>byCwd(row.path)};
}
function encode(template,global,workspaces,tasks,cache){
  return {...cache,[WORKSPACE_FILE]:bytes({...template.w,global,tables:{workspaces}}),[SCHEDULE_FILE]:bytes({...template.s,tables:{tasks}})};
}
const subset=(entries,keep)=>Object.fromEntries(Object.entries(entries).filter(([id,row])=>keep(id,row)));
const ordered=(prior,current)=>{const remaining=new Set(current);return [...prior.filter(id=>remaining.delete(id)),...remaining];};
export function splitStorages(files,spec){
  const x=readStorages(files), r=owners(spec,x.ws), row=x.ts[r.p.residentTaskId];
  if(!usesPrivateWorker(r.p.policy)){
    if(r.p.residentTaskId&&!row)throw Error('Saved inline Resident schedule is missing');
    for(const row of Object.values(x.ws))r.workspace(row);
    return {partitions:{[r.p.defaultProfile]:files},residentPreviousStatus:row?.status??null,taskOwners:Object.fromEntries(Object.entries(x.ts).map(([id,task])=>[id,r.task(id,task)]))};
  }
  if(!has(x.ts,r.p.residentTaskId))throw Error('Saved Resident schedule is missing');
  const residentPreviousStatus=row.status??'active';
  if(!['active','paused'].includes(residentPreviousStatus))throw Error('Resident schedule must be active or paused before commissioning');
  const taskOwners=Object.fromEntries(Object.entries(x.ts).map(([id,task])=>[id,r.task(id,task)]));
  const partitions=dict();
  for(const profile of r.profiles){
    const ws=subset(x.ws,(_id,value)=>r.workspace(value)===profile), ts=subset(x.ts,id=>taskOwners[id]===profile);
    if(profile===WORKER_PROFILE)ts[r.p.residentTaskId]={...row,status:'paused'};
    const g={...x.g,workspaceIds:x.g.workspaceIds.filter(id=>has(ws,id)),pinnedSessionIds:x.pins.filter(id=>r.session(id)===profile),archivedSessionIds:x.archives.filter(id=>r.session(id)===profile)};
    if(!has(ws,g.defaultWorkspaceId))delete g.defaultWorkspaceId;
    // Native hints are rebuildable and may be consulted by every process sharing sessions/.
    partitions[profile]=encode(x,g,ws,ts,x.cache);
  }
  return {partitions,residentPreviousStatus,taskOwners};
}
function combine(into,from,label){for(const [key,value] of Object.entries(from)){if(has(into,key))throw Error(`Duplicate ${label} in storage partitions: ${key}`);into[key]=value;}}
export function mergeStorages(partitions,spec,{original,restoreUnarmed=false,generatedArchive=()=>false}={}){
  const p=ownershipSpec(spec), profiles=partitionOwners(p);
  if(!object(partitions)||Object.keys(partitions).length!==profiles.length||profiles.some(profile=>!has(partitions,profile)))throw Error('Incomplete storage partitions');
  const ws=dict(),ts=dict(), byProfile=dict(), workspaceIds=[], pins=[], archives=[], cache=dict(), seen=new Set();
  for(const profile of profiles){
    const row=byProfile[profile]=readStorages(partitions[profile]);
    combine(ws,row.ws,'workspace');combine(ts,row.ts,'schedule');workspaceIds.push(...row.g.workspaceIds);
  }
  const baseline=original?readStorages(original):null, first=byProfile[p.defaultProfile], r=owners(p,ws);
  if(p.residentTaskId&&!has(ts,p.residentTaskId))throw Error('Resident task missing from Dreaming partition');
  for(const profile of profiles){
    const row=byProfile[profile];
    if(row.s.unit.version!==first.s.unit.version)throw Error('Schedule domain versions disagree');
    if(Object.values(row.ws).some(w=>r.workspace(w)!==profile)||Object.entries(row.ts).some(([id,t])=>r.task(id,t)!==profile))throw Error('Row is in the wrong partition');
    for(const [source,target] of [[row.pins,pins],[row.archives,archives]])for(const id of source){
      const owner=r.session(id);
      if(owner!==profile&&target===archives&&generatedArchive(profile,id,owner))continue;
      if(owner!==profile)throw Error('Pinned or archived session is in the wrong partition');
      if(seen.has(id))throw Error('Duplicate pinned or archived session ownership');seen.add(id);target.push(id);
    }
    for(const [key,value] of Object.entries(row.cache)){
      // Prefer the session owner's current hint. Duplicated cache rows are never authoritative.
      if(!has(cache,key)||r.session(CACHE.exec(key)[1])===profile)cache[key]=value;
    }
  }
  const g={initialized:true,workspaceIds:ordered(baseline?.g.workspaceIds??[],workspaceIds),pinnedSessionIds:ordered(baseline?.pins??[],pins),archivedSessionIds:ordered(baseline?.archives??[],archives)};
  const priorDefault=baseline?.g.defaultWorkspaceId;
  const defaultSide=priorDefault&&has(ws,priorDefault)?r.workspace(ws[priorDefault]):p.defaultProfile;
  const defaultId=byProfile[defaultSide].g.defaultWorkspaceId??first.g.defaultWorkspaceId;
  if(defaultId!==undefined)g.defaultWorkspaceId=defaultId;
  if(restoreUnarmed&&usesPrivateWorker(p.policy)){
    if(!baseline||!has(baseline.ts,p.residentTaskId)||ts[p.residentTaskId].status!=='paused')throw Error('Missing or inconsistent unarmed Resident rollback evidence');
    const latest=ts[p.residentTaskId], saved=baseline.ts[p.residentTaskId];
    // Undo only the imposed pause, keeping all other newest fields and native receipts.
    if(!['active','paused'].includes(saved.status??'active'))throw Error('Invalid pre-migration Resident status');
    ts[p.residentTaskId]={...latest,status:saved.status??'active'};
  }
  return encode(first,g,ws,ts,cache);
}
