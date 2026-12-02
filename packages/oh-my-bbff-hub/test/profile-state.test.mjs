import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readFile,readdir,readlink,rm,symlink,unlink,writeFile} from 'node:fs/promises';
import {basename,dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {createDecisionStore} from '../../oh-my-bbff-team/lib/decision-store.js';
import {entryPath} from '../lib/launch.mjs';
import {fingerprint} from '../lib/migrate-storages.mjs';

const moduleUnderTest=new URL('../lib/profile-state.mjs',import.meta.url);
const scratch=resolve(dirname(fileURLToPath(import.meta.url)),'../../../../.dsh/artifacts/next-gen-hub/multi-profile/profile-state');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const patchName='cordis.patch.yml';
const decisionDir=dir=>join(dir,'oh-my-bbff-team','decision-inbox');
const stock=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app'];
const sourcePatch=`# Must remain in source backup only\n- id: provider-private\n  config:\n    apiKey: DO_NOT_COPY_SOURCE_VALUE\n- id: ui-theme\n  name: '@deepseek-ai/dsh-client-ui-theme'\n  config: {fontSize: 14, preference: dark}\n- id: ui-settings-general\n  config: {welcomeNoticeVersion: '2026-09-28.1'}\n- id: locale\n  config: {preference: zh}\n`;
const targetPatch=`# Preserve comment exactly · 中文注释\r\n- id: provider-existing # leave existing row verbatim\r\n  config:\r\n    apiKey: KEEP_TARGET_VALUE\r\n    expression: !!js '({ test: true })'\r\n    description: >\r\n      This folded block stays\r\n      byte-for-byte unchanged.\r\n- id: ui-theme # same values, different syntax\r\n  config:\r\n    preference: dark\r\n    fontSize: 14\r\n# Keep trailing comment here\r\n`;
async function fixture(t){
  await mkdir(scratch,{recursive:true});const base=await mkdtemp(join(scratch,'cutover-'));
  const home=join(base,'home'), web=join(home,'profiles','web'), work=join(home,'profiles','base'), external=join(base,'external');
  await Promise.all([mkdir(web,{recursive:true}),mkdir(work,{recursive:true}),mkdir(external)]);
  await Promise.all([writeFile(join(web,'package.json'),JSON.stringify({dsh:{profile:{bundles:[...stock,'example-package']}}})),writeFile(join(work,'package.json'),JSON.stringify({dsh:{profile:{bundles:stock}}})),writeFile(join(web,patchName),sourcePatch),writeFile(join(work,patchName),targetPatch),writeFile(join(external,'keep.txt'),'do not change junction target')]);
  await symlink(external,join(web,'vendor-packages'),process.platform==='win32'?'junction':'dir');
  await mkdir(join(web,'oh-my-bbff-memory','session-read-models'),{recursive:true});
  await writeFile(join(web,'oh-my-bbff-memory','session-read-models','rebuildable.json'),'{}');
  const root='session-abc', live=createDecisionStore(decisionDir(web));
  const question=title=>({title,referenceMarkdown:'**Evidence**',kind:'single',allowCustom:true,options:[{id:'one',label:'One'}]});
  const one=live.post(root,question('pending')),two=live.post(root,question('answered')),three=live.post(root,question('cleared'));
  live.clear(root,[three.id]);live.submit(root,{batchId:'batch',answers:[{id:two.id,optionIds:['one']}]},3);live.mark(root,'batch','queued');
  for(const delivery of ['saved','admitted','discarded']){
    const item=live.post(root,question(delivery));
    live.submit(root,{batchId:delivery,answers:[{id:item.id,optionIds:['one']}]},4);live.mark(root,delivery,delivery);
  }
  const name=digest(root)+'.json', bytes=await readFile(join(decisionDir(web),name));
  let busy=false;
  const config={home,sourceProfile:'web',targetProfile:'base',entry:process.env.BBFF_TEST_DSH_ENTRY,inspectOffline:async()=>busy?[{pid:1}]:[]};
  t.after(async()=>{
    assert.match(relative(scratch,base),/^cutover-[a-zA-Z0-9]+$/);
    // Delete only the known fixtures' junction objects first, never traverse the target.
    for(const name of await readdir(join(home,'profiles'))){const link=join(home,'profiles',name,'vendor-packages');try{if((await lstat(link)).isSymbolicLink())await unlink(link);}catch(e){if(e.code!=='ENOENT')throw e;}}
    await rm(base,{recursive:true});
  });
  return {home,web,work,external,base,root,name,bytes,config,setBusy:value=>{busy=value;},ids:[one.id,two.id,three.id]};
}

async function methods(){return import(moduleUnderTest);}

test('offline cutover moves full inbox lifecycle, copies only allowlisted UI rows, and resets to verified stock', async t=>{
  const {planProfileState,applyProfileState,rollbackProfileState}=await methods();
  const {config,home,web,work,external,root,name,bytes,ids}=await fixture(t);
  const plan=await planProfileState(config);
  assert.equal(plan.inboxes.length,1);
  assert.deepEqual(plan.uiAdded,['ui-settings-general','locale']);
  assert.ok(!JSON.stringify(plan).includes('DO_NOT_COPY_SOURCE_VALUE'));
  const applied=await applyProfileState(config,plan.id);
  assert.equal(applied.phase,'activated');
  assert.deepEqual(await readFile(join(decisionDir(work),name)),bytes);
  const inbox=createDecisionStore(decisionDir(work));
  assert.equal(inbox.view(root).pending[0].id,ids[0]);
  assert.equal(inbox.view(root).answered.find(row=>row.id===ids[1]).delivery,'queued');
  assert.deepEqual(inbox.batches(root).map(row=>row.delivery),['queued','saved']);
  assert.deepEqual(inbox.view(root).answered.map(row=>row.delivery).sort(),['admitted','discarded','queued','saved']);
  const patch=await readFile(join(work,patchName),'utf8');
  assert.ok(patch.includes('KEEP_TARGET_VALUE')&&!patch.includes('DO_NOT_COPY_SOURCE_VALUE'));
  assert.ok(patch.includes('# Preserve comment exactly · 中文注释\r\n'));
  assert.ok(patch.includes("expression: !!js '({ test: true })'\r\n    description: >\r\n      This folded block stays\r\n      byte-for-byte unchanged.\r\n"));
  assert.ok(patch.includes('# Keep trailing comment here\r\n'));
  assert.deepEqual(JSON.parse(await readFile(join(web,'package.json'),'utf8')).dsh.profile.bundles,stock);
  const entry=await entryPath(config.entry);
  const env={DSH_HOME:home,TEMP:home,TMP:home,TMPDIR:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
    ...(process.platform==='win32'&&process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})};
  const dump=execFileSync(process.execPath,[entry,'--profile','web','--dump-config'],{cwd:home,env,windowsHide:true,encoding:'utf8',timeout:30000});
  assert.match(dump,/^- id: webserver$/m);
  assert.match(dump,/^- id: web-runtime$/m);
  assert.doesNotMatch(dump,/DO_NOT_COPY|KEEP_TARGET|example-package|provider-private/);
  await assert.rejects(readFile(join(work,'oh-my-bbff-memory','session-read-models','rebuildable.json')),{code:'ENOENT'});
  assert.equal(await readFile(join(applied.backup,patchName),'utf8'),sourcePatch);
  assert.ok((await lstat(join(applied.backup,'vendor-packages'))).isSymbolicLink());
  assert.equal(await readFile(join(external,'keep.txt'),'utf8'),'do not change junction target');
  const journal=JSON.parse(await readFile(join(home,'hub','partition','profile-state.json'),'utf8'));
  assert.equal(journal.approval.id,plan.id);
  assert.ok(!JSON.stringify(journal).includes('DO_NOT_COPY_SOURCE_VALUE')&&!JSON.stringify(journal).includes('KEEP_TARGET_VALUE'));
  const rolled=await rollbackProfileState(config,plan.id);
  assert.equal(rolled.phase,'rolled-back');
  assert.deepEqual(await readFile(join(decisionDir(web),name)),bytes);
  await assert.rejects(readFile(join(decisionDir(work),name)),{code:'ENOENT'});
  assert.equal(await readFile(join(work,patchName),'utf8'),targetPatch);
  assert.equal(await readFile(join(web,patchName),'utf8'),sourcePatch);
  assert.ok((await lstat(join(web,'vendor-packages'))).isSymbolicLink());
  assert.equal(await readlink(join(web,'vendor-packages')),external);
  assert.equal(await readFile(join(external,'keep.txt'),'utf8'),'do not change junction target');
});

