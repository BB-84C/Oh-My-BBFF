import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readStorages,WORKSPACE_FILE,SCHEDULE_FILE} from '../lib/storage-domains.mjs';
const a=join(import.meta.dirname,'fixtures','work-alpha'), b=join(import.meta.dirname,'fixtures','work-beta');
const json=v=>Buffer.from(JSON.stringify(v));
const task=(id,sessionId)=>({record:{id,scheduledAt:'2034-01-01T12:00:00.000Z'},status:'active',target:{kind:'session',sessionId},lastDelivery:{messageId:'keep-'+id}});
function files(workspaces,tasks,{pinnedSessionIds=[],archivedSessionIds=[],defaultWorkspaceId}={}){
  return {[WORKSPACE_FILE]:json({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:Object.keys(workspaces),pinnedSessionIds,archivedSessionIds,...(defaultWorkspaceId?{defaultWorkspaceId}:{})},tables:{workspaces}}),
    [SCHEDULE_FILE]:json({unit:{name:'schedule',version:2},global:null,tables:{tasks}})};
}
function fixture(){
  const alpha={path:a,sessionIds:['session-alpha'],title:'unchanged'};
  const owner={from:'base',to:'re',workspacePath:a,defaultProfile:'base',workspaceRules:[],sessionCwds:{'session-alpha':a,'session-beta':b}};
  const work=task('alpha-task','session-alpha'), peer=task('beta-task','session-beta');
  return {owner,work,peer,alpha,source:files({alpha,beta:{path:b,sessionIds:['session-beta']}},{'alpha-task':work,'beta-task':peer},{pinnedSessionIds:['session-alpha'],defaultWorkspaceId:'alpha'}),target:files({}, {})};
}

test('workspace transfer filter-copies records, tasks and receipts and moving back uses the same operation',async()=>{
  const {planWorkspaceMove}=await import('../lib/workspace-move.mjs'), f=fixture();
  const moved=planWorkspaceMove({...f.owner,source:f.source,target:f.target});
  assert.deepEqual(moved.workspaceRules,[{path:a,profile:'re'}]);
  const source=readStorages(moved.source), dest=readStorages(moved.target);
  assert.deepEqual(source.g.workspaceIds,['beta']);assert.equal(source.g.defaultWorkspaceId,undefined);
  assert.deepEqual(dest.ws.alpha,f.alpha);assert.deepEqual(dest.pins,['session-alpha']);
  assert.deepEqual(source.ts['beta-task'],f.peer);assert.equal(source.ts['alpha-task'],undefined);assert.deepEqual(dest.ts['alpha-task'],f.work);
  const back=planWorkspaceMove({...f.owner,from:'re',to:'base',workspaceRules:moved.workspaceRules,source:moved.target,target:moved.source});
  assert.deepEqual(readStorages(back.target).ws.alpha,f.alpha);assert.deepEqual(readStorages(back.target).ts['alpha-task'].lastDelivery,f.work.lastDelivery);
  assert.equal(readStorages(back.source).ts['alpha-task'],undefined);
  assert.equal(readStorages(f.source).g.defaultWorkspaceId,'alpha','planning does not mutate its inputs');
});

test('move replaces destination archive bits using owner bits, including an archive-only subagent',async()=>{
  const {planWorkspaceMove}=await import('../lib/workspace-move.mjs'), f=fixture(), s=readStorages(f.source);
  const source=files(s.ws,s.ts,{archivedSessionIds:['session-alpha','agent-descendant']}),
    target=files({}, {},{archivedSessionIds:['session-alpha','session-auto-child','session-unknown','session-beta']});
  const sessionCwds={...f.owner.sessionCwds,'agent-descendant':join(a,'nested'),'session-auto-child':join(a,'nested')};
  const result=planWorkspaceMove({...f.owner,source,target,sessionCwds});
  assert.deepEqual(readStorages(result.source).archives,[]);
  assert.deepEqual(readStorages(result.target).archives,['session-unknown','session-beta','session-alpha','agent-descendant']);
});

test('duplicate target rows, ambiguous task ownership and in-flight delivery refuse the move',async()=>{
  const {planWorkspaceMove}=await import('../lib/workspace-move.mjs'), f=fixture();
  assert.throws(()=>planWorkspaceMove({...f.owner,source:f.source,target:files({alpha:f.alpha},{})}),{code:'WORKSPACE_MOVE_COLLISION'});
  const unpack=readStorages(f.source);
  const clash={...f.work,target:{...f.work.target,create:{cwd:b}}};
  assert.throws(()=>planWorkspaceMove({...f.owner,source:files(unpack.ws,{'alpha-task':clash}),target:f.target}),{code:'WORKSPACE_TASK_OWNER_UNKNOWN'});
  const pending={...f.work,pendingDelivery:{targetSessionId:'session-alpha'}};
  assert.throws(()=>planWorkspaceMove({...f.owner,source:files(unpack.ws,{'alpha-task':pending}),target:f.target}),{code:'WORKSPACE_TASK_PENDING'});
});
