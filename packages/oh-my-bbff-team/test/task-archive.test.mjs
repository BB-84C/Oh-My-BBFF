import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import {
  archiveEntry, archiveReminder, archiveSegment, bucketCount, createTaskArchiveStore,
  effectiveTaskLimit, NATIVE_TASK_LIMIT, parseArchive, planArchive, queryArchive,
  reconcilePending, runArchive, setupTaskArchive, TASK_ARCHIVE_LIMIT,
} from '../lib/task-archive.js'
import { artifactsRoot, artifactsTemp } from './scratch.mjs'

const scratch = artifactsRoot('team-task-archive')
const ROOT = 'session-fixture-root'
const opts = { timeout: 20000 }

function fixture(t, name = 'archive-') {
  const home = artifactsTemp('team-task-archive', name)
  t.after(() => { assert.match(relative(scratch, home), /^[a-z][a-z-]*-[a-z0-9]+$/i); rmSync(home, { recursive: true }) })
  return { home, directory: join(home, 'task-archive') }
}

/** In-memory stand-in for the native service, including its refusal codes. */
function nativeBoard(rows) {
  const tasks = new Map(rows.map(row => [row.id, {
    id: row.id, revision: row.revision ?? 1, subject: row.subject ?? row.id, description: row.description ?? ('about ' + row.id),
    status: row.status ?? 'completed', blockedBy: [...(row.blockedBy ?? [])], writeScopes: [], ready: true, writeScopeWarnings: [],
    ...(row.ownerId === undefined ? {} : { ownerId: row.ownerId }), ...(row.ownerName === undefined ? {} : { ownerName: row.ownerName }),
  }]))
  const fail = (code, message) => Object.assign(new Error(message), { code })
  return {
    tasks,
    listTasks() { return [...tasks.values()].filter(task => task.status !== 'deleted') },
    getTask(id) {
      const task = tasks.get(String(id))
      if (!task) throw fail('TEAM_TASK_NOT_FOUND', 'missing ' + id)
      return task
    },
    updateTask(_caller, request) {
      const task = tasks.get(String(request.taskId))
      if (!task) throw fail('TEAM_TASK_NOT_FOUND', 'missing ' + request.taskId)
      if (task.revision !== request.expectedRevision) throw fail('TEAM_TASK_STALE_REVISION', 'stale ' + request.taskId)
      if (task.status === 'deleted') throw fail('TEAM_TASK_DELETED', 'deleted ' + request.taskId)
      if (request.action !== 'delete') throw fail('TEAM_TASK_INVALID_TRANSITION', 'unsupported action')
      const dependent = [...tasks.values()].find(row => row.status !== 'deleted' && row.id !== task.id && row.blockedBy.includes(task.id))
      if (dependent) throw fail('TEAM_TASK_HAS_DEPENDENTS', 'blocked by ' + dependent.id)
      const next = { ...task, status: 'deleted', revision: task.revision + 1 }
      tasks.set(task.id, next)
      return next
    },
  }
}

/** Run one archive pass against the in-memory board through the real on-disk store. */
async function run(board, store, { taskIds = null, allCompleted = false, dryRun = false, remove, read, wrap } = {}) {
  const team = await store.openTeam(ROOT)
  if (wrap) wrap(team)
  return runArchive({
    tasks: board.listTasks(), taskIds, allCompleted, dryRun, team,
    teamId: ROOT, rootSessionId: ROOT, archivedBy: 'lead', archivedBySessionId: 'session-root',
    remove: remove ?? ((id, revision) => board.updateTask(null, { taskId: id, expectedRevision: revision, action: 'delete' })),
    read: read ?? (id => board.getTask(id)),
    now: () => '2026-12-09T12:00:00.000Z',
  })
}

const ids = plan => plan.order.map(task => task.id)

/**
 * Minimal host fixture: registers the archive tools and the reminder context for
 * one Lead plus its member/child agents, backed by the real archive store.
 */
