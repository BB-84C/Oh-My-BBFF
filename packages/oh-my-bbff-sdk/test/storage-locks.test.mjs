import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,symlink,utimes,writeFile} from 'node:fs/promises';
import {resolveStorage,transactShared} from '../storage-ownership.js';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {withFileLock,withFileLockSync} from '../storage-atomic.js';

const moduleUrl=new URL('../storage-atomic.js',import.meta.url);
const cap=fileURLToPath(new URL('../../../../.dsh/artifacts/bbff-test-fixtures/multi-profile/widgets/sdk-lock-tests/',import.meta.url));
const fixture=async()=>{await mkdir(cap,{recursive:true});return mkdtemp(join(cap,'fixture-'));};
const hash=rec=>createHash('sha256').update(rec).digest('hex').slice(0,16);
const err=code=>Object.assign(Error(code),{code});
const liveness=dead=>pid=>{if(dead.includes(pid))throw err('ESRCH');if(![543012,process.pid].includes(pid))throw Error(`Unexpected liveness probe ${pid}`);};
const claimPath=(target,lockRecord)=>`${target}.lock.takeover-${hash(lockRecord)}`;

for(const [mode,lock] of [['async',withFileLock],['sync',withFileLockSync]]){
 test(`${mode}: recover a legacy empty lock only after its grace interval`,async t=>{
  const dir=await fixture(),file=join(dir,'store'),path=file+'.lock';t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(path,'');
  const action=()=>lock(file,()=>41,{waitMs:40,kill:()=>assert.fail('No PID in empty record')});
  if(mode==='async')await assert.rejects(action(),/pid=unknown.*ageMs=/);else assert.throws(action,/pid=unknown.*ageMs=/);
  const old=new Date(Date.now()-60_000);await utimes(path,old,old);
  assert.equal(await action(),41);await assert.rejects(readFile(path),{code:'ENOENT'});
 });
}

test('a live lock timeout identifies the target, recorded PID and age',async t=>{
 const dir=await fixture(),file=join(dir,'store');t.after(()=>rm(dir,{recursive:true,force:true}));
 await writeFile(file+'.lock',`${process.pid}\n`);
 await assert.rejects(withFileLock(file,()=>assert.fail('entered live lock'),{waitMs:40}),e=>e.message.includes(file+'.lock')&&e.message.includes(`pid=${process.pid}`)&&/ageMs=\d+/.test(e.message));
});

test('a lock-held commit sweeps only its own leftover SDK commit temp',async t=>{
 const home=await fixture(),file=join(home,'store'),tmp=file+'.'+'a'.repeat(24)+'.tmp',sibling=join(home,'other.'+'b'.repeat(24)+'.tmp');
 t.after(()=>rm(home,{recursive:true,force:true}));
 await writeFile(tmp,'aborted write');await writeFile(sibling,'other store');
 const handle=resolveStorage({home,scope:'global',storeId:'store',declarations:{store:{scope:'global',kind:'shared-locked',segments:['store']}}});
 await transactShared(handle,tx=>tx.read());assert.equal(await readFile(tmp,'utf8'),'aborted write');
 await transactShared(handle,tx=>tx.write('committed'));assert.equal(await readFile(file,'utf8'),'committed');
 await assert.rejects(readFile(tmp),{code:'ENOENT'});assert.equal(await readFile(sibling,'utf8'),'other store');
});

test('home aliases canonicalize while a profile pointing elsewhere is refused',async t=>{
 const dir=await fixture(),home=join(dir,'home'),alias=join(dir,'home-alias'),profiles=join(home,'profiles'),realProfile=join(profiles,'base');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 await mkdir(realProfile,{recursive:true});await symlink(home,alias,'junction');await symlink(dir,join(profiles,'other'),'junction');
 const declarations={catalog:{scope:'profile',kind:'per-profile',segments:['widgets','catalog.json']}};
 const input={home:alias,scope:'profile',storeId:'catalog',declarations};
 assert.equal(resolveStorage({...input,profileContext:{name:'base',dir:join(alias,'profiles','base')}}).path,join(realProfile,'widgets','catalog.json'));
 assert.throws(()=>resolveStorage({...input,profileContext:{name:'other',dir:join(profiles,'other')}}),/Profile directory does not match/);
});

