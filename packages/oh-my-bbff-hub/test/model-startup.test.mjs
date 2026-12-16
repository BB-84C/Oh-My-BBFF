import test from 'node:test';
import assert from 'node:assert/strict';
import {readProviderComposition,assessProviderComposition,rejectProviderOverwrite,sharedTeamModelHints,modelBlockers} from '../lib/model-startup.mjs';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {testScratch} from './scratch.mjs';
import {nativeModelCatalogue,makeModelCatalogue} from '../lib/model-catalogue.mjs';
const boot=version=>new Response(`<html><script>globalThis["__DSH_BOOT__"] = ${JSON.stringify({rev:'fixture',release:{version},entries:[],batches:[]})}</script></html>`,{headers:{'content-type':'text/html'}});
const row=(provider)=>`- id: llm-pi-ai\n  config:\n    providers:\n      ${provider}:\n        apiKeyEnv: THIS_IS_NOT_A_PUBLIC_DIAGNOSTIC_123\n`;
const composed=(provider,selection='benchmark-main')=>`- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config: {provider: ${selection}, model: demo}\n- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n${row(provider).replace('  config:',"  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:")}- id: bbff-memory-worker\n  name: oh-my-bbff-memory/dreaming\n`;

test('duplicate provider config in one user file refuses the production-shaped failure without credentials',()=>{
  assert.throws(()=>rejectProviderOverwrite(row('benchmark-main')+'\n'+row('local-only'),'D:/fixtures/shared-models.patch.yml'),e=>{
    assert.equal(e.code,'MODEL_OVERLAY_DUPLICATE');assert.match(modelBlockers(e)[0].message,/shared-models\.patch\.yml.*llm-pi-ai.*benchmark-main/);assert.doesNotMatch(e.message,/NOT_A_PUBLIC/);return true;
  });
  assert.throws(()=>assessProviderComposition(readProviderComposition(composed('local-only')),{previous:['benchmark-main'],overlayFiles:['D:/fixtures/shared-models.patch.yml']}),e=>e.code==='MODEL_PROVIDER_UNAVAILABLE'&&e.message.includes('benchmark-main')&&e.message.includes('shared-models.patch.yml')&&!e.message.includes('NOT_A_PUBLIC'));
});

test('separate layers can intentionally replace one provider map and point the default to a different available provider',()=>{
  assert.doesNotThrow(()=>rejectProviderOverwrite(row('benchmark-main'),'shared.yml'));
  assert.doesNotThrow(()=>rejectProviderOverwrite(row('local-only'),'local.yml'));
  assert.deepEqual(assessProviderComposition(readProviderComposition(composed('local-only','local-only')),{overlayFiles:['shared.yml','local.yml']}),[]);
});

test('a missing Dreaming provider blocks but a missing Team role tier is only advisory',()=>{
  const shape=readProviderComposition(composed('benchmark-main'));
  assert.ok(shape.available.has('deepseek-official'));
  assert.throws(()=>assessProviderComposition(shape,{dreamingProvider:'unavailable',fixedDreaming:true,previous:['unavailable'],overlayFiles:['work-models.patch.yml']}),e=>e.code==='MODEL_PROVIDER_UNAVAILABLE'&&e.message.includes('work-models.patch.yml')&&!e.message.includes('choose'));
  const unresolved=readProviderComposition(composed('local-only'));
  assert.match(assessProviderComposition(unresolved)[0],/benchmark-main.*could not be verified/i);
  const dynamic=readProviderComposition(composed('local-only').replace(/providers:\n      local-only:\n        apiKeyEnv: [^\n]+/,'providers: !!js "computeProviders()"'));
  assert.match(assessProviderComposition(dynamic,{previous:['benchmark-main']})[0],/benchmark-main.*could not be verified/i);
  const custom=readProviderComposition(composed('local-only')+'- id: custom-llm\n  name: custom-adapter\n  inject: [llm]\n');
  assert.match(assessProviderComposition(custom,{previous:['benchmark-main']})[0],/benchmark-main.*could not be verified/i);
  assert.deepEqual(assessProviderComposition(shape,{dreamingProvider:'benchmark-main',tiers:[{role:'reviewer',index:2,provider:'unavailable'},{role:'fixer',index:1,provider:'benchmark-main'}]}),[],'global tiers must never leak into profile findings');
  assert.throws(()=>assessProviderComposition(unresolved,{dreamingProvider:'resident',previous:['benchmark-main','resident']}),e=>{
    assert.deepEqual(e.modelBlockers,[{kind:'default',provider:'benchmark-main'},{kind:'dreaming',provider:'resident'}]);return true;
  });
});

