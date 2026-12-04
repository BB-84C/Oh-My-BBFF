import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {darwinLabel,renderLaunchAgent,parseLaunchctlJob,makeLaunchd} from '../lib/darwin-launchd.mjs';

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
});

// Field/indentation pattern from macOS launchctl print captures in LaunchMon's
// launchctl-print-output-explained guide, adapted to synthetic paths and PID.
const running=`${target} = {\n\tactive count = 1\n\tpath = ${home}/${label}.plist\n\ttype = LaunchAgent\n\tstate = running\n\n\tprogram = /usr/local/bin/node\n\targuments = {\n\t\t/usr/local/bin/node\n\t\t${home}/entry.mjs\n\t}\n\tinherited environment = {\n\t\tIGNORED => fixture-only\n\t}\n\truns = 1\n\tpid = 1907\n\tlast exit code = (never exited)\n\tproperties = runatload | abandon process group\n}\n`;

test('launchctl print decoder ignores env and refuses ambiguity or wrong target',()=>{
  const expected={target,path:`${home}/${label}.plist`,program:'/usr/local/bin/node',type:'LaunchAgent',state:'running',runs:1,pid:1907,exitCode:null};
  assert.deepEqual(parseLaunchctlJob(running,target),expected);
  assert.deepEqual(parseLaunchctlJob(running.replace('\tpid = 1907\n','').replace('running','not running').replace('(never exited)','77: EX_NOPERM'),target),{...expected,state:'not running',pid:null,exitCode:77});
  assert.throws(()=>parseLaunchctlJob(running.replace('\tpid = 1907','\tpid = 1907\n\tpid = 1908'),target),/ambiguous/i);
  assert.throws(()=>parseLaunchctlJob(running,`gui/503/${label}`),/unverified/i);
  assert.throws(()=>parseLaunchctlJob(running.replace('\tpid = 1907\n',''),target),/unverified/i);
});

test('launchd distinguishes verified absence, unavailable domain, and missing referenced vars',async()=>{
  let denied=false;const called=[];
  const execute=async(file,args)=>{
    called.push([file,args]);const [op,item]=args;
    if(op==='print-disabled')return {stdout:`disabled services = {\n\t"${label}" => ${denied?'disabled':'enabled'}\n\t"com.apple.unrelated" => disabled\n}\n`};
    if(op==='getenv')return {stdout:item==='FIX_AVAILABLE'?'never expose fixture value\n':''};
    if(op==='print'&&item==='gui/502'&&!denied)return {stdout:'gui/502 = {\n}\n'};
    throw Object.assign(Error('private command details'),{code:113,stderr:`Could not find service "${label}" in domain for user gui: 502\n`});
  };
  const mgr=makeLaunchd({uid:502,userHome:'/Users/fixture',execute});
  assert.equal(await mgr.info(label),null);assert.equal(await mgr.disabled(label),false);
  denied=true;assert.equal(await mgr.disabled(label),true);await assert.rejects(mgr.info(label),{code:'LAUNCHD_GUI_REQUIRED'});
  const config='- id: model\n  config:\n    apiKey: "${env:FIX_REQUIRED}"\n    optional: !!js process.env.FIX_OPTIONAL ?? "fallback"\n    altKey: "${env:FIX_AVAILABLE}"\n    path: "${env:PATH}"\n';
  await assert.rejects(mgr.checkEnvironment(config,{PATH:'/bin'}),e=>e.code==='LAUNCHD_ENVIRONMENT_MISSING'&&e.message.includes('FIX_REQUIRED')&&!e.message.includes('fixture value'));
  assert.deepEqual(await mgr.checkEnvironment(config.replace('FIX_REQUIRED','FIX_AVAILABLE'),{PATH:'/bin'}),{code:'LAUNCHD_ENVIRONMENT_UNVERIFIED',message:'macOS LaunchAgent environment could not verify: FIX_OPTIONAL'});
  assert.ok(called.every(([file])=>file==='/bin/launchctl'));
});

