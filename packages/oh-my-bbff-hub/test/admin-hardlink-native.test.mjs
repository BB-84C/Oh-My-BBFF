import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {lstat,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {nativeProfileRunner} from '../lib/profiles.mjs';
import {hubPaths} from '../lib/hub-paths.js';
const native=process.env.DSH_HUB_NATIVE_TEST_ENTRY, exec=promisify(execFile);
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/p4-phase1/admin-hardlink/',import.meta.url));
const source=fileURLToPath(new URL('../',import.meta.url));
const physicalSpec=path=>'file:'+path.replaceAll('\\','/');

test('same-volume pnpm-installed Hub provisions the exact hardlinked admin archive and reuses a half-complete grant',{
  skip:process.platform!=='win32'||!native,timeout:65_000,
},async()=>{
  await mkdir(area,{recursive:true});const home=await realpath(await mkdtemp(join(area,'native-'))), archives=join(home,'archives'), installed=join(home,'installed');
  await mkdir(archives);await mkdir(installed);
  const env={...Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(SYSTEMROOT|WINDIR|PATH|PATHEXT|COMSPEC|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|USERNAME|USERDOMAIN)$/i.test(k))),
    DSH_HOME:home,HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TEMP:home,TMP:home,TMPDIR:home,npm_config_cache:join(home,'cache'),npm_config_userconfig:join(home,'.npmrc'),npm_config_offline:'true'};
  const run=(args,cwd=home)=>exec(process.execPath,args,{env,cwd,windowsHide:true,timeout:20000});
  const npm=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'), pnpm=resolve(dirname(native),'../../..','pnpm','bin','pnpm.cjs');
  const store=join(home,'store');await writeFile(env.npm_config_userconfig,`store-dir=${store.replaceAll('\\','/')}\npackage-import-method=hardlink\n`);
  async function pack(dir){
    const p=JSON.parse((await run([npm,'pack','--offline','--ignore-scripts','--json','--pack-destination',archives],dir)).stdout)[0];
    return physicalSpec(join(archives,p.filename));
  }
  const overrides={}, deps=join(source,'node_modules'), optional=`@koromix/koffi-win32-${process.arch}`;
  const kof=JSON.parse(await readFile(join(deps,'koffi','package.json'),'utf8'));
  for(const name of Object.keys(kof.optionalDependencies??{}))if(name!==optional)overrides[name]='-';
  for(const name of ['yaml','koffi',optional])overrides[name]=await pack(await realpath(join(deps,name)));
  await writeFile(join(installed,'package.json'),JSON.stringify({name:'isolated-hub-carrier',private:true,dependencies:{'oh-my-bbff-hub':await pack(source)},pnpm:{overrides}}));
  await run([pnpm,'install','--offline','--ignore-scripts'],installed);
  const hub=await realpath(join(installed,'node_modules','oh-my-bbff-hub')), asset=join(hub,'admin-dist','oh-my-bbff-hub-admin-0.1.2.tgz');
  assert.ok((await lstat(asset)).nlink>1,'native pnpm actually linked the distributed asset');
  const {ensureAdminGrant,provisionAdminEscape}=await import(pathToFileURL(join(hub,'lib','admin-provision.mjs')));
  await run([native,'--profile','web','--dump-config']);
  let secret, writes=0;const credentials={async resolve(){return secret?{value:secret}:null;},async set(_,token){secret=token;writes++;}};
  const paths=hubPaths(home), runner=nativeProfileRunner({home,entry:native,env}), provision={paths,profile:'web',run:runner};
  assert.equal(JSON.parse(await runner(['profiles','stock','web'])).adminInstalled,false);
  const existing=await ensureAdminGrant(paths,credentials); // production's half-state: no escape bundle yet
  const repeated=await ensureAdminGrant(paths,credentials);assert.equal(repeated.id,existing.id);assert.equal(writes,1);
  assert.equal(await provisionAdminEscape(provision),true);
  assert.equal(JSON.parse(await runner(['profiles','stock','web'])).adminInstalled,true);
  const cached=join(paths.auth,'oh-my-bbff-hub-admin-0.1.2.tgz');assert.equal((await lstat(cached)).nlink,1);
  assert.equal(createHash('sha256').update(await readFile(cached)).digest('hex'),'a01a9acc8908b09d7a24d9537bb0a02bf43b50d8a8e75e043ff22629c44da8d3');
  assert.equal((await ensureAdminGrant(paths,credentials)).id,existing.id);assert.equal(writes,1);
});
