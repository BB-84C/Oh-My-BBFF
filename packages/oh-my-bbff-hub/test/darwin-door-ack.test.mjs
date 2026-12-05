import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import * as publication from '../lib/door-routes.mjs';
import {doorLink} from '../lib/door-link.mjs';
import {legacyTicks} from '../lib/native-handle.mjs';
import {darwinServiceId} from '../lib/darwin-binding.mjs';

const home='/Users/fixture/bbff', digest='a'.repeat(64), token='fixture-token';
const first='1a000000-a000-4000-8000-a00000000001', second='2a000000-a000-4000-8000-a00000000002';
const row=(platform,generation=first,publicPort=26001)=>({publicPort,backendPort:26100,pid:40,launch:{generation},process:{pid:40,creationKey:platform?'fixture-posix-birth':legacyTicks('1116')}});
const config=(platform,r)=>({schema:1,revision:r,platform,bindHost:'127.0.0.1',routes:[]});
const route=(platform,r)=>({profile:'web',publicBind:r.publicPort,backendPort:r.backendPort,pid:r.process.pid,...(platform?{birth:r.process.creationKey}:{filetime:'1116'}),generation:r.launch.generation,logPath:'fixture-protected-log'});

function fixture(platform){
  let stamp=1000, prior, consumed=null, requests=0;
  const effects=[], failures=[], registration={platform,digest,port:26600,token}, serviceId=platform==='darwin'?darwinServiceId('door',home):'c'.repeat(32);
  const facts={schema:1,digest,port:registration.port,serviceId,pid:50,birth:'fixture-door-identity'};
  const link=doorLink({home},{registration,connectionConfig:{},devices:{mergeLastSeen:async()=>{}},now:()=>stamp,onError:error=>failures.push(error),
    publish:async(_paths,state,opts)=>{
      const next={...config(platform,(prior?.revision??0)+1),...(state.bindHost?{bindHost:state.bindHost}:{}),routes:[route(platform,state.row)]};
      const plan=platform==='darwin'?{snapshot:next,layout:'posix',phase:'generation'}:publication.planWindowsDoorPublication(prior,next,opts.windowsFence);
      if(plan.snapshot!==prior&&prior&&!plan.advance&&JSON.stringify({...prior,revision:next.revision})===JSON.stringify(plan.snapshot))plan.snapshot=prior;
      if(plan.snapshot!==prior)effects.push({phase:plan.phase,revision:plan.snapshot.revision,generation:plan.snapshot.routes[0].generation});
      prior=plan.snapshot;return {...prior,layout:plan.layout,phase:plan.phase};
    }, readStatus:async()=>({...facts,at:stamp,ports:[26001,26002],routeRevision:consumed?.routeRevision??null}),
    request:async(url,opts)=>{
      assert.equal(url,'http://127.0.0.1:26600/status');assert.equal(opts.headers.Authorization,'Bearer '+token);requests++;
      return new Response(JSON.stringify({...facts,...consumed}),{status:consumed?200:503});
    }});
  return {link,effects,get requests(){return requests;},current:()=>prior,at:t=>stamp=t,
    async sync(r,revision,bindHost){await link.sync({row:r,revision,bindHost,homeId:'fixture'});await tick();if(failures.length)throw failures[0];},
    report:(rev,ports=[26001])=>{consumed={routeRevision:rev,ports};},
    // Match the predecessor's actual Hub gate (has) if running the old source.
    can:(r)=>link.applied?link.applied('web',r):link.has(r.publicPort)};
}

for(const platform of [undefined,'darwin']){
  test(`Door publish fence (${platform??'Windows'}): stale ACK and changed generations are not openable`,async()=>{
    const f=fixture(platform), r=row(platform);
    // A preexisting scheduled listener claims the port, not the generation.
    await f.sync(r,1);assert.equal(f.can(r),false);
    if(!platform){
      assert.equal(f.effects[0].phase,'topology');assert.equal(f.effects[0].generation,null);
      f.report(1);await f.sync(r,1);await f.sync(r,1);assert.equal(f.effects[1].phase,'generation');assert.equal(f.can(r),false);
    }
    const rev=f.current().revision;f.report(rev);await f.sync(r,1);assert.equal(f.can(r),true);
    const replacement=row(platform,second);assert.equal(f.can(replacement),false);
    await f.sync(replacement,2);assert.equal(f.effects.length,platform?2:3,'unchanged layout takes exactly one publication');
    assert.equal(f.can(replacement),false);assert.equal(f.can(r),false);
    f.report(rev);await f.sync(replacement,2);assert.equal(f.can(replacement),false);
    f.report(f.current().revision);await f.sync(replacement,2);assert.equal(f.can(replacement),true);
    const n=f.requests;for(let i=0;i<10;i++)assert.equal(f.can(replacement),true);assert.equal(f.requests,n);
    f.at(17_000);assert.equal(f.can(replacement),false,'old witness expires after missing background observations');
  });
  test(`Door publish fence (${platform??'Windows'}): rebind and failed listener cannot issue Open`,async()=>{
    const f=fixture(platform), r=row(platform);await f.sync(r,1);
    for(let i=0;i<3;i++){f.report(f.current().revision);await f.sync(r,1);}
    assert.equal(f.can(r),true);
    const moved=row(platform,second,26002);await f.sync(moved,2,'0.0.0.0');assert.equal(f.can(moved),false);
    const staged=f.current().revision;
    f.report(staged,[26001]);await f.sync(moved,2,'0.0.0.0');await f.sync(moved,2,'0.0.0.0');
    assert.equal(f.can(moved),false);assert.equal(f.current().revision,staged,'failed bind cannot advance a topology phase');
    f.report(staged,[26002]);await f.sync(moved,2,'0.0.0.0');await f.sync(moved,2,'0.0.0.0');
    if(!platform){assert.ok(f.current().revision>staged);assert.equal(f.can(moved),false);}
    f.report(f.current().revision,[26002]);await f.sync(moved,2,'0.0.0.0');assert.equal(f.can(moved),true);
    assert.equal(f.can({...moved,launch:null}),false,'revocation does not wait for Door status');
    f.link.use({platform,digest,port:26600,token});assert.equal(f.can(moved),false);
  });
}
