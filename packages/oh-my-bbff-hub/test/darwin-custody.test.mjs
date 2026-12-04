import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {decodeBSDInfo,decodeProcargs2,decodeShortBSDInfo,decodeUniqueInfo,darwinBirthPattern} from '../lib/darwin-native.mjs';
import {darwinInvalidRegistration,darwinRefusalExit} from '../lib/darwin-service-exit.mjs';
import {assertDarwinFilesystem,darwinPathKey,darwinInventory} from '../lib/darwin-platform.mjs';
import {ownedDescendants} from '../lib/cutover.mjs';
import {darwinGenerations} from '../lib/darwin-generation.mjs';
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

test('Darwin stop will signal only the exact verified generation label, never a reused PID',async()=>{
  const home='/Users/fixture/sandbox', paths={...hubPaths(home),home}, gen='956f7f85-d71e-4489-90ba-22d85311dd2d', exe='/usr/local/bin/node';
  const spec={generation:gen,exe,args:['/fixture/bin.js'],digest:'f'.repeat(64)};
  const identity={pid:17,platform:'darwin',creationKey:'darwin:94cb6083-1c14-45d3-9f26-70013952dcea:128000000',ownerId:'uid:502',sessionId:19,executable:exe,argv:[exe,...spec.args],commandLine:JSON.stringify([exe,...spec.args])};
  const row={launch:{generation:gen,specDigest:spec.digest},process:identity};
  const label=darwinLabel('dsh',paths.home,gen), file=paths.generation(gen).receipt.replace(/\.json$/,'.launchd.plist'), bytes='same private plist';
  const actor={label,identity,plistSha:createHash('sha256').update(bytes).digest('hex')};
  for(const mode of ['owned','reused','missing-custody','changed-label','gone','kill-race','kill-failed']){
    const stops=[];let live=mode==='reused'?{...identity,creationKey:identity.creationKey.replace(/128000000$/,'129000000')}:mode==='gone'?null:identity;
    const adapter={active:(pid,key)=>live?.pid===pid&&live.creationKey===key,watch:()=>({active:()=>live?.creationKey===identity.creationKey,close(){}}),inspect:()=>live,
      manager:{uid:502,info:async()=>mode==='gone'?null:{pid:17,runs:mode==='changed-label'?2:1,path:file,program:exe,state:'running'},kill:async label=>{stops.push(label);if(mode!=='kill-failed')live=null;if(mode.startsWith('kill-'))throw Error('macOS launchctl kill rejected');}}};
    const impl=darwinGenerations({paths,adapter,graceful:async()=>({ack:false}),matches:r=>r?.executable===exe,readActor:async()=>mode==='missing-custody'?null:actor,readBytes:async()=>bytes});
    const stop=()=>impl.stop(row,spec);
    if(mode==='owned')assert.equal((await stop()).mode,'forced');
    else if(['gone','kill-race'].includes(mode))assert.equal((await stop()).mode,'gone');
    else await assert.rejects(stop(),/macOS/);
    assert.deepEqual(stops,mode==='owned'||mode.startsWith('kill-')?[label]:[]);
  }
});
