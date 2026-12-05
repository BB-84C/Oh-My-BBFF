import test from 'node:test';
import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {join,parse,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {testScratch} from './scratch.mjs';

test('test scratch anchors its default and verifies its explicitly owned override without writes',()=>{
  const pkg=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
  const explicit=join(pkg,'.test-artifacts','explicit');
  assert.deepEqual(relative(pkg,testScratch('default',{override:null})).split(sep),['.test-artifacts','default']);
  assert.equal(testScratch('scope',{override:explicit}),join(explicit,'scope'));
  for(const bad of ['..','../outside','/outside','C:\\outside'])assert.throws(()=>testScratch(bad),/unsafe/i);
  assert.throws(()=>testScratch('scope',{override:parse(pkg).root}),/escaped/i);
  assert.throws(()=>testScratch('scope',{override:'relative-root'}),/unsafe/i);
});