function archiveHarness({ directory, tasks, rootId }) {
  const attached = new Map()
  let teamEnabled = true
  const root = { id: rootId, session: { header: { id: rootId, version: 4 } } }
  const identities = new Map([[rootId, root]])
  const agents = {
    get: id => identities.get(String(id)),
    list: () => [...identities.values()],
  }
  const service = {
    isEnabled: () => teamEnabled,
    listTasks: () => tasks,
    getTask: id => {
      const task = tasks.find(row => row.id === String(id))
      if (!task) throw Object.assign(new Error('missing ' + id), { code: 'TEAM_TASK_NOT_FOUND' })
      return task
    },
    updateTask: () => { throw new Error('fixture board is read-only here') },
  }
  const loader = { entries: () => [{ options: { id: 'agent-team', name: '@deepseek-ai/dsh-agent-team', config: { maxTasks: 10000 } } }] }
  const services = { agentTeams: service, agents, loader }
  const ctx = {
    on(name, handler) { const list = attached.get('on:' + name) ?? []; list.push(handler); attached.set('on:' + name, list) },
    effect(handler) { const dispose = handler(); return typeof dispose === 'function' ? dispose : () => {} },
    logger: { warn() {} },
    get: name => services[name],
  }
  const archive = setupTaskArchive(ctx, {
    directory,
    get: ctx.get,
    tree: { leadOf: () => root, nameOf: agent => agent.id === rootId ? 'lead' : String(agent.id) },
    getTeamSettings: () => ({ superagentYield: 'off' }),
    isLead: agent => String(agent.id) === rootId,
    logger: null,
  })
  const syncs = new Map()
  return {
    root,
    tools: new Map(archive.tools.map(tool => [tool.name, tool])),
    dispose: () => archive.dispose(),
    setTeamEnabled: value => { teamEnabled = value },
    /** Attach the Lead reminder context through the same `agent.ctx` seam DSH uses. */
    sync(agent) {
      const state = { definition: null }
      agent.ctx = {
        get: name => name === 'systemPrompt'
          ? { context(definition) { state.definition = definition; return () => { state.definition = null } } }
          : undefined,
      }
      syncs.set(String(agent.id), state)
      archive.sync(agent)
      return state
    },
    reminder(agent) {
      const state = syncs.get(String(agent.id))
      if (!state?.definition) throw new Error('no reminder context registered for ' + agent.id)
      return state.definition.text({ scope: agent })
    },
    member(id, parentId = rootId) {
      const agent = { id, session: { header: { id, parentId, version: 4 } } }
      identities.set(id, agent)
      return agent
    },
  }
}

test('dependents leave before their blockers', opts, () => {
  const tasks = [
    { id: 'task-1', status: 'completed', blockedBy: [] },
    { id: 'task-2', status: 'completed', blockedBy: ['task-1'] },
    { id: 'task-3', status: 'completed', blockedBy: ['task-2'] },
    { id: 'task-4', status: 'completed', blockedBy: [] },
  ]
  assert.deepEqual(ids(planArchive(tasks, { allCompleted: true })), ['task-3', 'task-4', 'task-2', 'task-1'])
  assert.deepEqual(planArchive(tasks, { allCompleted: true }).skipped, [])
})

test('a task that a non-selected task depends on is skipped with that reason', opts, () => {
  const tasks = [
    { id: 'task-1', status: 'completed', blockedBy: [] },
    { id: 'task-2', status: 'completed', blockedBy: ['task-1'] },
    { id: 'task-3', status: 'in_progress', blockedBy: ['task-1'] },
  ]
  const plan = planArchive(tasks, { taskIds: ['task-1', 'task-2'] })
  assert.deepEqual(ids(plan), ['task-2'])
  assert.deepEqual(plan.skipped, [{ id: 'task-1', reason: 'still-blocks:task-3' }])
})

