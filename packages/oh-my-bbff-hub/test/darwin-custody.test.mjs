import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {readFileSync,constants} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {basename,join,posix} from 'node:path';
import {decodeBSDInfo,decodeProcargs2,decodeShortBSDInfo,decodeUniqueInfo,darwinBirthPattern} from '../lib/darwin-native.mjs';
import {darwinInvalidRegistration,darwinRefusalExit} from '../lib/darwin-service-exit.mjs';
import {assertDarwinFilesystem,darwinPathKey,darwinInventory} from '../lib/darwin-platform.mjs';
import {ownedDescendants} from '../lib/cutover.mjs';
import {darwinGenerations} from '../lib/darwin-generation.mjs';
import {darwinService,verifyDarwinHubInstance} from '../lib/darwin-service.mjs';
import {makeSupervisor} from '../lib/supervisor.mjs';
import {generationOverlay} from '../lib/launch.mjs';
import {parse} from 'yaml';
import {darwinLabel} from '../lib/darwin-binding.mjs';
import {hubPaths} from '../lib/hub-paths.js';

// Binary ABI fixtures use the XNU proc_info.h layout and the KERN_PROCARGS2
// kernel framing. These are synthetic fixtures, not claims of Mac execution.
test('Darwin process evidence decodes counted argv only, including literal dollars and empty arguments',()=>{
  const count=Buffer.alloc(4);count.writeInt32LE(4);
  const raw=Buffer.concat([count,Buffer.from('/usr/local/bin/node\0\0\0node\0hex % $ & 中文\0\0--arg\0'),Buffer.from([0xff,0xfe,0xfd])]);
  assert.deepEqual(decodeProcargs2(raw),{exe:'/usr/local/bin/node',argv:['node','hex % $ & 中文','','--arg']});
  assert.throws(()=>decodeProcargs2(raw.subarray(0,-4)),/process string/);
  const info=Buffer.alloc(136);info.writeUInt32LE(908,12);info.writeUInt32LE(1,16);info.writeUInt32LE(502,20);info.writeUInt32LE(502,28);info.write('node',48);info.writeBigUInt64LE(128n,120);info.writeBigUInt64LE(913n,128);
  const row=decodeBSDInfo(info,908);assert.equal(row.uid,502);assert.equal(row.comm,'node');assert.equal(row.creationKey,undefined);
  assert.throws(()=>decodeBSDInfo(info,907),/process record/);
  const short=Buffer.alloc(64);short.writeUInt32LE(908,0);short.writeUInt32LE(1,4);short.write('node',16);short.writeUInt32LE(502,44);
  assert.deepEqual(decodeShortBSDInfo(short,908),{pid:908,parentPid:1,uid:0,ruid:502,comm:'node',dead:false});
  const uniq=Buffer.alloc(56), boot='94cb6083-1c14-45d3-9f26-70013952dcea';uniq.writeBigUInt64LE(123n,16);uniq.writeBigUInt64LE(2n,24);
  assert.deepEqual(decodeUniqueInfo(uniq,boot),{creationKey:`darwin:${boot}:123`,parentCreationKey:`darwin:${boot}:2`});
  assert.throws(()=>decodeUniqueInfo(uniq.subarray(0,24),boot),/unique process record/);
  assert.equal(darwinBirthPattern.test('darwin:120000000:128000000'),false);
});

test('Darwin census short-reads all users, full-reads matching UIDs only, and keeps unreadable sudo DSH',()=>{
  const inspected=[], shortRead=[];
  const rows=[{pid:2,uid:502,ruid:502,comm:'launchd'}, {pid:3,uid:0,ruid:502,comm:'dsh'}, {pid:4,uid:503,ruid:503,comm:'node'}];
  const result=darwinInventory({inspect(pid){inspected.push(pid);if(pid!==1)throw Error('EPERM');return {ownerId:'uid:502',sessionId:4};},pids:()=>[1,...rows.map(x=>x.pid)],short(pid){shortRead.push(pid);return rows.find(x=>x.pid===pid);}},1,502);
  assert.deepEqual(shortRead,[2,3,4]);assert.deepEqual(inspected,[1,3]);
  assert.deepEqual(result.uninspectablePids,[3]);assert.deepEqual(result.census.uninspectableNames,['dsh']);
  assert.equal(result.census.candidates,1);assert.equal(result.census.skippedOtherUser,1);
});

