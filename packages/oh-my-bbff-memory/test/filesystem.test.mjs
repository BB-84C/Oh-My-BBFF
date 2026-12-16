import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join, parse, resolve, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dreamingPaths } from '../lib/dreaming/state.js'
import { commitStage, stageChange, readStageManifest } from '../lib/dreaming/changes.js'
import { applyRevert, historyPage, previewRevert } from '../lib/dreaming/history.js'
import { registerMemoryTools } from '../lib/memory-tools.js'
import { createMemoryInjection } from '../lib/injection.js'
import { createSessionReadCache } from '../lib/session-reads.js'
import { normalizeSettings } from '../lib/settings.js'
import { readUtf8Bounded } from '../lib/io.js'
import { candidateInventory } from '../lib/dreaming/candidates.js'
import { createDreamingKernel } from '../lib/dreaming/kernel.js'
import { createDreamToolDefinitions } from '../lib/dream-tools.js'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const base = resolve(process.env.BBFF_TEST_ARTIFACTS || join(repo, '.dsh', 'artifacts', 'memory-filesystem-fixture'))
assert([join('.dsh', 'artifacts', 'memory-filesystem-fixture'), join('.dsh', 'artifacts', 'bbff-test-fixtures', 'p3-memory')].some(path => base.endsWith(path)) && base !== parse(base).root, 'Use a task-owned artifact tree.')
function fixture(t) {
  fs.mkdirSync(base, { recursive: true })
  const scratch = fs.mkdtempSync(join(base, 'fixture-'))
  t.after(() => {
    const rel = relative(base, scratch)
    assert(rel.startsWith('fixture-') && !isAbsolute(rel) && !rel.includes(parse(scratch).root))
    fs.rmSync(scratch, { recursive: true, force: true })
  })
  const home = join(scratch, 'home'), cwd = join(scratch, 'workspace'), paths = dreamingPaths({ home }), dir = join(cwd, '.dsh', 'memory')
  fs.mkdirSync(dir, { recursive: true })
  const local = file => join(dir, file)
  const stage = (runId, file, content) => stageChange({ paths, runId, file, content, scope: 'workspace', workspaceDir: cwd, reason: 'Fixture transaction', evidence: 'Fixture user evidence', now: 1000 })
  return { paths, cwd, dir, local, stage }
}
const fault = (code, syscall = 'rename') => Object.assign(new Error(`fixture ${syscall}: ${code}`), { code, syscall })
const originalRename = fs.renameSync
function splitVolumes(f) {
  return (from, to) => {
    const inner = path => {
      const rel = relative(f.cwd, path)
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/'))
    }
    if (inner(from) !== inner(to)) throw fault('EXDEV')
    return originalRename(from, to)
  }
}
function toolSurface(f) {
  const defs = new Map(), ctx = { get: name => name === 'tools' ? { register: tool => defs.set(tool.name, tool) } : undefined }
  registerMemoryTools(ctx, { dshHome: f.paths.home, resolveRoot: () => ({ rootSessionId: 'fixture-root', cwd: f.cwd, resolved: true, cached: false }) })
  const exec = { agent: { id: 'fixture-root', session: { header: { id: 'fixture-root', cwd: f.cwd, isSeeded: false } } } }
  return (name, args) => defs.get(name).execute(args, exec)
}
function mockFs(t, key, replacement) {
  const original = fs[key]
  fs[key] = replacement
  syncBuiltinESMExports()
  t.after(() => { fs[key] = original; syncBuiltinESMExports() })
}
const original = Buffer.from('# 示例\r\nBefore 🌙\n')