test('a skipped dependent keeps its own blockers on the board', opts, () => {
  const tasks = [
    { id: 'task-1', status: 'completed', blockedBy: [] },
    { id: 'task-2', status: 'completed', blockedBy: ['task-1'] },
    { id: 'task-3', status: 'pending', blockedBy: ['task-2'] },
  ]
  const plan = planArchive(tasks, { taskIds: ['task-1', 'task-2'] })
  assert.deepEqual(ids(plan), [])
  assert.deepEqual(plan.skipped, [{ id: 'task-2', reason: 'still-blocks:task-3' }, { id: 'task-1', reason: 'still-blocks:task-2' }])
})

test('only completed, existing tasks are selected', opts, () => {
  const tasks = [
    { id: 'task-1', status: 'pending' },
    { id: 'task-2', status: 'in_progress' },
    { id: 'task-3', status: 'completed' },
  ]
  const explicit = planArchive(tasks, { taskIds: ['task-1', 'task-2', 'task-3', 'task-9', 'task-3'] })
  assert.deepEqual(ids(explicit), ['task-3'])
  assert.deepEqual(explicit.skipped.map(row => row.reason), ['not-completed', 'not-completed', 'not-found-or-deleted'])
  assert.deepEqual(ids(planArchive(tasks, { allCompleted: true })), ['task-3'])
})

test('archiving writes a durable snapshot before it deletes, and is idempotent', opts, async t => {
  const { directory } = fixture(t)
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([
    { id: 'task-1', status: 'completed', blockedBy: [] },
    { id: 'task-2', status: 'completed', blockedBy: ['task-1'] },
  ])
  const first = await run(board, store, { allCompleted: true, remove: (id, revision) => {
    const body = readFileSync(store.fileOf(ROOT), 'utf8')
    assert.match(body, new RegExp('"type":"pending".*"taskId":"' + id + '"'), 'the pending record must be on disk before the delete of ' + id)
    if (id === 'task-2') assert.match(body, /"taskId":"task-2"/)
    return board.updateTask(null, { taskId: id, expectedRevision: revision, action: 'delete' })
  } })
  assert.deepEqual(first.archived, ['task-2', 'task-1'])
  assert.deepEqual(board.listTasks(), [])
  const second = await run(board, store, { allCompleted: true })
  assert.deepEqual(second.archived, [])
  assert.deepEqual(second.skipped, [], 'already-archived tasks left the board')
  const explicit = await run(board, store, { taskIds: ['task-1', 'task-2'] })
  assert.deepEqual(explicit.skipped, [{ id: 'task-1', reason: 'not-found-or-deleted' }, { id: 'task-2', reason: 'not-found-or-deleted' }])
  const entries = (await store.readTeam(ROOT)).entries()
  assert.equal(entries.size, 2, 'a rerun never duplicates an archived record')
  assert.equal(entries.get('task-2').subject, 'task-2')
  assert.equal(entries.get('task-2').archivedBy, 'lead')
  assert.equal(entries.get('task-2').teamId, ROOT)
  assert.ok(entries.get('task-2').confirmedAt)
})

test('archive stops queuing new rows on the first unauthorized native delete', opts, async t => {
  const { directory } = fixture(t)
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }, { id: 'task-2', status: 'completed' }])
  const calls = []
  const result = await run(board, store, { allCompleted: true, remove(id) {
    calls.push(id)
    throw Object.assign(new Error('authority withdrawn'), { code: 'TEAM_TASK_UNAUTHORIZED' })
  } })
  assert.deepEqual(calls, ['task-1'])
  assert.deepEqual(result.archived, [])
  assert.equal(result.skipped.length, 1)
  assert.deepEqual(result.notAttempted, ['task-2'])
  assert.doesNotMatch(readFileSync(store.fileOf(ROOT), 'utf8'), /task-2/)
})