test('inline Undo tolerates thousands of exact runtime projections but seals unknown and legacy user data',async t=>{
  const {planProfileState,applyProfileState,sealInlineProfileState,verifyInlineProfileState}=await methods();
  const {config,home,web,work}=await fixture(t);
  const plan=await planProfileState(config);await applyProfileState(config,plan.id);
  const widgets=join(work,'oh-my-bbff-widgets'), views=join(widgets,'session-views');
  const memory=join(work,'oh-my-bbff-memory','session-read-models');
  const legacy=join(widgets,'catalog.json');await mkdir(widgets);
  // Old Widgets catalog had explicit forget tombstones. Even though its
  // latest runtime no longer writes it, it isn't a universal cache.
  await writeFile(legacy,'{"tombstones":["do not recreate"]}');
  await sealInlineProfileState(config,plan.id,[]);
  await mkdir(views);await mkdir(memory,{recursive:true});
  for(let page=0;page<4200;page+=100)await Promise.all(Array.from({length:100},(_,i)=>writeFile(join(views,digest(String(page+i))+'.json'),'{}')));
  const session=digest('safe-shard'), nonce='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await writeFile(join(views,`${session}.json.${nonce}.tmp`),'{}');
  await writeFile(join(memory,session+'.json'),'{}');
  await writeFile(join(memory,`${session}.json.${nonce}.tmp`),'{}');
  await writeFile(join(widgets,'exposure-snapshots.json'),'{}');
  await writeFile(join(widgets,`exposure-snapshots.json.${nonce}.tmp`),'{}');
  await writeFile(join(widgets,'foreign-session-policy.json'),'{}');
  await writeFile(join(widgets,`foreign-session-policy.json.${'b'.repeat(24)}.tmp`),'{}');
  // Plugin scaffold directories may arise without any user file.
  await mkdir(join(web,'oh-my-bbff-team','decision-inbox'),{recursive:true});
  const receipt=join(home,'hub','partition','profile-state.json'), before=await readFile(receipt);
  await verifyInlineProfileState(config,plan.id,[]);
  for(const [name,file] of [['widgets preference',join(widgets,'settings.json')],['unknown projection sibling',join(views,'custom.json')],['obsolete alias',join(widgets,'catalog')],['operator-edited Cordis root',join(web,'cordis.yml')]]){
    await writeFile(file,name);
    await assert.rejects(verifyInlineProfileState(config,plan.id,[]),e=>e.code==='UNDO_PROFILE_CHANGED'&&e.message.includes(basename(file)));
    await unlink(file);
  }
  assert.deepEqual(await readFile(receipt),before);
  // Reproduce the original seal format: 0.8.6 recorded projection bytes
  // and the directory markers. A valid old receipt must not be rewritten.
  const old=JSON.parse(before), {id:previous,...facts}=old.inlineSeal;
  facts.template['oh-my-bbff-widgets']='directory';
  facts.template['oh-my-bbff-widgets/session-views']='directory';
  facts.template['oh-my-bbff-widgets/exposure-snapshots.json']=digest('old snapshot');
  old.inlineSeal={...facts,id:fingerprint(facts)};assert.notEqual(old.inlineSeal.id,previous);
  const oldBytes=JSON.stringify(old);await writeFile(receipt,oldBytes);
  await verifyInlineProfileState(config,plan.id,[]);
  await sealInlineProfileState(config,plan.id,[]);
  await writeFile(legacy,'{"tombstones":[]}');
  await assert.rejects(verifyInlineProfileState(config,plan.id,[]),/template\/oh-my-bbff-widgets\/catalog\.json/);
  assert.equal(await readFile(receipt,'utf8'),oldBytes);
});

