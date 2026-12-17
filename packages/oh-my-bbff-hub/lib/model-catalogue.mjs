import {randomUUID} from 'node:crypto';

const missing=(profile,reason,details={})=>({profile,state:'unavailable',reason,...details});
const problem=(reason,httpStatus)=>Object.assign(Error('Native model catalogue unavailable'),{reason,httpStatus});
const isId=value=>typeof value==='string'&&value.length>0;

async function readText(response){
  const decoder=new TextDecoder(), reader=response.body?.getReader();if(!reader)throw problem('envelope');
  let size=0,text='';
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;
      if((size+=value.byteLength)>2*1024*1024)throw problem('envelope');
      text+=decoder.decode(value,{stream:true});}
    return text+decoder.decode();
  }finally{await reader.cancel().catch(()=>{});}
}

export function dshReleaseFamily(release){
  if(typeof release!=='string'||release.length>96)return null;
  const version=/^0\.(2\.2|3\.(?:0|[1-9]\d*))(?:-[\da-z]+(?:[.-][\da-z]+)*)?(?:\+[\da-z]+(?:[.-][\da-z]+)*)?$/i.exec(release);
  return version?(version[1]==='2.2'?'0.2.2':'0.3'):null;
}
const bootstrapPins=Object.freeze({'0.2.2':Object.freeze({umbrella:'1.1.0',admin:'0.1.2'}),'0.3':Object.freeze({umbrella:'1.2.2',admin:'1.2.0'})});
export const bootstrapPinsFor=release=>bootstrapPins[dshReleaseFamily(release)]??null;
function methodFor(release){const family=dshReleaseFamily(release);return family?family==='0.2.2'?'session/modelCatalog':'models/catalog':null;}
export async function bootstrapPackageSelection({live=null,launch}){
  const refuse=()=>Object.assign(Error('Hub could not verify that the selected DSH runtime matches this profile. Review its startup before installing BBFF.'),{code:'BOOTSTRAP_RUNTIME_UNVERIFIED',status:409});
  // A fresh profile has no Web process yet. Probe the actual CLI that is
  // about to perform the offline install, not its package.json on disk.
  if(live&&(!live.generation||!dshReleaseFamily(live.release)))throw refuse();
  let release;try{release=await launch();}catch{throw refuse();}
  const pins=bootstrapPinsFor(release);
  if(!pins||live&&dshReleaseFamily(live.release)!==dshReleaseFamily(release))throw refuse();
  return {release,live,...pins};
}

/** Routine profile setup reads consume only already-observed release evidence. */
export function makeBootstrapPackageSelector({current,launch,cachedRelease,probeRelease}){
  let installed=null, pending;
  function prime(){
    return pending??=(Promise.resolve().then(launch).then(release=>{installed=dshReleaseFamily(release)?release:null;},()=>{installed=null;}).finally(()=>{pending=null;}));
  }
  return {prime,async select({refresh=false}={}){
    const {key,row}=current(), generation=row?.launch?.generation, active=!!(row?.launch||row?.process);
    if(refresh)await prime();
    let release=active&&generation?cachedRelease(key,generation):null;
    if(refresh&&generation&&!release)try{release=await probeRelease(key,generation,row);}catch{/* unverified is not cold */}
    const selected=await bootstrapPackageSelection({live:active?{generation,release}:null,launch:()=>installed}).catch(()=>null);
    const after=current();
    return after.key===key&&after.row?.launch?.generation===generation&&!!(after.row?.launch||after.row?.process)===active?selected:null;
  }};
}

async function readRelease(response){
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw problem('http',response.status);}
  const html=await readText(response);
  // `IndexInjection` kind `global` is serialized as this JSON-only assignment.
  // Do not evaluate the document, load its assets, or follow a sign-in redirect.
  const [entry,duplicate]=html.matchAll(/<script>globalThis\["__DSH_BOOT__"\] = ([\s\S]*?)<\/script>/g);
  if(!entry||duplicate)throw problem('contract');
  let graph;
  try{graph=JSON.parse(entry[1]);}catch{throw problem('contract');}
  if(!isId(graph?.rev)||!Array.isArray(graph.entries)||!Array.isArray(graph.batches)||!methodFor(graph.release?.version))throw problem('contract');
  return graph.release.version;
}

export function authenticatedDshRelease({port,cookie,signal,request=fetch}){
  const origin=`http://127.0.0.1:${port}`;
  return request(`${origin}/`,{method:'GET',redirect:'error',signal,headers:{Cookie:cookie,Origin:origin}}).then(readRelease);
}