test('a live task with an existing archive record is archivable again, last record wins', opts, async t => {
  const { directory } = fixture(t)
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  const seed = await store.openTeam(ROOT)
  const seedEntry = archiveEntry(board.getTask('task-1'), { teamId: ROOT, rootSessionId: ROOT, archivedBy: 'lead', archivedAt: '2026-12-09T11:00:00.000Z' })
  await seed.appendPending(seedEntry)
  await seed.confirmArchived(seedEntry, 2)
  const result = await run(board, store, { allCompleted: true })
  assert.deepEqual(result.archived, ['task-1'], 'the pool and the archive disagree, so the live task must be archived')
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(board.listTasks(), [])
  const entries = (await store.readTeam(ROOT)).entries()
  assert.equal(entries.size, 1, 'the newer record replaces the older one')
  assert.equal(entries.get('task-1').archivedAt, '2026-12-09T12:00:00.000Z')
})

test('a crash before the delete leaves the task on the board and nothing archived', opts, async t => {
  const { directory } = fixture(t, 'crash-before-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  let deletes = 0
  await assert.rejects(run(board, store, { allCompleted: true, wrap: team => { team.appendPending = () => { throw new Error('disk full') } }, remove: () => { deletes += 1 } }), /disk full/)
  assert.equal(deletes, 0, 'the native delete must not run before the snapshot is durable')
  assert.equal(board.listTasks().length, 1)
  assert.equal((await store.readTeam(ROOT)).entries().size, 0)
})

test('a crash after the delete is reconciled from the tombstone on the next load', opts, async t => {
  const { directory } = fixture(t, 'crash-after-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  await assert.rejects(run(board, store, { allCompleted: true, wrap: team => { let once = true; const confirm = team.confirmArchived; team.confirmArchived = (entry, revision) => { if (once) { once = false; throw new Error('crash after delete') } return confirm(entry, revision) } } }), /crash after delete/)
  assert.deepEqual(board.listTasks(), [], 'the native delete already happened')
  assert.equal((await store.readTeam(ROOT)).entries().size, 0, 'an unconfirmed pending entry is not reported as archived')
  const team = await store.openTeam(ROOT)
  assert.equal(team.pending().length, 1, 'the pending record survived on disk')
  const resolved = await reconcilePending(team, id => board.getTask(id))
  assert.deepEqual(resolved.archived, ['task-1'])
  const entries = (await store.readTeam(ROOT)).entries()
  assert.equal(entries.size, 1)
  assert.equal(entries.get('task-1').subject, 'task-1')
})

test('a live task drops a stale pending entry instead of reporting a duplicate', opts, async t => {
  const { directory } = fixture(t, 'crash-live-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  const team = await store.openTeam(ROOT)
  await team.appendPending(archiveEntry(board.getTask('task-1'), { teamId: ROOT, rootSessionId: ROOT, archivedBy: 'lead', archivedAt: '2026-12-09T12:00:00.000Z' }))
  assert.equal((await store.readTeam(ROOT)).entries().size, 0, 'an unconfirmed pending entry is not archived yet')
  // Crash before the delete: the native task is still live, so the pending entry is dropped.
  const resolved = await reconcilePending(team, id => board.getTask(id))
  assert.deepEqual(resolved.dropped, ['task-1'])
  assert.equal((await store.readTeam(ROOT)).entries().size, 0)
  const retried = await run(board, store, { allCompleted: true })
  assert.deepEqual(retried.archived, ['task-1'])
  assert.equal((await store.readTeam(ROOT)).entries().size, 1, 'exactly one archived record after the retry')
})

test('a revision conflict keeps the task on the board and never becomes an archived entry', opts, async t => {
  const { directory } = fixture(t, 'conflict-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  const refused = await run(board, store, { allCompleted: true, remove: () => { throw Object.assign(new Error('stale'), { code: 'TEAM_TASK_STALE_REVISION' }) } })
  assert.deepEqual(refused.archived, [])
  assert.deepEqual(refused.skipped, [{ id: 'task-1', reason: 'revision-conflict' }])
  assert.equal(board.listTasks().length, 1, 'the task stays on the board')
  assert.equal((await store.readTeam(ROOT)).entries().size, 0)
  const retried = await run(board, store, { allCompleted: true })
  assert.deepEqual(retried.archived, ['task-1'])
  const entries = (await store.readTeam(ROOT)).entries()
  assert.equal(entries.size, 1)
  const lines = readFileSync(store.fileOf(ROOT), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(lines.filter(record => record.type === 'archived').length, 1, 'exactly one archived record for the task')
})

test('an error raised after the native append is confirmed from the tombstone, never discarded', opts, async t => {
  const { directory } = fixture(t, 'persist-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  // The native journal appended the delete and then failed to confirm durability.
  const result = await run(board, store, {
    allCompleted: true,
    remove: (id, revision) => { board.updateTask(null, { taskId: id, expectedRevision: revision, action: 'delete' }); throw Object.assign(new Error('durability unknown'), { code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' }) },
  })
  assert.deepEqual(result.archived, ['task-1'])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(board.listTasks(), [])
  const entries = (await store.readTeam(ROOT)).entries()
  assert.equal(entries.size, 1, 'the tombstoned task keeps its archive record')
  const team = await store.openTeam(ROOT)
  assert.equal(team.pending().length, 0, 'nothing is left pending after the confirmation')
})

test('an unknown outcome with a live task at the same revision is discarded', opts, async t => {
  const { directory } = fixture(t, 'refused-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  const result = await run(board, store, {
    allCompleted: true,
    remove: () => { throw Object.assign(new Error('transport failed before the append'), { code: 'ECONNRESET' }) },
  })
  assert.deepEqual(result.archived, [])
  assert.deepEqual(result.skipped, [{ id: 'task-1', reason: 'ECONNRESET' }])
  assert.equal(board.listTasks().length, 1)
  assert.equal((await store.readTeam(ROOT)).entries().size, 0)
  assert.equal((await store.openTeam(ROOT)).pending().length, 0, 'a same-revision live task proves the delete did not happen')
})

test('an unreadable outcome keeps the pending record for the next reconcile', opts, async t => {
  const { directory } = fixture(t, 'ambiguous-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  const result = await run(board, store, {
    allCompleted: true,
    remove: () => { throw Object.assign(new Error('projection unavailable'), { code: 'TEAM_UNAVAILABLE' }) },
    read: () => { throw Object.assign(new Error('projection unavailable'), { code: 'TEAM_UNAVAILABLE' }) },
  })
  assert.deepEqual(result.archived, [])
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0].reason, /^pending-reconcile:/)
  const team = await store.openTeam(ROOT)
  assert.equal(team.pending().length, 1, 'the durable snapshot waits for a definitive re-read')
  // Later reconcile resolves it: the native task is live, so the pending entry is dropped.
  const resolved = await reconcilePending(team, id => board.getTask(id))
  assert.deepEqual(resolved.dropped, ['task-1'])
  assert.equal((await store.readTeam(ROOT)).entries().size, 0)
})

test('a native dependent refusal is a skip with its reason', opts, async t => {
  const { directory } = fixture(t, 'depend-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  const result = await run(board, store, {
    allCompleted: true,
    remove: () => { throw Object.assign(new Error('blocked by task-9'), { code: 'TEAM_TASK_HAS_DEPENDENTS' }) },
  })
  assert.deepEqual(result.archived, [])
  assert.deepEqual(result.skipped, [{ id: 'task-1', reason: 'has-dependents' }])
  assert.equal(board.listTasks().length, 1, 'the task stays on the board')
  assert.equal((await store.readTeam(ROOT)).entries().size, 0)
})

test('dry_run plans without writing or deleting', opts, async t => {
  const { directory } = fixture(t)
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }, { id: 'task-2', status: 'pending' }])
  const result = await run(board, store, { allCompleted: true, dryRun: true })
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.wouldArchive, ['task-1'])
  assert.deepEqual(result.skipped, [])
  assert.equal(board.listTasks().length, 2)
  assert.equal(existsSync(store.fileOf(ROOT)), false)
})

