import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'yaml';
import {profilePackageEnv,pnpmFailure} from '../lib/profile-package-store.mjs';
import {nativeProfileRunner} from '../lib/profiles.mjs';
const root=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p4-phase1/package-store/',import.meta.url));
const fresh=async()=>{await mkdir(root,{recursive:true});return realpath(await mkdtemp(join(root,'case-')));};

test('profile-store binding ignores caller case variants and declines unsupported metadata',async()=>{
  const home=await fresh(), dir=join(home,'profiles','work'), modules=join(dir,'node_modules'), base=join(home,'existing-store'), store=join(base,'v10');
  await mkdir(modules,{recursive:true});await mkdir(join(store,'files'),{recursive:true});
  const env={NPM_CONFIG_STORE_DIR:join(home,'wrong'),npm_config_store_dir:join(home,'other'),KEEP:'yes'};
  assert.deepEqual(await profilePackageEnv(home,dir,env),{KEEP:'yes',npm_config_store_dir:join(home,'hub','package-store')});
  const file=join(modules,'.modules.yaml');await writeFile(file,JSON.stringify({storeDir:store}));
  assert.deepEqual(await profilePackageEnv(home,dir,env),{KEEP:'yes',npm_config_store_dir:base});
  await writeFile(file,JSON.stringify({storeDir:join(home,'not-a-real-store','v10')}));
  await assert.rejects(profilePackageEnv(home,dir,env),{code:'PROFILE_STORE_UNVERIFIED'});
  const e=pnpmFailure({stdout:'Bearer private-fixture-token\nERR_PNPM_UNEXPECTED_STORE some-private-path',stderr:''});
  assert.equal(e.code,'ERR_PNPM_UNEXPECTED_STORE');assert.doesNotMatch(e.message,/private|path/);
});

test('native add and remove succeed with deliberately different caller stores',{
  skip:process.platform!=='win32'||!process.env.DSH_HUB_NATIVE_TEST_ENTRY,timeout:65_000,
},async()=>{
  const home=await fresh(), entry=process.env.DSH_HUB_NATIVE_TEST_ENTRY, dir=join(home,'profiles','web');
  const env={...Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERNAME|USERDOMAIN|NUMBER_OF_PROCESSORS)$/i.test(name))),
    DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:home,TMP:home,TMPDIR:home,npm_config_cache:join(home,'npm-cache'),npm_config_offline:'true',NO_COLOR:'1'};
  const install=nativeProfileRunner({home,entry,env:{...env,npm_config_store_dir:join(home,'install-caller')}}), remove=nativeProfileRunner({home,entry,env:{...env,NPM_CONFIG_STORE_DIR:join(home,'remove-caller')}});
  const {execFile}=await import('node:child_process'), {promisify}=await import('node:util');
  await promisify(execFile)(process.execPath,[entry,'--profile','web','--dump-config'],{env,cwd:home,windowsHide:true,timeout:12000});
  const archive=fileURLToPath(new URL('../admin-dist/oh-my-bbff-hub-admin-0.1.2.tgz',import.meta.url));
  const id='oh-my-bbff-hub-admin', args=['plugin','--profile','web'];
  await install([...args,'add','file:'+archive.replaceAll('\\','/')]);
  const record=parse(await readFile(join(dir,'node_modules','.modules.yaml'),'utf8'));
  assert.equal(record.storeDir,join(home,'hub','package-store','v10'));
  await remove([...args,'remove',id]);
  const current=JSON.parse(await readFile(join(dir,'package.json'),'utf8'));
  assert.ok(!Object.hasOwn(current.dependencies??{},id));assert.ok(!current.dsh.profile.bundles.includes(id));
});
