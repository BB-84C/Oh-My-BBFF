import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {isAbsolute} from 'node:path';

export const ADMIN_CREDENTIAL='bbff-hub-admin-v1';
export const ADMIN_GRANT_FILE='admin-mcp-v1.json';
const prefix='hub-admin';
const protocols=['2025-11-25','2025-06-18','2025-03-26'];
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bearer=/^[A-Za-z0-9_-]{43}$/;
const sha=s=>createHash('sha256').update(s).digest();
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const fields=(x,required,optional=[])=>object(x)&&required.every(k=>Object.hasOwn(x,k))&&Object.keys(x).every(k=>required.includes(k)||optional.includes(k));
const text=(s,max)=>typeof s==='string'&&s.length>0&&s.length<=max&&!/[\u0000-\u001f\u007f]/.test(s);
const id=s=>typeof s==='string'&&uuid.test(s);
const profile=s=>text(s,64)&&/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)&&!s.endsWith('.')&&!/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s);
const revision=s=>text(s,256);
const registrySpec=s=>text(s,214)&&/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9._+-]*)?$/i.test(s);
const packageSpec=s=>registrySpec(s)||text(s,1024)&&s.startsWith('file:')&&isAbsolute(s.slice(5))&&/\.tgz$/i.test(s);
const string=max=>({type:'string',minLength:1,maxLength:max});
const shape=(properties={},required=[])=>({type:'object',properties,required,additionalProperties:false});

export function issueAdminGrant(){
  const token=randomBytes(32).toString('base64url');
  return {token,grant:{version:1,id:randomUUID(),tokenSha256:sha(token).toString('hex')}};
}
export function authenticateAdminGrant(grant,token){
  if(!fields(grant,['version','id','tokenSha256'])||grant.version!==1||!id(grant.id)||typeof grant.tokenSha256!=='string'||!/^[a-f0-9]{64}$/.test(grant.tokenSha256)||typeof token!=='string'||!bearer.test(token))return null;
  return timingSafeEqual(sha(token),Buffer.from(grant.tokenSha256,'hex'))?{kind:'hub-admin-mcp',audience:prefix,id:grant.id}:null;
}

const none=x=>fields(x,[]);
const lifecycle={type:'string',enum:['start','stop','restart']};
const sourceSchema={oneOf:[shape({kind:{type:'string',enum:['profile']},profile:string(64)},['kind','profile']),shape({kind:{type:'string',enum:['clean-dsh']}},['kind'])]};
const validSource=x=>fields(x,['kind','profile'])&&x.kind==='profile'&&profile(x.profile)||fields(x,['kind'])&&x.kind==='clean-dsh';
const spec=(name,description,inputSchema,validate,operation,readOnly=true)=>({name,description,inputSchema,validate,operation,annotations:{readOnlyHint:readOnly,destructiveHint:!readOnly}});
const tools=[
  spec('status','Read current Hub status without changing the host.',shape(),none,'status'),
  spec('profiles','List available profiles or inspect one profile revision and bundle composition.',shape({profile:string(64)}),x=>fields(x,[],['profile'])&&(x.profile===undefined||profile(x.profile)),x=>x.profile?'inspectProfile':'listProfiles'),
  spec('instances','Read managed instance state and capabilities.',shape(),none,'listInstances'),
  spec('workspace_rules','Read existing Hub workspace routing rules. This tool does not change them.',shape(),none,'listWorkspaceRules'),
  spec('profile_create_sources','Read Hub Create sources and the current creation revision.',shape(),none,'createSources'),
  spec('profile_create','Create a profile using the same sources and revision checks as Hub Create.',shape({profile:string(64),source:sourceSchema,expectedRevision:string(256)},['profile','source','expectedRevision']),x=>fields(x,['profile','source','expectedRevision'])&&profile(x.profile)&&validSource(x.source)&&revision(x.expectedRevision),'createProfile',false),
  spec('plugin_apply_live','Review the impact of adding or updating a bundle in a running work profile. Without planId this is read-only. After reviewing canApply and the affected profiles, call again with the exact returned planId to submit the write. Does not restart the profile or approve install scripts.',shape({profile:string(64),spec:string(1024),expectedRevision:string(256),planId:{type:'string',format:'uuid',description:'Exact ID returned by the preceding impact review; omit to review only.'}},['profile','spec','expectedRevision']),x=>fields(x,['profile','spec','expectedRevision'],['planId'])&&profile(x.profile)&&packageSpec(x.spec)&&revision(x.expectedRevision)&&(!Object.hasOwn(x,'planId')||id(x.planId)),'applyLivePlugin',false),
  spec('instance_action','Start a managed profile. Stop and restart require the owner to confirm in the local Hub page.',shape({profile:string(64),action:lifecycle,expectedRevision:string(256)},['profile','action']),x=>fields(x,['profile','action'],['expectedRevision'])&&profile(x.profile)&&lifecycle.enum.includes(x.action)&&(x.expectedRevision===undefined||revision(x.expectedRevision)),'instanceAction',false),
  spec('operation_status','Read one operation receipt owned by this management grant.',shape({operationId:string(36)},['operationId']),x=>fields(x,['operationId'])&&id(x.operationId),'operationStatus'),
  spec('dreaming_status','Read current Dreaming status. Does not change its model or schedule.',shape(),none,'dreamingStatus'),
];
const byName=new Map(tools.map(row=>[row.name,row]));
const wire=tools.map(({validate,operation,...row})=>row);

