import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {legacyWindowsInspection} from '../lib/windows.mjs';
const native=await import('../lib/native-handle.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/native-handle.mjs',import.meta.url).href)return {};throw e;});
const {legacyTicks,legacyBirthMatches,makeHandleAdapter}=native;

test('Win32 receipt conversion is precise, bounded, and truncates exactly as 0.3.x WMI',()=>{
  assert.equal(typeof legacyBirthMatches,'function','FILETIME migration primitive is missing');
  assert.equal(legacyTicks('133841952001234567'),'638753184001234560');
  assert.equal(legacyBirthMatches('133841952001234567','638753184001234569'),true);
  assert.equal(legacyBirthMatches('133841952001234567','638753184001234570'),false);
  for(const bad of ['-1','0','1e5','01','',null,'18446744073709551616'])assert.throws(()=>legacyTicks(bad),{code:'INVALID_CREATION_TIME'});
});

test('unknown Win32 failures never imply that another generation may start',()=>{
  assert.equal(typeof makeHandleAdapter,'function','handle adapter is missing');
  const denied=makeHandleAdapter({platform:'win32',load:()=>({open:()=>({error:5})})});
  assert.throws(()=>denied.open(27),{code:'PROCESS_ACCESS_DENIED'});
  const gone=makeHandleAdapter({platform:'win32',load:()=>({open:()=>({error:87})})});
  assert.equal(gone.open(27),null);
  const unavailable=makeHandleAdapter({platform:'win32',load:()=>{throw Error('injected ABI error');}});
  assert.throws(()=>unavailable.open(27),{code:'WIN32_UNAVAILABLE'});
  assert.throws(()=>denied.open(0),{code:'INVALID_PID'});
});

test('owned handles observe detached exit, distinguish a wrong birth, and close deterministically',{skip:process.platform!=='win32',timeout:30_000},async t=>{
  assert.equal(typeof makeHandleAdapter,'function','handle adapter is missing');
  const fixture=code=>spawn(process.execPath,['-e',`setTimeout(()=>process.exit(${code}),12000)`],{windowsHide:true,detached:true,stdio:'ignore'});
  const adapter=makeHandleAdapter(), children=[fixture(259),fixture(17)], handles=[];
  t.after(()=>{for(const h of handles)h.close();for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill();});
  const exits=children.map(child=>once(child,'exit'));
  for(const child of children){child.unref();const h=adapter.open(child.pid);assert.ok(h);handles.push(h);assert.equal(h.active(),true);}
  const [first,second]=handles;
  assert.notEqual(first.filetime,second.filetime);
  assert.equal(legacyBirthMatches(first.filetime,legacyTicks(second.filetime)),false);
  const self=adapter.open(process.pid);assert.ok(self);handles.push(self);
  const sample=await Promise.all([first,second,self].map(h=>legacyWindowsInspection(['identity',String(h.pid)])));
  for(const [i,h] of [first,second,self].entries()){
    assert.equal(legacyTicks(h.filetime),sample[i]?.creationKey,'exact rollback-compatible creation string');
    assert.equal(h.metadata().parentPid,sample[i]?.parentPid,'native metadata must carry the real process parent');
  }
  assert.ok(first.rss()>0);
  const deadline=setTimeout(()=>{},15_000);t.after(()=>clearTimeout(deadline));
  assert.deepEqual(await Promise.all(exits),[[259,null],[17,null]]);
  assert.equal(first.active(),false);assert.equal(second.active(),false);
  first.close();first.close();assert.throws(()=>first.active(),{code:'HANDLE_CLOSED'});
});