test('the shared role notice tracks live roles and verified DSH provider/model catalogues',async()=>{
  const root=testScratch('shared-role-notices');await mkdir(root,{recursive:true});
  const home=await mkdtemp(join(root,'notice-')), rolesDir=join(home,'oh-my-bbff-team');await mkdir(rolesDir);
  const roles=join(rolesDir,'roles.json'), good={provider:'openrouter-gemini',model:'carbon'}, argon={provider:'openrouter',model:'google/gemini-4-argon'}, flash={provider:'openrouter',model:'google/gemini-3.8-flash'};
  const modelRows=[{id:'fixer',models:[...Array(6).fill(good),argon]},{id:'writer',models:[good,good,argon,flash]}];
  const save=rows=>writeFile(roles,JSON.stringify({roles:rows}));await save(modelRows);
  const compose=(profile,hasProvider,models)=>nativeModelCatalogue({profile,port:59922,cookie:'fixture',request:async(url,opt)=>{
    if(opt.method==='GET')return boot('0.2.2-rc.5');
    const {rpcId,method,payload}=JSON.parse(opt.body);assert.deepEqual(payload,{args:{}});assert.equal(new URL(url).pathname,'/api/'+method);
    const groups=[{id:good.provider,models:[{id:good.model}]}];if(models?.length)groups.push({id:argon.provider,models:models.map(id=>({id}))});
    const value=method==='llm/listProviders'?[{id:good.provider},...(hasProvider?[{id:argon.provider}]:[])]:{default:good,groups,failures:[]};
    return Response.json({type:'server-response',rpcId,result:{ok:true,value}});
  }});
  const {currentModelFinding,modelObservations}=await import('../lib/model-catalogue.mjs');
  const observation=await compose('re',true,[argon.model]);
  assert.deepEqual(currentModelFinding(flash,observation),flash);
  assert.equal(currentModelFinding(argon,observation),null);
  assert.deepEqual(currentModelFinding(flash,await compose('base',false)),flash);
  assert.equal(currentModelFinding(flash,await compose('aip',true)),null);
  let snapshots=await Promise.all([compose('base',false),compose('re',true,[argon.model]),compose('aip',true)]);
  const read=()=>sharedTeamModelHints(home,async()=>snapshots);
  const notices=await read();assert.deepEqual(notices,[{role:'fixer',index:7,...argon,missingProvider:['base'],missingModel:[]},{role:'writer',index:3,...argon,missingProvider:['base'],missingModel:[]},{role:'writer',index:4,...flash,missingProvider:['base'],missingModel:['re']}]);
  await save(modelRows.slice(0,1));assert.deepEqual(await read(),notices.slice(0,1));await save(modelRows);
  snapshots=await Promise.all(['base','re','aip'].map(key=>compose(key,true,[argon.model,flash.model])));assert.deepEqual(await read(),[]);
  snapshots=[null];assert.deepEqual(await read(),[],'unverified or stopped profiles cannot assert model absence');
  let release;
  const observations=modelObservations(home,()=>new Promise(resolve=>{release=resolve;}),async()=>null,{hints:sharedTeamModelHints,current:currentModelFinding});
  const refresh=observations.refresh();assert.equal(observations.refresh(),refresh);
  assert.deepEqual(observations.read().hints,[],'status can read the last value without waiting for a blocked catalogue');
  release([{...observation,defaultRoute:flash}]);await refresh;
  assert.deepEqual(observations.read().current.get('re'),flash);
  let launched={launch:{generation:'first'},backendPort:59922}, handshakes=0;
  const checked=makeModelCatalogue(()=>launched,async()=>{++handshakes;return {state:'retry'};});
  const unavailable={profile:'base',state:'unavailable',reason:'authentication'};
  assert.deepEqual(await Promise.all([checked('base'),checked('base')]),[unavailable,unavailable]);assert.equal(handshakes,1);
  launched={...launched,launch:{generation:'second'}};assert.deepEqual(await checked('base'),unavailable);assert.equal(handshakes,2);
});