test('a torn last line is repaired by the next append and never loses it', opts, async t => {
  const { directory } = fixture(t, 'durable-')
  const store = createTaskArchiveStore({ directory })
  const board = nativeBoard([{ id: 'task-1', status: 'completed' }])
  await run(board, store, { allCompleted: true })
  const file = store.fileOf(ROOT)
  writeFileSync(file, readFileSync(file, 'utf8') + '{"version":1,"type":"pend')
  const parsed = parseArchive(readFileSync(file, 'utf8'))
  assert.equal(parsed.damaged, 1)
  assert.equal(parsed.effective.size, 1)
  const board2 = nativeBoard([{ id: 'task-2', status: 'completed' }])
  await run(board2, store, { allCompleted: true })
  const entries = (await store.readTeam(ROOT)).entries()
  assert.deepEqual([...entries.keys()].sort(), ['task-1', 'task-2'], 'the record appended after the torn line is intact')
})

test('query filters by text, owner and date, and pages with a cursor', opts, async t => {
  const { directory } = fixture(t, 'query-')
  const store = createTaskArchiveStore({ directory })
  const team = await store.openTeam(ROOT)
  const rows = [
    ['task-1', 'Alpha migration', 'move the ledger', 'alice', '2026-12-01T10:00:00.000Z'],
    ['task-2', 'Beta review', 'review alpha output', 'bob', '2026-12-02T10:00:00.000Z'],
    ['task-3', 'Gamma cleanup', 'delete stale caches', 'alice', '2026-12-03T10:00:00.000Z'],
    ['task-4', 'Delta docs', 'README pass', 'carol', '2026-12-04T10:00:00.000Z'],
    ['task-5', 'Epsilon test', 'cover paging', 'alice', '2026-12-05T10:00:00.000Z'],
  ]
  for (const [id, subject, description, ownerName, archivedAt] of rows) {
    const task = { id, revision: 1, subject, description, status: 'completed', ownerName, blockedBy: [], writeScopes: [] }
    const entry = archiveEntry(task, { teamId: ROOT, rootSessionId: ROOT, archivedBy: 'lead', archivedAt })
    await team.appendPending(entry)
    await team.confirmArchived(entry, 2)
  }
  const entries = (await store.readTeam(ROOT)).entries()
  assert.equal(entries.size, 5)
  const all = queryArchive(entries, { limit: 2 })
  assert.equal(all.total, 5)
  assert.equal(all.returned, 2)
  assert.deepEqual(all.items.map(item => item.taskId), ['task-5', 'task-4'], 'newest first')
  assert.ok(all.nextCursor)
  const page2 = queryArchive(entries, { limit: 2, cursor: all.nextCursor })
  assert.deepEqual(page2.items.map(item => item.taskId), ['task-3', 'task-2'])
  const page3 = queryArchive(entries, { limit: 2, cursor: page2.nextCursor })
  assert.deepEqual(page3.items.map(item => item.taskId), ['task-1'])
  assert.equal(page3.nextCursor, null)
  assert.deepEqual(queryArchive(entries, { text: 'ALPHA' }).items.map(item => item.taskId), ['task-2', 'task-1'])
  assert.deepEqual(queryArchive(entries, { owner: 'alice' }).items.map(item => item.taskId), ['task-5', 'task-3', 'task-1'])
  assert.deepEqual(queryArchive(entries, { from: '2026-12-02', to: '2026-12-03' }).items.map(item => item.taskId), ['task-3', 'task-2'])
  assert.equal(queryArchive(entries, { limit: 500 }).returned, 5, 'limit is clamped, not rejected')
})

