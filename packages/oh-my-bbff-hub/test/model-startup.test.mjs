import test from 'node:test';
import assert from 'node:assert/strict';
import {readProviderComposition,assessProviderComposition,rejectProviderOverwrite} from '../lib/model-startup.mjs';
const row=(provider)=>`- id: llm-pi-ai\n  config:\n    providers:\n      ${provider}:\n        apiKeyEnv: THIS_IS_NOT_A_PUBLIC_DIAGNOSTIC_123\n`;
const composed=(provider,selection='benchmark-main')=>`- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config: {provider: ${selection}, model: demo}\n- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n${row(provider).replace('  config:',"  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:")}- id: bbff-memory-worker\n  name: oh-my-bbff-memory/dreaming\n`;

test('duplicate provider config in one user file refuses the production-shaped failure without credentials',()=>{
  assert.throws(()=>rejectProviderOverwrite(row('benchmark-main')+'\n'+row('local-only'),'D:/fixtures/shared-models.patch.yml'),e=>e.code==='MODEL_OVERLAY_DUPLICATE'&&e.message.includes('shared-models.patch.yml')&&e.message.includes('benchmark-main')&&!e.message.includes('NOT_A_PUBLIC'));
  assert.throws(()=>assessProviderComposition(readProviderComposition(composed('local-only')),{overlayFiles:['D:/fixtures/shared-models.patch.yml']}),e=>e.code==='MODEL_PROVIDER_UNAVAILABLE'&&e.message.includes('benchmark-main')&&e.message.includes('shared-models.patch.yml')&&!e.message.includes('NOT_A_PUBLIC'));
});

test('separate layers can intentionally replace one provider map and point the default to a different available provider',()=>{
  assert.doesNotThrow(()=>rejectProviderOverwrite(row('benchmark-main'),'shared.yml'));
  assert.doesNotThrow(()=>rejectProviderOverwrite(row('local-only'),'local.yml'));
  assert.deepEqual(assessProviderComposition(readProviderComposition(composed('local-only','local-only')),{overlayFiles:['shared.yml','local.yml']}),[]);
});

test('a missing Dreaming provider blocks but a missing Team role tier is only advisory',()=>{
  const shape=readProviderComposition(composed('benchmark-main'));
  assert.ok(shape.available.has('deepseek-official'));
  assert.throws(()=>assessProviderComposition(shape,{dreamingProvider:'unavailable'}),{code:'MODEL_PROVIDER_UNAVAILABLE'});
  assert.deepEqual(assessProviderComposition(shape,{dreamingProvider:'benchmark-main',tiers:[{role:'reviewer',index:2,provider:'unavailable'},{role:'fixer',index:1,provider:'benchmark-main'}]}),['Team role tier reviewer #2 uses provider unavailable, which this profile does not have.']);
});