test('duplicate inbox or conflicting/malicious UI row refuses without modifying either profile', async t=>{
  const {planProfileState,applyProfileState}=await methods();
  const {config,web,work,name,bytes}=await fixture(t);
  const original=await planProfileState(config);
  await mkdir(decisionDir(work),{recursive:true});
  await writeFile(join(decisionDir(work),name),bytes);
  await assert.rejects(planProfileState(config),/collision/i);
  await assert.rejects(applyProfileState(config,original.id),/collision/i);
  assert.deepEqual(await readFile(join(decisionDir(web),name)),bytes);
  await unlink(join(decisionDir(work),name));
  await writeFile(join(work,patchName),targetPatch.replace('preference: dark','preference: light'));
  await assert.rejects(planProfileState(config),/collision/i);
  await writeFile(join(work,patchName),targetPatch);
  await writeFile(join(web,patchName),sourcePatch.replace('preference: dark','preference: dark, apiKey: never'));
  await assert.rejects(planProfileState(config),/schema/i);
});

test('refuses live owners and linked inbox paths, then carries answered and new inboxes through rollback', async t=>{
  const {planProfileState,applyProfileState,rollbackProfileState}=await methods();
  const {config,base,web,work,name,root,ids,setBusy}=await fixture(t);
  const plan=await planProfileState(config);
  setBusy(true);
  await assert.rejects(applyProfileState(config,plan.id),/offline proof/i);
  setBusy(false);
  const away=join(base,'away');await mkdir(away);
  const link=join(work,'oh-my-bbff-team');await symlink(away,link,process.platform==='win32'?'junction':'dir');
  try{await assert.rejects(applyProfileState(config,plan.id),/unsafe|alias|link/i);assert.deepEqual(await readdir(away),[]);}
  finally{await unlink(link);}
  await applyProfileState(config,plan.id);
  const fresh=createDecisionStore(decisionDir(work));
  fresh.submit(root,{batchId:'answer-after-cutover',answers:[{id:ids[0],optionIds:['one']}]},10);
  fresh.mark(root,'answer-after-cutover','admitted');
  fresh.post('new-root',{title:'New work',referenceMarkdown:'Details',kind:'single',allowCustom:true,options:[]});
  const escapeStore=createDecisionStore(decisionDir(web));
  escapeStore.post('escape-only',{title:'Escape work',referenceMarkdown:'Details',kind:'single',allowCustom:true,options:[]});
  const escapeName=digest('escape-only')+'.json', escapeBytes=await readFile(join(decisionDir(web),escapeName));
  const files=[name,digest('new-root')+'.json'];
  const expected=await Promise.all(files.map(file=>readFile(join(decisionDir(work),file))));
  await rollbackProfileState(config,plan.id);
  for(const [i,file] of files.entries()){
    assert.deepEqual(await readFile(join(decisionDir(web),file)),expected[i]);
    await assert.rejects(readFile(join(decisionDir(work),file)),{code:'ENOENT'});
  }
  assert.deepEqual(await readFile(join(decisionDir(web),escapeName)),escapeBytes);
  assert.equal(createDecisionStore(decisionDir(web)).view(root).answered.find(row=>row.id===ids[0]).delivery,'admitted');
});