test('the reminder fires on a completed-count bucket and stays stable inside it', opts, () => {
  assert.equal(archiveReminder({ completed: 49, active: 60, maxTasks: TASK_ARCHIVE_LIMIT }), '')
  assert.equal(archiveReminder({ completed: 50, active: 60, maxTasks: TASK_ARCHIVE_LIMIT }), 'Team board: 50+ completed tasks; archive them with bbff_team_task_archive.')
  assert.equal(archiveReminder({ completed: 59, active: 60 }), archiveReminder({ completed: 50, active: 60 }), 'same bucket, same bytes')
  assert.equal(archiveReminder({ completed: 63 }), 'Team board: 60+ completed tasks; archive them with bbff_team_task_archive.')
  assert.equal(archiveReminder({ completed: 109 }), 'Team board: 100+ completed tasks; archive them with bbff_team_task_archive.')
})

test('the reminder fires at 80% of the effective cap, bucketed, and prefers the completed line', opts, () => {
  assert.equal(archiveReminder({ completed: 3, active: 79, maxTasks: 100 }), '')
  assert.equal(archiveReminder({ completed: 3, active: 80, maxTasks: 100 }), 'Team board: 80%+ of the 100 task limit is in use; archive completed tasks with bbff_team_task_archive.')
  assert.equal(archiveReminder({ completed: 3, active: 84, maxTasks: 100 }), archiveReminder({ completed: 3, active: 80, maxTasks: 100 }))
  assert.match(archiveReminder({ completed: 3, active: 100, maxTasks: 100 }), /100%\+ of the 100 task limit/)
  assert.match(archiveReminder({ completed: 50, active: 100, maxTasks: 100 }), /completed tasks/)
  assert.equal(bucketCount(59, 10), 50)
  assert.equal(bucketCount(0, 10), 0)
})