for(const [version,method] of [['0.2.2-rc.2','session/modelCatalog'],['0.2.2-rc.5','session/modelCatalog'],['0.3.0-rc.1','models/catalog']])test(`native model catalogue selects ${method} from release ${version}, never from error fallback`,async()=>{
  const {modelAvailability}=await import('../lib/model-catalogue.mjs'), route={provider:'fixture',model:'present'};
  for(const outcome of ['ok','403','timeout','bad-envelope','provider-failure']){
    const paths=[], request=async(url,opts)=>{
      const pathname=new URL(url).pathname; paths.push(pathname);assert.equal(opts.headers.Cookie,'fixture-cookie');
      if(pathname==='/'){assert.equal(opts.method,'GET');return boot(version);}
      const wire=JSON.parse(opts.body);assert.equal(pathname,'/api/'+wire.method);
      if(pathname!=='/api/llm/listProviders'){
        assert.equal(wire.method,method);
        if(outcome==='403')return new Response('redacted fixture refusal',{status:403});
        if(outcome==='timeout')throw new DOMException('fixture timeout','TimeoutError');
        if(outcome==='bad-envelope')return Response.json({type:'server-response',rpcId:'not-the-request',result:{ok:true,value:[]}});
      }
      const value=wire.method==='llm/listProviders'?[{id:'fixture'}]:{default:route,groups:outcome==='provider-failure'?[]:[{id:'fixture',models:[{id:'present'}]}],failures:outcome==='provider-failure'?[{id:'fixture',message:'private-provider-error'}]:[]};
      return Response.json({type:'server-response',rpcId:wire.rpcId,result:{ok:true,value}});
    };
    const data=await nativeModelCatalogue({profile:'base',port:59922,cookie:'fixture-cookie',request});
    assert.deepEqual(paths.sort(),['/','/api/'+method,'/api/llm/listProviders'].sort());
    if(outcome==='ok'){
      assert.equal(modelAvailability(route,data),'present');
      assert.equal(modelAvailability({...route,model:'not-listed'},data),'model-absent');
      assert.equal(modelAvailability({...route,provider:'absent'},data),'provider-absent');
    }else{
      assert.equal(modelAvailability(route,data),'unavailable');
      if(outcome!=='provider-failure')assert.equal(data.state,'unavailable');
      if(outcome==='403')assert.equal(data.httpStatus,403);
      if(outcome==='timeout')assert.equal(data.reason,'timeout');
      if(outcome==='bad-envelope')assert.equal(data.reason,'envelope');
      assert.equal(modelAvailability({...route,provider:'absent'},data),outcome==='provider-failure'?'provider-absent':'unavailable');
      assert.doesNotMatch(JSON.stringify(data),/private-provider-error|redacted fixture refusal/);
    }
  }
});

test('unknown or invalid instance release never guesses a model catalogue RPC',async()=>{
  for(const html of [()=>boot('0.4.0'),()=>new Response('<html>not a boot graph</html>')]){
    const paths=[];
    const result=await nativeModelCatalogue({profile:'base',port:59922,cookie:'fixture',request:async(url,opt)=>{paths.push([new URL(url).pathname,opt.method]);return html();}});
    assert.deepEqual(result,{profile:'base',state:'unavailable',reason:'contract'});
    assert.deepEqual(paths,[['/','GET']]);
  }
  let row={backendPort:59922,launch:{generation:'legacy'}}, version='0.2.2-rc.5', now=0;
  const seen=[], read=makeModelCatalogue(()=>row,async()=>({state:'verified',cookie:'fixture'}),{now:()=>now,request:async (url,opts)=>{
    seen.push(new URL(url).pathname);
    if(opts.method==='GET')return boot(version);
    const {rpcId,method}=JSON.parse(opts.body), value=method==='llm/listProviders'?[]:{default:{provider:'a',model:'b'},groups:[],failures:[]};
    return Response.json({type:'server-response',rpcId,result:{ok:true,value}});
  }});
  assert.equal((await read('base')).release,'0.2.2-rc.5');
  now=10000;assert.equal((await read('base')).release,'0.2.2-rc.5');
  assert.equal(seen.filter(x=>x==='/').length,1,'refresh reuses the same generation’s advertised version');
  row={...row,launch:{generation:'upgraded'}};version='0.3.0-rc.1';
  assert.equal((await read('base')).release,'0.3.0-rc.1');
  assert.deepEqual(seen.slice(-3),['/','/api/llm/listProviders','/api/models/catalog']);
});

test('0.3 per-route provider rows count only with their enabled pi-ai adapter',()=>{
  const dump=composed('legacy','dedicated')+`- id: layered-dedicated\n  name: '@deepseek-ai/dsh-llm-pi-ai/provider'\n  config: {provider: dedicated, apiKeyEnv: LOCAL_FIXTURE_KEY}\n`;
  const facts=readProviderComposition(dump);
  assert.deepEqual([...facts.selected],['dedicated']);assert(facts.available.has('dedicated'));
  assert.deepEqual(assessProviderComposition(facts,{previous:['dedicated']}),[]);
  assert(!readProviderComposition(dump.replace("name: '@deepseek-ai/dsh-llm-pi-ai'","name: '@deepseek-ai/dsh-llm-pi-ai'\n  disabled: true")).available.has('dedicated'));
  assert(!readProviderComposition(dump.replace("name: '@deepseek-ai/dsh-llm-pi-ai/provider'","name: '@deepseek-ai/dsh-llm-pi-ai/provider'\n  disabled: true")).available.has('dedicated'));
  const unknown=readProviderComposition(dump.replace('provider: dedicated, apiKeyEnv','provider: !!js "resolveRoute()", apiKeyEnv'));
  assert(unknown.uncertain);assert(!unknown.available.has('dedicated'));
});
