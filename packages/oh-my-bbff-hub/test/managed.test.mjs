import test from 'node:test';
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {mkdir,mkdtemp,realpath,readFile,rm,writeFile} from 'node:fs/promises';
import {platformAdapter} from '../lib/platform.mjs';
import {linuxServiceRefusalMessage} from '../lib/linux-service-exit.mjs';
import {runLinuxDoor} from '../lib/linux-door-control.mjs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {managedCommand,managementPath,validateHubConfig,refuseForeignDsh,attestUpgradeEndpoint,setupProofBudget} from '../lib/managed.mjs';
import {buildArgv} from '../lib/launch.mjs';
import manifest from '../package.json' with {type:'json'};
import {hubPaths} from '../lib/hub-paths.js';
import {openState,newInstance} from '../lib/state.mjs';
import {openAuth} from '../lib/auth.mjs';
import {adminGrantPath,ensureAdminGrant} from '../lib/admin-provision.mjs';

test('setup uses a Web profile by default and layers user overlays in order',()=>{
 const home=resolve('.'), defaults=validateHubConfig({},home);
 assert.equal(defaults.profile,'web');assert.equal(defaults.hubPort,3079);assert.equal(defaults.gatePort,3080);assert.equal(defaults.heapMiB,undefined);
 assert.equal(validateHubConfig({gatePort:'auto'},home).gatePort,'auto');
 assert.throws(()=>validateHubConfig({legacyPort:3080},home),/unknown field/i);
 const c=validateHubConfig({profile:'work',hubPort:42979,gatePort:3081,heapMiB:4096,overlayFiles:['a.yml','b.yml']},home,'alternate');
 const a=buildArgv({shim:'shim',entry:'entry',overlay:'generation.yml',overlayFiles:c.overlayFiles,heapMiB:c.heapMiB,profile:c.profile,port:48100});
 assert.deepEqual(a.slice(a.indexOf('--profile'),a.indexOf('--host')),['--profile','alternate','--patch','generation.yml','--patch',resolve(home,'a.yml'),'--patch',resolve(home,'b.yml')]);
 for(const p of ['..','desktop','bbff-hub','a/b','__proto__','constructor'])assert.throws(()=>validateHubConfig({profile:p},home),/profile/i);
 assert.throws(()=>validateHubConfig({hubPort:3080},home),/port/i);
 assert.throws(()=>validateHubConfig({allowPid:123},home),/unknown field/i);
});
test('upgrade preflight retries transient proof only, rechecking exact identity before and after each attempt',async()=>{
  const calls=[], states=[{state:'retry',reason:'timeout'},{state:'verified'}];
  await attestUpgradeEndpoint('base',{check:async()=>calls.push('birth+stamp'),probe:async()=>{calls.push('endpoint');return states.shift();},pause:async()=>calls.push('pause')});
  assert.deepEqual(calls,['birth+stamp','endpoint','birth+stamp','pause','birth+stamp','endpoint','birth+stamp']);
});
test('upgrade stops on contradiction or changed generation, and reports a bounded safe reason',async()=>{
  let attempts=0;
  const check=async()=>{};
  await assert.rejects(attestUpgradeEndpoint('base',{check,probe:async()=>{attempts++;return {state:'contradiction',reason:'untrusted SECRET'};},pause:async()=>assert.fail('contradiction retried')}),e=>e.code==='DSH_ENDPOINT_CONTRADICTION'&&/base.*contradiction.*1 attempt.*\d+ ms/i.test(e.message)&&!e.message.includes('SECRET'));
  assert.equal(attempts,1);attempts=0;
  await assert.rejects(attestUpgradeEndpoint('base',{check,probe:async()=>{attempts++;return {state:'retry',reason:'timeout'};},pause:async()=>{}}),e=>e.code==='DSH_ENDPOINT_RETRY_EXHAUSTED'&&/timeout.*3 attempts.*\d+ ms/i.test(e.message));
  assert.equal(attempts,3);attempts=0;let checks=0;
  await assert.rejects(attestUpgradeEndpoint('base',{check:async()=>{if(++checks===2)throw Error('changed generation');},probe:async()=>{attempts++;return {state:'retry',reason:'timeout'};},pause:async()=>assert.fail('changed generation retried')}),/changed generation/);
  assert.equal(attempts,1);
});

test('upgrade retries report the profile and cap each request at its shared deadline',async()=>{
  let time=0;const calls=[], marks=[];
  await assert.rejects(attestUpgradeEndpoint('work',{check:async()=>{},now:()=>time,deadline:17_000,progress:v=>marks.push(v),
    probe:async({timeoutMs})=>{calls.push(timeoutMs);time+=timeoutMs;return {state:'retry',reason:'timeout'};},pause:async ms=>{time+=ms;}}),
  e=>e.code==='DSH_ENDPOINT_RETRY_EXHAUSTED'&&/2 attempts/.test(e.message));
  assert.equal(calls[0],15_000);assert.ok(calls[1]>0&&calls[1]<2_000);assert.equal(time,17_000);
  assert.deepEqual(marks.map(({profile,attempt,attempts})=>[profile,attempt,attempts]),[['work',1,3],['work',2,3]]);
});

test('the three proof rounds reserve time after drain and after adoption',async()=>{
  for(const [seconds,expected] of [[90,[36000,12000,12000]],[5,[3000,1000,1000]]]){
    let time=0;const spend=setupProofBudget(seconds,()=>time), shares=[];
    for(let n=0;n<3;n++){
      await spend(async deadline=>{shares.push(deadline-time);time=deadline;});
      time+=7_000; // Scheduler and adoption time do not consume endpoint shares.
    }
    assert.deepEqual(shares,expected);
  }
});