function respond(res,status,value){
  if(res.destroyed||res.writableEnded)return;
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  if(status===401)headers['WWW-Authenticate']='Bearer realm="Hub management"';
  if(status===405)headers.Allow='POST';
  if(status===413)headers.Connection='close';
  if(value!==undefined)headers['Content-Type']='application/json; charset=utf-8';
  res.writeHead(status,headers);res.end(value===undefined?undefined:JSON.stringify(value));
}
const rpcError=(res,code,message,id=null)=>respond(res,200,{jsonrpc:'2.0',id,error:{code,message}});
const rpcResult=(res,id,result)=>respond(res,200,{jsonrpc:'2.0',id,result});
const errorResult=code=>({status:'error',errorCode:code});
const publicResult=(res,id,result,isError=false)=>rpcResult(res,id,{content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,...(isError?{isError:true}:{})});
const deniedHeader=k=>k==='cookie'||k==='origin'||k==='forwarded'||k==='via'||k==='proxy-authorization'||k.startsWith('x-forwarded-')||k.startsWith('x-real-')||k.startsWith('x-relay-')||k.startsWith('x-bbff-hub-');
async function readRpc(req){
  const chunks=[];let size=0;
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length;if(size>16384)return {tooLarge:true};chunks.push(chunk);
  }
  try{return {rpc:JSON.parse(Buffer.concat(chunks).toString('utf8'))};}catch{return {invalid:true};}
}

