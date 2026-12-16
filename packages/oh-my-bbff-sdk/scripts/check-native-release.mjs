/** Native SDK release gate: configured roots are mandatory; no test may quietly skip. */
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {nativeContentManifest} from './native-content-manifest.mjs'
import {enumerateNativeTools,verifyNativeToolCoverage} from './native-tool-inventory.mjs'
import {NATIVE_TOOL_EFFECTS} from '../dsh-adapter.js'
const at=p=>fileURLToPath(new URL(p,import.meta.url))
const checkedIn=readFileSync(at('../native-content-manifest.json'),'utf8').replaceAll('\r\n','\n')
assert.equal(nativeContentManifest(),checkedIn,'current native bytes differ from the shipped evidence')
const inventory=enumerateNativeTools({nativeRoot:process.env.BBFF_NATIVE_RC1})
const baseline=JSON.parse(readFileSync(at('../NATIVE_TOOL_SOURCE_BASELINE.json'),'utf8'))
const exact=verifyNativeToolCoverage(inventory,NATIVE_TOOL_EFFECTS,baseline)
assert.equal(exact.complete,true,JSON.stringify(exact))
const changed={...inventory,records:[{...inventory.records[0],sha256:'0'.repeat(64)},...inventory.records.slice(1)]}
assert.equal(verifyNativeToolCoverage(changed,NATIVE_TOOL_EFFECTS,baseline).complete,false,'a tampered call still passed')
console.log(`${NATIVE_TOOL_EFFECTS.length} native classification rows, ${inventory.records.length} exact sites; changed call rejected`)
const run=spawnSync(process.execPath,['--test',at('../test/native-content.test.mjs'),at('../test/native-030.test.mjs'),at('../test/session-data.test.mjs'),at('../test/agent-tool-set.test.mjs')],{stdio:'inherit',windowsHide:true,timeout:60000,env:{...process.env,BBFF_NATIVE_RELEASE_CHECK:'1'}})
if(run.error)throw run.error
process.exitCode=run.status??1
