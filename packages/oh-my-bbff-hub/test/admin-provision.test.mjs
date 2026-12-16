import {testScratch} from './scratch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {hubPaths} from '../lib/hub-paths.js';
import {adminGrant,adminPortOverride,adminSetupWarning,ensureAdminGrant,provisionAdminEscape,refreshAdminOptOut,uninstallEscapeAdmin} from '../lib/admin-provision.mjs';
import {ADMIN_CREDENTIAL,authenticateAdminGrant} from '../lib/mcp/index.mjs';
const root=testScratch('admin-provision');

test('admin setup is exact and idempotent, and opt-out removes only its native credential',async()=>{
  await mkdir(root,{recursive:true});const paths=hubPaths(await realpath(await mkdtemp(join(root,'setup-'))));
  let token, writes=0, removes=0, install=0, enabled=false;
  const credentials={async resolve(ref){assert.equal(ref,ADMIN_CREDENTIAL);return token?{value:token}:null;},
    async set(ref,value){assert.equal(ref,ADMIN_CREDENTIAL);assert.match(value,/^[\w-]{43}$/);writes++;token=value;},
    async unset(ref){assert.equal(ref,ADMIN_CREDENTIAL);removes++;token=null;}};
  const grant=await ensureAdminGrant(paths,credentials);assert.equal((await ensureAdminGrant(paths,credentials)).id,grant.id);assert.equal(writes,1);
  assert.equal(authenticateAdminGrant(grant,token).id,grant.id);assert.ok(!JSON.stringify(grant).includes(token));
  const run=async argv=>{
    if(argv[0]==='profiles'){
      if(argv[1]==='runtime-release'){assert.deepEqual(argv,['profiles','runtime-release']);return '0.2.2-rc.5';}
      assert.deepEqual(argv,['profiles','stock','web']);return JSON.stringify({adminInstalled:enabled,...(enabled?{adminVersion:'0.1.2'}:{})});
    }
    assert.deepEqual(argv.slice(0,4),['plugin','--profile','web','add']);
    const data=await readFile(argv[4].slice(5));assert.equal(createHash('sha256').update(data).digest('hex'),'a01a9acc8908b09d7a24d9537bb0a02bf43b50d8a8e75e043ff22629c44da8d3');
    enabled=true;install++;
  };
  const setup={paths,profile:'web',run};await provisionAdminEscape(setup);await provisionAdminEscape(setup);assert.equal(install,1);
  const nonDefault=await adminPortOverride({...setup,kind:'stock',port:43123});assert.match(nonDefault,/:43123\/mcp/);assert.ok(!nonDefault.includes(token));
  const lost=token;token=null;const recovered=await ensureAdminGrant(paths,credentials);assert.notEqual(grant.id,recovered.id);
  assert.equal(authenticateAdminGrant(recovered,lost),null);assert.equal(writes,2);
  enabled=false;assert.equal(await refreshAdminOptOut(paths,'web',enabled,credentials),true);assert.equal(await adminGrant(paths),null);assert.equal(removes,1);
  assert.equal(await provisionAdminEscape(setup),false);assert.equal(install,1);
});

test('failed native admin removal preserves the grant and does not permit uninstall continuation',async()=>{
  await mkdir(root,{recursive:true});const paths=hubPaths(await realpath(await mkdtemp(join(root,'remove-'))));
  let token, releases=0;const credentials={async resolve(){return token?{value:token}:null;},async set(_,v){token=v;},async unset(){token=null;releases++;}};
  const grant=await ensureAdminGrant(paths,credentials), steps=[];
  await assert.rejects(uninstallEscapeAdmin({paths,profile:'recovery',kind:'bootstrap-recovery',credentials,
    async stopAndProve(key){assert.equal(key,'recovery');steps.push('safe stop');},
    async run(argv){if(argv[0]==='profiles')return JSON.stringify({adminInstalled:true});steps.push('native remove');throw Object.assign(Error('ERR_PNPM_UNEXPECTED_STORE'),{code:'ERR_PNPM_UNEXPECTED_STORE'});},
  }),{code:'ERR_PNPM_UNEXPECTED_STORE'});
  assert.deepEqual(steps,['safe stop','native remove']);assert.equal(releases,0);assert.equal((await adminGrant(paths)).id,grant.id);
});


test('setup reports the actual failed stage without raw diagnostic contents',()=>{
  const archive=adminSetupWarning('artifact',Object.assign(Error('Bearer fixture-secret'),{code:'ADMIN_BUNDLE_UNVERIFIED'}));
  assert.match(archive,/embedded administrator archive.*ADMIN_BUNDLE_UNVERIFIED/);assert.doesNotMatch(archive,/fixture-secret|stop the escape/i);
  assert.match(adminSetupWarning('running'),/escape instance is not stopped/);
  assert.match(adminSetupWarning('install',{code:'ERR_PNPM_UNEXPECTED_STORE'}),/package install.*ERR_PNPM_UNEXPECTED_STORE/);
});