test('prepared journal resumes after the original profile was renamed, with native flow patch and replay-safe rollback', async t=>{
  const {planProfileState,applyProfileState,rollbackProfileState}=await methods();
  const {config,home,work,web,bytes,name}=await fixture(t);
  const flow='# native initialized patch\r\n[] # retained inline\r\n';
  await writeFile(join(work,patchName),flow);
  const plan=await planProfileState(config);
  const stopped=config.inspectOffline;
  config.inspectOffline=async()=>{try{await lstat(web);return [];}catch(e){if(e.code!=='ENOENT')throw e;return [{pid:1}];}};
  await assert.rejects(applyProfileState(config,plan.id),/offline proof/i);
  const journal=JSON.parse(await readFile(join(home,'hub','partition','profile-state.json'),'utf8'));
  assert.equal(journal.phase,'prepared');
  assert.deepEqual(await readFile(join(decisionDir(work),name)),bytes);
  await assert.rejects(lstat(web),{code:'ENOENT'});
  config.inspectOffline=stopped;
  const applied=await applyProfileState(config,plan.id);
  assert.equal(applied.phase,'activated');
  assert.match(await readFile(join(work,patchName),'utf8'),/retained inline/);
  const custom='- id: ui-layout\n  config: {}\n';
  await writeFile(join(web,patchName),custom);
  assert.equal((await applyProfileState(config,plan.id)).alreadyApplied,true);
  assert.equal(await readFile(join(web,patchName),'utf8'),custom);
  const rolled=await rollbackProfileState(config,plan.id);
  assert.equal(await readFile(join(rolled.stockStash,patchName),'utf8'),custom);
  assert.equal((await rollbackProfileState(config,plan.id)).alreadyApplied,true);
  assert.equal(await readFile(join(work,patchName),'utf8'),flow);
  assert.deepEqual(await readFile(join(decisionDir(web),name)),bytes);
});