test('Darwin ancestry uses the exact parent unique id, not PID or order',()=>{
  const root={pid:9,creationKey:'darwin:94cb6083-1c14-45d3-9f26-70013952dcea:99'};
  const child={pid:17,parentPid:9,creationKey:'darwin:94cb6083-1c14-45d3-9f26-70013952dcea:101',ownerId:'uid:502',sessionId:7};
  const parents=[root,{...child,parentCreationKey:root.creationKey}], owned=new Map([[9,root]]);
  const sample={parents,ownerId:child.ownerId,sessionId:8,platform:'darwin'};
  assert.equal(ownedDescendants(sample,owned)(child),true);
  parents[1].parentCreationKey=root.creationKey.replace(/99$/,'98');
  assert.equal(ownedDescendants(sample,owned)(child),false);
});

test('Darwin ABI refusal stays distinct from retryable registration I/O',async()=>{
  for(const code of ['EIO','EACCES']){
    assert.equal(darwinInvalidRegistration({code}),false);
    assert.equal(await darwinRefusalExit(null,'door','fixture-no-managed-label',{code}),1);
  }
  assert.equal(darwinInvalidRegistration(new SyntaxError()),true);
  assert.equal(darwinInvalidRegistration({code:'ENOENT'}),true);
  assert.equal(await darwinRefusalExit(null,'door','fixture-no-managed-label',{nativeUnsupported:true}),77);
});

test('Darwin storage classifies the verified parent using a local APFS/HFS name',async()=>{
  const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/hub-cross-platform/',import.meta.url));await mkdir(scratch,{recursive:true});
  const root=await realpath(await mkdtemp(join(scratch,'darwin-statfs-')));
  try{
    const missing=join(root,'missing','descendant');
    for(const type of ['apfs','hfs'])assert.equal(await assertDarwinFilesystem(missing,{read:p=>{assert.equal(p,root);return {type,local:true};}}),type);
    for(const fs of [{type:'smbfs',local:true},{type:'apfs',local:false},{type:'overlay',local:true}])await assert.rejects(assertDarwinFilesystem(root,{read:()=>fs}),{code:'STORAGE_FILESYSTEM_UNSUPPORTED'});
    assert.notEqual(darwinPathKey(root),darwinPathKey(missing));
  }finally{await rm(root,{recursive:true});}
});

const home='/Users/fixture/sandbox', paths={...hubPaths(home),home}, gen='956f7f85-d71e-4489-90ba-22d85311dd2d', exe='/usr/local/bin/node';
const spec={generation:gen,exe,args:['/fixture/bin.js'],digest:'f'.repeat(64),port:54321};
const identity={pid:17,parentPid:1,platform:'darwin',creationKey:'darwin:94cb6083-1c14-45d3-9f26-70013952dcea:128000000',ownerId:'uid:502',sessionId:19,executable:exe,argv:[exe,...spec.args],commandLine:JSON.stringify([exe,...spec.args])};
const row={launch:{generation:gen,specDigest:spec.digest},backendPort:spec.port,process:identity};
const label=darwinLabel('dsh',paths.home,gen), bytes='same private plist';
const plistSha=createHash('sha256').update(bytes).digest('hex');
const intent={label,generation:gen,specDigest:spec.digest,plistSha};
const slot={label,generation:gen,ppid:1,pid:identity.pid};
const actor={version:2,platform:'darwin',...intent,identity};
const fixture=(mode='owned')=>{
  const events=[];
  let exists=true, live=mode==='reused'?{...identity,creationKey:identity.creationKey.replace(/128000000$/,'129000000')}:mode==='cross-boot'?{...identity,creationKey:identity.creationKey.replace('94cb','aacc')}:mode==='gone'?null:identity;
  const active=(pid,key)=>{events.push(['active',pid,key]);return live?.pid===pid&&live.creationKey===key;};
  const adapter={active,privateDirectory:async()=>{},watch:(pid,key)=>active(pid,key)?{active:()=>active(pid,key),close(){}}:null,inspect:()=>live,
    manager:{uid:502,exists:async x=>{assert.equal(x,label);events.push(['exists']);return exists;},bootout:async x=>{assert.equal(x,label);events.push(['bootout',x]);if(mode==='bootout-failed')throw Error('macOS launchctl bootout rejected');if(mode!=='async-unload')exists=false;if(!['lingering-birth','async-unload'].includes(mode))live=null;},kill:()=>assert.fail('Never send a bare signal')}};
  const readBytes=async f=>f.endsWith('.plist')?bytes:basename(f)==='intent.json'?JSON.stringify({...intent,...(['changed-label','unproved-intent'].includes(mode)?{plistSha:'bad'}:{})}):mode==='missing-slot'?null:mode==='partial-slot'?'{':JSON.stringify(slot);
  const impl=darwinGenerations({paths,adapter,graceful:async()=>({ack:false}),matches:r=>r?.executable===exe,readActor:async()=>['missing-custody','missing-slot','partial-slot','unproved-intent'].includes(mode)?null:actor,readBytes,stopTimeoutMs:mode==='async-unload'?250:0,pause:async()=>{if(mode==='async-unload'){assert.ok(events.some(([x])=>x==='bootout'));live=null;exists=false;}},free:async p=>{assert.equal(p,spec.port);events.push(['port-free']);return mode!=='occupied-port';}});
  return {impl,events};
};