for (const changed of ['lease', 'review']) test(`Dreaming commit fences a changed ${changed} after publication without overwriting the successor checkpoint`, async t => {
  const { paths } = fixture(t), kernel = createDreamingKernel({ paths })
  const agent = { id: 'fixture-resident' }, file = join(paths.memoryRoot, 'published.md')
  kernel.stage({ runId: 'retiring-review', file: 'published.md', content: '# Old review publication', reason: 'Fixture', evidence: 'Fixture' })
  let holder = true, successor
  const commit = createDreamToolDefinitions({ kernel, lease: { describe: () => ({ holder }) }, authorize: current => current === agent }).find(tool => tool.name === 'dream_commit')
  const writeFile = fs.writeFileSync
  mockFs(t, 'writeFileSync', (path, ...args) => {
    writeFile(path, ...args)
    if (path !== paths.changelogPath) return
    assert.equal(fs.readFileSync(file, 'utf8'), '# Old review publication')
    // Interleave after the final content and changelog writes, while the mutation
    // lock is still held. A lease-only loss also must not advance the checkpoint.
    const state = kernel.readState().state
    if (changed === 'lease') holder = false
    kernel.write({ ...state, checkpoint: { at: 123, sessions: { native: { cursor: 9, byteOffset: 4, complete: false } } },
      ...(changed === 'review' ? { activeRun: { ...state.activeRun, runId: 'successor-review' } } : {}),
    })
    successor = fs.readFileSync(paths.statePath)
  })
  await assert.rejects(commit.execute({}, { agent }), { code: 'dreaming-stale-lease', message: /lease or review identity changed/i })
  assert.ok(successor, 'the publication interleaving executed')
  assert.deepEqual(fs.readFileSync(paths.statePath), successor)
  assert.equal(readStageManifest({ paths, runId: 'retiring-review' }).ops.length, 1, 'old stage remains for recovery')
})

test('legacy JSON mutation lock reports the recorded PID and preserves every byte', async t => {
  const f = fixture(t), path = join(f.paths.dreamingRoot, 'mutation.lock'), tool = toolSurface(f)
  fs.mkdirSync(f.paths.dreamingRoot, { recursive: true })
  const record = JSON.stringify({ token: 'legacy-fixture-token', pid: 123456, at: 2000 }) + '\n'
  fs.writeFileSync(path, record)
  const args = { scope: 'workspace', file: 'locked.md', content: 'blocked' }, preview = await tool('memory_write', args)
  await assert.rejects(tool('memory_write', { ...args, apply: true, previewToken: preview.previewToken }), error => {
    assert.equal(error.code, 'memory-legacy-mutation-lock')
    assert.ok(error.message.includes(path))
    assert.match(error.message, /PID 123456/)
    assert.match(error.message, /stop every DSH process.*confirm.*has exited.*delete only/i)
    return true
  })
  assert.equal(fs.readFileSync(path, 'utf8'), record)
  assert.equal(fs.existsSync(f.local('locked.md')), false)
  assert.equal(fs.existsSync(f.paths.changelogPath), false)
})

test('candidate inventory cannot see a proposal before atomic publication', async t => {
  const f = fixture(t), tool = toolSurface(f), rename = fsPromises.rename
  let observed = false
  fsPromises.rename = async (from, to) => {
    if (to.startsWith(f.paths.candidateRoot + (process.platform === 'win32' ? '\\' : '/'))) {
      observed = true
      assert.ok(from.endsWith('.tmp') && to.endsWith('.md'))
      assert.equal(fs.existsSync(to), false)
      assert.equal(candidateInventory({ paths: f.paths }).total, 0)
      assert.match(fs.readFileSync(from, 'utf8'), /synthetic proposal/)
    }
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    const proposal = await tool('memory_candidate', { scope: 'workspace', text: 'synthetic proposal' })
    assert.equal(observed, true, 'candidate should publish via sibling rename')
    assert.equal(candidateInventory({ paths: f.paths }).items[0].path, proposal.path)
  } finally { fsPromises.rename = rename;syncBuiltinESMExports() }
})

test('memory_delete applies across volumes and its history restores exact bytes', async t => {
  const f = fixture(t), target = f.local('original.md'), tool = toolSurface(f)
  fs.writeFileSync(target, original)
  mockFs(t, 'renameSync', splitVolumes(f))
  const args = { scope: 'workspace', file: 'original.md' }, preview = await tool('memory_delete', args)
  assert.equal(preview.applied, false)
  assert.deepEqual(fs.readFileSync(target), original)
  const result = await tool('memory_delete', { ...args, apply: true, previewToken: preview.previewToken })
  assert.equal(result.applied, true)
  assert.equal(fs.existsSync(target), false)
  assert.deepEqual(fs.readFileSync(result.archivedTo), original)
  const row = historyPage({ paths: f.paths }).items.find(item => item.transactionId === result.transactionId && item.kind === 'archive')
  assert.ok(row.revertible)
  assert.deepEqual(fs.readFileSync(row.backup), original)
  const revert = previewRevert({ paths: f.paths, id: row.id })
  await applyRevert({ paths: f.paths, id: row.id, now: 3000, expectedCurrentSha: revert.expectedCurrentSha, expectedRestoreSha: revert.expectedRestoreSha })
  assert.deepEqual(fs.readFileSync(target), original)
})

