#!/usr/bin/env node
/** Real release tooling regression checks using an owned artifact directory. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

const [commit, output, ...extra] = process.argv.slice(2)
const npm = process.env.npm_execpath
assert.ok(commit && /^[0-9a-f]{7,64}$/.test(commit) && output && isAbsolute(output) && npm && isAbsolute(npm) && extra.length===0,
  'Use node with npm_execpath set to the pinned npm CLI: node scripts/test-pack-release.mjs <commit> <existing absolute artifact directory>')
const repo = realpathSync(fileURLToPath(new URL('..',import.meta.url)))
const dir = realpathSync(output)
assert.ok(dir !== parse(dir).root && dir !== repo && statSync(dir).isDirectory(), 'Choose a dedicated artifact directory')
const area = mkdtempSync(join(dir,'bbff-pack-test-'))
const tool = join(repo,'scripts','pack-release.mjs')
for (const cfg of ['user.npmrc','global.npmrc']) writeFileSync(join(area,cfg),'',{flag:'wx'})
const env = {...process.env, npm_execpath:npm, NPM_CONFIG_USERCONFIG:join(area,'user.npmrc'), NPM_CONFIG_GLOBALCONFIG:join(area,'global.npmrc'), npm_config_cache:join(area,'cache'), TEMP:area, TMP:area, TMPDIR:area}
const run = (...args) => spawnSync(process.execPath,[tool,...args],{cwd:repo,env,encoding:'utf8',timeout:120000,windowsHide:true})
function pack(mask) {
  const dest = join(area,mask.toString(8)); mkdirSync(dest)
  const previous = process.platform === 'win32' ? null : process.umask(mask)
  let result
  try { result = run('pack','hub',commit,dest) }
  finally { if (previous !== null) process.umask(previous) }
  assert.equal(result.status,0,result.stderr || result.error?.message)
  return JSON.parse(result.stdout).archive
}
const a = pack(0o022), b = pack(0o077)
const portable = readFileSync(a)
assert.ok(portable.equals(readFileSync(b)), 'restrictive umask changed the entire npm archive')
assert.equal(run('verify','hub',commit,b).status,0,'canonical archive rejected')

const changedOs = Buffer.from(portable); changedOs[9]=3
const wrongGzip = join(area,'wrong-gzip.tgz'); writeFileSync(wrongGzip,changedOs,{flag:'wx'})
const badGzip = run('verify','hub',commit,wrongGzip)
assert.notEqual(badGzip.status,0); assert.match(badGzip.stderr,/noncanonical npm archive compression or gzip metadata/)

const raw = gunzipSync(portable); const header = raw.subarray(0,512)
assert.equal(header[156],0x30,'expected an ordinary npm tar header')
header.write('000600 \0',100,8,'ascii'); header.fill(0x20,148,156)
const checksum = header.reduce((sum,x)=>sum+x,0)
header.write(checksum.toString(8).padStart(6,'0')+' \0',148,8,'ascii')
const changedMode = gzipSync(raw,{level:9}); changedMode[9]=255
const wrongMode = join(area,'wrong-mode.tgz'); writeFileSync(wrongMode,changedMode,{flag:'wx'})
const badMode = run('verify','hub',commit,wrongMode)
assert.notEqual(badMode.status,0); assert.match(badMode.stderr,/noncanonical npm tar member mode/)
console.log('Canonical pack determinism and tar/gzip rejection checks passed.')
