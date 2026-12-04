import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {decodeBSDInfo,decodeProcargs2,darwinBirthOrder} from '../lib/darwin-native.mjs';
import {assertDarwinFilesystem,darwinPathKey} from '../lib/darwin-platform.mjs';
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
  const row=decodeBSDInfo(info,908,'120000000');assert.equal(row.creationKey,'darwin:120000000:128000913');assert.equal(row.uid,502);assert.equal(row.comm,'node');
  assert.throws(()=>decodeBSDInfo(info,907,'120000000'),/process record/);
  assert.equal(darwinBirthOrder(row.creationKey,'darwin:120000000:128000914'),true);
  assert.equal(darwinBirthOrder(row.creationKey,'darwin:120000001:128000914'),false);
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
  const identity={pid:17,platform:'darwin',creationKey:'darwin:120000000:128000000',ownerId:'uid:502',sessionId:19,executable:exe,argv:[exe,...spec.args],commandLine:JSON.stringify([exe,...spec.args])};
  const row={launch:{generation:gen,specDigest:spec.digest},process:identity};
  const label=darwinLabel('dsh',paths.home,gen), file=paths.generation(gen).receipt.replace(/\.json$/,'.launchd.plist'), bytes='same private plist';
  const actor={label,identity,plistSha:createHash('sha256').update(bytes).digest('hex')};
  for(const mode of ['owned','reused','missing-custody','changed-label','gone']){
    const stops=[];let live=mode==='reused'?{...identity,creationKey:'darwin:120000000:129000000'}:mode==='gone'?null:identity;
    const adapter={active:(pid,key)=>live?.pid===pid&&live.creationKey===key,watch:()=>({active:()=>live?.creationKey===identity.creationKey,close(){}}),inspect:()=>live,
      manager:{uid:502,info:async()=>mode==='gone'?null:{pid:17,runs:mode==='changed-label'?2:1,path:file,program:exe,state:'running'},kill:async label=>{stops.push(label);live=null;}}};
    const impl=darwinGenerations({paths,adapter,graceful:async()=>({ack:false}),matches:r=>r?.executable===exe,readActor:async()=>mode==='missing-custody'?null:actor,readBytes:async()=>bytes});
    const stop=()=>impl.stop(row,spec);
    if(mode==='owned')assert.equal((await stop()).mode,'forced');
    else if(mode==='gone')assert.equal((await stop()).mode,'gone');
    else await assert.rejects(stop(),/macOS/);
    assert.deepEqual(stops,mode==='owned'?[label]:[]);
  }
});