for(const mode of ['async','sync']){
  test(`${mode}: recovers a complete orphaned takeover claim without removing a live claim`,async()=>{
    const dir=await fixture(), lock=join(dir,'state'), old='543010\n', claim=claimPath(lock,old), orphan='543011\n';
    await writeFile(lock+'.lock',old);await writeFile(claim,orphan);
    const kill=liveness([543010,543011]);
    assert.equal(await (mode==='sync'?withFileLockSync(lock,()=>17,{kill}):withFileLock(lock,()=>17,{kill,waitMs:120})),17);
    // Dead takeover slots remain at the same path; never race an unlink against a successor.
    assert.equal(await readFile(claim,'utf8'),orphan);
    await writeFile(lock+'.lock',old);await writeFile(claim,'543012\n');
    if(mode==='sync')assert.throws(()=>withFileLockSync(lock,()=>assert.fail('entered live claim'),{kill}),/busy/i);
    else await assert.rejects(withFileLock(lock,()=>assert.fail('entered live claim'),{kill,waitMs:35}),/lock/i);
    assert.equal(await readFile(lock+'.lock','utf8'),old);assert.equal(await readFile(claim,'utf8'),'543012\n');
  });
}

// Import the unchanged module with only its FS bindings replaced. No public test knobs.
async function faultModule(t, overrides){
  const name=`BBFFStorageFault-${randomUUID()}`;
  globalThis[name]=overrides;t.after(()=>{delete globalThis[name];});
  const shim=Buffer.from(`import * as real from 'node:fs/promises';
    const f=globalThis[${JSON.stringify(name)}];
    export const lstat=f.lstat??real.lstat, readFile=real.readFile, readdir=real.readdir, rename=real.rename,
      unlink=real.unlink, writeFile=f.writeFile??real.writeFile, link=f.link??real.link;`).toString('base64');
  const original=await readFile(moduleUrl,'utf8');
  const changed=original.replace("from 'node:fs/promises';",`from 'data:text/javascript;base64,${shim}';`);
  assert.notEqual(changed,original);
  return import('data:text/javascript;base64,'+Buffer.from(changed).toString('base64'));
}

test('Windows EPERM episodes and a denied lstat are retried without treating unknown owner as dead',{skip:process.platform!=='win32'},async t=>{
  const dir=await fixture(), target=join(dir,'state'), file=target+'.lock';
  const real=await import('node:fs/promises');let writes=0, stats=0;
  const lock=await faultModule(t,{
    async link(temp,path){if(path===file){writes++;if(writes===1||writes===3)throw err('EPERM');if(writes===2)throw err('EEXIST');
      await assert.rejects(real.readFile(path),{code:'ENOENT'});assert.equal(await real.readFile(temp,'utf8'),`${process.pid}\n`);
    }return real.link(temp,path);},
    async lstat(path){if(path===file&&++stats===2)throw err('EPERM');return real.lstat(path);}
  });
  assert.equal(await lock.withFileLock(target,()=>73,{waitMs:700,kill:()=>assert.fail('unverified lock owner probed')}),73);
  assert.equal(writes,4);assert.ok(stats>=2);
});

test('persistent Windows EPERM has a bounded timeout and never enters the callback',{skip:process.platform!=='win32'},async t=>{
  const target=join(await fixture(),'state');
  const lock=await faultModule(t,{async writeFile(){throw err('EPERM');},async lstat(){throw err('EPERM');}});
  await assert.rejects(lock.withFileLock(target,()=>assert.fail('entered denied lock'),{waitMs:66,kill:()=>assert.fail('guessed PID')}),/timed out acquiring lock/i);
});

