import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parse} from 'yaml';
import {overlayFor} from '../lib/partition-launch.mjs';
const mod=await import('../lib/foreign-routing.mjs').catch(e=>{
  if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/foreign-routing.mjs',import.meta.url).href)return {routingForVerifiedWork:()=>null};throw e;
});
const {routingForVerifiedWork,optionalLaunchRouting,assertForeignRouting,widgetsSupportsRouting}=mod;
const home=resolve('fixture-only'), work=join(home,'work'), child=join(work,'nested'), privatePath=join(home,'dreaming');
const ownership={workProfiles:['beta','alpha'],defaultProfile:'alpha',workspaceRules:[{path:work,profile:'alpha'},{path:child,profile:'beta'}],dreamingCwd:privatePath,residentSessionId:'fixture',residentTaskId:'fixture',sessionCwds:{}};
const interactive={name:'alpha',role:'interactive',armSchedules:true,rolePatch:'- id: oh-my-bbff-memory\n  disabled: true'};

test('verified work overlay replaces config on exactly one existing Widgets row',()=>{
  const policy=routingForVerifiedWork(interactive,ownership);assert.ok(policy,'verified Work needs a policy');
  const rows=parse(overlayFor(interactive,{armSchedules:true,foreignSessionRouting:policy}).replace(/!!js [^\n]+/g,'fixture'));
  assert.deepEqual(rows.filter(r=>r.id==='oh-my-bbff-widgets'),[{id:'oh-my-bbff-widgets',config:{foreignSessionRouting:policy}}]);
  assert.ok(rows.every(r=>!r.insert),'does not install or invent a Widgets row');
  assert.doesNotMatch(overlayFor(interactive,{armSchedules:true}),/foreignSessionRouting/);
  assert.equal(policy.privateWorkspace.profile,'bbff-dreaming');
  assert.equal(policy.workspaceRules[0].profile,'beta');
});
test('revision keys only effective paths, owners, default and private boundary',()=>{
  const p=routingForVerifiedWork(interactive,ownership);assert.ok(p);
  const reordered={...ownership,workProfiles:[...ownership.workProfiles].reverse(),workspaceRules:[...ownership.workspaceRules].reverse(),residentSessionId:'next',residentTaskId:'next',stateRevision:994};
  assert.deepEqual(routingForVerifiedWork(interactive,reordered),p);
  const defaultChanged={...ownership,defaultProfile:'beta'}, privateChanged={...ownership,dreamingCwd:join(home,'other-private')};
  assert.notEqual(routingForVerifiedWork(interactive,defaultChanged).revision,p.revision);
  assert.notEqual(routingForVerifiedWork(interactive,privateChanged).revision,p.revision);
  const ruleChanged={...ownership,workspaceRules:[{path:work,profile:'beta'},...ownership.workspaceRules.slice(1)]};
  assert.notEqual(routingForVerifiedWork(interactive,ruleChanged).revision,p.revision);
  for(const role of ['escape','dreaming'])assert.equal(routingForVerifiedWork({...interactive,role},ownership),null);
  assert.equal(routingForVerifiedWork({...interactive,name:'untabled'},ownership),null);
  assert.equal(routingForVerifiedWork(interactive,{...ownership,workProfiles:['alpha'],workspaceRules:[]}),null);
});
test('an old string approval ID or bad policy cannot fail a work launch',()=>{
  const warnings=[], proof={approval:'a'.repeat(64),profiles:[interactive]}, options={widgetsAvailable:true,onWarning:e=>warnings.push(e.message)};
  for(const invalid of [proof,{...proof,routingOwnership:{...ownership,workspaceRules:[{path:'relative',profile:'alpha'}]}}]){
    const p=optionalLaunchRouting(interactive,invalid,options);assert.equal(p,null);
    assert.doesNotMatch(overlayFor(interactive,{armSchedules:true,foreignSessionRouting:p}),/foreignSessionRouting/);
  }
  assert.equal(warnings.length,2);assert.ok(warnings.every(x=>/omitted/i.test(x)));
  const valid=optionalLaunchRouting(interactive,{...proof,routingOwnership:ownership},options);
  assert.deepEqual(valid,routingForVerifiedWork(interactive,ownership));
  assert.doesNotMatch(overlayFor(interactive,{armSchedules:true,foreignSessionRouting:optionalLaunchRouting(interactive,proof,{})}),/foreignSessionRouting/);
  assert.equal(warnings.length,2);
});

test('native readback rejects a changed policy or row identity',()=>{
  const p=routingForVerifiedWork(interactive,ownership);assert.ok(p);
  const readback=(name,value)=>`- id: oh-my-bbff-widgets\n  name: ${name}\n  config:\n    hostFixture: unchanged\n    foreignSessionRouting: ${JSON.stringify(value)}\n`;
  assert.doesNotThrow(()=>assertForeignRouting(readback('oh-my-bbff-widgets',p),p));
  assert.throws(()=>assertForeignRouting(readback('oh-my-bbff-widgets',{...p,revision:'wrong'}),p),/routing/i);
  assert.throws(()=>assertForeignRouting(readback('unrelated',p),p),/Widgets/i);
  assert.equal(widgetsSupportsRouting({enabled:true,version:'1.0.9'}),true);
  for(const version of ['1.0.8','1.0.9-rc.1','2.0.0',null])assert.equal(widgetsSupportsRouting({enabled:true,version}),false);
  assert.equal(widgetsSupportsRouting({enabled:false,version:'1.0.9'}),false);
});
test('vendored Hub path matcher matches the single SDK source',async()=>{
  const read=loc=>readFile(new URL(loc,import.meta.url));
  assert.deepEqual(await read('../lib/workspace-routing.js'),await read('../../oh-my-bbff-sdk/workspace-routing.js'));
});