/** Exact local HTTP seam. No cookie, generic operation proxy, poller, SSE or child process. */
export function createHubMcp({port,authenticate,operations,logger}={}){
  if(typeof authenticate!=='function'||!object(operations))throw new TypeError('MCP requires typed authentication and operations');
  return async ({req,res})=>{
    let requestId=null;
    try{
      if(req.url!=='/mcp')return respond(res,404,{code:'NOT_FOUND'});
      const localPort=typeof port==='function'?port():port;
      if(!Number.isInteger(localPort)||req.socket.localPort!==localPort||!['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)||req.headers.host!==`127.0.0.1:${localPort}`||Object.keys(req.headers).some(deniedHeader))return respond(res,403,{code:'LOCAL_ONLY'});
      const authLines=req.rawHeaders.filter((_,i)=>i%2===0).filter(name=>name.toLowerCase()==='authorization');
      const token=authLines.length===1&&typeof req.headers.authorization==='string'?/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization)?.[1]:null;
      const checked=token?await authenticate(token):null;
      if(checked?.kind!=='hub-admin-mcp'||checked.audience!==prefix||!id(checked.id))return respond(res,401,{code:'UNAUTHORIZED'});
      const principal=Object.freeze({kind:checked.kind,audience:checked.audience,id:checked.id});
      if(req.method!=='POST')return respond(res,405,{code:'METHOD_NOT_ALLOWED'});
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))return respond(res,415,{code:'EXPECTED_JSON'});
      const selected=req.headers['mcp-protocol-version'];
      if(selected!==undefined&&!protocols.includes(selected))return respond(res,400,{code:'UNSUPPORTED_MCP_VERSION'});
      if(Number(req.headers['content-length'])>16384)return respond(res,413,{code:'REQUEST_TOO_LARGE'});
      const {rpc,tooLarge,invalid}=await readRpc(req);
      if(tooLarge)return respond(res,413,{code:'REQUEST_TOO_LARGE'});
      if(invalid)return rpcError(res,-32700,'Parse error');
      if(!object(rpc)||rpc.jsonrpc!=='2.0'||typeof rpc.method!=='string'||(Object.hasOwn(rpc,'id')&&!(Number.isSafeInteger(rpc.id)||text(rpc.id,128))))return rpcError(res,-32600,'Invalid Request');
      if(!Object.hasOwn(rpc,'id'))return respond(res,202);
      requestId=rpc.id;
      switch(rpc.method){
        case 'initialize':{
          if(!object(rpc.params)||typeof rpc.params.protocolVersion!=='string')return rpcError(res,-32602,'Invalid params',requestId);
          return rpcResult(res,requestId,{protocolVersion:protocols.includes(rpc.params.protocolVersion)?rpc.params.protocolVersion:protocols[0],capabilities:{tools:{}},serverInfo:{name:'oh-my-bbff-hub-admin',version:'1'}});
        }
        case 'ping': return rpcResult(res,requestId,{});
        case 'tools/list': return rpcResult(res,requestId,{tools:wire});
        case 'tools/call': break;
        default:return rpcError(res,-32601,'Method not found',requestId);
      }
      if(!fields(rpc.params,['name'],['arguments','_meta']))return rpcError(res,-32602,'Invalid tool call',requestId);
      const def=byName.get(rpc.params.name), args=rpc.params.arguments??{};
      if(!def?.validate(args))return rpcError(res,-32602,'Unknown tool or invalid arguments',requestId);
      if(def.name==='instance_action'&&args.action!=='start')return publicResult(res,requestId,{status:'approval-required',ownerAction:`Open the local Hub → Instances → ${args.profile} → ${args.action==='stop'?'Stop':'Restart'}, and confirm there.`});
      if(res.destroyed||req.aborted)return;
      const invoke=operations[typeof def.operation==='function'?def.operation(args):def.operation];
      if(typeof invoke!=='function')return publicResult(res,requestId,errorResult('OPERATION_UNAVAILABLE'),true);
      const abort=new AbortController();
      const disconnect=()=>{if(!res.writableEnded)abort.abort();};
      res.once('close',disconnect);
      try{
        const value=await invoke(args,{principal,signal:abort.signal});
        if(Array.isArray(value)){
          const [status,result]=value;
          if(!Number.isInteger(status))return publicResult(res,requestId,errorResult('INVALID_HUB_RESULT'),true);
          if(status<200||status>=300)return publicResult(res,requestId,errorResult(typeof result?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(result.code)?result.code:'HUB_OPERATION_FAILED'),true);
          return publicResult(res,requestId,object(result)?result:{status:'accepted'});
        }
        return publicResult(res,requestId,object(value)?value:errorResult('INVALID_HUB_RESULT'),!object(value));
      }finally{res.off('close',disconnect);}
    }catch{
      try{logger?.warn?.('Hub management MCP request failed');}catch{}
      if(requestId===null)respond(res,503,{code:'MCP_UNAVAILABLE'});
      else rpcError(res,-32603,'Hub management request failed',requestId);
    }
  };
}
