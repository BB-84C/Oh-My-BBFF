import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {readNativeContent} from '../native-content.js'
import {nativeToolTrait, nativeToolGroup, DSH_CONVENTIONS, NATIVE_TOOL_EFFECTS, reservedTool, verifyNativeContent} from '../dsh-adapter.js'
import {enumerateNativeTools} from '../scripts/native-tool-inventory.mjs'
const stub=()=>{}
const legacy={schemas:stub,definitions:stub,resolve:stub}
const current={get:stub,getAll:stub,include:stub}

test('tool roots select one table; retired and new names never acquire effects across runtimes',()=>{
  for(const name of ['office_render','office_convert','office_recalculate','working_directory']){
    assert.equal(nativeToolTrait(name,current).value.effect,undefined,name)
    assert.equal(nativeToolTrait(name,legacy).value.effect,undefined,name)
  }
  for(const name of ['document_render','document_convert','document_recalculate']){
    assert.equal(nativeToolTrait(name,current).value.effect,'read',name)
    assert.equal(nativeToolTrait(name,legacy).value.effect,undefined,name)
  }
  for(const name of ['enter_worktree','exit_worktree','change_host','session_send_message','timeline_reply','timeline_tree','timeline_tasks']) assert.equal(nativeToolTrait(name,current).value.effect,'write',name)
  for(const name of ['list_host','timeline_read','cordis_inspect']) assert.equal(nativeToolTrait(name,current).value.effect,'read',name)
  for(const name of ['timeline_pull']){
    assert.equal(nativeToolTrait(name,current).value.effect,undefined,name)
    assert.equal(nativeToolTrait(name,current).complete,false,name)
  }
  for(const name of ['subagent','subagent_fork']) assert(nativeToolGroup('delegate',current).value.includes(name))
  assert.equal(nativeToolTrait('read',{get:stub,schemas:stub,definitions:stub,resolve:stub}).value.effect,undefined)
  assert.equal(nativeToolTrait('read').value.effect,undefined,'no runtime evidence cannot pick a tool table')
  for (const group of ['write','delegate']) {
    const denies=nativeToolGroup(group,current).value
    assert(denies.length>0)
    assert.deepEqual(nativeToolGroup(group).value,denies,'missing evidence must not remove current denials')
    assert.deepEqual(nativeToolGroup(group,legacy).value,denies,'unsupported registry cannot install a legacy classification')
  }
})

test('CUA program is a native write entry, not the generic reserved transport',()=>{
  assert.equal(nativeToolTrait('cua_run_code',current).value.effect,'write')
  assert.equal(nativeToolTrait('cua_run_code',current).value.ownerPackage,'@deepseek-ai/dsh-cua')
  assert(nativeToolGroup('write').value.includes('cua_run_code'))
  assert(!reservedTool('cua_run_code'))
  assert(reservedTool('run_code'))
  assert.equal(nativeToolTrait('cua_run_code_shadow',current).value.effect,undefined)
})

const rc3=process.env.BBFF_NATIVE_RC3
test('rc.3 PTC entry is grounded in the actual constructor and exact bytes',{skip:!rc3&&process.env.BBFF_NATIVE_RELEASE_CHECK!=='1'},()=>{
  assert.ok(rc3,'BBFF_NATIVE_RC3 is required for release verification')
  const inventory=enumerateNativeTools({nativeRoot:rc3})
  assert.deepEqual(inventory.errors,[])
  const observed=inventory.records.filter(record=>record.name==='cua_run_code')
  assert.equal(observed.length,1)
  const [site]=observed
  assert.equal(site.kind,'definition')
  assert.equal(site.packageName,'@deepseek-ai/dsh-cua')
  assert.equal(site.packageVersion,'0.3.0-rc.3')
  const row=NATIVE_TOOL_EFFECTS.find(record=>record.id===site.packageName+':'+site.name)
  assert.equal(row?.effect,'write')
  assert(row.sites.some(candidate=>candidate.file===site.file&&candidate.line===site.line&&candidate.sha256===site.sha256))
})

const rc1=process.env.BBFF_NATIVE_RC1
for(const pkg of ['dsh-agent-instructions','dsh-goal','dsh-tools','dsh-session','dsh-tool-document'])test(`published rc.1 owner ${pkg} verifies content, not version`,{skip:!rc1&&process.env.BBFF_NATIVE_RELEASE_CHECK!=='1'},()=>{
  const name='@deepseek-ai/'+pkg, basis={ownerPackage:name}
  assert(DSH_CONVENTIONS.some(r=>r.ownerPackage===name))
  assert.ok(rc1,'BBFF_NATIVE_RC1 is required for release verification')
  const generation='0.3'
  const evidence=readNativeContent({name,version:'0.3.0-rc.1',dir:join(rc1,pkg)},generation)
  assert.equal(verifyNativeContent(basis,evidence,generation),true)
  assert.equal(verifyNativeContent(basis,{...evidence,version:'0.0.0'},generation),true)
  assert.equal(verifyNativeContent(basis,{...evidence,name:'@deepseek-ai/dsh-fake'},generation),false)
  assert.equal(verifyNativeContent(basis,{...evidence,sha256:'0'.repeat(64)},generation),false)
  assert.equal(readNativeContent({name,version:'0.3.0-rc.1',dir:join(rc1,'not-the-owner')},generation),undefined)
  assert.equal(readNativeContent({name,version:'0.3.0-rc.1',dir:join(rc1,'dsh')},generation),undefined)
})
