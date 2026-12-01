import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile);
async function wmiBirth(pid){
  assert.ok(Number.isInteger(pid)&&pid>0);
  const {stdout}=await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop'; $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; $owner=Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid; if($owner.ReturnValue -ne 0){throw 'Could not read fixture owner'}; @{creationKey=$p.CreationDate.ToUniversalTime().Ticks.ToString();parentPid=$p.ParentProcessId;executable=$p.ExecutablePath;commandLine=$p.CommandLine;ownerId=$owner.Sid;sessionId=$p.SessionId}|ConvertTo-Json -Compress`],{windowsHide:true,timeout:8000});
  return JSON.parse(stdout);
}
const native=await import('../lib/native-handle.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/native-handle.mjs',import.meta.url).href)return {};throw e;});
const {legacyTicks,legacyBirthMatches,makeHandleAdapter}=native;

test('private ACL propagates to existing inheriting directories and files',{skip:process.platform!=='win32',timeout:20000},async()=>{
  const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p1-e2e/',import.meta.url));
  await mkdir(area,{recursive:true});const root=await mkdtemp(join(area,'native-acl-')), dir=join(root,'existing'), file=join(dir,'fixture.txt');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='psmodulepath'));
  const ps=async script=> (await exec('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$ErrorActionPreference='Stop';${script}`],{env,windowsHide:true,timeout:8000})).stdout.trim();
  const literal=path=>"'"+path.replaceAll("'","''")+"'";
  await ps(`$r=${literal(root)};$acl=Get-Acl -LiteralPath $r;$sid=[Security.Principal.SecurityIdentifier]::new('S-1-1-0');$rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow');$acl.AddAccessRule($rule);Set-Acl -LiteralPath $r $acl`);
  await mkdir(dir);await writeFile(file,'fixture');
  const sids=async path=>(await ps(`(Get-Acl -LiteralPath ${literal(path)}).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object {$_.IdentityReference.Value}`)).split(/\r?\n/);
  assert.ok((await sids(file)).includes('S-1-1-0'));
  const handles=makeHandleAdapter(), owner=handles.open(process.pid);assert.ok(owner);
  try{const {ownerId}=owner.metadata();handles.secureDirectory(root,ownerId);
    for(const path of [root,dir,file])assert.deepEqual([...new Set(await sids(path))].sort(),[ownerId,'S-1-5-18'].sort());
  }finally{owner.close();}
});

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
  const exits=children.map(child=>once(child,'exit'));
  t.after(async()=>{
    try{
      // ChildProcess owns libuv's exact actor, even in the failed-open case.
      for(const child of children)if(child.exitCode===null&&child.signalCode===null)child.kill();
      await Promise.all(exits);
    }finally{for(const h of handles)h.close();}
  });
  for(const child of children){child.unref();const h=adapter.open(child.pid);assert.ok(h);handles.push(h);assert.equal(h.active(),true);}
  const [first,second]=handles;
  assert.notEqual(first.filetime,second.filetime);
  assert.equal(legacyBirthMatches(first.filetime,legacyTicks(second.filetime)),false);
  const self=adapter.open(process.pid);assert.ok(self);handles.push(self);
  const sample=await Promise.all([first,second,self].map(h=>wmiBirth(h.pid)));
  for(const [i,h] of [first,second,self].entries()){
    assert.equal(legacyTicks(h.filetime),sample[i]?.creationKey,'exact rollback-compatible creation string');
    const id=h.metadata();
    for(const field of ['parentPid','executable','commandLine','ownerId','sessionId'])assert.equal(id[field],sample[i]?.[field],`rollback-compatible native ${field}`);
  }
  assert.ok(first.rss()>0);
  const deadline=setTimeout(()=>{},15_000);t.after(()=>clearTimeout(deadline));
  assert.deepEqual(await Promise.all(exits),[[259,null],[17,null]]);
  assert.equal(first.active(),false);assert.equal(second.active(),false);
  first.close();first.close();assert.throws(()=>first.active(),{code:'HANDLE_CLOSED'});
});
