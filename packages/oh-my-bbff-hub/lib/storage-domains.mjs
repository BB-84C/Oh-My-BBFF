// Versioned offline format adapter; does not load DSH or start a scheduler.
import {isAbsolute,normalize,resolve,parse} from 'node:path';
const WK='workspace.json', SC='schedule.json';
const CACHE=/^session_projcache\/sessions\/([a-zA-Z0-9][\w-]{0,180})\.json$/;
const key=v=>{if(typeof v!=='string'||!v||!isAbsolute(v)||resolve(v)===parse(resolve(v)).root)throw Error('Invalid absolute workspace ownership path');const p=resolve(normalize(v));return process.platform==='win32'?p.toLowerCase():p;};
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v);
const list=(v,label)=>{if(!Array.isArray(v)||v.some(x=>typeof x!=='string'||!x)||new Set(v).size!==v.length)throw Error(`Invalid ${label} sequence`);return v;};
const bytes=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const own=(o,k)=>Object.hasOwn(o,k);
const dict=()=>Object.create(null);
const cachePaths=f=>Object.keys(f).filter(k=>CACHE.test(k));
function envelope(files,file,name,version){
  let value;try{value=JSON.parse(files[file]);}catch(e){throw Error(`Invalid/missing ${file}`,{cause:e});}
  if(value?.unit?.name!==name||!version.includes(value?.unit?.version))throw Error(`Unsupported ${name} domain version`);
  if(!obj(value.tables))throw Error(`Invalid ${name} tables`);return value;
}
function load(files){
  if(!obj(files))throw Error('Invalid storage file inventory');
  for(const [name,b] of Object.entries(files))if(!Buffer.isBuffer(b)||![WK,SC].includes(name)&&!CACHE.test(name))throw Error(`Unknown native storage input: ${name}`);
  const w=envelope(files,WK,'workspace',[2]), s=envelope(files,SC,'schedule',[1,2]);
  const g=w.global, ws=w.tables.workspaces, ts=s.tables.tasks;
  if(!obj(g)||g.initialized!==true||Object.keys(g).some(k=>!['initialized','workspaceIds','defaultWorkspaceId','pinnedSessionIds','archivedSessionIds','pendingMutation'].includes(k))||!obj(ws)||!obj(ts)||Object.keys(w.tables).length!==1||Object.keys(s.tables).length!==1||s.global!==null)throw Error('Invalid native domain shape (initialized v2 workspace and native task table required)');
  if(g.pendingMutation!=null)throw Error('Pending workspace mutation must be recovered before migration');
  const ids=list(g.workspaceIds,'workspace IDs');
  if(ids.length!==Object.keys(ws).length||ids.some(id=>!own(ws,id))||(g.defaultWorkspaceId!==undefined&&!own(ws,g.defaultWorkspaceId)))throw Error('Unknown or dangling workspace ID');
  const pins=list(g.pinnedSessionIds??[],'pinned IDs'), archives=list(g.archivedSessionIds??[],'archived IDs');
  if(pins.some(id=>archives.includes(id)))throw Error('One session is both pinned and archived');
  for(const row of Object.values(ws)){if(!obj(row))throw Error('Invalid workspace row');key(row.path);list(row.sessionIds,'workspace sessions');}
  for(const [id,row] of Object.entries(ts))if(!obj(row?.record)||row.record.id!==id||!['active','paused','ended','inactive'].includes(row.status??'active')||!Number.isFinite(Date.parse(row.record.scheduledAt)))throw Error('Invalid native schedule row');
  return {files,w,s,g,ws,ts,pins,archives};
}
function rules(spec){
  const resident=spec?.residentSessionId, taskId=spec?.residentTaskId;
  if(typeof resident!=='string'||!resident||typeof taskId!=='string'||!taskId||!obj(spec?.sessionCwds))throw Error('Verified Resident and schedule IDs and session ownership are required');
  const dir=key(spec.dreamingCwd), cwdOwner=p=>key(p)===dir?'dreaming':'web';
  if(!own(spec.sessionCwds,resident)||cwdOwner(spec.sessionCwds[resident])!=='dreaming')throw Error('Resident session ownership differs from Dreaming cwd');
  const which=id=>{
    if(typeof id!=='string'||!own(spec.sessionCwds,id))throw Error(`Unverified session ownership: ${String(id)}`);
    return cwdOwner(spec.sessionCwds[id]);
  };
  const workspace=row=>{const side=cwdOwner(row.path);for(const id of row.sessionIds)if(which(id)!==side)throw Error(`Workspace/session ownership mismatch: ${id}`);return side;};
  function task(id,row){
    const t=row.target;
    if(t!==undefined&&(!obj(t)||!['session','new','new_once'].includes(t.kind)||t.kind==='session'&&typeof t.sessionId!=='string'||t.kind==='new'&&t.sessionId!==undefined))throw Error('Invalid schedule target');
    const sid=t?t.sessionId:row.sessionId;
    if(id===taskId&&(sid!==resident||t?.kind==='new'))throw Error('Resident schedule target does not match its saved session');
    const facts=[];
    if(sid!==undefined&&own(spec.sessionCwds,sid))facts.push(which(sid));
    else if(sid!==undefined&&(!t||t.kind==='session'))throw Error('Unverified schedule target ownership');
    if(t?.create?.cwd!==undefined)facts.push(cwdOwner(t.create.cwd));
    const recorded=row.pendingDelivery?.targetSessionId;
    if(recorded!==undefined&&own(spec.sessionCwds,recorded))facts.push(which(recorded));
    if(!facts.length||new Set(facts).size!==1)throw Error(`Missing or conflicting schedule ownership: ${id}`);
    const side=facts[0];
    if(side==='dreaming'&&id!==taskId)throw Error(`Unexpected non-Resident schedule in Dreaming: ${id}`);
    return side;
  }
  return {resident,taskId,workspace,task,which};
}
function proveMembership(rows){
  const pathKeys=new Set(), ids=new Set();
  for(const row of Object.values(rows)){
    const path=key(row.path);if(pathKeys.has(path))throw Error('Duplicate workspace path');pathKeys.add(path);
    for(const id of row.sessionIds){if(ids.has(id))throw Error(`Duplicate workspace ownership: ${id}`);ids.add(id);}
  }
}
function encode(dest,part){
  return {...part.cache,[WK]:bytes({...dest.w,global:part.global,tables:{workspaces:part.ws}}),[SC]:bytes({...dest.s,tables:{tasks:part.ts}})};
}
function classify(x,r,side){
  const part={ws:dict(),ts:dict(),cache:dict(),global:{initialized:true,workspaceIds:[],pinnedSessionIds:[],archivedSessionIds:[]}};
  for(const id of x.g.workspaceIds)if(r.workspace(x.ws[id])===side){part.global.workspaceIds.push(id);part.ws[id]=x.ws[id];}
  if(own(part.ws,x.g.defaultWorkspaceId))part.global.defaultWorkspaceId=x.g.defaultWorkspaceId;
  part.global.pinnedSessionIds=x.pins.filter(id=>r.which(id)===side);part.global.archivedSessionIds=x.archives.filter(id=>r.which(id)===side);
  for(const [id,row] of Object.entries(x.ts))if(r.task(id,row)===side)part.ts[id]=row;
  for(const path of cachePaths(x.files))if(r.which(CACHE.exec(path)[1])===side)part.cache[path]=Buffer.from(x.files[path]);
  return part;
}
const pair=(a,b,label)=>{for(const k of Object.keys(b))if(own(a,k))throw Error(`Duplicate ${label} in storage partitions: ${k}`);return {...a,...b};};

