import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,symlink,realpath,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
const mod=await import('../lib/bootstrap-copy.mjs').catch(e=>{
  if(e.code==='ERR_MODULE_NOT_FOUND'&&e.url===new URL('../lib/bootstrap-copy.mjs',import.meta.url).href)return {readBootstrapSource:async()=>null};throw e;
});
const {readBootstrapSource}=mod;
const base=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/bootstrap-ui/backend/',import.meta.url));
async function fixture(){
  await mkdir(base,{recursive:true});const root=await realpath(await mkdtemp(join(base,'source-'))), dir=join(root,'web');await mkdir(dir);
  const manifest=join(dir,'package.json'), patch=join(dir,'cordis.patch.yml');
  const bundles=['@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-base','@deepseek-ai/dsh-experimental-plugin-market-bundle'];
  const write=dependencies=>writeFile(manifest,JSON.stringify({dependencies,dsh:{profile:{bundles}}}));
  await write({});return {root,dir,manifest,patch,bundles,write};
}
test('native source plan keeps patch bytes and re-adds original registry and absolute tarball specs',async()=>{
  const f=await fixture(), tarball=join(f.root,'plugin.tgz');await writeFile(tarball,'fixture only, not installed');
  const exact=Buffer.from('# original order and CRLF\r\n- id: ui-theme\r\n  config:\r\n    theme: dark\r\n- id: prefix-sibling\r\n  config:\r\n    path: '+JSON.stringify(f.dir+'-sibling')+'\r\n');
  await writeFile(f.patch,exact);
  await f.write({'fixture-plugin':'^1.2.3','fixture-local':'file:'+tarball});
  const p=await readBootstrapSource(f.dir,'cordis.patch.yml');assert.ok(p,'must plan a native executable copy');assert.deepEqual(p.patch,exact);assert.deepEqual(p.bundles,f.bundles);
  assert.deepEqual(p.specs,['fixture-plugin@^1.2.3','file:'+tarball]);assert.match(p.seal,/^[a-f0-9]{64}$/);
  await writeFile(f.patch,Buffer.concat([exact,Buffer.from('# one byte change to the preimage\r\n')]));
  assert.notEqual((await readBootstrapSource(f.dir,'cordis.patch.yml')).seal,p.seal);
});
test('relative file and link dependencies report only the offending ids',async()=>{
  const f=await fixture();await f.write({'local-link':'link:../secondary','old-tar':'file:../package.tgz','valid':'1.2.3'});
  await assert.rejects(readBootstrapSource(f.dir,'cordis.patch.yml'),e=>e.code==='SOURCE_BLOCKED'&&e.rowIds?.join(',')==='local-link,old-tar');
});
test('literal paths into the source are refused by row id, including nested insert and file URLs',async()=>{
  const f=await fixture(), pin=join(f.dir,'fixture.json'), direct=JSON.stringify(pin), uri=JSON.stringify(pathToFileURL(pin).href);
  await writeFile(f.patch,`- id: custom-row\n  config:\n    file: ${direct}\n- insert:\n    - id: provider-local\n      name: ${uri}\n- id: native-relative\n  config:\n    file: ./secret.json\n- id: computed\n  config:\n    file: !!js ctx.get('profileContext').dir + '/artifact'\n`);
  await assert.rejects(readBootstrapSource(f.dir,'cordis.patch.yml'),e=>e.code==='SOURCE_BLOCKED'&&e.rowIds?.join(',')==='custom-row,native-relative,provider-local');
});
test('source-local absolute tarballs are refused and storages are intentionally not walked',async()=>{
  const f=await fixture(), tarball=join(f.dir,'embedded.tgz');await writeFile(tarball,'not a real package');
  await f.write({'embedded-plugin':'file:'+tarball});
  await assert.rejects(readBootstrapSource(f.dir,'cordis.patch.yml'),e=>e.code==='SOURCE_BLOCKED'&&e.rowIds?.join(',')==='embedded-plugin');
  await f.write({});const target=join(f.root,'other-storage');await mkdir(target);
  await symlink(target,join(f.dir,'storages'),process.platform==='win32'?'junction':'dir');
  const result=await readBootstrapSource(f.dir,'cordis.patch.yml');assert.deepEqual(result.specs,[]);
});

test('source refuses a nested reparse point without reading the target',async()=>{
  const f=await fixture(), nested=join(f.dir,'node_modules'), external=join(f.root,'elsewhere');await mkdir(nested);await mkdir(external);await writeFile(join(external,'sentinel'),'do not copy');
  await symlink(external,join(nested,'fixture-link'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(readBootstrapSource(f.dir,'cordis.patch.yml'),e=>e.code==='SOURCE_BLOCKED'&&/junction|reparse/i.test(e.message));
  assert.equal(await readFile(join(external,'sentinel'),'utf8'),'do not copy');
});
