import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths} from '../lib/hub-paths.js';
import {stageDoorFiles,verifyDoorFiles} from '../lib/door-files.mjs';
const area=fileURLToPath(new URL('../../../../.dsh/artifacts/next-gen-hub/multi-profile/door050/',import.meta.url));

test('the versioned door runtime is self-contained, stable, and refuses changed bytes',{skip:process.platform!=='win32',timeout:12000},async()=>{
  await mkdir(area,{recursive:true});const paths=hubPaths(await mkdtemp(join(area,'stage-')));await mkdir(paths.root,{recursive:true});
  const a=await stageDoorFiles(paths), b=await stageDoorFiles(paths);assert.deepEqual(b,a);assert.ok(a.dir.startsWith(paths.root));
  const bytes=await readFile(a.entry);await writeFile(a.entry,Buffer.concat([bytes,Buffer.from('\n// fixture modification')]));
  await assert.rejects(verifyDoorFiles(paths,a.digest),/verification failed/);
});