test('Dreaming-style commit rolls back an already cross-volume archived file on a later rename failure', async t => {
  const f = fixture(t), rename = splitVolumes(f), target = f.local('original.md'), second = f.local('second.md')
  fs.writeFileSync(target, original); fs.writeFileSync(second, 'second before')
  f.stage('rollback', 'original.md', null);f.stage('rollback', 'second.md', 'second after')
  const ops = { renameSync(from, to) { if (to === second) throw fault('EPERM');return rename(from, to) } }
  await assert.rejects(() => commitStage({ paths: f.paths, runId: 'rollback', now: 2000, fsOps: ops }), error => {
    assert.deepEqual(error.recovery?.rollback, [{ file: 'original.md', restored: true }])
    const journal = JSON.parse(fs.readFileSync(error.recovery.journalPath, 'utf8'))
    assert.equal(journal.status, 'rolled-back')
    assert.deepEqual(fs.readFileSync(journal.operations[0].backup), original)
    return /fixture rename: EPERM/.test(error.message)
  })
  assert.deepEqual(fs.readFileSync(target), original)
  assert.equal(fs.readFileSync(second, 'utf8'), 'second before')
  assert.equal(readStageManifest({ paths: f.paths, runId: 'rollback' }).ops.length, 2)
  assert.equal(historyPage({ paths: f.paths }).items.length, 0)
  assert.equal((await commitStage({ paths: f.paths, runId: 'rollback', now: 3000, fsOps: { renameSync: rename } })).archived.length, 1)
})

test('archive fallback detects corrupt bytes before source unlink', async t => {
  const f = fixture(t), target = f.local('original.md'), rename = splitVolumes(f)
  fs.writeFileSync(target, original);f.stage('corruption', 'original.md', null)
  const ops = { renameSync: rename, fsyncSync(fd) { fs.writeSync(fd, Buffer.from('!'), 0, 1, 0);fs.fsyncSync(fd) }, unlinkSync(path) { assert.notEqual(path, target, 'never unlink original on verification failure');fs.unlinkSync(path) } }
  await assert.rejects(() => commitStage({ paths: f.paths, runId: 'corruption', now: 2000, fsOps: ops }), /archive copy verification failed/i)
  assert.deepEqual(fs.readFileSync(target), original)
  assert.equal(readStageManifest({ paths: f.paths, runId: 'corruption' }).ops.length, 1)
  assert.equal(historyPage({ paths: f.paths }).items.length, 0)
  assert.equal(fs.readdirSync(f.paths.archiveRoot, { recursive: true }).some(entry => /\.md$|\.tmp$/.test(entry)), false)
})

test('archive fallback refuses to unlink a source edited during the copy', async t => {
  const f = fixture(t), target = f.local('original.md'), rename = splitVolumes(f)
  fs.writeFileSync(target, original);f.stage('changed', 'original.md', null)
  const ops = { renameSync: rename, fsyncSync(fd) { fs.fsyncSync(fd);fs.writeFileSync(target, 'external edit') } }
  await assert.rejects(() => commitStage({ paths: f.paths, runId: 'changed', now: 2000, fsOps: ops }), /source changed during archive copy/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'external edit')
  assert.equal(readStageManifest({ paths: f.paths, runId: 'changed' }).ops.length, 1)
  assert.equal(historyPage({ paths: f.paths }).items.length, 0)
})

test('archiving a read-only legacy workspace file preserves its bytes and writes a canonical shadow', async t => {
  const f = fixture(t), legacy = join(f.cwd, '.agent', 'memory'), target = join(legacy, 'legacy.md')
  fs.mkdirSync(legacy, { recursive: true });fs.writeFileSync(target, original)
  f.stage('compatibility', 'legacy.md', null)
  const result = await commitStage({ paths: f.paths, runId: 'compatibility', now: 2000, fsOps: { renameSync: splitVolumes(f) } })
  assert.equal(result.archived[0].shadowArchive, true)
  assert.deepEqual(fs.readFileSync(target), original)
  assert.deepEqual(fs.readFileSync(result.archived[0].archivedTo), original)
  assert.ok(fs.existsSync(f.local('legacy.md')))
})