test('Darwin force-stop drains only its proved label, native birth, and listener',async()=>{
  for(const mode of ['owned','async-unload','reused','cross-boot','missing-custody','changed-label','gone','bootout-failed','lingering-birth','occupied-port']){
    const {impl,events}=fixture(mode), stop=()=>impl.stop(row,spec);
    if(['owned','async-unload'].includes(mode))assert.equal((await stop()).mode,'forced');
    else if(mode==='gone')assert.equal((await stop()).mode,'gone');
    else await assert.rejects(stop(),['lingering-birth','occupied-port'].includes(mode)?{code:'LAUNCHD_STOP_UNVERIFIED'}:/macOS/);
    const boot=events.filter(([task])=>task==='bootout');
    assert.deepEqual(boot,['owned','async-unload','gone','bootout-failed','lingering-birth','occupied-port'].includes(mode)?[['bootout',label]]:[],mode);
    if(['owned','async-unload','gone'].includes(mode))assert.deepEqual(events.slice(-3),[['active',identity.pid,identity.creationKey],['port-free'],['exists']],mode);
    if(['lingering-birth','occupied-port'].includes(mode))assert.equal(events.filter(([x])=>x==='exists').length,1,'No label probe on native drain timeout');
  }
});

test('Darwin recovery without process custody can drain a hash-bound generation once',async()=>{
  for(const mode of ['missing-slot','partial-slot','unproved-intent']){
    const {impl,events}=fixture(mode), saved={...row,process:null};
    const result=await impl.adopt(saved,spec);
    assert.equal(result.state,mode==='unproved-intent'?'unknown':'gone');
    assert.equal(events.some(([kind])=>kind==='bootout'),mode!=='unproved-intent');
    const before=events.length;
    assert.equal((await impl.adopt(saved,spec)).state,'unknown');
    assert.equal(events.length,before,'No correctness poll on an already checked generation');
  }
  for(const mode of ['reused','cross-boot']){
    const {impl,events}=fixture(mode);
    assert.equal((await impl.adopt(row,spec)).state,'gone');
    assert.ok(events.every(([kind])=>kind==='active'),'A dead saved birth is not the live replacement');
  }
});

test('Darwin preload writes only an exclusive root generation slot and never breaks startup',()=>{
  const source=readFileSync(new URL('../lib/linux-dsh-shutdown.cjs',import.meta.url),'utf8');
  const pathname=`/Users/fixture/.darwin-launch-${gen}/slot.json`;
  for(const mode of ['root','fork','dump-config','existing','slot-symlink','dir-symlink','ancestor-symlink','missing-dir','wrong-label','linux']){
    const env={BBFF_DARWIN_SPAWN_SLOT:pathname,BBFF_HUB_GENERATION:gen,BBFF_LAUNCHD_LABEL:mode==='wrong-label'?'com.example.foreign':label};
    const calls=[];
    const fs={constants,lstatSync(dir){assert.equal(dir,posix.dirname(pathname));if(mode==='missing-dir')throw Error('ENOENT');return {isDirectory:()=>true,isSymbolicLink:()=>mode==='dir-symlink',uid:502,mode:0o700};},
      realpathSync:{native:dir=>mode==='ancestor-symlink'?'/elsewhere':dir},openSync(file,flags,perm){
        assert.equal(file,pathname);assert.equal(flags,constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW|constants.O_WRONLY);assert.equal(perm,0o600);
        calls.push('open');if(['existing','slot-symlink'].includes(mode))throw Error('EEXIST');return 42;
      },writeFileSync(fd,text){assert.equal(fd,42);assert.deepEqual(JSON.parse(text),slot);calls.push('write');},closeSync(fd){assert.equal(fd,42);calls.push('close');}};
    runInNewContext(source,{require:id=>id==='node:fs'?fs:posix,process:{env,pid:17,ppid:['fork','dump-config'].includes(mode)?2:1,getuid:()=>502,platform:mode==='linux'?'linux':'darwin'}});
    assert.equal(env.BBFF_DARWIN_SPAWN_SLOT,undefined);
    assert.deepEqual(calls,mode==='root'?['open','write','close']:['existing','slot-symlink'].includes(mode)?['open']:[],mode);
  }
});


