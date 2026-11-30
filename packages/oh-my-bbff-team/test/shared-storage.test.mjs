import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const worker = fileURLToPath(new URL('./shared-storage-worker.mjs', import.meta.url))
const workspace = resolve(dirname(worker), '../../../..')
const scratch = join(workspace, '.dsh', 'artifacts', 'next-gen-hub', 'multi-profile', 'team')
function fixture(t) {
  mkdirSync(scratch, { recursive: true })
  const home = mkdtempSync(join(scratch, 'process-test-'))
  const dir = join(home, 'oh-my-bbff-team')
  mkdirSync(dir)
  const children = []
  t.after(async () => {
    await Promise.all(children.map(({ proc, exited }) => {
      if (proc.connected) proc.disconnect()
      return exited
    }))
    assert.match(relative(scratch, home), /^process-test-[A-Za-z0-9]+$/)
    rmSync(home, { recursive: true })
  })
  async function start(tag, limit = 100) {
    const proc = fork(worker, [home, tag, String(limit)], { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const exited = once(proc, 'exit'), requests = new Map(), events = new Map()
    children.push({ proc, exited })
    let next = 0
    proc.on('message', message => {
      if (message.event) { events.get(message.event)?.(message); return }
      const pending = requests.get(message.id)
      requests.delete(message.id)
      if (message.error) pending?.reject(new Error(message.error))
      else pending?.resolve(message.value)
    })
    proc.on('exit', () => { for (const { reject } of requests.values()) reject(new Error(tag + ' unexpectedly exited')) })
    const event = name => new Promise(resolve => events.set(name, resolve))
    const ready = await Promise.race([event('ready'), exited.then(() => { throw new Error(tag + ' did not start') })])
    const call = (op, value) => new Promise((resolve, reject) => { const id = ++next; requests.set(id, { resolve, reject }); proc.send({ id, op, value }) })
    return { pid: ready.pid, event, call, async close() { await call('close'); assert.deepEqual(await exited, [0, null]) } }
  }
  return { dir, start }
}

const opts = { timeout: 15000 }
const patch = settings => ({ op: 'patch-settings', settings })
const rolesBefore = '{ "version": 3, "roles": [], "remove": [] }\n'

test('configuration preflight serializes a peer stage; stale stages are refused and exact old bytes survive in history', opts, async t => {
  const { dir, start } = fixture(t)
  writeFileSync(join(dir,'roles.json'), rolesBefore)
  const [a,b] = await Promise.all([start('A'), start('B')])
  assert.notEqual(a.pid, b.pid)
  const role = await a.call('stage', { op: 'patch-role', id: 'fixer', patch: { models: [{ label: 'fixture', provider: 'fixture', model: 'fixture', use: 'Only in this test' }] } })
  const stale = await b.call('stage', patch({ activityDefaultLimit: 23 }))
  const validating = a.event('validating')
  const first = a.call('holdCommit', role.id)
  await validating
  const peer = b.call('update', patch({ reportExcerptChars: 357 }))
  const early = await Promise.race([peer.then(() => true, () => true), delay(350, false)])
  await a.call('release')
  const outcome = await Promise.allSettled([first, peer])
  assert.equal(early, false, 'peer stage entered while config validation was still in progress')
  assert.deepEqual(outcome.map(value => value.status), ['fulfilled', 'fulfilled'])
  await assert.rejects(b.call('commit', stale.id), /configuration changed since stage/i)
  const roleSnapshot = outcome[0].value.entry.files[0].snapshot
  assert.equal(readFileSync(join(dir,'.history',roleSnapshot),'utf8'), rolesBefore)
  await Promise.all([a.close(),b.close()])
  const restarted = await start('restart')
  const view = await restarted.call('config')
  assert.equal(view.settings.reportExcerptChars, 357)
  assert.equal(view.settings.activityDefaultLimit, 10)
  assert.equal(view.roles.roles[0].models[0].model, 'fixture')
  assert.deepEqual(view.history, [outcome[1].value.id, role.id])
  await restarted.close()
})

test('both warm Team processes merge disjoint bindings, modes, pending work and report excerpts, visible immediately and after restart', opts, async t => {
  const { dir, start } = fixture(t)
  const [a,b] = await Promise.all([start('A'), start('B')])
  await Promise.all([a.call('view'), b.call('view')])
  await b.call('write')
  await a.call('write')
  const state = await b.call('view')
  const compaction = JSON.parse(readFileSync(join(dir,'compaction-pending.json'),'utf8'))
  assert.deepEqual({ bindings: state.bindings, modes: state.modes, reports: state.reports, pending: Object.keys(compaction.pending).sort() }, { bindings: ['A','B'], modes: ['off','off'], reports: ['A','B'], pending: ['A','B'] })
  await Promise.all([a.close(),b.close()])
  const restarted = await start('restart')
  const after = await restarted.call('view')
  assert.deepEqual({ bindings: after.bindings, modes: after.modes, reports: after.reports }, { bindings: ['A','B'], modes: ['off','off'], reports: ['A','B'] })
  await restarted.close()
})

test('a limit of one cannot evict a live peer binding or its root mode', opts, async t => {
  const { start } = fixture(t)
  const b = await start('B', 1)
  await b.call('write') // B still alive and its active binding is older than the next one
  const a = await start('A', 1)
  await a.call('write')
  const state = await a.call('view')
  assert.deepEqual(state.bindings, ['A','B'])
  assert.deepEqual(state.modes, ['off','off'])
  assert.equal(state.retention.overTarget, 1)
  assert.equal(state.retention.evicted, 0)
  await Promise.all([a.close(),b.close()])
})

test('ledger rejects unknown schema without replacing the real files held open by a peer', opts, async t => {
  const { dir, start } = fixture(t)
  const a = await start('A')
  await a.call('sqliteHold', 99)
  const paths = ['ledger.sqlite','ledger.sqlite-wal','ledger.sqlite-shm'].map(name => join(dir,name))
  // SQLite readers legitimately change WAL-index read marks. The DB/WAL bytes
  // and all three file identities must remain unchanged while A still owns them.
  const fingerprint = () => paths.map((path, i) => ({ identity: statSync(path,{bigint:true}).ino, ...(i<2?{bytes:readFileSync(path)}:{}) }))
  const before = fingerprint()
  const b = await start('B')
  const result = await b.call('sqlitePeer')
  assert.equal(result.flushed, false, 'unknown schema must not be rebuilt, even if the OS permits unlinking')
  assert.match(result.diagnostics.lastError, /unknown ledger identity or schema/i)
  assert.deepEqual(fingerprint(), before)
  assert.equal(await a.call('sqliteRead'), 'peer retained')
  await Promise.all([a.close(),b.close()])
})

test('SQLite busy defers first initialization until the competing writer releases', opts, async t => {
  const { dir, start } = fixture(t)
  const [a,b] = await Promise.all([start('A'),start('B')])
  await a.call('sqliteLock')
  const db = join(dir,'ledger.sqlite'), inode = statSync(db,{bigint:true}).ino
  const busy = await b.call('sqlitePeer')
  assert.equal(busy.flushed,false)
  assert.ok(busy.diagnostics.busy > 0)
  assert.equal(busy.diagnostics.queued,1)
  assert.equal(statSync(db,{bigint:true}).ino,inode)
  await a.call('sqliteUnlock')
  await delay(300) // Team’s documented retry window. The queued patch must survive it.
  const written = await b.call('sqlitePeer')
  assert.equal(written.flushed,true)
  assert.equal(written.row.name,'B')
  assert.equal(statSync(db,{bigint:true}).ino,inode)
  await Promise.all([a.close(),b.close()])
})

test('legacy import replans after a concurrent live report and time repair preserves its bytes', opts, async t => {
  const { dir, start } = fixture(t)
  const [a,b] = await Promise.all([start('A'),start('B')])
  writeFileSync(join(dir,'report-import.json'),JSON.stringify({ version:1, source:{kind:'normalized-team-roster',version:'0.5.4'}, apply:true,
    backupDirectory:join(dir,'backups'), members:[{id:'B',lastReport:'Old B'},{id:'legacy',lastReport:'Old legacy'}] }))
  const lookup = a.event('import-header'), importing = a.call('importReports')
  await lookup
  await b.call('write')
  const file=join(dir,'report-checkpoints.json'), liveBytes=readFileSync(file)
  await a.call('releaseHeader')
  const imported=await importing
  assert.equal(imported.status,'ready',imported.reason)
  assert.deepEqual(imported.added,['legacy'])
  assert.deepEqual(readFileSync(imported.backup.path),liveBytes)
  assert.equal((await b.call('report','B')).report.text,'Report B')
  assert.equal((await b.call('report','legacy')).timestamp,null)
  const fixing=await a.call('fixReport','legacy')
  assert.equal(fixing.recordBytesPreserved,true)
  assert.equal((await b.call('report','legacy')).timestamp,'2025-01-02T00:00:00.000Z')
  assert.equal((await b.call('report','B')).report.text,'Report B')
  await Promise.all([a.close(),b.close()])
})
