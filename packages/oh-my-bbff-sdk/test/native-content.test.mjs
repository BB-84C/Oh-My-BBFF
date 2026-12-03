import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as adapter from '../dsh-adapter.js'

const owner='@deepseek-ai/dsh-agent-instructions'
const basis=adapter.DSH_CONVENTIONS.find(row=>row.inference==='instruction-loader')
const evidence={toolSchemas:[],loaderTraversalComplete:true,registrationTraversalComplete:true,conventionEvidence:{'instruction-loader':{resolvedConfig:{maxBytes:42,instructionFileCandidates:['AGENTS.md'],localInstructionFileCandidates:[]}}}}
function outcome(packageContent){return adapter.selfCheck({...evidence,packageVersions:{[owner]:'0.2.2-rc.2'},packageContent}).checks.find(row=>row.inference==='instruction-loader').state}

test('version-only evidence does not verify the native instruction loader',()=>{
  assert.equal(outcome({}),'fail')
})

const roots=[['rc.2',process.env.BBFF_NATIVE_RC2],['rc.5',process.env.BBFF_NATIVE_RC5]]
for (const [label,root] of roots) test(`real ${label} owning files verify; altered bytes do not`,{skip:!root},async t=>{
  const {readNativeContent}=await import('../native-content.js')
  const dir=join(root,'dsh-agent-instructions'),info={name:owner,version:JSON.parse(readFileSync(join(dir,'package.json'),'utf8')).version,dir}
  const actual=readNativeContent(info)
  assert.equal(adapter.verifyNativeContent(basis,actual),true)
  assert.equal(adapter.verifyNativeContent(basis,{...actual,version:'fixture-future-version'}),true)
  assert.equal(outcome({[owner]:actual}),'pass')
  const parent=resolve(import.meta.dirname,'../../../../.dsh/artifacts/dsh-rc5/adapter');assert.match(parent,/[\\/]\.dsh[\\/]artifacts[\\/]dsh-rc5[\\/]adapter$/)
  mkdirSync(parent,{recursive:true});const altered=mkdtempSync(join(parent,'modified-'))
  t.after(()=>{assert.ok(existsSync(altered)&&resolve(altered,'..')===parent);rmSync(altered,{recursive:true})})
  mkdirSync(join(altered,'lib'));writeFileSync(join(altered,'lib','index.js'),readFileSync(join(dir,'lib','index.js')))
  const manifest=JSON.parse(readFileSync(join(dir,'package.json'),'utf8')),localManifest=join(altered,'package.json')
  const local={...info,dir:altered};writeFileSync(localManifest,JSON.stringify({...manifest,version:'99.0.0'}))
  assert.equal(adapter.verifyNativeContent(basis,readNativeContent(local)),true)
  writeFileSync(localManifest,JSON.stringify({...manifest,exports:{'.':'./lib/other.js'}}))
  assert.equal(adapter.verifyNativeContent(basis,readNativeContent(local)),false,'redirecting exports without touching the reviewed files must fail closed')
  writeFileSync(localManifest,JSON.stringify(manifest))
  writeFileSync(join(altered,'lib','index.js'),'/* deliberately modified site */\n'+readFileSync(join(dir,'lib','index.js'),'utf8'))
  assert.equal(adapter.verifyNativeContent(basis,readNativeContent(local)),false)
  assert.equal(outcome({[owner]:readNativeContent(local)}),'fail')
})
