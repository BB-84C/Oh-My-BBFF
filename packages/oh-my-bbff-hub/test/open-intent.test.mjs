import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {encodeOpenIntent,HUB_OPEN_FRAGMENT,normalizeOpenIntent,navigationForHub,resolveOpenIntent} from '../lib/hub-open-intent.mjs';
import {readIntent,parseHubNavigation} from '../../oh-my-bbff-widgets/lib/deep-link.js';
const golden=JSON.parse(await readFile(new URL('../../oh-my-bbff-widgets/test/fixtures/hub-open-wire.json',import.meta.url),'utf8'));

test('Hub Open writes the exact canonical workspace/session fragments consumed by Widgets',()=>{
  for(const {raw,intent} of golden){
    const fragment=encodeOpenIntent(intent);
    assert.ok(fragment.startsWith(HUB_OPEN_FRAGMENT));
    const decoded=decodeURIComponent(fragment.slice(HUB_OPEN_FRAGMENT.length));
    assert.equal(decoded,raw);assert.deepEqual(readIntent(decoded),intent);
  }
  for(const bad of [{v:1,kind:'session',sessionId:'../secret'},{v:1,kind:'workspace',workspaceId:'x',origin:'https://elsewhere.invalid'},{v:2,kind:'workspace',workspaceId:'alpha'}])assert.equal(normalizeOpenIntent(bad),null);
});

test('intent resolves exact owner on the server and denies private, unbound, or ambiguous records',async()=>{
  const work=join(import.meta.dirname,'fixture-work'), privateRoot=join(import.meta.dirname,'fixture-private');
  const policy={workProfiles:['base','re'],defaultProfile:'base',workspaceRules:[{path:work,profile:'re'}],privateWorkspace:{path:privateRoot,profile:'bbff-dreaming'}};
  const item={workspaceId:'alpha',profile:'re',path:work};const options={policy,catalog:async()=>({items:[item]}),readSessionPath:async id=>({alpha:work,secret:join(privateRoot,'nested')})[id]};
  const workspace={v:1,kind:'workspace',workspaceId:'alpha'}, session={v:1,kind:'session',sessionId:'alpha'};
  assert.deepEqual(await resolveOpenIntent(workspace,options),{profile:'re',intent:workspace});
  assert.deepEqual(await resolveOpenIntent(session,options),{profile:'re',intent:session});
  assert.equal(await resolveOpenIntent({...session,sessionId:'secret'},options),null);
  assert.equal(await resolveOpenIntent({...session,sessionId:'unknown'},options),null);
  assert.equal(await resolveOpenIntent(workspace,{...options,catalog:async()=>({items:[item,item]})}),null);
  assert.equal(await resolveOpenIntent(workspace,{...options,catalog:async()=>({items:[{...item,profile:'base'}]})}),null);
});


test('LAN enables the exact installed Widgets navigation parser without an unsafe return link',()=>{
  const lan={origin:'http://192.0.2.9:47079',scheme:'http'}, tls={origin:'https://fixture.invalid',scheme:'https'};
  assert.equal(parseHubNavigation({returnUrl:lan.origin+'/'}),null);
  assert.deepEqual(parseHubNavigation(navigationForHub(lan,3079)),{});
  assert.deepEqual(parseHubNavigation(navigationForHub(tls,3079)),{returnUrl:tls.origin+'/'});
  assert.deepEqual(parseHubNavigation(navigationForHub(null,3079)),{returnUrl:'http://127.0.0.1:3079/'});
});
