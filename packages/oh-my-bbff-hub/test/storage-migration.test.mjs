import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,writeFile,rename,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const artifact=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p3-e2e/',import.meta.url));
const load=async name=>import(name).catch(e=>{if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL(name,import.meta.url).href)return {};throw e;});
const svc=await load('../lib/migrate-storages.mjs');
const ownership=await load('../../oh-my-bbff-sdk/storage-ownership.js');
const codec=o=>Buffer.from(JSON.stringify(o,null,2)+'\n');
const decode=b=>JSON.parse(b.toString());
const hash=b=>createHash('sha256').update(b).digest('hex');
async function fixture(){await mkdir(artifact,{recursive:true});const home=await mkdtemp(join(artifact,'fixture-'));return {home,web:join(home,'profiles','web','storages'),dreaming:join(home,'profiles','bbff-dreaming','storages'),legacy:join(home,'storages'),out:join(home,'rollback'),manifest:join(home,'journal.json')};}
const word=(entries,order,extra={})=>codec({unit:{name:'workspace',version:2},global:{initialized:true,workspaceIds:order,pinnedSessionIds:[],archivedSessionIds:[],...extra},tables:{workspaces:entries}});
const sched=(tasks,version=2)=>codec({unit:{name:'schedule',version},global:null,tables:{tasks}});
const target=(id,sid)=>({record:{id,kind:'rrule',scheduledAt:'2026-12-01T12:30:00.000Z'},status:'active',target:{kind:'session',sessionId:sid},pendingDelivery:{targetSessionId:sid},lastDelivery:{scheduledAt:'2026-11-28T12:30:00.000Z',messageId:`msg-${id}`,targetSessionId:sid},deliveryHistory:{records:[{messageId:`msg-${id}`}],earlierRecordsUnavailable:false}});
function source(f){const resident=target('resident-task','session-resident'), ordinary=target('web-task','session-web');const d=join(f.home,'dreaming'), w=join(f.home,'ordinary');
  return {resident,ordinary,owners:{dreamingCwd:d,residentSessionId:'session-resident',residentTaskId:'resident-task',sessionCwds:{'session-web':w,'session-resident':d}}, files:{
    'workspace.json':word({dream:{path:d,sessionIds:['session-resident']},web:{path:w,sessionIds:['session-web']}},['dream','web'],{defaultWorkspaceId:'web',pinnedSessionIds:['session-web','session-resident']}),
    'schedule.json':sched({'resident-task':resident,'web-task':ordinary}),
    'session_projcache/sessions/session-web.json':Buffer.from('{"opaque":"web-cache"}\n'),
    'session_projcache/sessions/session-resident.json':Buffer.from('{"opaque":"worker-cache"}\n')
  }};
}
const fspec=async(root, files)=>{for(const [p,b] of Object.entries(files)){const whole=join(root,...p.split('/'));await mkdir(join(whole,'..'),{recursive:true});await writeFile(whole,b);}};

