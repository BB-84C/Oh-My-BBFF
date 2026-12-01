// Bind the dedicated MCP transport to existing Hub business checks. The
// server never supplies an arbitrary route, verb, session or owner principal.
import {isInstanceProfile} from './state.mjs';

const notFound=()=>[404,{code:'NOT_FOUND'}];
const unavailable=()=>[503,{code:'HUB_MCP_UNAVAILABLE'}];
const deny=code=>[409,{code}];
export const hubActor=viewer=>viewer.managementGrant?`mcp:${viewer.managementGrant}`:viewer.local?'local':viewer.deviceId;

export function makeMcpOperations({fleet,setup,cutover,port}){
  const created=new Map();
  const context=principal=>({local:true,managementGrant:principal.id,deviceId:null,authority:`127.0.0.1:${port()}`,session:`mcp:${principal.id}`});
  const encoded=key=>isInstanceProfile(key)?encodeURIComponent(key):null;
  async function call(principal,method,path,input){
    const current=fleet();if(!current)return unavailable();
    const write=method==='POST';
    if(write&&setup()?.isTopologyCommit?.())return deny('ACTION_PENDING');
    if(write&&cutover()?.frozen())return deny('CUTOVER_IN_PROGRESS');
    const viewer=context(principal);
    return await current.call({method,path,u:new URL(path,`http://${viewer.authority}`),viewer,body:async()=>input})??notFound();
  }
  async function createSources(principal){
    const x=await setup()?.call({method:'GET',path:'/api/v1/profile-setup',viewer:context(principal)});if(!x)return unavailable();
    const [status,v]=x;if(status!==200)return x;
    return [200,{revision:v.revision,templateProfile:v.templateProfile,profiles:v.profiles,canCreate:v.can?.create===true,cleanSources:{dsh:v.cleanSources?.dsh===true}}];
  }
  function remember(id,principal){
    for(const [key,value] of created)if(value.until<=Date.now())created.delete(key);
    if(created.size>=64)created.delete(created.keys().next().value);
    created.set(id,{owner:principal.id,until:Date.now()+600_000});
  }
  return {
    status(_,{principal}){const current=fleet();if(!current)return unavailable();const v=current.instances(context(principal));return {ready:true,revision:v.revision,profiles:v.instances.map(x=>({profile:x.profile,status:x.status}))};},
    listInstances(_,{principal}){const current=fleet();if(!current)return unavailable();const v=current.instances(context(principal));return {revision:v.revision,instances:v.instances.map(x=>({profile:x.profile,status:x.status,can:{start:x.can?.start===true}}))};},
    listProfiles:(_,{principal})=>call(principal,'GET','/api/v1/profiles'),
    inspectProfile:({profile},{principal})=>encoded(profile)?call(principal,'GET',`/api/v1/profiles/${encoded(profile)}`):notFound(),
    listWorkspaceRules:(_,{principal})=>call(principal,'GET','/api/v1/workspaces'),
    dreamingStatus:(_,{principal})=>call(principal,'GET','/api/v1/dreaming'),
    createSources:(_,{principal})=>createSources(principal),
    async createProfile(input,{principal}){
      if(!setup()||!fleet())return unavailable();
      if(setup().isTopologyCommit?.())return deny('ACTION_PENDING');
      if(cutover()?.frozen())return deny('CUTOVER_IN_PROGRESS');
      const result=await setup().call({method:'POST',path:'/api/v1/profiles',viewer:context(principal),body:async()=>input});
      if(result?.[0]===202&&typeof result[1]?.operationId==='string')remember(result[1].operationId,principal);
      return result??notFound();
    },
    async applyLivePlugin({profile,spec,expectedRevision,planId},{principal}){
      const key=encoded(profile);if(!key)return notFound();
      const current=fleet(), viewer=context(principal);if(!current)return unavailable();
      if(current.instances(viewer).instances.find(x=>x.profile===profile)?.status!=='READY')return deny('NOT_READY');
      if(!planId)return call(principal,'POST','/api/v1/upgrade-impact/preview',{kind:'bundle',profile,spec,expectedRevision});
      return call(principal,'POST',`/api/v1/profiles/${key}/bundles`,{action:'add',spec,expectedRevision,planId});
    },
    async instanceAction({profile,action,expectedRevision},{principal}){
      const key=encoded(profile);if(!key)return notFound();if(action!=='start')return deny('CONFIRMATION_REQUIRED');
      if(expectedRevision!==undefined&&expectedRevision!==fleet()?.instances(context(principal)).revision)return deny('STALE_REVISION');
      return call(principal,'POST',`/api/v1/instances/${key}/actions`,{action:'start'});
    },
    async operationStatus({operationId},{principal}){
      const known=created.get(operationId);
      if(!known)return call(principal,'GET',`/api/v1/operations/${encodeURIComponent(operationId)}`);
      if(known.owner!==principal.id||known.until<=Date.now())return notFound();
      const result=await setup()?.call({method:'GET',path:'/api/v1/profile-setup',viewer:context(principal)});
      if(result?.[0]!==200||result[1]?.lastOperation?.id!==operationId)return notFound();
      const {state,error,profile}=result[1].lastOperation;
      return [200,{operationId,state,profile,...(error?{error:{code:error.code}}:{})}];
    },
  };
}