const fixture=name=>JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`,import.meta.url),'utf8'));
const observed=fixture('macos-26.5.2-command-formats'), observedRetry=fixture('macos-26.5.2-retry-format');
const observedLabel='com.oh-my-bbff.hub.1234567890abcdef', missingLabel='com.oh-my-bbff.hub.fedcba0987654321';
const observedTarget='gui/502/'+observedLabel;

async function verifyObservedContext(context){
  const sample=observed[context];
  let disabled=sample.disabled.stdout;
  const commands={
    [`print gui/502`]:sample.domain,
    [`print ${observedTarget}`]:sample.job,
    [`print gui/502/${missingLabel}`]:sample.missingJob,
    'getenv FIX_MISSING':sample.getenvMissing,
    'bootstrap gui/502 /fixture/job.plist':observed.ssh.bootstrap,
    [`bootout ${observedTarget}`]:observed.ssh.bootout,
    [`kickstart gui/502/${missingLabel}`]:observed.ssh.kickstartMissing,
    [`kill SIGKILL gui/502/${missingLabel}`]:observed.ssh.killMissing,
  };
  const execute=async(file,args)=>{
    const key=args.join(' '), entry=file==='/usr/bin/plutil'?sample.lint:key==='print-disabled gui/502'?{...sample.disabled,stdout:disabled}:commands[key];
    assert.ok(entry,'Unspecified fixture command: '+key);
    if(entry.code)throw Object.assign(Error('private launchctl error'),entry);
    return entry;
  };
  const mgr=makeLaunchd({uid:502,userHome:'/Users/fixture',execute});
  await mgr.preflight();
  assert.deepEqual(await mgr.info(observedLabel),{target:observedTarget,path:'/Users/fixture/bbff-hub-xplat/format-fixture.plist',program:'/opt/homebrew/Cellar/node/25.2.1/bin/node',type:'LaunchAgent',state:'running',runs:1,pid:1907,exitCode:null});
  assert.equal(await mgr.info(missingLabel),null);
  assert.equal(parseLaunchctlJob(observed.ssh.jobExited.stdout,observedTarget).exitCode,77);
  const throttled=parseLaunchctlJob(observedRetry.ssh.jobExited.stdout,observedTarget);
  assert.equal(throttled.state,'spawn scheduled');assert.equal(throttled.pid,null);
  assert.throws(()=>parseLaunchctlJob(sample.job.stdout.replace('state = running','state = unknown'),observedTarget),{code:'LAUNCHD_JOB_UNVERIFIED'});
  assert.throws(()=>parseLaunchctlJob(sample.job.stdout.replace('state = running','state = running\n\tstate = not running'),observedTarget),{code:'LAUNCHD_JOB_UNVERIFIED'});
  await mgr.lint('/fixture/job.plist');await mgr.bootstrap('/fixture/job.plist');await mgr.bootout(observedLabel);
  await assert.rejects(mgr.kickstart(missingLabel),{code:'LAUNCHD_CONTROL_FAILED'});
  await assert.rejects(mgr.kill(missingLabel),{code:'LAUNCHD_CONTROL_FAILED'});
  await assert.rejects(mgr.checkEnvironment('key: "${env:FIX_MISSING}"'),{code:'LAUNCHD_ENVIRONMENT_MISSING'});
  assert.equal(await mgr.disabled(observedLabel),false);
  disabled=disabled.replace('com.example.redacted.6',observedLabel);
  assert.equal(await mgr.disabled(observedLabel),true);
  const captured=disabled;
  for(const unsupported of [captured.replace('=> disabled','=> uncertain'),captured.replace('com.example.redacted.8',observedLabel),captured.replace('disabled services','unexpected services'),captured.replace(/\t}\n$/,'\t}\n  extra {\n  }\n')]){
    disabled=unsupported;
    await assert.rejects(mgr.disabled(observedLabel),{code:'LAUNCHD_JOB_UNVERIFIED'});
  }
}

test('Darwin 26.5.2 SSH launchctl samples preserve GUI job custody',()=>verifyObservedContext('ssh'));
test('Darwin 26.5.2 Aqua launchctl samples preserve GUI job custody',()=>verifyObservedContext('aqua'));