test('Darwin services prove readiness by witness and clean up the exact label on timeout or bootstrap refusal',async()=>{
  const role='hub', serviceLabel=darwinLabel(role,home), exe=process.execPath, argv=['/fixture/entry.mjs'], release='e'.repeat(64);
  const proof={label:serviceLabel,role,home,exe,argv,port:spec.port,textSha:plistSha,release};
  for(const mode of ['verified','timeout','bootstrap-refused','bad-proof','wrong-parent','wrong-birth']){
    let enabled=mode!=='bootstrap-refused', alive=true;const events=[];
    const expected={...identity,executable:exe,argv:[exe,...argv]};
    const adapter={inspect:()=>({...expected,parentPid:mode==='wrong-parent'?2:1}),active:()=>alive,manager:{uid:502,userHome:home,
      exists:async x=>{events.push('exists');assert.equal(x,serviceLabel);return enabled;},
      bootstrap:async()=>{events.push('bootstrap');enabled=true;throw Object.assign(Error('Login Items & Extensions'),{code:'LAUNCHD_START_REFUSED'});},
      bootout:async x=>{events.push('bootout');assert.equal(x,serviceLabel);enabled=false;alive=false;}}};
    const run=darwinService({role,home,port:spec.port,exe,adapter,stage:async()=>({digest:release}),setupTimeoutSeconds:0.018,pause:()=>new Promise(r=>setTimeout(r,4)),free:async()=>{events.push('port');return !alive;},
      readPrivate:async f=>f.endsWith('.plist')?bytes:JSON.stringify({...proof,...(mode==='bad-proof'?{textSha:release}:{})}),
      ready:async({timeoutMs})=>{events.push('witness');if(timeoutMs!==undefined)assert.ok(timeoutMs<=18);return {pid:identity.pid,creationKey:mode==='wrong-birth'?'foreign':identity.creationKey,ready:!['timeout','bootstrap-refused'].includes(mode)};}});
    if(mode==='verified'){
      assert.equal((await run('start')).creationKey,identity.creationKey);
      assert.deepEqual(events,['exists','witness']);
    }else{
      const code=mode==='bootstrap-refused'?'LAUNCHD_START_REFUSED':['bad-proof','wrong-parent'].includes(mode)?'LAUNCHD_MANAGED_INSTANCE_UNVERIFIED':'LAUNCHD_START_UNVERIFIED';
      await assert.rejects(run('start'),{code});
      const cleaned=!['bad-proof','wrong-parent','timeout'].includes(mode);
      assert.equal(events.includes('bootout'),cleaned,mode);
      if(mode==='timeout')assert.ok(enabled&&alive,'A proved Hub may initialize past the caller budget');
      if(cleaned){assert.equal(enabled,false);assert.deepEqual(events.slice(-2),['port','exists']);assert.equal(events.filter(x=>x==='exists').length,3);}
    }
  }
  await assert.rejects(verifyDarwinHubInstance({home,config:{hubPort:spec.port}},{manager:{exists:()=>assert.fail('Wrong environment label must be rejected before launchctl')}},{port:spec.port,env:{}}),{code:'LAUNCHD_MANAGED_INSTANCE_UNVERIFIED'});
});

test('A verified Darwin generation that outlasts readiness stays alive and can recover',async()=>{
  const state={instances:{web:{desired:'stopped',process:null,launch:null,retry:{consecutiveFailures:0}}}};
  let now=0, healthy=false;const events=[];
  const ctl=makeSupervisor({startupMs:5000,now:()=>now,store:{snapshot:()=>state,update:async fn=>fn(state.instances.web)},ops:{
    preflight:async()=>{},prepare:async()=>spec,spawn:async()=>identity,reconcile:async()=>({state:'owned',identity}),probe:async()=>({healthy}),
    abortStartup:async()=>events.push('drain'),retire:async()=>events.push('retire')}});
  assert.equal(await ctl.action('start'),true);
  for(const ms of [1100,3500,4999]){now=ms;await ctl.tick();assert.equal(ctl.view().status,'STARTING');}
  now=5000;await ctl.tick();
  assert.equal(ctl.view().status,'UNHEALTHY');
  assert.equal(state.instances.web.process.creationKey,identity.creationKey);
  assert.deepEqual(events,[]);
  now=6000;healthy=true;await ctl.tick();assert.equal(ctl.view().status,'READY');assert.deepEqual(events,[]);
  await ctl.close();
});


test('Darwin generation marker leaves a stock escape composition unchanged',()=>{
  const partition={overlay:'- id: storage-json\n  config:\n    root: work-only\n'};
  const marker=generationOverlay({stock:true,admin:null,partition});
  assert.equal(marker,'[]\n');assert.deepEqual(parse(marker),[]);
  assert.equal(generationOverlay({stock:false,partition}),partition.overlay);
  assert.equal(generationOverlay({stock:true,admin:'- id: admin\n',partition}),'- id: admin\n');
});