const TEST_WORKER=String.raw`
import {openSync,closeSync,unlinkSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
const [uri,file,mode,id,limit]=process.argv.slice(1), {withFileLock,withFileLockSync}=await import(uri);
if(mode==='hold'){
  await withFileLock(file,async()=>{process.send({kind:'holding',pid:process.pid,id});await new Promise(()=>{setInterval(()=>{},1000);});});
}else{
  const pending=new Promise(r=>process.once('message',r));process.send({kind:'ready',pid:process.pid,id});await pending;
  const update=()=>{
    const witness=file+'.critical', fd=openSync(witness,'wx');
    try{const prev=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{total:0,writers:{}};prev.total++;prev.writers[id]=(prev.writers[id]??0)+1;writeFileSync(file,JSON.stringify(prev));}
    finally{closeSync(fd);unlinkSync(witness);}
  };
  let busy=0;
  for(let i=0;i<Number(limit);i++){
    if(mode==='async')await withFileLock(file,async()=>{
      if(i===0){const resume=new Promise(r=>process.once('message',r));process.send({kind:'first-hold'});await resume;}
      await sleep(1);update();
    },{waitMs:15000});
    else for(let tries=0;;tries++){
      try{withFileLockSync(file,update);break;}
      catch(e){if(!/Storage lock busy/.test(e.message)||tries>15000)throw e;if(++busy===1)process.send({kind:'contended'});await sleep(1);}
    }
    if(i%5===0)await sleep(2);
  }
  process.send({kind:'done',id,busy});process.disconnect();
}
`;
function childAt(t,dir,mode,id,count=0){
  const target=join(dir,'document');
  const child=spawn(process.execPath,['--input-type=module','--eval',TEST_WORKER,moduleUrl.href,target,mode,id,String(count)],{
    cwd:dir, windowsHide:true, stdio:['ignore','ignore','inherit','ipc'],
    env:{...process.env,TEMP:dir,TMP:dir,TMPDIR:dir,npm_config_store_dir:join(dir,'store')}
  });
  const done=once(child,'exit');
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await done;});
  return {child,target,done};
}

test('Windows real cross-process stress: 500 writes under mixed sync / async ownership',{skip:process.platform!=='win32',timeout:30000},async t=>{
  const dir=await fixture(),a=childAt(t,dir,'async','A',250),b=childAt(t,dir,'sync','B',250);
  const ready=await Promise.all([once(a.child,'message'),once(b.child,'message')]);
  assert.deepEqual(ready.map(([x])=>x.kind),['ready','ready']);
  const held=once(a.child,'message');a.child.send('go');
  assert.equal((await held)[0].kind,'first-hold');
  const contended=once(b.child,'message');b.child.send('go');
  assert.equal((await contended)[0].kind,'contended');
  const evidence=Promise.all([once(a.child,'message'),once(b.child,'message')]);
  a.child.send('release');
  const [first,second]=await evidence;
  assert.equal(first[0].kind,'done');assert.equal(second[0].kind,'done');
  assert.ok(second[0].busy>0,'Expected contention to reach the sync loser');
  assert.deepEqual(await Promise.all([a.done,b.done]),[[0,null],[0,null]]);
  const readback=JSON.parse(await readFile(a.target,'utf8'));
  assert.deepEqual(readback,{total:500,writers:{A:250,B:250}});
  await assert.rejects(readFile(`${a.target}.critical`),{code:'ENOENT'});
  await writeFile(join(dir,'result.json'),JSON.stringify({pids:ready.map(([x])=>x.pid),syncBusy:second[0].busy,readback},null,2));
});

test('Windows kill-mid-hold: only the recorded test child is killed; the next writer recovers',{skip:process.platform!=='win32',timeout:12000},async t=>{
  const dir=await fixture(), id=randomUUID(), {child,target,done}=childAt(t,dir,'hold',id);
  const [hold]=await once(child,'message');
  assert.deepEqual(hold,{kind:'holding',pid:child.pid,id});
  assert.equal(await readFile(`${target}.lock`,'utf8'),`${hold.pid}\n`);
  assert.throws(()=>withFileLockSync(target,()=>assert.fail('concurrent writer')),/busy/i);
  assert.ok(child.kill());await done;
  await withFileLock(target,()=>writeFile(target,'recovered'),{waitMs:2500});
  assert.equal(await readFile(target,'utf8'),'recovered');
  await assert.rejects(readFile(`${target}.lock`),{code:'ENOENT'});
  await writeFile(join(dir,'result.json'),JSON.stringify({testPid:hold.pid,heldBeforeKill:true,readback:'recovered'},null,2));
});
