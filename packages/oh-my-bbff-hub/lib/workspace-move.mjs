import {WORKSPACE_FILE,SCHEDULE_FILE,readStorages} from './storage-domains.mjs';
import {pathKey,containsPath,workspaceOwner} from './workspace-routing.js';
import {isInstanceProfile} from './state.mjs';

const fail=(code,message)=>Object.assign(Error(message),{code,status:409});
const encode=v=>Buffer.from(JSON.stringify(v,null,2)+'\n');
const has=(o,k)=>Object.hasOwn(o,k);
const order=rows=>rows.slice().sort((a,b)=>pathKey(b.path).length-pathKey(a.path).length);
export const replaceArchiveSlice=(source,target,transferred)=>[...new Set([...target.filter(id=>!transferred.has(id)),...source.filter(id=>transferred.has(id))])];
function render(input,ws,tasks,global){
  return {...input.cache,[WORKSPACE_FILE]:encode({...input.w,global,tables:{workspaces:ws}}),[SCHEDULE_FILE]:encode({...input.s,tables:{tasks}})};
}

/** Transform only the two exact offline native storage inputs. No session
 * bytes, Team binding files, writes, activation receipts or process calls. */
export function planWorkspaceMove({source,target,workspacePath,from,to,workspaceRules,defaultProfile,sessionCwds={},privateWorkspace}){
  if(!isInstanceProfile(from)||!isInstanceProfile(to)||from===to||!isInstanceProfile(defaultProfile)||!Array.isArray(workspaceRules))throw fail('WORKSPACE_MOVE_UNVERIFIED','Choose two verified work profiles.');
  const src=readStorages(source), dst=readStorages(target), key=pathKey(workspacePath);
  const policy={defaultProfile,workspaceRules:order(workspaceRules),...(privateWorkspace?{privateWorkspace}: {})};
  if(workspaceOwner(policy,key)!==from)throw fail('WORKSPACE_OWNER_CHANGED','The workspace has a different owner.');
  const found=Object.entries(src.ws).filter(([,w])=>pathKey(w.path)===key);
  if(found.length!==1)throw fail('WORKSPACE_NOT_FOUND','The source does not contain exactly one native workspace with that path.');
  const [workspaceId,row]=found[0], moved=new Set(row.sessionIds);
  if(has(dst.ws,workspaceId)||Object.values(dst.ws).some(w=>pathKey(w.path)===key||w.sessionIds.some(id=>moved.has(id))))throw fail('WORKSPACE_MOVE_COLLISION','The destination already has that workspace or one of its session memberships.');
  if(Object.entries(src.ws).some(([id,w])=>id!==workspaceId&&w.sessionIds.some(id=>moved.has(id))))throw fail('WORKSPACE_MOVE_COLLISION','The source has duplicate session ownership.');
  if(src.s.unit.version!==dst.s.unit.version)throw fail('WORKSPACE_MOVE_UNVERIFIED','The native schedule schema versions do not match.');
  const rules=order([...workspaceRules.filter(rule=>pathKey(rule.path)!==key),{path:row.path,profile:to}]);
  const nextPolicy={...policy,workspaceRules:rules}, owner=cwd=>workspaceOwner(policy,cwd), nextOwner=cwd=>workspaceOwner(nextPolicy,cwd);
  // Do not silently move a second workspace that shares the selected path's
  // prefix. An explicit more-specific rule continues to govern that row.
  for(const [id,w] of [...Object.entries(src.ws),...Object.entries(dst.ws)])if(id!==workspaceId&&owner(w.path)!==nextOwner(w.path))throw fail('WORKSPACE_NESTED','Assign the nested workspace separately before moving this one.');
  const movesPath=cwd=>{const path=pathKey(cwd);return containsPath(key,path)&&owner(path)===from&&nextOwner(path)===to;};
  const taskIds=[];
  for(const [id,t] of Object.entries(src.ts)){
    const target=t.target, sid=target?.sessionId??t.sessionId, held=t.pendingDelivery?.targetSessionId;
    if(sid!==undefined&&typeof sid!=='string'||held!==undefined&&typeof held!=='string'||sid!==undefined&&held!==undefined&&sid!==held)throw fail('WORKSPACE_TASK_OWNER_UNKNOWN',`Conflicting destination for schedule ${id}.`);
    const evidence=[];
    for(const x of [sid,held])if(x!==undefined){
      if(moved.has(x))evidence.push(true);
      else if(typeof sessionCwds[x]==='string')evidence.push(movesPath(sessionCwds[x]));
    }
    if(target?.create?.cwd!==undefined)evidence.push(movesPath(target.create.cwd));
    if(!evidence.includes(true)){
      if((sid!==undefined||held!==undefined)&&!evidence.length)throw fail('WORKSPACE_TASK_OWNER_UNKNOWN',`Verify the destination of schedule ${id} before moving the workspace.`);
      continue;
    }
    if(evidence.includes(false))throw fail('WORKSPACE_TASK_OWNER_UNKNOWN',`Conflicting destination for schedule ${id}.`);
    if(t.pendingDelivery)throw fail('WORKSPACE_TASK_PENDING',`Wait for schedule ${id} to finish its in-flight delivery.`);
    if(has(dst.ts,id))throw fail('WORKSPACE_MOVE_COLLISION',`Schedule ${id} already exists at the destination.`);
    taskIds.push(id);
  }
  const srcWs={...src.ws}, dstWs={...dst.ws,[workspaceId]:row}, srcTasks={...src.ts}, dstTasks={...dst.ts};
  delete srcWs[workspaceId];for(const id of taskIds){dstTasks[id]=srcTasks[id];delete srcTasks[id];}
  const srcGlobal={...src.g,workspaceIds:src.g.workspaceIds.filter(id=>id!==workspaceId)}, dstGlobal={...dst.g,workspaceIds:[...dst.g.workspaceIds,workspaceId]};
  if(srcGlobal.defaultWorkspaceId===workspaceId)delete srcGlobal.defaultWorkspaceId;
  srcGlobal.pinnedSessionIds=src.pins.filter(id=>!moved.has(id));
  dstGlobal.pinnedSessionIds=[...new Set([...dst.pins,...src.pins.filter(id=>moved.has(id))])];
  const carried=new Set(moved);
  for(const [id,cwd] of Object.entries(sessionCwds))if(typeof cwd==='string'&&movesPath(cwd))carried.add(id);
  srcGlobal.archivedSessionIds=src.archives.filter(id=>!carried.has(id));
  dstGlobal.archivedSessionIds=replaceArchiveSlice(src.archives,dst.archives,carried);
  if(dstGlobal.pinnedSessionIds.some(id=>dstGlobal.archivedSessionIds.includes(id)))throw fail('WORKSPACE_MOVE_COLLISION','Resolve conflicting pin and archive markers at the destination first.');
  return {workspaceId,workspaceRules:rules,taskIds,source:render(src,srcWs,srcTasks,srcGlobal),target:render(dst,dstWs,dstTasks,dstGlobal)};
}
