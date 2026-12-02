import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeConnections,effectiveConnections,connectionRoutes,requiresDoorV2} from '../lib/remote/connections.mjs';

const legacy={hostname:'example.invalid',hubHttpsPort:8443,webHttpsPort:443};
const state={schemaVersion:2,hubPort:3079,escapeProfile:'web',remote:{hubHttpsPort:443,enabled:true},instances:{web:{publicPort:3080,publish:{enabled:false,httpsPort:null}},base:{publicPort:3082,publish:{enabled:true,httpsPort:8443}},research:{publicPort:3083,publish:{enabled:true,httpsPort:2053}}}};

test('legacy declared mapping preserves effective browser origins, loopback ports and old Door compatibility',()=>{
  const c=effectiveConnections({legacy},state), {hub,instance,authorities,publicRows}=connectionRoutes(c,state.instances);
  assert.equal(c.listen,'local');assert.equal(requiresDoorV2(c),false);
  assert.equal(hub('example.invalid')?.origin,'https://example.invalid');
  assert.equal(instance('base','example.invalid')?.origin,'https://example.invalid:8443');
  assert.equal(instance('research','example.invalid')?.origin,'https://example.invalid:2053');
  assert.deepEqual(authorities('base'),['example.invalid']);assert.equal(instance('web','example.invalid'),null);
  assert.deepEqual(publicRows.map(({entryUrl})=>entryUrl),['https://example.invalid/','https://example.invalid:8443/','https://example.invalid:2053/']);
  assert.equal(state.hubPort,3079);assert.equal(state.instances.base.publicPort,3082);
  assert.deepEqual(effectiveConnections({legacy},{...state,remote:{...state.remote,enabled:false}}).public,[]);
  assert.deepEqual(effectiveConnections({legacy},{...state,remote:undefined}).public,[],'absent legacy publication did not publish');
});

test('public Host routing is exact and the cookie never has to cross hostnames',()=>{
  const c=normalizeConnections({listen:'lan',public:[{role:'hub',origin:'http://192.0.2.7:3079'},{role:'instance',profile:'base',origin:'http://192.0.2.7:3082'},
    {role:'hub',origin:'https://alternate.invalid'},{role:'instance',profile:'base',origin:'https://alternate.invalid:8443'}]});
  const r=connectionRoutes(c,state.instances);
  assert.equal(requiresDoorV2(c),true);assert.equal(r.hub('192.0.2.7:3079').scheme,'http');
  assert.equal(r.instance('base','alternate.invalid')?.entryUrl,'https://alternate.invalid/');
  assert.equal(r.endpoint('base','192.0.2.7:3082')?.entryUrl,'http://192.0.2.7:3079/');
  assert.equal(r.hub('alternate.invalid:443'),null);assert.equal(r.endpoint('web','alternate.invalid:8443'),null);
  assert.equal(r.instance('base','example.invalid'),null);
});

test('local owner login cannot be selected by declaring a loopback public origin',()=>{
  const hub=(origin)=>({role:'hub',origin}), base=(origin)=>({role:'instance',profile:'base',origin});
  for(const rows of [[hub('http://127.1:3079')],[hub('http://localhost:3079')],[hub('http://0.0.0.0:3079')],[hub('https://user:pass@example.invalid')],[hub('https://example.invalid/a')],[hub('https://example.invalid?x=')],
    [hub('https://example.invalid'),homeOrRemote(base('https://another.invalid'))],[hub('https://example.invalid'),base('https://example.invalid')]])assert.throws(()=>normalizeConnections({listen:'local',public:rows}));
  assert.deepEqual(effectiveConnections({},state),{listen:'local',public:[]});
});
const homeOrRemote=x=>x;
