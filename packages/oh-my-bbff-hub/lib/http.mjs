import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import manifest from '../package.json' with {type:'json'};
import {visibleModelBlockers} from './model-startup.mjs';
import {directLoopback} from './auth.mjs';
import {isLocalDevice} from './door-contract.mjs';
import {encodeOpenIntent,normalizeOpenIntent} from './hub-open-intent.mjs';
import {navigationFacts,resumeAsset,resumeKey,resumePage} from './pair-resume.mjs';
import {makePairHandler,sendPairStyle,pairPath,pairStylePath,safeSession} from './remote/gate.mjs';
const assets=new Map([['/',['index.html','text/html; charset=utf-8']],['/app.mjs',['app.mjs','text/javascript; charset=utf-8']],['/style.css',['style.css','text/css; charset=utf-8']],['/workspace-review.mjs',['workspace-review.mjs','text/javascript; charset=utf-8']],[resumeAsset,['pair-resume.mjs','text/javascript; charset=utf-8']]]);
const baseHeaders={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"};
const send=(res,status,message,headers={})=>{res.writeHead(status,{...baseHeaders,'Content-Type':'application/json; charset=utf-8',...headers});res.end(message===undefined?undefined:JSON.stringify(message));};
function readBody(req){return new Promise((resolve,reject)=>{
  let size=0;const data=[];req.on('data',c=>{size+=c.length;if(size<=4096)data.push(c);});
  req.on('end',()=>{if(size>4096)return reject(Error('Request too large'));try{resolve(JSON.parse(Buffer.concat(data).toString('utf8')));}catch(e){reject(e);}});req.on('error',reject);
});}
export function makeHttpServer({port,browserPort=port,profile=()=>'web',ctl,auth,openInstance,openDirect,directAvailability,drain,serviceId,nativeStatus,devices,remote,published,multi=()=>null,cutover=()=>null,profileSetup=()=>null,mcp,revision=()=>null,ready=()=>true,runtimeBlocked,runtimeStatus,onError=()=>{},onPairingNavigation=()=>{},teamModelHints=()=>[]}){
  const tickets=new Map();
  const binding=header=>createHash('sha256').update(header).digest('hex');
  let remotePair;
  return createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192},async(req,res)=>{
    // TCP bind owns the singleton before any writes. It does not mean the
    // browser grant ledger or API handlers are ready to answer.
    if(!ready())return send(res,503,{code:'HUB_STARTING'},{'Retry-After':'1'});
    // The exact machine-to-machine route owns its independent auth. It never
    // reaches browser cookie, pairing, ticket or Origin handling below.
    if(req.url==='/mcp'&&mcp){
      try{if(runtimeBlocked&&await runtimeBlocked())return send(res,409,{code:'RUNTIME_REBIND_PENDING'});return await mcp({req,res});}catch(e){onError(e);if(!res.headersSent)return send(res,503,{code:'MCP_UNAVAILABLE'});return res.destroy();}
    }
    const control=directLoopback(req,port()), local=control||directLoopback(req,browserPort());
    const route=local?{authority:req.headers.host,scheme:'http'}:req.socket.localPort===browserPort()?published?.(req.headers.host):null;
    const origin=route&&`${route.scheme}://${route.authority}`, method=req.method;
    if(!route||(req.headers.origin!==undefined&&req.headers.origin!==origin)||(!['GET','HEAD','OPTIONS'].includes(method)&&(req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site')))return send(res,403,{code:'ORIGIN'});
    if(!req.url?.startsWith('/')||req.url.startsWith('//'))return send(res,400,{code:'BAD_REQUEST'});
    const u=new URL(req.url,origin), path=u.pathname;
    if(u.origin!==origin||req.url.split('?',1)[0].includes('\\'))return send(res,400,{code:'BAD_REQUEST'});
    try{
      const store=devices?.(), routes=remote?.();
      if(path===pairStylePath&&method==='GET')return await sendPairStyle(res);
      const pairRoute=!local&&path===pairPath&&store;
      const pair=()=> (remotePair??=makePairHandler(store,{returnProfile:key=>multi()?.supervisors.has(key)?key:null,restoreScript:resumeAsset}))(req,res,route,u);
      if(pairRoute&&method!=='GET')return await pair();
      const raw=req.headers.cookie;
      const credential=!local&&store?await (store.inspectCredential?.(raw)??Promise.resolve(store.authenticate(raw)).then(device=>({device,state:device?'valid':'invalid',present:!!store.cookieValue(raw)}))):null;
      const device=isLocalDevice(credential?.device)?null:credential?.device;
      const retry=u.searchParams.has(resumeKey), facts=navigationFacts(req);
      const record=outcome=>onPairingNavigation({outcome,site:facts.site,mode:facts.mode,present:credential?.present===true,cookie:device?'valid':credential?.present?'invalid':'missing',retry});
      const register=(value,issue=false)=>store?.localSignIn?.(auth()?.doorCredential(value),{issue});
      const registerCookie=cookie=>!store?.localSignIn||register(auth()?.cookieValue(cookie?.split(';',1)[0]),true);
      if(device)res.setHeader('Set-Cookie',store.renew(req.headers.cookie,route.scheme==='https'));
      if(method==='GET'&&path==='/'&&u.searchParams.has('token')){
        if(!local)return send(res,403,{code:'LOCAL_ONLY'});
        const tokens=u.searchParams.getAll('token'), existing=auth()?.cookieValue(req.headers.cookie);
        const redeemed=tokens.length===1?await auth()?.redeem(tokens[0]):null;
        const cookie=redeemed&&existing?.startsWith('v2.')&&await register(existing)?auth().renew(existing):redeemed;
        return cookie&&await registerCookie(cookie)?send(res,303,undefined,{Location:'./','Set-Cookie':cookie}):send(res,401,{code:'INVALID_LAUNCH',message:'Launch link invalid or expired. Open the local Hub and choose Continue.'});
      }
      // Remote document routes are Lax-equivalent after the resume hop.
      // GET / and GET /_bbff/pair may render, renew or navigate only. Never
      // execute a query-driven action here or from the resulting page. The
      // independently gated local-only launch token above is not this route.
      if(!local&&method==='GET'&&(path==='/'||pairRoute)){
        if(device){
          if(retry)void record('bounce-recovered');
          if(pairRoute){
            const profile=u.searchParams.get('returnProfile'), session=safeSession(u.searchParams.get('bbff_session')), query=new URLSearchParams();
            if(session)query.set('bbff_session',session);
            if(multi()?.supervisors.has(profile))query.set('returnProfile',profile);
            return send(res,303,undefined,{Location:'/'+(query.size?'?'+query:'')+(query.has('returnProfile')?'#unit-'+encodeURIComponent(profile):'')});
          }
          if(retry){u.searchParams.delete(resumeKey);return send(res,303,undefined,{Location:'/'+u.search});}
        }else{
          const html=!credential?.present&&!retry&&facts.resume?resumePage(u):null;
          if(html){
            void record('bounce');
            res.writeHead(200,{...baseHeaders,'Content-Type':'text/html; charset=utf-8'});res.end(html);return;
          }
          void record('unpaired');
          if(pairRoute)return await pair();
          const forward=new URLSearchParams(u.search);const location=pairPath+(forward.size?'?'+forward:'');
          return send(res,303,undefined,{Location:location});
        }
      }
      const localValue=local?auth()?.cookieValue(req.headers.cookie):null;
      if(method==='GET'&&assets.has(path)){
        const [name,type]=assets.get(path), bytes=await readFile(new URL('../web/'+name,import.meta.url));
        res.writeHead(200,{...baseHeaders,'Content-Type':type});res.end(bytes);return;
      }
      if(!path.startsWith('/api/v1/'))return send(res,404,{code:'NOT_FOUND'});
      const direct=method==='POST'&&path.match(/^\/api\/v1\/instances\/([\w.-]{1,64})\/open-direct$/);
      if(direct&&!local)return send(res,403,{code:'LOCAL_ONLY'});
      if(path==='/api/v1/local-session'&&method==='POST'){
        if(!local||req.headers['sec-fetch-site']!=='same-origin')return send(res,403,{code:'LOCAL_ONLY'});
        const existing=auth()?.cookieValue(req.headers.cookie);
        if(existing?.startsWith('v2.')&&await register(existing))return send(res,204,undefined,{'Set-Cookie':auth().renew(existing)});
        const cookie=auth()?.localSession();return cookie&&await registerCookie(cookie)?send(res,204,undefined,{'Set-Cookie':cookie}):send(res,503,{code:'NOT_READY'});
      }
      const localGrant=localValue?.startsWith('v2.')&&store?.localSignIn?await register(localValue):null;
      if(local?!localValue||localValue.startsWith('v2.')&&store?.localSignIn&&!localGrant:!device)return send(res,401,{code:'LOGIN_REQUIRED'});
      const localRenew=localValue&&auth()?.renew(localValue);
      if(localRenew)res.setHeader('Set-Cookie',localRenew);
      const session=local?localValue:store.cookieValue(req.headers.cookie);
      if(!local&&(path.startsWith('/api/v1/devices')||path==='/api/v1/hub/shutdown'))return send(res,403,{code:'LOCAL_ONLY'});
      if(method==='GET'&&path==='/api/v1/hub/runtime'&&runtimeStatus){
        if(!control||!serviceId||req.headers['x-bbff-hub-service']!==serviceId)return send(res,403,{code:'SERVICE_ONLY'});
        return send(res,200,await runtimeStatus());
      }
      if(runtimeBlocked&&!['GET','HEAD','OPTIONS'].includes(method)&&path!=='/api/v1/hub/shutdown'&&await runtimeBlocked())return send(res,409,{code:'RUNTIME_REBIND_PENDING',message:'The managed runtime has not been committed yet.'});
      const migration=cutover();
      if(path==='/api/v1/cutover'||path.startsWith('/api/v1/cutover/')){
        if(!local)return send(res,403,{code:'LOCAL_ONLY'});
        if(method==='GET'&&path==='/api/v1/cutover/manual'){
          const text=await readFile(new URL('../docs/RECOVERY.md',import.meta.url));
          res.writeHead(200,{...baseHeaders,'Content-Type':'text/plain; charset=utf-8'});res.end(text);return;
        }
        if(!migration)return path==='/api/v1/cutover'&&method==='GET'?send(res,200,{available:false}):send(res,404,{code:'NOT_FOUND'});
        const answer=await migration.call({method,path,session,browserOwner:localValue?.startsWith('v2.')===true,afterReply:fn=>{
          // Once approval is durable, a disconnected browser cannot cancel it.
          // Let the 202 flush (or its socket close) before shutting down HTTP.
          const done=()=>{res.off('finish',done);res.off('close',done);setImmediate(fn);};
          if(res.destroyed||res.writableFinished)done();else{res.once('finish',done);res.once('close',done);}
        },body:async()=>{
          if(method!=='POST'||!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))return null;
          try{return await readBody(req);}catch{return null;}
        }});
        return send(res,...answer);
      }
      const setup=profileSetup();
      let parsed;
      const body=()=>parsed??=(async()=>{
        if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))return null;
        try{const x=await readBody(req);return x&&typeof x==='object'&&!Array.isArray(x)?x:null;}catch{return null;}
      })();
      if(setup?.isTopologyCommit?.()&&!['GET','HEAD','OPTIONS'].includes(method)){
        const revoke=method==='POST'&&/^\/api\/v1\/devices\/[\da-f-]{36}\/revoke$/.test(path);
        const stop=method==='POST'&&/^\/api\/v1\/(?:instances|profiles)\/[\w.-]{1,64}\/actions$/.test(path)&&(await body())?.action==='stop';
        if(!revoke&&!stop)return send(res,409,{code:'ACTION_PENDING',message:'Profile setup is still being verified.'});
      }
      if(method==='GET'&&path==='/api/v1/hub/native-status'&&nativeStatus){
        if(!control||!serviceId||req.headers['x-bbff-hub-service']!==serviceId)return send(res,403,{code:'SERVICE_ONLY'});
        return send(res,200,nativeStatus());
      }
      if(method==='POST'&&path==='/api/v1/hub/shutdown'){
        if(!control||!drain||!serviceId||req.headers['x-bbff-hub-service']!==serviceId)return send(res,403,{code:'SERVICE_ONLY'});
        send(res,202,{status:'draining'});void drain().catch(onError);return;
      }
      if(migration?.frozen()&&!['GET','HEAD','OPTIONS'].includes(method))return send(res,409,{code:'CUTOVER_IN_PROGRESS'});
      if(store&&method==='GET'&&path==='/api/v1/devices')return send(res,200,await store.list(localGrant?.id));
      if(store&&method==='GET'&&path==='/api/v1/remote')return send(res,200,routes??{});
      const revoke=path.match(/^\/api\/v1\/devices\/([\da-f-]{36}|local-owner)\/revoke$/);
      if(store&&method==='POST'&&revoke){const device=await store.revoke(revoke[1]);if(localGrant?.id===device?.id&&device)res.removeHeader('Set-Cookie');return device?send(res,200,{device}):send(res,404,{code:'NOT_FOUND'});}
      const extended=multi(), viewer={local,browserOwner:!!(local&&localValue?.startsWith('v2.')),deviceId:device?.id??null,authority:route.authority,session};
      if(direct){
        if(!localValue?.startsWith('v2.'))return send(res,403,{code:'LOCAL_ONLY'});
        const answer=extended?await extended.openDirect(direct[1]):direct[1]===profile()?await openDirect?.():null;
        if(!answer)return send(res,404,{code:'NOT_FOUND'});
        return send(res,answer.url?200:409,answer);
      }
      if(path==='/api/v1/profile-setup'||path.startsWith('/api/v1/profile-setup/')||method==='POST'&&path==='/api/v1/profiles'){
        if(!local)return send(res,403,{code:'LOCAL_ONLY'});
        if(setup&&!localValue?.startsWith('v2.'))return send(res,403,{code:'LOCAL_ONLY'});
        const answer=await setup?.call({method,path,viewer,body});if(answer)return send(res,...answer);
      }
      if(extended&&method==='GET'&&path==='/api/v1/instances')return send(res,200,{version:manifest.version,...await extended.instances(viewer),teamModelHints:teamModelHints()});
      if(extended){
        const answer=await extended.call({method,path,u,viewer,body});
        if(answer)return send(res,...answer);
      }
      const open=method==='POST'&&path.match(/^\/api\/v1\/instances\/([\w.-]{1,64})\/open$/);
      const typedOpen=method==='POST'&&path==='/api/v1/open-intent'&&extended;
      if(typedOpen||open&&(extended||open[1]===profile())){
        let intent, target, launch;
        if(typedOpen){
          intent=normalizeOpenIntent(await body());if(!intent)return send(res,400,{code:'BAD_REQUEST'});
          const resolved=await Promise.resolve().then(()=>extended.resolveIntent?.(viewer,intent)).catch(()=>null);
          if(!resolved)return send(res,409,{code:'NOT_READY'});
          target=resolved.profile;launch=resolved;
        }else{target=open[1];launch=extended?await extended.open(viewer,target):await openInstance?.();}
        if(!launch?.generation)return send(res,launch?.code==='NOT_FOUND'?404:409,{code:launch?.code??'NOT_READY'});
        const id=randomUUID(), expire=Date.now()+15000;
        for(const [key,t] of tickets)if(t.expire<=Date.now())tickets.delete(key);
        if(tickets.size>=64)return send(res,429,{code:'TOO_MANY_LINKS'});
        tickets.set(id,{binding:binding(session),expire,generation:launch.generation,target,authority:route.authority,intent});
        return send(res,201,{url:`/api/v1/launch/${id}`});
      }
      if(method==='GET'&&path.startsWith('/api/v1/launch/')){
        const id=path.slice('/api/v1/launch/'.length), t=tickets.get(id);
        if(!t||t.expire<=Date.now()||t.authority!==route.authority||t.binding!==binding(session))return send(res,401,{code:'INVALID_LAUNCH'});
        tickets.delete(id);
        if(t.intent){
          const verified=await Promise.resolve().then(()=>extended?.resolveIntent?.(viewer,t.intent)).catch(()=>null);
          if(!verified||verified.profile!==t.target||verified.generation!==t.generation)return send(res,409,{code:'NOT_READY'});
        }
        const launch=extended?await extended.open(viewer,t.target,t.generation,localGrant&&auth().doorCredential(localValue)):await openInstance?.(t.generation,route.authority,localGrant&&auth().doorCredential(localValue));
        return launch?.location?send(res,303,undefined,{Location:launch.location+(t.intent?encodeOpenIntent(t.intent):''),...(launch.cookie?{'Set-Cookie':localRenew?[localRenew,launch.cookie]:launch.cookie}:{})}):send(res,409,{code:launch?.code??'NOT_READY'});
      }
      if(extended)return send(res,404,{code:'NOT_FOUND'});
      if(method==='GET'&&path==='/api/v1/instances'){
        const detail=ctl.view(), {startIssue,modelBlockers,...shared}=detail, row=local?detail:{...shared,...(modelBlockers?{modelBlockers:visibleModelBlockers(modelBlockers,false)}:{}),lastError:detail.lastError?'Instance needs local attention':null,competingPids:[]}, direct=local&&directAvailability?.();
        return send(res,200,{version:manifest.version,revision:revision(),teamModelHints:teamModelHints(),viewer:{local,can:{open:true,lifecycle:true,devices:local,remote:local}},instances:[direct?{...row,can:{...row.can,openDirect:direct.openDirect},directOpenUnavailableReason:direct.reason}:row]});
      }
      if(method==='GET'&&path==='/api/v1/instances/'+encodeURIComponent(profile())+'/logs'){
        const param=u.searchParams.get('lines')??'50',n=Number(param);
        if(!/^\d{1,3}$/.test(param)||n<1||n>200)return send(res,400,{code:'INVALID_LINES'});
        return send(res,200,await ctl.logs(n));
      }
      if(method==='POST'&&path==='/api/v1/instances/'+encodeURIComponent(profile())+'/actions'){
        if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))return send(res,400,{code:'EXPECTED_JSON'});
        const input=await body();if(!input)return send(res,400,{code:'INVALID_BODY'});
        if(!input||Object.keys(input).length!==1||!['start','stop','restart'].includes(input.action))return send(res,400,{code:'INVALID_ACTION'});
        if(ctl.isBusy())return send(res,409,{code:'ACTION_PENDING'});
        const snapshot=ctl.view();
        if((input.action==='start'&&['STARTING','READY','UNHEALTHY'].includes(snapshot.status))||(input.action==='stop'&&snapshot.status==='STOPPED'))return send(res,200,{status:snapshot.status});
        if(input.action==='restart')try{await ctl.verifyNextLaunch?.();}
        catch(e){if(e.status===409&&e.code?.startsWith('MODEL_'))return send(res,409,{code:e.code,message:local?e.message:'The model configuration needs local attention.'});throw e;}
        const id=randomUUID();void (async()=>ctl.action(input.action))().catch(onError);
        return send(res,202,{operationId:id});
      }
      return send(res,404,{code:'NOT_FOUND'});
    }catch(error){if(!res.headersSent&&error?.code==='LOCAL_SIGNIN_UNAVAILABLE')return send(res,503,{code:error.code,message:error.message});if(!res.headersSent&&error?.code==='PAIRING_LIMIT')return send(res,409,{code:'PAIRING_LIMIT',message:'The local sign-in limit was reached. Revoke an unused sign-in from an existing local browser.'});onError(error);if(!res.headersSent)send(res,500,{code:'HUB_ERROR'});else res.destroy();}
  });
}