export async function nativeModelCatalogue({profile,port,cookie,signal,release,request=fetch}){
  const origin=`http://127.0.0.1:${port}`, headers={Cookie:cookie,Origin:origin};
  async function rpc(method){
    const rpcId=randomUUID(), response=await request(`${origin}/api/${method}`,{method:'POST',redirect:'error',signal,
      headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({type:'client-request',rpcId,method,payload:{args:{}}})});
    if(!response.ok){await response.body?.cancel().catch(()=>{});throw problem('http',response.status);}
    const text=await readText(response);let body;
    try{body=JSON.parse(text);}catch{throw problem('envelope');}
    if(body?.type!=='server-response'||body.rpcId!==rpcId||body.result?.ok!==true)throw problem('envelope');
    return body.result.value;
  }
  try{
    release??=await authenticatedDshRelease({port,cookie,signal,request});
    const method=methodFor(release);if(!method)throw problem('contract');
    const [providers,catalogue]=await Promise.all([rpc('llm/listProviders'),rpc(method)]);
    if(!Array.isArray(providers)||!providers.every(x=>isId(x?.id))||!Array.isArray(catalogue?.groups)||!Array.isArray(catalogue?.failures)||
      typeof catalogue.default?.provider!=='string'||typeof catalogue.default?.model!=='string')throw problem('envelope');
    const names=new Set(providers.map(x=>x.id)), failures=new Set(), groups=new Map();
    if(names.size!==providers.length)throw problem('envelope');
    for(const row of catalogue.failures){
      if(!names.has(row?.id)||failures.has(row.id))throw problem('envelope');
      failures.add(row.id);
    }
    for(const row of catalogue.groups){
      if(!names.has(row?.id)||groups.has(row.id)||failures.has(row.id)||!Array.isArray(row.models)||!row.models.every(x=>isId(x?.id)))throw problem('envelope');
      const ids=new Set(row.models.map(x=>x.id));if(ids.size!==row.models.length)throw problem('envelope');
      groups.set(row.id,ids);
    }
    const {provider,model}=catalogue.default;
    return {profile,state:'verified',release,providers:names,groups,failures,defaultRoute:{provider,model}};
  }catch(e){
    const reason=signal?.aborted||e.name==='TimeoutError'||e.name==='AbortError'?'timeout':e.reason??'transport';
    return missing(profile,reason,{...(methodFor(release)?{release}:{}),...(Number.isInteger(e.httpStatus)?{httpStatus:e.httpStatus}:{})});
  }
}

// Reuse only current-generation observations and cache the explicit release
// evidence for that generation, not for the profile or the installed binary.
export function makeModelCatalogue(current,handshake,{now=Date.now,request=fetch}={}){
  const reads=new Map();
  const read=async profile=>{
    const row=current(profile), generation=row?.launch?.generation;
    if(!generation){reads.delete(profile);return null;}
    const cached=reads.get(profile), same=cached?.generation===generation;
    if(same&&now()-cached.at<10_000){
      const result=await cached.result;return current(profile)?.launch?.generation===generation?result:null;
    }
    const observation={generation,at:now(),release:same?cached.release:undefined};
    const result=(async()=>{
      let auth;
      try{auth=await handshake(profile,row);}catch{return missing(profile,'authentication');}
      if(current(profile)?.launch?.generation!==generation)return null;
      if(auth?.state!=='verified')return missing(profile,'authentication');
      const facts=await nativeModelCatalogue({profile,port:row.backendPort,cookie:auth.cookie,release:observation.release,signal:AbortSignal.timeout(1000),request});
      if(current(profile)?.launch?.generation!==generation)return null;
      observation.release=facts.release??observation.release;
      return facts;
    })();
    // Browser status should not depend on a slow native reauthentication.
    let timer;
    observation.result=Promise.race([result,new Promise(resolve=>{timer=setTimeout(()=>resolve(missing(profile,'timeout')),1200);timer.unref();})]).finally(()=>clearTimeout(timer));
    reads.set(profile,observation);
    const facts=await observation.result;
    return current(profile)?.launch?.generation===generation?facts:null;
  };
  read.cachedRelease=(profile,generation)=>{
    const cached=reads.get(profile);
    return generation&&cached?.generation===generation&&current(profile)?.launch?.generation===generation?cached.release??null:null;
  };
  return read;
}

export function modelAvailability(route,observation){
  const {provider,model}=route??{};
  if(!isId(provider)||!isId(model)||!observation?.providers||observation.state==='unavailable')return 'unavailable';
  if(!observation.providers.has(provider))return 'provider-absent';
  const group=observation.groups.get(provider);
  if(!group||observation.failures?.has(provider))return 'unavailable';
  return group.has(model)?'present':'model-absent';
}

export function currentModelFinding(route,observation){
  const state=modelAvailability(route,observation);
  return state==='provider-absent'||state==='model-absent'?{provider:route.provider,model:route.model}:null;
}

// Refreshed by the Hub background loop; status only reads the published map.
export function modelObservations(home,readCatalogues,readWorker,{hints,current}={}){
  let pending, snapshot={hints:[],current:new Map(),availability:new Map()};
  return {
    read:()=>snapshot,
    refresh(){
      if(pending)return pending;
      pending=(async()=>{
        const [catalogues,worker]=await Promise.all([readCatalogues(),readWorker()]);
        const seen=catalogues.filter(data=>data?.state==='verified'), findings=new Map(), availability=new Map();
        for(const data of catalogues.filter(Boolean)){
          availability.set(data.profile,{state:modelAvailability(data.defaultRoute,data),...(data.reason?{reason:data.reason}:{}),...(data.httpStatus?{httpStatus:data.httpStatus}:{})});
        }
        for(const data of seen){const issue=current(data.defaultRoute,data);if(issue)findings.set(data.profile,issue);}
        if(worker?.finding)findings.set(worker.profile,worker.finding);
        snapshot={hints:await hints(home,async()=>seen),current:findings,availability};
      })().catch(()=>{snapshot={hints:[],current:new Map(),availability:new Map()};}).finally(()=>{pending=null;});
      return pending;
    }
  };
}
