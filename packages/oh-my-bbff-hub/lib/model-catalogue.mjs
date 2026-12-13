import {randomUUID} from 'node:crypto';

async function readJson(response){
  const decoder=new TextDecoder(), reader=response.body?.getReader();if(!reader)throw Error('Missing native model catalogue');
  let size=0,text='';
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;
      if((size+=value.byteLength)>2*1024*1024)throw Error('Oversized native model catalogue');
      text+=decoder.decode(value,{stream:true});}
    return JSON.parse(text+decoder.decode());
  }finally{await reader.cancel().catch(()=>{});}
}

export async function nativeModelCatalogue({profile,port,cookie,signal,request=fetch}){
  const origin=`http://127.0.0.1:${port}`;
  async function rpc(method){
    const rpcId=randomUUID(), response=await request(`${origin}/api/${method}`,{method:'POST',redirect:'error',signal,
      headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId,method,payload:{args:{}}})});
    if(!response.ok){await response.body?.cancel();throw Error('Native model catalogue unavailable');}
    const body=await readJson(response);
    if(body?.type!=='server-response'||body.rpcId!==rpcId||body.result?.ok!==true)throw Error('Unverifiable native model catalogue');
    return body.result.value;
  }
  const [providers,catalogue]=await Promise.all([rpc('llm/listProviders'),rpc('session/modelCatalog')]);
  if(!Array.isArray(providers)||!providers.every(x=>typeof x?.id==='string')||!Array.isArray(catalogue?.groups)||!Array.isArray(catalogue?.failures))return null;
  const names=new Set(providers.map(x=>x.id)), failures=new Set(catalogue.failures.map(x=>x?.id)), groups=new Map();
  for(const row of catalogue.groups){
    if(typeof row?.id!=='string'||!names.has(row.id)||groups.has(row.id)||!Array.isArray(row.models)||!row.models.every(x=>typeof x?.id==='string'))return null;
    if(!failures.has(row.id)&&row.models.length)groups.set(row.id,new Set(row.models.map(x=>x.id)));
  }
  return {profile,providers:names,groups,defaultRoute:catalogue.default};
}

// Avoid rebuilding every model description at the browser polling rate. Reuse
// only a fresh observation of this exact proven generation; failures are not
// empty catalogues, and never imply that a provider or model is missing.
export function makeModelCatalogue(current,handshake,{now=Date.now,request=fetch}={}){
  const reads=new Map();
  return async profile=>{
    const row=current(profile), generation=row?.launch?.generation;
    if(!generation){reads.delete(profile);return null;}
    const cached=reads.get(profile);
    if(cached?.generation===generation&&now()-cached.at<10_000){
      const result=await cached.result;return current(profile)?.launch?.generation===generation?result:null;
    }
    const result=(async()=>{
      try{
        const auth=await handshake(profile,row);
        if(auth?.state!=='verified'||current(profile)?.launch?.generation!==generation)return null;
        const facts=await nativeModelCatalogue({profile,port:row.backendPort,cookie:auth.cookie,signal:AbortSignal.timeout(1000),request});
        return current(profile)?.launch?.generation===generation?facts:null;
      }catch{return null;}
    })();
    // Browser status should not depend on a slow native reauthentication.
    let timer;
    const bounded=Promise.race([result,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1200);timer.unref();})]).finally(()=>clearTimeout(timer));
    reads.set(profile,{generation,at:now(),result:bounded});
    return bounded;
  };
}

export function currentModelFinding(route,observation){
  const {provider,model}=route??{};
  if(typeof provider!=='string'||!provider||typeof model!=='string'||!model||!observation)return null;
  const missing=!observation.providers.has(provider)||observation.groups.has(provider)&&!observation.groups.get(provider).has(model);
  return missing?{provider,model}:null;
}

// Refreshed by the Hub background loop; status only reads the published map.
export function modelObservations(home,readCatalogues,readWorker,{hints,current}={}){
  let pending, snapshot={hints:[],current:new Map()};
  return {
    read:()=>snapshot,
    refresh(){
      if(pending)return pending;
      pending=(async()=>{
        const [catalogues,worker]=await Promise.all([readCatalogues(),readWorker()]);
        const seen=catalogues.filter(Boolean), findings=new Map();
        for(const data of seen){const issue=current(data.defaultRoute,data);if(issue)findings.set(data.profile,issue);}
        if(worker?.finding)findings.set(worker.profile,worker.finding);
        snapshot={hints:await hints(home,async()=>seen),current:findings};
      })().catch(()=>{snapshot={hints:[],current:new Map()};}).finally(()=>{pending=null;});
      return pending;
    }
  };
}
