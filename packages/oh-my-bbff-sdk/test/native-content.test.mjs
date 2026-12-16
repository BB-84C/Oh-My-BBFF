import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {readNativeContent} from '../native-content.js'
import {nativePackageEvidenceRecipes,verifyNativeContent} from '../dsh-adapter.js'
import {nativeContentManifest} from '../scripts/native-content-manifest.mjs'
import approved from '../native-content-manifest.json' with {type:'json'}

const owner='@deepseek-ai/dsh-agent-instructions', basis={ownerPackage:owner}
const root=process.env.BBFF_NATIVE_RC1
const required=process.env.BBFF_NATIVE_RELEASE_CHECK==='1'

test('retired owners and unsupported capability generations cannot verify',()=>{
  for(const name of ['dsh-action-cards','dsh-tool-office','dsh-tool-executor-ptc','dsh-tool-working-directory']){
    assert(!Object.hasOwn(approved,'@deepseek-ai/'+name),name)
  }
  assert.deepEqual(nativePackageEvidenceRecipes(owner,undefined),[])
  assert.deepEqual(nativePackageEvidenceRecipes(owner,'0.2.2'),[],'retired runtime cannot attest content')
  assert(Object.values(approved).every(row=>row.recipes.every(recipe=>recipe.generation==='0.3')))
  assert.equal(verifyNativeContent(basis,{name:owner,version:'0.3.0-rc.1'},undefined),false)
})

test('the whole checked-in manifest is reproducible from one current published root',{skip:!required&&!root},()=>{
  assert.deepEqual(JSON.parse(nativeContentManifest()),approved)
})

test('read published bytes only with DSH 0.3 runtime capability',{skip:!required&&!root},()=>{
  assert.ok(root,'BBFF_NATIVE_RC1 is required for release verification')
  const installed={name:owner,version:'arbitrary diagnostic label',dir:join(root,'dsh-agent-instructions')}
  const actual=readNativeContent(installed,'0.3')
  assert(verifyNativeContent(basis,actual,'0.3'))
  assert(verifyNativeContent(basis,{...actual,version:'different descriptive label'},'0.3'))
  assert.equal(verifyNativeContent(basis,actual,'0.2.2'),false)
  assert.equal(verifyNativeContent(basis,{...actual,generation:'0.2.2'},'0.2.2'),false)
  assert.equal(readNativeContent(installed,'0.2.2'),undefined)
  assert.equal(verifyNativeContent(basis,actual,undefined),false)
})