test('rollback removes only unchanged imported UI rows and preserves other patch bytes', async t=>{
  const {planProfileState,applyProfileState,rollbackProfileState}=await methods();
  const {config,work}=await fixture(t);
  const plan=await planProfileState(config);
  await applyProfileState(config,plan.id);
  const target=join(work,patchName), installed=await readFile(target,'utf8');
  const unrelated='\r\n# Added after cutover · 不变\r\n- id: another-row\r\n  config: {keep: true}\r\n';
  await writeFile(target,installed.replace('KEEP_TARGET_VALUE','NEW_TARGET_VALUE').replace('- {"id":"locale","config":{"preference":"zh"}}','- id: locale\r\n  config:\r\n    preference: zh')+unrelated);
  const offline=config.inspectOffline;
  config.inspectOffline=async()=>((await readFile(target,'utf8')).includes('id: locale')?[]:[{pid:1}]);
  await assert.rejects(rollbackProfileState(config,plan.id),/offline proof/i);
  const expected=targetPatch.replace('KEEP_TARGET_VALUE','NEW_TARGET_VALUE')+unrelated;
  assert.equal(await readFile(target,'utf8'),expected);
  config.inspectOffline=offline;
  assert.equal((await rollbackProfileState(config,plan.id)).phase,'rolled-back');
  assert.equal(await readFile(target,'utf8'),expected);
});

test('rollback carries current theme and locale, binds the dry run and refuses stale approval', async t=>{
  const {planProfileState,applyProfileState,planProfileStateRollback,rollbackProfileState}=await methods();
  const {config,home,work,web}=await fixture(t);
  const activated=await planProfileState(config);
  const applied=await applyProfileState(config,activated.id);
  const journal=join(home,'hub','partition','profile-state.json'), originalJournal=await readFile(journal);
  const target=join(work,patchName), installed=await readFile(target,'utf8');
  const earlier=await planProfileStateRollback(config,activated.id);
  await writeFile(target,installed.replace('preference: dark','preference: light').replace('"preference":"zh"','"preference":"en"'));
  let mutationCalls=0;
  config.beforeMutation=async()=>{mutationCalls++;};
  const plan=await planProfileStateRollback(config,activated.id);
  assert.equal(mutationCalls,0);
  assert.notEqual(plan.id,earlier.id);
  assert.deepEqual(await readFile(journal),originalJournal);
  assert.equal(await readFile(join(applied.backup,patchName),'utf8'),sourcePatch);
  await assert.rejects(rollbackProfileState(config,activated.id,earlier.id),/approval fingerprint changed/i);
  assert.equal(mutationCalls,0);
  await rollbackProfileState(config,activated.id,plan.id);
  assert.equal(mutationCalls,1);
  const restored=await readFile(join(web,patchName),'utf8');
  assert.match(restored,/"preference":"light"/);
  assert.match(restored,/"preference":"en"/);
  assert.match(restored,/apiKey: DO_NOT_COPY_SOURCE_VALUE/);
  assert.doesNotMatch(restored,/KEEP_TARGET_VALUE/);
});

