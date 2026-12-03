import test from 'node:test';
import assert from 'node:assert/strict';
import {parseProcStat,systemdWord,linuxUnitName,referencedEnvironment,linuxStorageType,verifySystemdVersion} from '../lib/linux-platform.mjs';

test('Linux Hub refuses user managers below 254 and unverified version strings',()=>{
  assert.equal(verifySystemdVersion('254\n'),254);
  assert.equal(verifySystemdVersion('255.4-1ubuntu8.12\n'),255);
  assert.throws(()=>verifySystemdVersion('252.39-1~deb12u1'),{code:'SYSTEMD_VERSION_UNSUPPORTED'});
  assert.throws(()=>verifySystemdVersion('systemd unknown'),{code:'SYSTEMD_VERSION_UNSUPPORTED'});
});

test('Linux identity parses comm containing spaces, parentheses and newlines without changing the kernel birth',()=>{
  assert.deepEqual(parseProcStat('724 (job (x)\\n tail) S 71 724 71 0 724 0 0 0 0 0 0 0 0 0 0 0 0 0 987654321 0'),{pid:724,state:'S',parentPid:71,sessionId:71,start:'987654321'});
  assert.throws(()=>parseProcStat('724 (bad) S 0 0'),/process stat/);
});
test('systemd encoding preserves percent, dollar and pathname tokens and refuses new declarations',()=>{
  assert.equal(systemdWord('/home/work %n $x ü'), '"/home/work %%n $x ü"');
  assert.equal(systemdWord('quote " and slash \\'), '"quote \\" and slash \\\\"');
  assert.throws(()=>systemdWord('one\nExecStart=/wrong'),/Unsupported/);
  assert.notEqual(linuxUnitName('hub','/tmp/Upper'),linuxUnitName('hub','/tmp/upper'));
});
test('environment projection reports only names and network or overlay storage cannot pass a Linux storage proof',()=>{
  assert.deepEqual(referencedEnvironment('- id: fixture\n  config:\n    apiKey: "${env:FAKE_KEY}"\n    other: "${credential:NOT_AN_ENV}"\n    label: "never-return-this-value"\n'),{required:['FAKE_KEY'],advisory:[]});
  assert.deepEqual(referencedEnvironment('- id: fixture\n  config:\n    apiKey: !!js process.env.FIXTURE_REQUIRED\n    optional: !!js process.env.FIXTURE_OPTIONAL ?? "fallback"\n'),{required:['FIXTURE_REQUIRED'],advisory:['FIXTURE_OPTIONAL']});
  assert.equal(linuxStorageType(0xef53n,'ext4'),true);
  assert.equal(linuxStorageType(0xef53n,'ext3'),false);
  assert.equal(linuxStorageType(0x794c7630n,'overlay'),false);
});
