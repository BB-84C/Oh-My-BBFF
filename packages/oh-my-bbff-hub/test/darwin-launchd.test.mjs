import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {darwinLabel,renderLaunchAgent,makeLaunchd,darwinLaunchctlSpawns} from '../lib/darwin-launchd.mjs';

const home='/Users/fixture/Isolated % $ 中文 & <';
const label=darwinLabel('dsh',home,'9b19d2b1-f8cb-4146-832d-5a58ab1d8bbb');
const target=`gui/502/${label}`;

test('LaunchAgents use literal XML tokens and non-restarting, one-shot generation labels',()=>{
  const args=['', 'one % $ 中文 & < > " \\', 'two'];
  const job={label,exe:'/usr/local/bin/node',args,cwd:home,home,log:`${home}/generation.log`,env:{PATH:'/usr/local/bin:/usr/bin',BBFF_HUB_GENERATION:'9b19d2b1-f8cb-4146-832d-5a58ab1d8bbb'},generation:true};
  const text=renderLaunchAgent(job);
  assert.match(text,/<string><\/string>\s*<string>one % \$ 中文 &amp; &lt; &gt; &quot; \\<\/string>/);
  assert.match(text,/<key>KeepAlive<\/key><false\/>/);
  assert.match(text,/<key>LaunchOnlyOnce<\/key><true\/>/);
  assert.match(text,/<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(text,/<key>Umask<\/key><integer>63<\/integer>/);
  assert.doesNotMatch(text,/Shell|EnableGlobbing/);
  assert.throws(()=>renderLaunchAgent({...job,args:['branch\nnew']}),/unsupported/i);
  assert.throws(()=>renderLaunchAgent({...job,env:{API_KEY:'never write this'}}),/non-secret/i);
  assert.notEqual(label,darwinLabel('dsh',home,'fe27809f-0524-447f-b65c-ad1dada1814b'));
  const service=renderLaunchAgent({...job,label:darwinLabel('hub',home),env:{PATH:job.env.PATH},generation:false});
  assert.match(service,/<key>SuccessfulExit<\/key><false\/>/);
  assert.match(service,/<key>ThrottleInterval<\/key><integer>30<\/integer>/);
  assert.doesNotMatch(service,/LaunchOnlyOnce/);
  const processType=text=>/<key>ProcessType<\/key><string>([^<]+)<\/string>/.exec(text)?.[1];
  assert.equal(processType(text),'Interactive','browser DSH');
  assert.equal(processType(service),'Interactive','Hub');
  assert.equal(processType(renderLaunchAgent({...job,label:darwinLabel('door',home),generation:false})),'Interactive','Door');
  assert.equal(processType(renderLaunchAgent({...job,background:true})),'Standard','Dreaming generation');
  assert.throws(()=>renderLaunchAgent({...job,label:darwinLabel('hub',home),generation:false,background:true}));
});

const fixture=name=>JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`,import.meta.url),'utf8'));
const capture=fixture('macos-launchctl-exit-status');
const old=fixture('macos-26.5.2-command-formats');
const scheduled=fixture('macos-26.5.2-retry-format');
const goneLabel='com.oh-my-bbff.hub.fedcba0987654321';
const opaque=code=>Object.defineProperties({code},{stdout:{get(){throw Error('stdout read');}},stderr:{get(){throw Error('stderr read');}}});
const result=x=>{if(x.code!==0)throw x;return x;};

test('real macOS 26.5.2 and macOS 15.8.2 bodies do not affect launchd registration',async()=>{
  const {macos26,macos15}=capture;
  for(const suite of [
    {domain:old.aqua.domain,jobs:[old.aqua.job,...macos26.jobs,scheduled.ssh.jobExited],absent:old.aqua.missingJob},
    {domain:macos15.printGui,jobs:[macos15.printRunningJob,macos15.printExitedJob],absent:macos15.printAbsentJob},
  ]){
    for(const job of suite.jobs){
      for(const transform of [x=>x,x=>opaque(x.code),...Array.from({length:16},(_,i)=>x=>({code:x.code,stdout:String.fromCodePoint(i,0xfffd,0x1f600).repeat(i+1),stderr:`Error ${i}: arbitrary`}))]){
        const calls=[], before=darwinLaunchctlSpawns();
        const mgr=makeLaunchd({uid:502,execute:async(file,args)=>{
          assert.equal(file,'/bin/launchctl');calls.push(args);const key=args.join(' ');
          return result(transform(key===`print ${target}`?job:key===`print gui/502/${goneLabel}`?suite.absent:key==='print gui/502'?suite.domain:assert.fail(key)));
        }});
        assert.equal(await mgr.exists(label),true);
        assert.equal(await mgr.exists(goneLabel),false);
        assert.deepEqual(calls,[['print',target],['print',`gui/502/${goneLabel}`],['print','gui/502']]);
        assert.equal(darwinLaunchctlSpawns()-before,3);
      }
    }
  }
});

test('launchd preserves typed absence, true control refusal, and environment checks',async()=>{
  let code=113, domain=0;const calls=[];
  const mgr=makeLaunchd({uid:502,execute:async(file,args)=>{
    calls.push([file,...args]);const [op,item]=args;
    if(op==='getenv')return item==='FIX_AVAILABLE'?{stdout:'fixture-only\n'}:result(opaque(1));
    if(op==='print')return result(opaque(item==='gui/502'?domain:code));
    return result(opaque(op==='bootout'||file==='/usr/bin/plutil'?0:5));
  }});
  assert.equal(await mgr.exists(label),false);domain=113;
  await assert.rejects(mgr.exists(label),{code:'LAUNCHD_GUI_REQUIRED'});
  code=5;await assert.rejects(mgr.exists(label),{code:'LAUNCHD_CONTROL_FAILED'});
  await mgr.lint('/fixture/job.plist');await mgr.bootout(label);
  for(const operation of [()=>mgr.bootstrap('/fixture/job.plist'),()=>mgr.kickstart(label)])await assert.rejects(operation,e=>e.code==='LAUNCHD_START_REFUSED'&&e.message.includes('System Settings → General → Login Items & Extensions'));
  await assert.rejects(mgr.kill(label),{code:'LAUNCHD_CONTROL_FAILED'});
  const config='key: "${env:FIX_REQUIRED}"\noptional: !!js process.env.FIX_OPTIONAL ?? "fallback"\npath: "${env:PATH}"\n';
  await assert.rejects(mgr.checkEnvironment(config,{PATH:'/bin'}),{code:'LAUNCHD_ENVIRONMENT_MISSING'});
  assert.deepEqual(await mgr.checkEnvironment(config.replace('FIX_REQUIRED','FIX_AVAILABLE'),{PATH:'/bin'}),{code:'LAUNCHD_ENVIRONMENT_UNVERIFIED',message:'macOS LaunchAgent environment could not verify: FIX_OPTIONAL'});
  assert.ok(calls.every(([file,op])=>file==='/usr/bin/plutil'||['print','getenv','bootstrap','kickstart','bootout','kill'].includes(op)));
});