test('independent escape edits collide in read-only rollback prepare', async t=>{
  const {planProfileState,applyProfileState,planProfileStateRollback}=await methods();
  const {config,home,web,work,root,name}=await fixture(t);
  const plan=await planProfileState(config);
  const applied=await applyProfileState(config,plan.id);
  const journal=join(home,'hub','partition','profile-state.json');
  const before=await readFile(journal);
  await writeFile(join(web,patchName),'- id: locale\n  config: {preference: en}\n');
  await assert.rejects(planProfileStateRollback(config,plan.id),/escape UI row collision: locale/i);
  await writeFile(join(web,patchName),'[]\n');
  const escape=createDecisionStore(decisionDir(web));
  escape.post(root,{title:'Independent change',referenceMarkdown:'Details',kind:'single',allowCustom:true,options:[]});
  const baseBytes=await readFile(join(decisionDir(work),name)), escapeBytes=await readFile(join(decisionDir(web),name));
  await assert.rejects(planProfileStateRollback(config,plan.id),/Decision inbox collision/i);
  assert.deepEqual(await readFile(journal),before);
  assert.deepEqual(await readFile(join(decisionDir(work),name)),baseBytes);
  assert.deepEqual(await readFile(join(decisionDir(web),name)),escapeBytes);
  assert.equal(await readFile(join(applied.backup,patchName),'utf8'),sourcePatch);
});

test('stock stash collision refuses before moving any state', async t=>{
  const {planProfileState,applyProfileState,rollbackProfileState}=await methods();
  const {config,home,web,work,bytes,name}=await fixture(t);
  const plan=await planProfileState(config), applied=await applyProfileState(config,plan.id);
  await mkdir(applied.stockStash);await writeFile(join(applied.stockStash,'keep'),'original collision');
  await assert.rejects(rollbackProfileState(config,plan.id),/Stock profile archive collision/);
  assert.deepEqual(await readFile(join(decisionDir(work),name)),bytes);
  assert.deepEqual(JSON.parse(await readFile(join(web,'package.json'),'utf8')).dsh.profile.bundles,stock);
  assert.equal(JSON.parse(await readFile(join(home,'hub','partition','profile-state.json'),'utf8')).phase,'activated');
  assert.equal(await readFile(join(applied.stockStash,'keep'),'utf8'),'original collision');
});

test('rollback from prepared restores the source directly, before any stock profile was created', async t=>{
  const {planProfileState,applyProfileState,rollbackProfileState}=await methods();
  const {config,home,web,work,bytes,name}=await fixture(t);
  const plan=await planProfileState(config), stopped=config.inspectOffline;
  config.inspectOffline=async()=>{try{await lstat(web);return [];}catch(e){if(e.code!=='ENOENT')throw e;return [{pid:1}];}};
  await assert.rejects(applyProfileState(config,plan.id),/offline proof/i);
  assert.equal(JSON.parse(await readFile(join(home,'hub','partition','profile-state.json'),'utf8')).phase,'prepared');
  config.inspectOffline=stopped;
  const rolled=await rollbackProfileState(config,plan.id);
  assert.equal(rolled.phase,'rolled-back');
  await assert.rejects(lstat(rolled.stockStash),{code:'ENOENT'});
  assert.deepEqual(await readFile(join(decisionDir(web),name)),bytes);
  assert.equal(await readFile(join(work,patchName),'utf8'),targetPatch);
});

test('an inbox rename destination appearing after prepare is never overwritten', async t=>{
  const {planProfileState,applyProfileState}=await methods();
  const {config,home,web,work,bytes,name}=await fixture(t);
  const journal=join(home,'hub','partition','profile-state.json');
  const plan=await planProfileState(config), stopped=config.inspectOffline;
  config.inspectOffline=async()=>{try{await lstat(journal);return [{pid:1}];}catch(e){if(e.code!=='ENOENT')throw e;return [];}};
  await assert.rejects(applyProfileState(config,plan.id),/offline proof/i);
  config.inspectOffline=stopped;
  await mkdir(decisionDir(work),{recursive:true});
  const dest=join(decisionDir(work),name), collision=Buffer.concat([bytes,Buffer.from('\n')]);
  await writeFile(dest,collision);
  await assert.rejects(applyProfileState(config,plan.id),/rename collision|inbox collision/i);
  assert.deepEqual(await readFile(dest),collision);
  assert.deepEqual(await readFile(join(decisionDir(web),name)),bytes);
  assert.equal(await readFile(join(work,patchName),'utf8'),targetPatch);
});
