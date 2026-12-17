import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {readNativeContent} from '../native-content.js'
import {nativePackageEvidenceRecipes,verifyNativeContent} from '../dsh-adapter.js'
import {nativeContentManifest} from '../scripts/native-content-manifest.mjs'
import approved from '../native-content-manifest.json' with {type:'json'}

const owner='@deepseek-ai/dsh-agent-instructions', basis={ownerPackage:owner}
const root=process.env.BBFF_NATIVE_RC1, rc3=process.env.BBFF_NATIVE_RC3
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

test('the whole checked-in manifest is reproducible from both reviewed roots',{skip:!required&&!(root&&rc3)},()=>{
  assert.ok(root&&rc3,'Both reviewed roots are required')
  assert.deepEqual(JSON.parse(nativeContentManifest()),approved)
})

for(const [pkg,expected] of [
  ['dsh-cua','cec18be36808768a6db91fe49675be662b248c7f1a5692bb8b28d87c25a76951'],
  ['dsh-timeline','01674edcf1b76c1ea6ac972597d5a85deffaa7d04fafd5fef4d16d5c49ee43c7'],
])test(`${pkg} verifies the distinct reviewed rc.3 fingerprint without dropping rc.1`,{skip:!required&&!rc3},()=>{
  assert.ok(rc3,'BBFF_NATIVE_RC3 is required for release verification')
  const name='@deepseek-ai/'+pkg, generation='0.3', basis={ownerPackage:name}
  const actual=readNativeContent({name,version:'0.3.0-rc.3',dir:join(rc3,pkg)},generation)
  assert.equal(actual?.sha256,expected)
  assert.equal(verifyNativeContent(basis,actual,generation),true)
  assert.equal(verifyNativeContent(basis,{...actual,sha256:'a'.repeat(64)},generation),false)
  if(root) assert.equal(verifyNativeContent(basis,readNativeContent({name,dir:join(root,pkg)},generation),generation),true)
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