/** Reverse merge uses the latest disjoint rows, not stale pre-migration snapshots. */
export function mergeStorages({web,dreaming},spec){
  const w=load(web), d=load(dreaming), r=rules(spec);
  if(w.s.unit.version!==d.s.unit.version)throw Error('Schedule domain versions disagree');
  const ws=pair(w.ws,d.ws,'workspace'), ts=pair(w.ts,d.ts,'schedule'), cache=pair(Object.fromEntries(cachePaths(web).map(k=>[k,web[k]])),Object.fromEntries(cachePaths(dreaming).map(k=>[k,dreaming[k]])),'cache row');
  proveMembership(ws);
  const wp=classify(w,r,'web'), dp=classify(d,r,'dreaming');
  const counted=Object.keys(wp.ws).length+Object.keys(dp.ws).length+Object.keys(wp.ts).length+Object.keys(dp.ts).length+Object.keys(wp.cache).length+Object.keys(dp.cache).length+wp.global.pinnedSessionIds.length+dp.global.pinnedSessionIds.length+wp.global.archivedSessionIds.length+dp.global.archivedSessionIds.length;
  if(counted!==Object.keys(ws).length+Object.keys(ts).length+Object.keys(cache).length+w.pins.length+d.pins.length+w.archives.length+d.archives.length)throw Error('Row is in the wrong partition');
  if(!own(dp.ts,r.taskId))throw Error('Resident task missing from Dreaming partition');
  const g={initialized:true,workspaceIds:[...w.g.workspaceIds,...d.g.workspaceIds],pinnedSessionIds:[...w.pins,...d.pins],archivedSessionIds:[...w.archives,...d.archives]};
  if(w.g.defaultWorkspaceId!==undefined)g.defaultWorkspaceId=w.g.defaultWorkspaceId;
  return encode(w,{global:g,ws,ts,cache:{...wp.cache,...dp.cache}});
}

export function splitStorages(files,spec){
  const x=load(files), r=rules(spec);proveMembership(x.ws);
  if(!own(x.ts,r.taskId))throw Error('Saved Resident schedule is missing');
  const w=classify(x,r,'web'), d=classify(x,r,'dreaming');
  if(!own(d.ts,r.taskId))throw Error('Resident schedule ownership is not Dreaming');
  const residentPreviousStatus=d.ts[r.taskId].status??'active';
  if(residentPreviousStatus==='active')d.ts[r.taskId]={...d.ts[r.taskId],status:'paused'};
  return {web:encode(x,w),dreaming:encode(x,d),residentPreviousStatus};
}