test('the capacity line is dropped when the cap cannot be read, never assumed', opts, () => {
  assert.equal(archiveReminder({ completed: 3, active: 9000, maxTasks: null }), '', 'no cap means no capacity line')
  assert.equal(archiveReminder({ completed: 50, active: 9000, maxTasks: null }), 'Team board: 50+ completed tasks; archive them with bbff_team_task_archive.')
  assert.match(archiveReminder({ completed: 3, active: 400, maxTasks: 500 }), /80%\+ of the 500 task limit/)
})

test('the effective cap prefers the resolved config, then the native default, else unreadable', opts, () => {
  const row = { options: { id: 'agent-team', name: '@deepseek-ai/dsh-agent-team', config: { maxTasks: 500 } } }
  assert.equal(effectiveTaskLimit(key => key === 'loader' ? { entries: () => [row] } : undefined), 500)
  // Resolved fiber config (schema default included) wins over the raw patch text.
  const resolved = { ...row, fiber: { config: { maxTasks: 300, defaultEnabled: false } } }
  assert.equal(effectiveTaskLimit(key => key === 'loader' ? { entries: () => [resolved] } : undefined), 300)
  // A row that exists but names no number keeps the native 256.
  assert.equal(effectiveTaskLimit(key => key === 'loader' ? { entries: () => [{ options: { id: 'agent-team', name: '@deepseek-ai/dsh-agent-team', config: { defaultEnabled: false } } }] } : undefined), NATIVE_TASK_LIMIT)
  assert.equal(effectiveTaskLimit(key => key === 'loader' ? { entries: () => [{ options: { id: 'agent-team', config: { maxTasks: 'x' } }, fiber: { config: {} } }] } : undefined), NATIVE_TASK_LIMIT)
  // Unreadable composition → null, so the reminder never invents a cap.
  assert.equal(effectiveTaskLimit(() => undefined), null)
  assert.equal(effectiveTaskLimit(() => { throw new Error('loader unavailable') }), null)
  assert.equal(effectiveTaskLimit(key => key === 'loader' ? { entries: () => { throw new Error('no rows') } } : undefined), null)
})

