import test from 'node:test';
import assert from 'node:assert/strict';
import {access,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'yaml';
import {profilePackageEnv,pnpmFailure} from '../lib/profile-package-store.mjs';
import {nativeProfileRunner} from '../lib/profiles.mjs';
import {hubPaths} from '../lib/hub-paths.js';
import {ensureAdminGrant,provisionAdminEscape,ADMIN_BUNDLE} from '../lib/admin-provision.mjs';
const root=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p4-phase1/package-store/',import.meta.url));
const fresh=async()=>{await mkdir(root,{recursive:true});return realpath(await mkdtemp(join(root,'case-')));};

test('profile-store binding ignores caller case variants and declines unsupported metadata',async()=>{
  const home=await fresh(), dir=join(home,'profiles','work'), modules=join(dir,'node_modules'), base=join(home,'existing-store'), store=join(base,'v10');
  await mkdir(modules,{recursive:true});await mkdir(join(store,'files'),{recursive:true});
  const env={NPM_CONFIG_STORE_DIR:join(home,'wrong'),npm_config_store_dir:join(home,'other'),KEEP:'yes'};
  assert.deepEqual(await profilePackageEnv(dir,env),{KEEP:'yes'},'first install must use the plain shell’s pnpm configuration');
  const file=join(modules,'.modules.yaml');await writeFile(file,JSON.stringify({storeDir:store}));
  assert.deepEqual(await profilePackageEnv(dir,env),{KEEP:'yes',npm_config_store_dir:base});
  await writeFile(file,JSON.stringify({storeDir:join(home,'not-a-real-store','v10')}));
  await assert.rejects(profilePackageEnv(dir,env),{code:'PROFILE_STORE_UNVERIFIED'});
  const warnings=[];assert.deepEqual(await profilePackageEnv(dir,env,{onUnverified:code=>warnings.push(code)}),{KEEP:'yes'});
  assert.deepEqual(warnings,['PROFILE_STORE_UNVERIFIED']);
  const e=pnpmFailure({stdout:'Bearer private-fixture-token\nERR_PNPM_UNEXPECTED_STORE some-private-path',stderr:''});
  assert.equal(e.code,'ERR_PNPM_UNEXPECTED_STORE');assert.doesNotMatch(e.message,/private|path/);
});

const native={skip:process.platform!=='win32'||!process.env.DSH_HUB_NATIVE_TEST_ENTRY,timeout:65_000};
async function stockFixture(){
  const home=await fresh(), entry=process.env.DSH_HUB_NATIVE_TEST_ENTRY, dir=join(home,'profiles','web');
  const config=join(home,'.npmrc'), defaultStore=join(home,'native-config-store');
  const env={...Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERNAME|USERDOMAIN|NUMBER_OF_PROCESSORS)$/i.test(name))),
    DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:home,TMP:home,TMPDIR:home,npm_config_cache:join(home,'npm-cache'),npm_config_offline:'true',npm_config_userconfig:config,NO_COLOR:'1'};
  const {execFile}=await import('node:child_process'), {promisify}=await import('node:util');
  const cli=args=>promisify(execFile)(process.execPath,[entry,...args],{env,cwd:home,windowsHide:true,timeout:20000});
  await writeFile(config,`store-dir=${defaultStore.replaceAll('\\','/')}\n`);
  await cli(['--profile','web','--dump-config']);
  const run=nativeProfileRunner({home,entry,env:{...env,npm_config_store_dir:join(home,'poison-caller')}}), paths=hubPaths(home);
  assert.equal(JSON.parse(await run(['profiles','stock','web'])).adminInstalled,false);
  await assert.rejects(access(join(dir,'node_modules','.modules.yaml')),{code:'ENOENT'});
  let token;await ensureAdminGrant(paths,{async resolve(){return token?{value:token}:null;},async set(_,v){token=v;}});
  assert.equal(await provisionAdminEscape({paths,profile:'web',run}),true);
  const record=parse(await readFile(join(dir,'node_modules','.modules.yaml'),'utf8'));
  assert.equal(record.storeDir,join(defaultStore,'v10'));
  return {home,dir,entry,env,cli,run};
}
async function assertRemoved(dir){
  const current=JSON.parse(await readFile(join(dir,'package.json'),'utf8'));
  assert.ok(!Object.hasOwn(current.dependencies??{},ADMIN_BUNDLE));assert.ok(!current.dsh.profile.bundles.includes(ADMIN_BUNDLE));
}
test('Hub-provisioned stock escape admin bundle is removable by plain native DSH',native,async()=>{
  const f=await stockFixture();assert.ok(!Object.keys(f.env).some(n=>n.toLowerCase()==='npm_config_store_dir'));
  await f.cli(['plugin','--profile','web','remove',ADMIN_BUNDLE]);
  await assertRemoved(f.dir);
  assert.equal(JSON.parse(await f.run(['profiles','stock','web'])).adminInstalled,false);
});
test('native remove follows the recorded store even with a mismatched caller and pnpm config',native,async()=>{
  const f=await stockFixture(), other=join(f.home,'different-user-npmrc');
  await writeFile(other,`store-dir=${join(f.home,'wrong-config-store').replaceAll('\\','/')}\n`);
  const remove=nativeProfileRunner({home:f.home,entry:f.entry,env:{...f.env,npm_config_userconfig:other,NPM_CONFIG_STORE_DIR:join(f.home,'wrong-env-store')}});
  await remove(['plugin','--profile','web','remove',ADMIN_BUNDLE]);await assertRemoved(f.dir);
});