test('archive fallback leaves live source intact when Windows refuses unlink after verified copy', async t => {
  const f = fixture(t), target = f.local('original.md'), rename = splitVolumes(f)
  fs.writeFileSync(target, original);f.stage('locked', 'original.md', null)
  const ops = { renameSync: rename, unlinkSync(path) { if (path === target) throw fault('EPERM', 'unlink');fs.unlinkSync(path) } }
  await assert.rejects(() => commitStage({ paths: f.paths, runId: 'locked', now: 2000, fsOps: ops }), error => {
    const journal = JSON.parse(fs.readFileSync(error.recovery.journalPath, 'utf8'))
    assert.equal(journal.status, 'rolled-back')
    assert.deepEqual(fs.readFileSync(journal.operations[0].archivedTo), original)
    return /fixture unlink: EPERM/.test(error.message)
  })
  assert.deepEqual(fs.readFileSync(target), original)
  assert.equal(readStageManifest({ paths: f.paths, runId: 'locked' }).ops.length, 1)
  assert.equal(historyPage({ paths: f.paths }).items.length, 0)
})

test('routed planning, inventory, read and search release Markdown descriptors during 100 iterations', async t => {
  const f = fixture(t), tool = toolSurface(f), file = 'fixture.md', target = f.local(file)
  const openSync = fs.openSync, closeSync = fs.closeSync, live = new Set();let acquired = 0
  mockFs(t, 'openSync', (path, ...args) => { const fd = openSync(path, ...args);if (path === target) { live.add(fd);acquired++ }return fd })
  mockFs(t, 'closeSync', fd => { const value = closeSync(fd);live.delete(fd);return value })
  const settings = normalizeSettings({ defaultMode: 'routed', budgetFixedBytes: 8192, budgetMode: 'fixed' })
  const injection = createMemoryInjection({ ctx: { get() {} }, home: f.paths.home, globalDir: f.paths.memoryRoot, getSettings: () => settings, resolveRoot: () => ({ rootSessionId: 'fixture-root', cwd: f.cwd, resolved: true }), getToggles: () => ({}), tokenCounter: { countBatch: async () => ({ tokens: 0 }), basis: () => ({ available: true }), metrics: () => ({}) } })
  for (let i = 1; i <= 100; i++) {
    const text = '# Zirconium\nA zirconium fixture ' + '.'.repeat(i) + '\n'
    fs.writeFileSync(target, text)
    const plan = await injection.plan({ sessionId: 'fixture-root', queryTexts: ['zirconium'] })
    assert.ok(plan.route.matches.some(row => row.file === file))
    assert.equal((await tool('memory_list', { scope: 'workspace' })).counts.workspace, 1)
    assert.equal((await tool('memory_read', { scope: 'workspace', file })).content, text)
    assert.ok((await tool('memory_search', { query: 'zirconium' })).hits.some(row => row.file === file))
    assert.equal(live.size, 0)
  }
  assert.ok(acquired >= 400)
  mockFs(t, 'readSync', () => { throw fault('EIO', 'read') })
  assert.throws(() => readUtf8Bounded(target, 128), /EIO/)
  assert.equal(live.size, 0, 'failed read releases the OS descriptor')
})

test('disposing Memory while a pending native session observation resolves releases the observation', async () => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers(), agent = { id: 'fixture', session: { seq: 0 } }
  let active = 0
  const cache = createSessionReadCache({ get(name) { if (name === 'agents') return { get: () => agent };if (name === 'sessionQuery') return { observeSession() { entered.resolve();return pending.promise } } } })
  const run = cache.read(agent.id)
  await entered.promise
  cache.dispose()
  active++
  pending.resolve({ source: 'live', cursor: -1, events: [], [Symbol.dispose]() { active-- } })
  await assert.rejects(run, /disposed/)
  assert.equal(active, 0, 'dispose must release a just-acquired observation even if no events were read')
})