test('rollback merge preserves latest per-owner schedule receipts and cache bytes, not stale snapshot rows',async()=>{
  const f=await fixture(),s=source(f), newer={...s.resident,record:{...s.resident.record,scheduledAt:'2026-12-02T12:30:00.000Z'},lastDelivery:{messageId:'latest-resident-receipt'}};
  const web={'workspace.json':word({web:{path:s.owners.sessionCwds['session-web'],sessionIds:['session-web']}},['web'],{defaultWorkspaceId:'web',pinnedSessionIds:['session-web']}),'schedule.json':sched({'web-task':s.ordinary}),'session_projcache/sessions/session-web.json':s.files['session_projcache/sessions/session-web.json']};
  const dreaming={'workspace.json':word({dream:{path:s.owners.dreamingCwd,sessionIds:['session-resident']}},['dream']),'schedule.json':sched({'resident-task':newer}),'session_projcache/sessions/session-resident.json':s.files['session_projcache/sessions/session-resident.json']};
  const result=svc.mergeStorages({web,dreaming},s.owners);
  assert.deepEqual(decode(result['schedule.json']).tables.tasks,{'resident-task':newer,'web-task':s.ordinary});
  assert.deepEqual(decode(result['workspace.json']).global.workspaceIds,['web','dream']);
  assert.deepEqual(result['session_projcache/sessions/session-resident.json'],dreaming['session_projcache/sessions/session-resident.json']);
  const dup={...web,'schedule.json':sched({'web-task':s.ordinary,'resident-task':newer})};assert.throws(()=>svc.mergeStorages({web:dup,dreaming},s.owners),/duplicate|wrong partition/i);
});
test('offline plan splits exact sequences and pauses only the existing Resident; rollback retains changed receipts',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={...f,ownership:s.owners,inspectOffline:()=>[]};const plan=await svc.planMigration(cfg);
  const receipt=await svc.applyMigration(cfg,plan.id);assert.equal(receipt.phase,'activated');
  assert.deepEqual(decode(await readFile(join(f.web,'workspace.json'))).global.workspaceIds,['web']);
  const moved=decode(await readFile(join(f.dreaming,'schedule.json'))).tables.tasks;
  assert.deepEqual(moved,{'resident-task':{...s.resident,status:'paused'}});assert.equal(receipt.residentPreviousStatus,'active');
  assert.deepEqual(await readFile(join(f.web,'session_projcache','sessions','session-web.json')),s.files['session_projcache/sessions/session-web.json']);
  assert.equal(receipt.outputs.web['schedule.json'],hash(await readFile(join(f.web,'schedule.json'))));
  assert.equal((await svc.applyMigration(cfg,plan.id)).alreadyApplied,true);
  await writeFile(join(f.dreaming,'schedule.json'),sched({'resident-task':{...moved['resident-task'],lastDelivery:{messageId:'latest'}}}));
  const restore=await svc.planMigration({...cfg,direction:'merge'});await svc.applyMigration({...cfg,direction:'merge'},restore.id);
  assert.equal(decode(await readFile(join(f.out,'schedule.json'))).tables.tasks['resident-task'].lastDelivery.messageId,'latest');
  assert.deepEqual(await readFile(join(f.legacy,'schedule.json')),s.files['schedule.json']);
});
test('refuses alias, an active process, pre-existing target, unknown domain and mutated approval',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={...f,ownership:s.owners,inspectOffline:()=>[]};
  await assert.rejects(svc.planMigration({...cfg,inspectOffline:()=>[{pid:42}]}),/offline|writer/i);
  const plan=await svc.planMigration(cfg);
  await mkdir(f.web,{recursive:true});await assert.rejects(svc.applyMigration(cfg,plan.id),/target.*exists/i);
  await rename(f.web,f.web+'.held');
  await writeFile(join(f.legacy,'schedule.json'),sched({'web-task':s.ordinary,'resident-task':{...s.resident,status:'paused'}}));
  await assert.rejects(svc.applyMigration(cfg,plan.id),/fingerprint|approval/i);
  await mkdir(join(f.dreaming,'..'),{recursive:true});await symlink(f.legacy,f.dreaming,process.platform==='win32'?'junction':'dir');
  await assert.rejects(svc.planMigration(cfg),/alias|link/i);
  for(const files of [{...s.files,'schedule.json':sched({},99)},{...s.files,'unknown.json':codec({})}])assert.throws(()=>svc.splitStorages(files,s.owners),/version|unknown/i);
});
test('refuses wrong Resident target, unknown schedule ownership and pending workspace mutation',async()=>{
  const f=await fixture(),s=source(f);
  for(const [tasks,error] of [[{'resident-task':target('resident-task','session-web')},/resident.*target/i],[{'resident-task':s.resident,'unknown-task':target('unknown-task','session-other')},/ownership/i]])assert.throws(()=>svc.splitStorages({...s.files,'schedule.json':sched(tasks)},s.owners),error);
  const w=decode(s.files['workspace.json']);w.global.pendingMutation={operation:'delete'};assert.throws(()=>svc.splitStorages({...s.files,'workspace.json':codec(w)},s.owners),/pending workspace/i);
});
test('failed second directory rename is journaled; exact retry finishes, tampered stage refuses',async()=>{
  const f=await fixture(),s=source(f);await fspec(f.legacy,s.files);
  const cfg={...f,ownership:s.owners,inspectOffline:()=>[]};const plan=await svc.planMigration(cfg);
  await assert.rejects(svc.applyMigration({...cfg,renameDirectory:(a,b)=>b===f.dreaming?Promise.reject(Error('fault stage rename')):rename(a,b)},plan.id),/fault stage rename/);
  assert.equal(JSON.parse(await readFile(f.manifest,'utf8')).phase,'prepared');
  const stage=JSON.parse(await readFile(f.manifest,'utf8')).stages.dreaming;
  const path=join(stage,'schedule.json'), good=await readFile(path);await writeFile(path,'tompered');
  await assert.rejects(svc.applyMigration(cfg,plan.id),/hash|changed/i);await writeFile(path,good);
  assert.equal((await svc.applyMigration(cfg,plan.id)).phase,'activated');
  assert.equal((await svc.applyMigration(cfg,plan.id)).alreadyApplied,true);
});
test('SDK resolves declared physical paths, rejects unsafe scope and process roles',async()=>{
  const f=await fixture();const p={name:'web',dir:join(f.home,'profiles','web')};await mkdir(p.dir,{recursive:true});
  const cfg={home:f.home,profileContext:p,declarations:{settings:{kind:'shared-locked',scope:'global',segments:['bbff','settings.json']},cache:{kind:'per-profile',scope:'profile',segments:['bbff','cache.json']},resident:{kind:'exclusive',scope:'global',owner:'bbff-dreaming',segments:['memory','.dreaming','state.json']}}};
  assert.equal(ownership.resolveStorage({...cfg,scope:'profile',storeId:'cache'}).path,join(p.dir,'bbff','cache.json'));
  assert.equal(ownership.inventoryStorage(cfg).length,3);
  assert.throws(()=>ownership.resolveStorage({...cfg,scope:'global',storeId:'bad'}),/unknown/i);
  assert.throws(()=>ownership.resolveStorage({...cfg,scope:'global',storeId:'resident',write:true}),/owner/i);
  assert.throws(()=>ownership.resolveStorage({...cfg,profileContext:{name:'web',dir:f.home},scope:'profile',storeId:'cache'}),/profile/i);
});
test('legacy mixed lock fails closed; compatible sync and async locks serialize; dead holder takeover works',async()=>{
  const f=await fixture(),p=join(f.home,'mutation'),lock=p+'.lock';
  await writeFile(lock,'{"pid":321,"token":"legacy"}\n');const dead=()=>{throw Object.assign(Error('dead'),{code:'ESRCH'});};
  await assert.rejects(ownership.withFileLock(p,()=>{}, {kill:dead,waitMs:25}),/lock/i);
  assert.match(await readFile(lock,'utf8'),/legacy/);
  await writeFile(lock,'321\n');
  assert.equal(ownership.withFileLockSync(p,()=>{assert.throws(()=>ownership.withFileLockSync(p,()=>{}),/lock/i);return 12;},{kill:dead}),12);
  await ownership.withFileLock(p,()=>assert.throws(()=>ownership.withFileLockSync(p,()=>{}),/lock/i));
});
test('two Node processes transact distinct shared fields without dropping either edit',async()=>{
  const f=await fixture(), cmd=promisify(execFile), url=new URL('../../oh-my-bbff-sdk/storage-ownership.js',import.meta.url).href;
  const src=`import {resolveStorage,transactShared} from ${JSON.stringify(url)};
    const handle=resolveStorage({home:process.argv[1],scope:'global',storeId:'settings',declarations:{settings:{kind:'shared-locked',scope:'global',segments:['data','store.json']}}});
    await transactShared(handle,async tx=>{const raw=await tx.read();const state=raw?JSON.parse(raw):{};await new Promise(r=>setTimeout(r,120));state[process.argv[2]]=true;await tx.write(JSON.stringify(state));});`;
  await Promise.all(['first','second'].map(key=>cmd(process.execPath,['--input-type=module','--eval',src,f.home,key],{cwd:f.home,windowsHide:true,timeout:6000,env:{...process.env,TEMP:f.home,TMP:f.home,npm_config_store_dir:join(f.home,'store')}})));
  assert.deepEqual(decode(await readFile(join(f.home,'data','store.json'))),{first:true,second:true});
});
