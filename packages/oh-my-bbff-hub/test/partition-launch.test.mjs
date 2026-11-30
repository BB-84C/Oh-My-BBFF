import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {mkdir,mkdtemp,readFile,writeFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {buildArgv,createLaunchOps} from '../lib/launch.mjs';
import {applyMigration,planMigration} from '../lib/migrate-storages.mjs';
const api=await import('../lib/partition-launch.mjs').catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/partition-launch.mjs',import.meta.url).href)return {};throw e;});
const root=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p3-e2e/',import.meta.url));
const sha=b=>createHash('sha256').update(b).digest('hex');
const text=(v)=>JSON.stringify(v)+'\n';
const labels={web:'interactive','bbff-dreaming':'dreaming'};
async function fixture(){
 await mkdir(root,{recursive:true});const home=await mkdtemp(join(root,'partition-unit-')),legacy=join(home,'storages'),web=join(home,'profiles','web','storages'),dreaming=join(home,'profiles','bbff-dreaming','storages'),cwd=join(home,'dreaming');
 const archive=join(home,'memory.tgz'), bytes=Buffer.from('pinned tarball fixture');await writeFile(archive,bytes);
 const patchSha256={};
 for(const [profile,role] of Object.entries(labels)){
  const dir=join(home,'profiles',profile), pkg=join(dir,'node_modules','oh-my-bbff-memory');await mkdir(pkg,{recursive:true});
  const patch=Buffer.from(`- id: fixture-${role}\n  disabled: true\n`);
  await writeFile(join(pkg,`${role}.patch.yml`),patch);patchSha256[role]=sha(patch);
  await writeFile(join(dir,'package.json'),text({dependencies:{'oh-my-bbff-memory':'file:'+archive},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','oh-my-bbff-memory']}}}));
 }
 await mkdir(legacy);await mkdir(cwd);
 await writeFile(join(legacy,'workspace.json'),text({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:['dream']},tables:{workspaces:{dream:{path:cwd,sessionIds:['session-resident']}}}}));
 await writeFile(join(legacy,'schedule.json'),text({unit:{name:'schedule',version:2},global:null,tables:{tasks:{'resident-task':{status:'active',record:{id:'resident-task',scheduledAt:'2026-12-01T12:00:00.000Z'},target:{kind:'session',sessionId:'session-resident'}}}}}));
 const manifest=join(home,'journal.json'), ownership={dreamingCwd:cwd,residentTaskId:'resident-task',residentSessionId:'session-resident',sessionCwds:{'session-resident':cwd}};
 const cfg={home,legacy,web,dreaming,manifest,out:join(home,'rollback'),ownership,inspectOffline:()=>[]};const plan=await planMigration(cfg);await applyMigration(cfg,plan.id);
 return {home,web,dreaming,manifest,approval:plan.id,memory:{tarball:archive,sha256:sha(bytes),patchSha256},residentTaskId:'resident-task'};
}
test('partition proof refuses partial activation and only accepts one paused native Resident schedule',async()=>{
 const cfg=await fixture();const proof=await api.openPartition(cfg);
 assert.equal(proof.scheduleOwner,'bbff-dreaming');assert.deepEqual(proof.profiles.map(x=>x.name),['web','bbff-dreaming']);
 const journal=JSON.parse(await readFile(cfg.manifest,'utf8'));journal.phase='prepared';await writeFile(cfg.manifest,text(journal));
 await assert.rejects(api.openPartition(cfg),/activation/i);
});
test('root alias, altered artifact and new schedule writer are refused',async()=>{
 const alias=await fixture();await symlink(alias.web,join(alias.web,'outer-alias'),process.platform==='win32'?'junction':'dir');
 await assert.rejects(api.openPartition({...alias,dreaming:join(alias.web,'outer-alias')}),/root|alias/i);
 const mutated=await fixture();await writeFile(mutated.memory.tarball,'wrong');await assert.rejects(api.openPartition(mutated),/pin/i);
 const altered=await fixture();const file=join(altered.web,'schedule.json'), worker=JSON.parse(await readFile(join(altered.dreaming,'schedule.json'),'utf8'));await writeFile(file,text(worker));
 await assert.rejects(api.openPartition(altered),/schedule/i);
});
const workerRows=`- id: storage-json\n  config:\n    root: !!js ctx.get('profileContext').dir + '/storages'\n- id: schedule\n  disabled: true\n- id: bbff-memory-worker\n- id: bbff-memory-worker-persistence\n  config:\n    role: dreaming\n- id: oh-my-bbff-memory\n  disabled: true\n- id: session-persistence-jsonl\n  disabled: true\n`;
test('effective overlay rejects a wrong storage root even for the correct role and disabled scheduler',()=>{
 assert.doesNotThrow(()=>api.assertComposition(workerRows,'bbff-dreaming'));
 assert.throws(()=>api.assertComposition(workerRows.replace("ctx.get('profileContext').dir + '/storages'","dshHomePath('storages')"),'bbff-dreaming'),/effective storage/i);
 assert.throws(()=>api.assertComposition(workerRows.replace('- id: schedule\n  disabled: true','- id: schedule'),'bbff-dreaming'),/schedule/i);
});
test('worker argv assigns an explicit nonreserved loopback port and no public authority',()=>{
 const settings={profile:'bbff-dreaming',shim:'shim',entry:'bin',overlay:'overlay',port:48177};
 const args=buildArgv(settings);assert.deepEqual(args.slice(3),['--profile','bbff-dreaming','--patch','overlay','--host','127.0.0.1','--port','48177','--no-open']);
 assert.throws(()=>buildArgv({...settings,port:3080}),/port/);assert.throws(()=>buildArgv({...settings,authorities:['public.invalid:443']}),/private|worker/i);
});
test('shared startup mutex refuses overlapping process work even across profile controllers',async()=>{
 const serialize=api.partitionStartup();let ready,release;const entered=new Promise(r=>ready=r);
 const a=serialize(async()=>{ready();await new Promise(r=>release=r);});await entered;
 let second=false;const b=serialize(()=>{second=true;});await new Promise(r=>setImmediate(r));assert.equal(second,false);release();await Promise.all([a,b]);assert.equal(second,true);
});
test('commissioned launch still refuses unknown owners and same-user processes with reused peer PIDs',async()=>{
 const f=await fixture(), proof=await api.openPartition(f), peerId={pid:500,ownerId:'fixture-owner',sessionId:1,creationKey:'10000',commandLine:'node worker',executable:'node.exe'};
 const store={snapshot:()=>({instances:{'bbff-dreaming':{process:peerId,launch:{activationDigest:proof.activationDigest}}}})};
 const peer=api.peerOf(store,'web',proof);
 assert.equal(await peer(peerId),true);
 assert.equal(await peer({...peerId,creationKey:'10001'}),false);
 assert.equal(await peer({...peerId,sessionId:2}),false);
 for(const other of [{...peerId,creationKey:'10001'},{pid:501}]){
   const ops=createLaunchOps({paths:{home:f.home,profileDir:'unused'},adapter:{supported:true,inventory:async()=>({ownerId:'fixture-owner',sessionId:1,processes:[other]})},
     peer,partition:{verify:async()=>{}}});
   await assert.rejects(ops.preflight(),{code:'CONFLICT'});
 }
});