test('setup independently refuses any competing process but never echoes its command line',async()=>{
 const carrier={pid:1,creationKey:'1',commandLine:'node -secret unexpected',executable:'node.exe',ownerId:'A',sessionId:1};
 await refuseForeignDsh({inventory:async()=>({ownerId:'A',processes:[carrier]})},[carrier]);
 for(const x of [{...carrier,creationKey:'2'},{pid:40}]){
   await assert.rejects(refuseForeignDsh({inventory:async()=>({ownerId:'A',processes:[carrier,x]})},[carrier]),e=>e.code==='DSH_ALREADY_RUNNING'&&e.message.includes('Stop DSH first')&&!e.message.includes('secret'));
 }
});


test('Linux Door rejects a wrong service ID with the deterministic startup refusal',async()=>{
  await assert.rejects(runLinuxDoor({paths:{home:'test-home'},serviceId:'wrong'}),{code:'LINUX_MANAGED_INSTANCE_UNVERIFIED'});
});

test('Linux CLI status reports a Door refusal without misreporting the Hub',async()=>{
  const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/hub-cross-platform/',import.meta.url));
  await mkdir(scratch,{recursive:true});
  const home=await realpath(await mkdtemp(join(scratch,'door-status-')));
  try{
    const exe=join(home,'node.exe'), entry=join(home,'bin.js'), path=managementPath(home);
    await mkdir(join(home,'profiles','bbff-hub'),{recursive:true});
    await writeFile(path,JSON.stringify({home,exe,entry,taskName:platformAdapter().hubTaskName(home),config:{hubPort:42979},carrier:{pid:1,creationKey:'1',executable:exe,commandLine:`"${exe}" "${entry}" bbff-hub setup`}}));
    for(const [MainPID,ExecMainCode,ExecMainStatus,refused] of [['0','1','77',true],['0','1','1',false],['27','1','77',false],['0','2','77',false]]){
      const calls=[];
      const result=await managedCommand('status',{}, {
        home,adapter:{supported:true,platform:'linux',manager:{async info(unit,keys){
          const suffix=createHash('sha256').update(home).digest('hex').slice(0,16);
          assert.equal(unit,`bbff-door-${suffix}.service`);
          assert.deepEqual(keys,['MainPID','ExecMainCode','ExecMainStatus']);
          calls.push('door');return {MainPID,ExecMainCode,ExecMainStatus};
        }}},
        service:()=>async action=>{calls.push(action);return {installed:true,runtime:{running:false,lastStartupError:'Independent Hub error'}};},
      });
      assert.deepEqual(calls.sort(),['door','status']);
      assert.equal(result.lastStartupError,'Independent Hub error');
      assert.deepEqual(result.door,refused?{running:false,lastStartupError:linuxServiceRefusalMessage}:undefined);
    }
  }finally{await rm(home,{recursive:true});}
});

test('setup makes a verified admin installation a read-only no-op even when another DSH is running',async()=>{
  const scratch=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p4-phase1/admin/',import.meta.url));
  for(const healthy of [true,false]){
    await mkdir(scratch,{recursive:true});const home=await realpath(await mkdtemp(join(scratch,'idempotent-'))), paths=hubPaths(home), exe=resolve(home,'node.exe'), entry=resolve(home,'bin.js');
    const config=validateHubConfig({hubPort:42979},home), taskName='Oh-My-BBFF-Hub-'+createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,16);
    const carrier={pid:1,creationKey:'1',executable:exe,commandLine:`"${exe}" "${entry}" bbff-hub setup`};
    await mkdir(join(home,'profiles','bbff-hub'),{recursive:true});await writeFile(managementPath(home),JSON.stringify({home,exe,entry,taskName,config,carrier}));
    const state=await openState(paths,config.hubPort,{factoryFresh:true});await state.mutate(s=>{s.instances.web=newInstance({publicPort:3080});});
    await openAuth(paths,`127.0.0.1:${config.hubPort}`);
    let token=null, writes=0, scans=0, reads=0;
    const credentials={async resolve(){return token?{value:token}:null;},async set(_,v){token=v;writes++;}};
    await ensureAdminGrant(paths,credentials);const original=await readFile(adminGrantPath(paths));
    if(!healthy)token=null; // exact bundle alone is not enough; repair needs the guard
    const result=await managedCommand('setup',{}, {
      home,adminCredentials:credentials,adapter:{supported:true,handles:{},inspect:async()=>carrier,async inventory(){scans++;return {ownerId:'local',processes:[{pid:82,ownerId:'local'}]};}},
      service:()=>async action=>{assert.equal(action,'status');return {runtime:{running:true}};},
      request:async url=>{assert.match(url,/\/api\/v1\/instances$/);return Response.json({version:manifest.version,instances:[{profile:'web'}]});},
      profileRunner:async argv=>{reads++;assert.deepEqual(argv,['profiles','stock','web']);return JSON.stringify({adminInstalled:true});},
    });
    assert.equal(result.alreadyInstalled,true);assert.equal(reads,1);assert.equal(writes,1);assert.deepEqual(await readFile(adminGrantPath(paths)),original);
    if(healthy){assert.equal(result.warning,undefined);assert.equal(scans,0);}
    else{assert.match(result.warning,/DSH_ALREADY_RUNNING/);assert.equal(scans,1);}
  }
});
