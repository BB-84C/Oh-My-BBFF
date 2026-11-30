import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const root=new URL('../',import.meta.url);
const requiredOff=['storage-json','session-persistence-jsonl'];
const forbidden=['webserver','web-runtime','schedule'];
test('the package publishes a DSH command profile and no install lifecycle hooks',async()=>{
 const manifest=JSON.parse(await readFile(new URL('package.json',root),'utf8'));
 assert.ok(manifest.dsh?.bundle?.patch,'Missing command-profile bundle declaration');
 const rows=await readFile(new URL(manifest.dsh.bundle.patch,root),'utf8');
 for(const id of requiredOff)assert.match(rows,new RegExp(`^- id: ${id}\\s*\\n  disabled: true$`,'m'));
 for(const id of forbidden)assert.doesNotMatch(rows,new RegExp(`^\\s*- id: ${id}$`,'m'));
 for(const key of ['preinstall','install','postinstall','prepare'])assert.ok(!Object.hasOwn(manifest.scripts??{},key));
});
