import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
const pkg=fileURLToPath(new URL('../',import.meta.url));
const artifact=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/pairing/',import.meta.url));
mkdirSync(artifact,{recursive:true});
const root=mkdtempSync(join(realpathSync(artifact),'release-verify-')), temp=join(root,'tmp'), home=join(root,'home-never-created'), install=join(root,'prefix');
for(const d of [temp,install])mkdirSync(d);
const env={...process.env,DSH_HOME:home,TEMP:temp,TMP:temp,TMPDIR:temp,npm_config_cache:join(root,'npm-cache'),npm_config_store_dir:join(root,'store')};
for(const name of Object.keys(env))if(/API_KEY|AUTH_TOKEN|ACCESS_TOKEN/i.test(name))delete env[name];
const steps=[];
function call(exe,args,{cwd=root,expected=0}={}){
  const r=spawnSync(exe,args,{cwd,env,encoding:'utf8',windowsHide:true,timeout:30000});
  steps.push({exe,args,status:r.status});
  assert.equal(r.status,expected,r.error?.message??r.stderr);return r.stdout.trim();
}
const npm=join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
const [packed]=JSON.parse(call(process.execPath,[npm,'pack','--ignore-scripts','--offline','--json','--pack-destination',root],{cwd:pkg}));
const tgz=join(root,packed.filename), bytes=gunzipSync(readFileSync(tgz)), trustedManifest=JSON.parse(readFileSync(join(pkg,'package.json'),'utf8'));
const read=(o,n)=>bytes.subarray(o,o+n).toString('utf8').split('\0')[0];
const seen=new Map();
for(let offset=0;offset+512<=bytes.length;){
  const name=read(offset,100);if(!name)break;
  const prefix=read(offset+345,155), type=read(offset+156,1), size=parseInt(read(offset+124,12).trim(),8);
  const filename=prefix?`${prefix}/${name}`:name, key=filename.replace(/^package\//,'');
  assert.ok(['0',''].includes(type),`nonregular member ${filename}: ${type}`);
  assert.ok(filename.startsWith('package/')&&!key.split('/').some(p=>p==='..'||p==='.'||p.startsWith('.'))&&!key.includes('\\')&&!seen.has(key),`unexpected member ${filename}`);
  const content=bytes.subarray(offset+512,offset+512+size);assert.equal(content.length,size);
  assert.deepEqual(content,readFileSync(join(pkg,key)),`${key} differs from source`);seen.set(key,size);
  offset+=512+Math.ceil(size/512)*512;
}
function list(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(x=>x.isDirectory()?list(join(dir,x.name)):[join(dir,x.name)]);}
const excluded=new Set(trustedManifest.files.filter(rule=>rule.startsWith('!')).map(rule=>rule.slice(1)));
const exp=['package.json',...trustedManifest.files.filter(rule=>!rule.startsWith('!')).flatMap(rule=>rule.endsWith('/')?list(join(pkg,rule)).map(p=>relative(pkg,p).split(sep).join('/')):[rule]).filter(name=>!excluded.has(name))].sort();
assert.deepEqual([...seen.keys()].sort(),exp);
for(const name of ['bin/oh-my-bbff-hub.mjs','lib/no-console-window.cjs','lib/windows-identity.ps1','scripts/service.ps1','scripts/service.sh','scripts/run-hidden.vbs','web/index.html','web/gate-pair.html','web/device-pair.html','web/gate-local.html','THIRD_PARTY_NOTICES.md','LICENSE'])assert.ok(seen.has(name),name);
assert.match(readFileSync(join(pkg,'web/gate-pair.html'),'utf8'),/\{\{PAIR_URL\}\}/);
assert.match(readFileSync(join(pkg,'web/device-pair.html'),'utf8'),/\{\{PAIR_ACTION\}\}/);
assert.match(readFileSync(join(pkg,'web/device-pair.html'),'utf8'),/\{\{ERROR\}\}/);
assert.equal(trustedManifest.dependencies,undefined);assert.equal(trustedManifest.dsh?.bundle?.patch,'./cordis.patch.yml');
call(process.execPath,[npm,'install','--prefix',install,'--ignore-scripts','--offline','--no-audit','--no-fund','--no-package-lock',tgz]);
const installed=join(install,'node_modules','oh-my-bbff-hub');
const js=[...seen.keys()].filter(f=>/\.(?:cjs|mjs|js)$/.test(f));
for(const p of js)call(process.execPath,['--check',join(installed,p)]);
const imports=js.filter(f=>f.startsWith('lib/')||f.startsWith('bin/')).map(f=>`await import(${JSON.stringify(pathToFileURL(join(installed,f)).href)});`).join('\n');
call(process.execPath,['--input-type=module','-e',imports]);
const cli=join(installed,'bin','oh-my-bbff-hub.mjs');assert.match(call(process.execPath,[cli,'--help']),/Usage/);
call(process.execPath,[cli,'status'],{expected:1});const noHomeWrite=!existsSync(home);assert.ok(noHomeWrite,'read-only CLI unexpectedly created a home');
if(process.platform==='win32'){
  for(const f of ['lib/windows-identity.ps1','scripts/service.ps1'])call('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$t=$null;$e=$null; [void][Management.Automation.Language.Parser]::ParseFile('${join(installed,f).replaceAll("'","''")}',[ref]$t,[ref]$e); if($e.Count){$e;exit 1}`]);
  call('cscript.exe',['//B','//Nologo',join(installed,'scripts','run-hidden.vbs')],{expected:64});
  const bash=join(process.env.ProgramFiles,'Git','bin','bash.exe');
  if(existsSync(bash))call(bash,['-n',join(installed,'scripts','service.sh')]);
}
const homes=pathToFileURL(join(installed,'lib','hub-paths.js')).href, state=pathToFileURL(join(installed,'lib','state.mjs')).href;
call(process.execPath,['--input-type=module','-e',`const {hubPaths}=await import(${JSON.stringify(homes)});const {openState}=await import(${JSON.stringify(state)});await openState(hubPaths(process.env.DSH_HOME),43129);`]);
const stateFile=join(home,'hub','state.json'), before=readFileSync(stateFile);
assert.equal(JSON.parse(call(process.execPath,[cli,'status'])).desired,'stopped');assert.deepEqual(readFileSync(stateFile),before);
assert.deepEqual(readdirSync(join(home,'hub','auth')),[]);
writeFileSync(join(root,'verified.json'),JSON.stringify({tgz,sha256:createHash('sha256').update(readFileSync(tgz)).digest('hex'),files:[...seen.keys()],node:process.version,steps,noHomeWrite},null,2)+'\n');
console.log(`PASS archive, installed CLI, and no-write smoke: ${join(root,'verified.json')}`);
