import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionSettings} from '../lib/remote/connection-settings.mjs';

function fixture({conflict,failed=false,dynamic=[]}={}){
  const initial={schemaVersion:2,hubPort:3079,escapeProfile:'web',instances:{web:{publicPort:3080,backendPort:null},base:{publicPort:42082,backendPort:41082}}};
  let state=structuredClone(initial);const steps=[];
  const controller=connectionSettings({snapshot:()=>structuredClone(state),config:{},doorVersion:()=>1,controlPort:3079,portPolicy:async()=>({dynamic,excluded:[]}),
    async portAvailable(port,host){steps.push(['probe',port,host]);return port!==conflict;},
    async prepareBrowser(bind){steps.push(['stage',bind.port,bind.host]);return {async activate(){steps.push(['activate',bind.port]);},async discard(){steps.push(['discard',bind.port]);}};},
    async commit(p,expected,digest){if(expected)assert.equal(digest(state),expected);steps.push(['commit',p.bind.port]);state.connections=p.settings;for(const [key,port] of Object.entries(p.ports))state.instances[key].publicPort=port;},
    async waitForRoutes(p,{recycleDoor}){steps.push(['verify',p.bind.port,recycleDoor]);if(failed&&p.bind.port!==3079)throw Error('exact new listener did not verify');}});
  const desired={connections:{listen:'lan',browserPort:47079,public:[{role:'hub',origin:'http://192.0.2.5:47079'},{role:'instance',profile:'base',origin:'http://192.0.2.5:47082'}]},ports:[{profile:'web',port:3080},{profile:'base',port:47082}],expectedRevision:controller.view().revision};
  return {controller,desired,steps,initial,snapshot:()=>structuredClone(state)};
}

test('local owner preview probes only owned sockets and exposes just one opt-in recycle',async()=>{
  const f=fixture(), p=await f.controller.preview(f.desired,'owner');
  assert.equal(p.recycleDoor,true);assert.deepEqual(p.dropped,['base']);assert.equal(p.changedBrowser,true);
  assert.deepEqual(f.snapshot(),f.initial);assert.ok(f.steps.every(x=>x[0]==='probe'));
  assert.throws(()=>f.controller.take({planId:p.planId,confirm:true},'foreign'),{code:'STALE_PLAN'});
  assert.throws(()=>f.controller.take({planId:p.planId,confirm:true},'owner'),{code:'HTTP_CONFIRMATION_REQUIRED'});
  await f.controller.take({planId:p.planId,confirm:true,confirmUnencrypted:true},'owner')();
  assert.deepEqual(f.steps.slice(-4),[['stage',47079,'0.0.0.0'],['commit',47079],['verify',47079,true],['activate',47079]]);
  assert.equal(f.snapshot().hubPort,3079);assert.equal(f.snapshot().instances.base.backendPort,41082);assert.equal(f.snapshot().instances.base.publicPort,47082);
});

test('an occupied socket refuses before staging; failed Door readback restores both previous bindings',async()=>{
  const colliding=fixture({conflict:47082});await assert.rejects(colliding.controller.preview(colliding.desired,'owner'),{code:'PORT_CONFLICT'});assert.deepEqual(colliding.snapshot(),colliding.initial);
  const f=fixture({failed:true}), p=await f.controller.preview(f.desired,'owner');
  await assert.rejects(f.controller.take({planId:p.planId,confirm:true,confirmUnencrypted:true},'owner')(),/exact new listener did not verify/);
  assert.deepEqual(f.steps.slice(-5),[['commit',47079],['verify',47079,true],['discard',47079],['commit',3079],['verify',3079,false]]);
  assert.equal(f.snapshot().instances.base.publicPort,42082);assert.equal(f.snapshot().connections.listen,'local');
});


test('a stopped instance port can be changed and review warns once for dynamic ports',async()=>{
  const f=fixture({dynamic:[[1024,15000]]});
  const old=f.controller.view(), input={connections:{listen:old.listen,browserPort:old.ports.hub,public:old.public},ports:old.ports.instances.map(x=>x.profile==='base'?{...x,port:3081}:x),expectedRevision:old.revision};
  const plan=await f.controller.preview(input,'owner');assert.deepEqual(plan.dynamicPorts,[3081]);assert.equal(plan.recycleDoor,false);
  assert.equal(f.snapshot().instances.base.publicPort,42082);
  await f.controller.take({planId:plan.planId,confirm:true},'owner')();
  assert.equal(f.snapshot().instances.base.publicPort,3081);assert.equal(f.snapshot().instances.base.backendPort,41082);
  assert.deepEqual(f.snapshot().instances.web,f.initial.instances.web);
});