test('a member and a plain child of the Lead can read the archive', opts, async t => {
  const { directory } = fixture(t, 'member-query-')
  const store = createTaskArchiveStore({ directory })
  const seed = await store.openTeam(ROOT)
  const entry = archiveEntry({ id: 'task-1', revision: 2, subject: 'Fixture subject', description: 'Fixture body', status: 'completed', blockedBy: [], writeScopes: [] }, { teamId: ROOT, rootSessionId: ROOT, archivedBy: 'lead', archivedAt: '2026-12-09T12:00:00.000Z' })
  await seed.appendPending(entry)
  await seed.confirmArchived(entry, 3)
  const harness = archiveHarness({ directory, tasks: [], rootId: ROOT })
  t.after(() => harness.dispose())
  const query = harness.tools.get('bbff_team_task_archive_query')
  assert.ok(query, 'the query tool must be registered')
  const member = harness.member('session-member-1')
  const one = await query.execute({ task_id: 'task-1' }, { agent: member })
  assert.equal(one.ok, true, JSON.stringify(one))
  assert.equal(one.task.subject, 'Fixture subject')
  const page = await query.execute({ text: 'fixture' }, { agent: member })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].taskId, 'task-1')
  const child = harness.member('session-child-1', 'session-member-1')
  assert.equal((await query.execute({ text: 'fixture' }, { agent: child })).total, 1, 'a child in the same tree reads the same archive')
  // The Lead keeps its own access.
  assert.equal((await query.execute({ task_id: 'task-1' }, { agent: harness.root })).ok, true)
  // With Agent Teams off for the tree the board is gone, so the archive is refused.
  harness.setTeamEnabled(false)
  await assert.rejects(query.execute({ task_id: 'task-1' }, { agent: member }), /Agent Teams is off/)
})

test('the reminder counts only tasks that can actually be archived', opts, async t => {
  const { directory } = fixture(t, 'reminder-')
  // 60 completed tasks, 11 of them still block a pending task → 49 plannable.
  const tasks = []
  for (let i = 1; i <= 60; i++) tasks.push({ id: 'task-' + i, revision: 1, subject: 's' + i, description: 'd', status: 'completed', blockedBy: [], writeScopes: [] })
  for (let i = 1; i <= 11; i++) tasks.push({ id: 'task-p' + i, revision: 1, subject: 'p' + i, description: 'd', status: 'pending', blockedBy: ['task-' + i], writeScopes: [] })
  const below = archiveHarness({ directory, tasks, rootId: ROOT })
  t.after(() => below.dispose())
  below.sync(below.root)
  assert.equal(below.reminder(below.root), '', 'a completed task that still blocks work cannot keep the reminder alive')
  // Completing one more makes 50 plannable.
  tasks.push({ id: 'task-61', revision: 1, subject: 's61', description: 'd', status: 'completed', blockedBy: [], writeScopes: [] })
  const above = archiveHarness({ directory, tasks, rootId: ROOT })
  t.after(() => above.dispose())
  above.sync(above.root)
  assert.equal(above.reminder(above.root), 'Team board: 50+ completed tasks; archive them with bbff_team_task_archive.')
})

test('the bundle patch raises the native cap and writes every row key', opts, () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  // A row patch replaces the whole config, so the cap and the preserved key must both be written.
  assert.match(patch, /- id: agent-team\n\s+name: '@deepseek-ai\/dsh-agent-team'\n\s+config:\n\s+defaultEnabled: false\n\s+maxTasks: 10000\n/)
  assert.match(patch, /- insert:\n\s+- id: oh-my-bbff-team\n/)
  assert.equal(TASK_ARCHIVE_LIMIT, 10000, 'the reminder fallback matches the applied cap')
})

test('an unrepresentable root id is hashed into a safe filename', opts, () => {
  assert.equal(archiveSegment('session-abc_123'), 'session-abc_123')
  assert.equal(archiveSegment('..'), 'h-' + archiveSegment('..').slice(2))
  assert.match(archiveSegment('../escape'), /^h-[a-f0-9]{40}$/)
  assert.throws(() => archiveSegment(''), /root session id is required/)
})
