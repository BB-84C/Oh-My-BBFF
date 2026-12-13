import test from 'node:test';
import assert from 'node:assert/strict';
import {choosePublicPort,parseWindowsPublicPortPolicy,readPublicPortPolicy,startPublicPortPolicy} from '../lib/public-ports.mjs';

const dynamic='Puerto de inicio : 1024\r\nCantidad de puertos : 13977\r\n';
const exclusions='Inicio    Fin\r\n------    ------\r\n  3082   3084\r\n  50000  50059 *\r\n\r\n* - Administrado\r\n';
const parse=()=>parseWindowsPublicPortPolicy(dynamic,exclusions);

test('localized Windows policy keeps inclusive dynamic and excluded boundaries and rejects ambiguous output',()=>{
  assert.deepEqual(parse(),{dynamic:[[1024,15000]],excluded:[[3082,3084],[50000,50059]]});
  assert.deepEqual(parseWindowsPublicPortPolicy(dynamic,'Inicio   Fin\n------   ------\n'),{dynamic:[[1024,15000]],excluded:[]});
  for(const [a,b] of [['',exclusions],[dynamic,'malformed'],[dynamic,exclusions.replace('3082   3084','3084 3082')],[dynamic,exclusions.replace('3082   3084','not a port')]]){
    assert.throws(()=>parseWindowsPublicPortPolicy(a,b),{code:'PUBLIC_PORT_POLICY_UNVERIFIED'});
  }
});

test('auto probes only explicit Hub ports, skipping system exclusions, assignments and occupied sockets',async()=>{
  const tries=[];
  const result=await choosePublicPort({policy:async()=>parse(),excluded:[3081,3086],tryBind:async p=>{tries.push(p);return p!==3085;}});
  assert.deepEqual(result,{port:3087,dynamic:true});assert.deepEqual(tries,[3085,3087]);
  assert.deepEqual(await choosePublicPort({policy:async()=>({dynamic:[[49152,65535]],excluded:[]}),tryBind:async p=>p===3081}),{port:3081,dynamic:false});
});

test('auto fails closed after the last Hub port with a usable diagnostic',async()=>{
  const tries=[];
  await assert.rejects(choosePublicPort({policy:async()=>parse(),tryBind:async p=>{tries.push(p);return false;}}),e=>e.code==='PUBLIC_PORT_BAND_FULL'&&/3081–3112/.test(e.message));
  assert.equal(Math.min(...tries),3081);assert.equal(Math.max(...tries),3112);assert.equal(tries.length,29);
  let attempted=false;
  await assert.rejects(choosePublicPort({policy:async()=>{throw Error('bad snapshot');},tryBind:async()=>{attempted=true;}}),/bad snapshot/);assert.equal(attempted,false);
});

test('Windows policy reads both tables once without running netsh on each selection',async()=>{
  const calls=[], root=process.platform==='win32'?'C:\\Windows':'/test/windows';
  const read=startPublicPortPolicy(()=>readPublicPortPolicy('win32',{systemRoot:root,run:async(bin,args,opts)=>{calls.push({bin,args,opts});return {stdout:args.includes('dynamicport')?dynamic:exclusions};}}));
  await Promise.all([read(),read(),read()]);assert.equal(calls.length,2);assert(calls.every(c=>c.bin.endsWith('netsh.exe')&&c.opts.timeout===2500));
  assert.deepEqual(calls.map(c=>c.args.slice(2)),[['show','dynamicport','tcp'],['show','excludedportrange','protocol=tcp']]);
});
