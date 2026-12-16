// Oh-My-BBFF Team — completed-task archive for the native Team task board.
//
// The native board counts every non-deleted task (completed included) against a
// per-Team cap. BBFF treats one root Session as a long-lived team, so completed
// tasks are moved OUT of that pool into this archive: the archive entry is made
// durable first, then the native task is deleted (a tombstone, never destroyed).
//
// Crash protocol (each step is durable before the next starts):
//   1. `pending` record: the full task snapshot + revision + team/root id + who/when.
//   2. native delete with expectedRevision.
//   3. `archived` confirmation record.
// A crash after 1 leaves a pending entry that reconciliation resolves: a native
// tombstone means archived, a live task means the delete never happened and the
// pending entry is dropped. A stale-revision delete is discarded explicitly, so a
// later successful run writes exactly one archived record per task.

import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { mkdir, open, readFile } from 'node:fs/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { withFileLock } from './storage-atomic.js'
import { classify, positionRefusal } from './classify.js'

/** BBFF's own task-board cap; the bundle patch applies it to the native `agent-team` row. */
export const TASK_ARCHIVE_LIMIT = 10000
/** The native default when an `agent-team` row exists but names no number. */
export const NATIVE_TASK_LIMIT = 256
/** Completed tasks on the board that trigger the Lead reminder. */
export const COMPLETED_REMINDER_THRESHOLD = 50
/** Fraction of the effective cap that triggers the Lead reminder. */
export const CAPACITY_REMINDER_RATIO = 0.8
/** Refusals the native board raises BEFORE it appends: the task is certainly untouched. */
const REFUSED_BEFORE_APPEND = new Set([
  'TEAM_TASK_STALE_REVISION', 'TEAM_TASK_HAS_DEPENDENTS', 'TEAM_TASK_NOT_FOUND',
  'TEAM_TASK_UNAUTHORIZED', 'TEAM_DISABLED', 'TEAM_TASK_INVALID_TRANSITION', 'TEAM_TASK_ALREADY_CLAIMED',
  'TEAM_TASK_BLOCKED', 'TEAM_LEAD_REQUIRED', 'TEAM_INVALID_ARGUMENT',
])
const ARCHIVE_VERSION = 1
const RECORD_TYPES = new Set(['pending', 'archived', 'discarded'])
const DESCRIPTION_PREVIEW = 500
const MAX_LIMIT = 100
const DEFAULT_LIMIT = 20
const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/

const reasonOf = error => String(error?.code || error?.message || error)
const isMissing = error => reasonOf(error) === 'TEAM_TASK_NOT_FOUND'
const shortReason = code => code === 'TEAM_TASK_STALE_REVISION' ? 'revision-conflict' : code === 'TEAM_TASK_HAS_DEPENDENTS' ? 'has-dependents' : code

/** Filename segment for one team; unrepresentable ids are hashed, never rejected. */
export function archiveSegment(rootSessionId) {
  const id = String(rootSessionId ?? '')
  if (!id) throw new Error('a team root session id is required for the task archive')
  return SESSION_RE.test(id) && !/^\.+$/.test(id) ? id : 'h-' + createHash('sha256').update(id).digest('hex').slice(0, 40)
}

/** Deterministic sort key: native ids are `task-<n>`; anything else keeps a stable fallback. */
export function taskOrderKey(id, fallback = 0) {
  const match = /^task-(\d+)$/.exec(String(id ?? ''))
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER - 1_000_000 + fallback
}

/** JSON-safe copy of every field the native view carries, plus its status at archive time. */
export function snapshotTask(task, { teamId, revision = task?.revision } = {}) {
  return {
    id: String(task.id),
    revision,
    subject: String(task.subject ?? ''),
    description: String(task.description ?? ''),
    status: String(task.status ?? ''),
    ...(task.ownerId === undefined ? {} : { ownerId: String(task.ownerId) }),
    ...(task.ownerName === undefined ? {} : { ownerName: String(task.ownerName) }),
    blockedBy: [...(task.blockedBy ?? [])].map(String),
    writeScopes: [...(task.writeScopes ?? [])].map(String),
    ...(Array.isArray(task.writeScopeWarnings) ? { writeScopeWarnings: task.writeScopeWarnings.map(String) } : {}),
  }
}

/**
 * Decide which completed tasks can leave the board, in the order they must go.
 * Dependents are emitted before their blockers, so a selected dependent is
 * deleted first; a task that still blocks anything left on the board is skipped
 * with that dependent named.
 */
export function planArchive(tasks, { taskIds = null, allCompleted = false } = {}) {
  const live = (Array.isArray(tasks) ? tasks : []).filter(task => task && task.status !== 'deleted')
  const byId = new Map(live.map(task => [String(task.id), task]))
  const order = new Map()
  live.forEach((task, index) => { if (!order.has(String(task.id))) order.set(String(task.id), index) })
  const requested = []
  const seen = new Set()
  const skipped = []
  if (allCompleted) {
    const completed = live.filter(task => task.status === 'completed')
    completed.sort((a, b) => taskOrderKey(a.id) - taskOrderKey(b.id))
    for (const task of completed) { requested.push(task); seen.add(String(task.id)) }
  } else {
    for (const raw of Array.isArray(taskIds) ? taskIds : []) {
      const id = String(raw ?? '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const task = byId.get(id)
      if (!task) { skipped.push({ id, reason: 'not-found-or-deleted' }); continue }
      if (task.status !== 'completed') { skipped.push({ id, reason: 'not-completed' }); continue }
      requested.push(task)
    }
  }
  // Kahn over the selected set: a task may go once none of its selected dependents remain.
  const pendingDependents = new Map(requested.map(task => [String(task.id), 0]))
  for (const task of requested) for (const blocker of task.blockedBy ?? []) {
    const key = String(blocker)
    if (pendingDependents.has(key)) pendingDependents.set(key, pendingDependents.get(key) + 1)
  }
  const remaining = new Map(requested.map(task => [String(task.id), task]))
  const ordered = []
  while (remaining.size) {
    const ready = [...remaining.values()]
      .filter(task => pendingDependents.get(String(task.id)) === 0)
      .sort((a, b) => taskOrderKey(a.id, order.get(String(a.id))) - taskOrderKey(b.id, order.get(String(b.id))))
    // The native graph is acyclic, so a qualified task always exists; break defensively.
    if (!ready.length) { ordered.push(...[...remaining.values()].sort((a, b) => taskOrderKey(a.id) - taskOrderKey(b.id))); break }
    for (const task of ready) {
      remaining.delete(String(task.id))
      ordered.push(task)
      for (const blocker of task.blockedBy ?? []) {
        const key = String(blocker)
        if (pendingDependents.has(key)) pendingDependents.set(key, pendingDependents.get(key) - 1)
      }
    }
  }
  // A skipped dependent keeps its blockers on the board; propagate it down the order.
  // A dependent that is about to be deleted itself does not hold its blocker back.
  // Dependents are indexed by blocker once, so this stays linear in tasks + edges.
  const dependentsOf = new Map()
  for (const candidate of live) {
    for (const blocker of candidate.blockedBy ?? []) {
      const key = String(blocker)
      const list = dependentsOf.get(key)
      if (list) list.push(candidate)
      else dependentsOf.set(key, [candidate])
    }
  }
  const accepted = []
  const staying = new Set(skipped.map(item => item.id))
  const planned = new Set(ordered.map(task => String(task.id)))
  for (const task of ordered) {
    const id = String(task.id)
    const dependent = (dependentsOf.get(id) ?? []).find(candidate => {
      const other = String(candidate.id)
      if (other === id) return false
      if (!staying.has(other) && planned.has(other)) return false
      return true
    })
    if (dependent) {
      skipped.push({ id, reason: 'still-blocks:' + String(dependent.id) })
      staying.add(id)
      continue
    }
    accepted.push(task)
  }
  return { order: accepted, skipped, requested: [...seen] }
}

/** One durable archive entry; the same shape is written pending and confirmed. */
export function archiveEntry(task, { teamId, rootSessionId, archivedBy, archivedBySessionId, archivedAt }) {
  const snapshot = snapshotTask(task)
  return {
    version: ARCHIVE_VERSION,
    type: 'pending',
    teamId: String(teamId),
    rootSessionId: String(rootSessionId),
    taskId: snapshot.id,
    revision: snapshot.revision,
    archivedAt: String(archivedAt),
    archivedBy: String(archivedBy),
    ...(archivedBySessionId === undefined ? {} : { archivedBySessionId: String(archivedBySessionId) }),
    task: snapshot,
  }
}

/** Effective archive value of one record, or null for a drop marker. */
export function projectRecord(record) {
  if (!record || !RECORD_TYPES.has(record.type)) return null
  if (record.type === 'discarded') return null
  const task = record.task ?? {}
  return {
    taskId: String(record.taskId ?? task.id ?? ''),
    revision: Number(record.revision ?? task.revision ?? 0),
    subject: String(task.subject ?? ''),
    description: String(task.description ?? ''),
    status: String(task.status ?? ''),
    ...(task.ownerId === undefined ? {} : { ownerId: task.ownerId }),
    ...(task.ownerName === undefined ? {} : { ownerName: task.ownerName }),
    blockedBy: [...(task.blockedBy ?? [])].map(String),
    writeScopes: [...(task.writeScopes ?? [])].map(String),
    teamId: record.teamId === undefined ? null : String(record.teamId),
    archivedAt: String(record.archivedAt ?? ''),
    archivedBy: record.archivedBy === undefined ? null : String(record.archivedBy),
    ...(record.confirmedAt === undefined ? {} : { confirmedAt: String(record.confirmedAt) }),
  }
}

/** Parse an append-only archive body; damaged lines are reported, never fatal. */
export function parseArchive(text) {
  const records = []
  let damaged = 0
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line)
      if (!record || typeof record !== 'object' || !RECORD_TYPES.has(record.type)) { damaged += 1; continue }
      records.push(record)
    } catch { damaged += 1 }
  }
  // Last record wins per task: pending → archived → discarded in write order.
  const effective = new Map()
  const pending = new Map()
  for (const record of records) {
    const id = String(record.taskId ?? record.task?.id ?? '')
    if (!id) continue
    if (record.type === 'pending') { pending.set(id, record); effective.delete(id); continue }
    pending.delete(id)
    if (record.type === 'archived') effective.set(id, record)
    else effective.delete(id)
  }
  return { records, pending, effective, damaged }
}

/** Durability barrier: append one line and fsync it before returning. */
async function appendLineDurable(file, text, prefixNewline) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const handle = await open(file, 'a')
  try {
    await handle.writeFile((prefixNewline ? '\n' : '') + text + '\n')
    await handle.sync()
  } finally { await handle.close() }
}

/**
 * Create the archive store rooted at one DSH_HOME data directory.
 * Each team is one append-only JSONL file, so independent Hub profile instances
 * that share $DSH_HOME never contend for another team's file.
 */
export function createTaskArchiveStore({ directory, logger = null, now = () => new Date().toISOString() } = {}) {
  if (typeof directory !== 'string' || !directory) throw new Error('task archive directory is required')
  const warn = error => { try { logger?.warn?.('BBFF task archive: %s', reasonOf(error)) } catch {} }
  const fileOf = rootSessionId => join(directory, archiveSegment(rootSessionId) + '.jsonl')

  function emptyState() { return { records: [], pending: new Map(), effective: new Map(), damaged: 0, text: '' } }
  async function readState(rootSessionId) {
    const file = fileOf(rootSessionId)
    let text = ''
    try { text = await readFile(file, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
    return { ...parseArchive(text), text }
  }
  async function appendRecord(rootSessionId, record, state) {
    const file = fileOf(rootSessionId)
    const prefixNewline = state.text.length > 0 && !state.text.endsWith('\n')
    await appendLineDurable(file, JSON.stringify(record), prefixNewline)
    state.text += (prefixNewline ? '\n' : '') + JSON.stringify(record) + '\n'
    state.records.push(record)
    const id = String(record.taskId ?? record.task?.id ?? '')
    if (record.type === 'pending') { state.pending.set(id, record); state.effective.delete(id) }
    else if (record.type === 'archived') { state.pending.delete(id); state.effective.set(id, record) }
    else { state.pending.delete(id); state.effective.delete(id) }
  }
  /** Open one team archive for a single transaction; callers serialize per root. */
  async function openTeam(rootSessionId) {
    const id = String(rootSessionId)
    const state = await readState(id)
    const file = fileOf(id)
    return {
      rootSessionId: id,
      file,
      get damaged() { return state.damaged },
      pending: () => [...state.pending.values()],
      entries: () => new Map([...state.effective.values()].map(record => [String(record.taskId), projectRecord(record)])),
      appendPending: entry => appendRecord(id, { ...entry, type: 'pending', version: ARCHIVE_VERSION }, state),
      // A confirmation repeats the durable snapshot: the last record per task is
      // self-contained, so a reader never has to join lines or trust a revision.
      confirmArchived: (entry, revision) => appendRecord(id, { ...entry, type: 'archived', version: ARCHIVE_VERSION, revision: Number(revision) || Number(entry?.revision) || 0, confirmedAt: now() }, state),
      discard: (taskId, reason) => appendRecord(id, { version: ARCHIVE_VERSION, type: 'discarded', teamId: id, rootSessionId: id, taskId: String(taskId), reason: String(reason || 'discarded'), at: now() }, state),
    }
  }

  /** Read-only view for query tools; never writes. */
  async function readTeam(rootSessionId) {
    const state = await readState(String(rootSessionId))
    return {
      rootSessionId: String(rootSessionId),
      file: fileOf(rootSessionId),
      damaged: state.damaged,
      entries: () => new Map([...state.effective.values()].map(record => [String(record.taskId), projectRecord(record)])),
    }
  }
  return { directory, fileOf, openTeam, readTeam, parse: parseArchive }
}

/** Serialize writers per absolute file inside one process. */
function createQueue() {
  const tails = new Map()
  return function enqueue(key, task) {
    const previous = tails.get(key) || Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.catch(() => {})
    tails.set(key, tail)
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key) })
    return run
  }
}

/** Resolve pending entries against the live board before any archive work. */
export async function reconcilePending(team, getTask) {
  const resolved = { archived: [], dropped: [], failed: 0 }
  for (const record of team.pending()) {
    const id = String(record.taskId)
    try {
      const task = getTask(id)
      if (task && task.status === 'deleted') {
        // The delete already happened before the crash; the snapshot is on disk.
        await team.confirmArchived(record, task.revision ?? record.revision)
        resolved.archived.push(id)
      } else { await team.discard(id, 'still-live'); resolved.dropped.push(id) }
    } catch (error) {
      if (isMissing(error)) { await team.discard(id, 'missing'); resolved.dropped.push(id); continue }
      resolved.failed += 1
    }
  }
  return resolved
}

/**
 * Archive the planned tasks. `remove` performs the native delete for one task and
 * throws the native error on refusal; crash points are where it throws. `read`
 * re-reads one task (`getTask`) to classify an error raised after the append.
 */
export async function runArchive({ tasks, taskIds = null, allCompleted = false, dryRun = false, team, remove, read = null, teamId, rootSessionId, archivedBy, archivedBySessionId, now = () => new Date().toISOString() }) {
  const plan = planArchive(tasks, { taskIds, allCompleted })
  const skipped = [...plan.skipped]
  // A live task that already has an archive record is archivable again: the last
  // record per task wins, so the pool and the archive can never disagree.
  const candidates = plan.order
  if (dryRun) return { dryRun: true, archived: [], wouldArchive: candidates.map(task => String(task.id)), skipped }
  const archived = []
  for (const [index, task] of candidates.entries()) {
    const id = String(task.id)
    // The pending snapshot is durable before the native delete can lose it.
    const entry = archiveEntry(task, { teamId, rootSessionId, archivedBy, archivedBySessionId, archivedAt: now() })
    await team.appendPending(entry)
    let result
    try {
      result = await remove(id, task.revision)
    } catch (error) {
      const code = reasonOf(error)
      if (REFUSED_BEFORE_APPEND.has(code)) {
        // A refusal raised before the native append: the task is untouched.
        const reason = shortReason(code)
        await team.discard(id, reason)
        skipped.push({ id, reason })
        if (code === 'TEAM_TASK_UNAUTHORIZED') return { dryRun: false, archived, skipped, notAttempted: candidates.slice(index + 1).map(task => String(task.id)) }
        continue
      }
      // Anything else may have been raised AFTER the append (for example
      // TEAM_TASK_PERSISTENCE_UNCONFIRMED). Re-read instead of guessing.
      let observed = null
      try { observed = read ? await read(id) : null } catch { observed = null }
      if (observed && observed.status === 'deleted') {
        await team.confirmArchived(entry, observed.revision ?? task.revision)
        archived.push(id)
        continue
      }
      if (observed && observed.revision === task.revision) {
        await team.discard(id, 'refused')
        skipped.push({ id, reason: code || 'delete-failed' })
        continue
      }
      // Outcome unknown: keep the pending record for the next reconcile.
      skipped.push({ id, reason: 'pending-reconcile:' + (code || 'unknown') })
      continue
    }
    await team.confirmArchived(entry, result?.revision ?? task.revision + 1)
    archived.push(id)
  }
  return { dryRun: false, archived, skipped }
}

/** Bounded id list: counts are always complete, ids are capped for the model. */
export function boundedIds(ids, cap = 100) {
  const list = [...ids]
  return list.length <= cap ? { ids: list } : { ids: list.slice(0, cap), truncated: list.length - cap }
}

/** Bucket a count so the reminder text is stable across individual completions. */
export function bucketCount(value, size = 10) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.floor(n / size) * size
}

/** One short Lead reminder line, or '' below both thresholds. */
export function archiveReminder({ completed = 0, active = 0, maxTasks = TASK_ARCHIVE_LIMIT } = {}) {
  const done = Number(completed) || 0
  const used = Number(active) || 0
  if (done >= COMPLETED_REMINDER_THRESHOLD) {
    return `Team board: ${bucketCount(done, 10)}+ completed tasks; archive them with bbff_team_task_archive.`
  }
  const cap = Number.isSafeInteger(maxTasks) && maxTasks >= 1 ? maxTasks : null
  // Without a readable cap the capacity line is dropped rather than guessed.
  if (cap !== null && used >= Math.ceil(cap * CAPACITY_REMINDER_RATIO)) {
    const percent = bucketCount(Math.floor((used / cap) * 100), 5)
    return `Team board: ${percent}%+ of the ${cap} task limit is in use; archive completed tasks with bbff_team_task_archive.`
  }
  return ''
}

/**
 * Effective native cap from the live loader entry's RESOLVED config (which
 * includes the schema default). The row exists but names no number → the native
 * 256. The row cannot be read at all → null, and the capacity reminder is
 * dropped rather than assuming BBFF's own default.
 */
export function effectiveTaskLimit(get) {
  try {
    const loader = get('loader')
    const rows = loader && typeof loader.entries === 'function' ? [...loader.entries()] : []
    let rowSeen = false
    for (const entry of rows) {
      const options = entry?.options ?? entry
      const name = String(options?.name ?? '')
      if (name !== '@deepseek-ai/dsh-agent-team' && String(options?.id ?? '') !== 'agent-team') continue
      rowSeen = true
      for (const source of [entry?.fiber?.config, options?.config, entry?.config]) {
        const value = source?.maxTasks
        if (Number.isSafeInteger(value) && value >= 1) return value
      }
    }
    return rowSeen ? NATIVE_TASK_LIMIT : null
  } catch { return null }
}

const s = { type: 'string' }, i = { type: 'integer' }, b = { type: 'boolean' }
const req = schema => ({ ...schema, required: true })
const list = items => ({ type: 'array', items })
const obj = properties => ({ type: 'object', additionalProperties: false, properties })
const idList = obj({ id: req(s), reason: s })

/** Match one archive entry against a query filter. */
function matches(entry, { text, owner, from, to }) {
  if (text) {
    const needle = String(text).toLowerCase()
    if (!entry.subject.toLowerCase().includes(needle) && !entry.description.toLowerCase().includes(needle)) return false
  }
  if (owner) {
    const needle = String(owner).toLowerCase()
    const ids = [entry.ownerId, entry.ownerName].filter(value => typeof value === 'string').map(value => value.toLowerCase())
    if (!ids.some(value => value === needle || value.includes(needle))) return false
  }
  const at = Date.parse(entry.archivedAt)
  if (from) { const bound = Date.parse(String(from).length === 10 ? `${from}T00:00:00.000Z` : from); if (Number.isFinite(bound) && at < bound) return false }
  if (to) { const bound = Date.parse(String(to).length === 10 ? `${to}T23:59:59.999Z` : to); if (Number.isFinite(bound) && at > bound) return false }
  return true
}

/** Pure paging over effective archive entries, newest first. */
export function queryArchive(entries, { text = '', owner = '', from = '', to = '', limit = DEFAULT_LIMIT, cursor = null } = {}) {
  const size = Math.min(Math.max(Number.isSafeInteger(limit) ? limit : DEFAULT_LIMIT, 1), MAX_LIMIT)
  const offset = (() => { const n = Number(cursor); return Number.isSafeInteger(n) && n > 0 ? n : 0 })()
  const matched = [...entries.values()]
    .filter(entry => entry && matches(entry, { text, owner, from, to }))
    .sort((a, b) => (Date.parse(b.archivedAt) - Date.parse(a.archivedAt)) || (taskOrderKey(b.taskId) - taskOrderKey(a.taskId)))
  const page = matched.slice(offset, offset + size)
  const next = offset + page.length < matched.length ? String(offset + page.length) : null
  return {
    total: matched.length,
    returned: page.length,
    nextCursor: next,
    items: page.map(entry => ({
      taskId: entry.taskId,
      revision: entry.revision,
      subject: entry.subject,
      descriptionPreview: entry.description.length > DESCRIPTION_PREVIEW ? entry.description.slice(0, DESCRIPTION_PREVIEW) : entry.description,
      descriptionTruncated: entry.description.length > DESCRIPTION_PREVIEW,
      status: entry.status,
      ...(entry.ownerId === undefined ? {} : { ownerId: entry.ownerId }),
      ...(entry.ownerName === undefined ? {} : { ownerName: entry.ownerName }),
      blockedBy: entry.blockedBy,
      writeScopes: entry.writeScopes,
      archivedAt: entry.archivedAt,
      archivedBy: entry.archivedBy,
    })),
  }
}

/**
 * Lead-only reminder channel: the same per-assembly runtime-context contribution
 * the decision inbox uses. The text is derived from live board counts each time,
 * so it disappears as soon as the completed tasks are archived.
 */
export function setupTaskArchive(ctx, { directory, get, tree, getTeamSettings, isLead, canArchive = isLead, toolVisible = () => true, logger = null, now } = {}) {
  const store = createTaskArchiveStore({ directory, logger, now })
  const enqueue = createQueue()
  const attached = new Map()
  const warn = error => { try { logger?.warn?.('BBFF task archive: %s', reasonOf(error)) } catch {} }
  const settings = () => (typeof getTeamSettings === 'function' ? getTeamSettings() : {})
  const teams = () => { try { return get('agentTeams') } catch { return undefined } }

  function boardTasks(agent) {
    const service = teams()
    if (!service || typeof service.listTasks !== 'function' || service.isEnabled(agent) !== true) return null
    return service.listTasks(agent)
  }
  function rootOf(agent) { return (tree && tree.leadOf && tree.leadOf(agent)) || agent }

  function archiveTool() {
    return defineTool({
      name: 'bbff_team_task_archive',
      description: 'Move COMPLETED tasks from this Team\'s native task board into the Oh-My-BBFF task archive (Team Lead only). Archived tasks leave the native pool that the per-team cap counts, and nothing is destroyed: the full snapshot stays queryable with bbff_team_task_archive_query, and get on the native board still returns a tombstone. Pass explicit task_ids, or all_completed to archive every completed task. Tasks are processed dependents-first; a task that a task left on the board still depends on is skipped with that reason. Re-running is idempotent.',
      parameters: {
        task_ids: { ...list(s), description: 'Native task ids to archive (completed tasks only).' },
        all_completed: { ...b, description: 'Archive every completed task currently on the board.' },
        dry_run: { ...b, description: 'Report the plan without writing the archive or deleting anything.' },
      },
      output: {
        schema: obj({
          ok: req(b), code: req(s), dryRun: b, archived: list(s), wouldArchive: list(s),
          archivedCount: i, wouldArchiveCount: i, skippedCount: i, skipped: list(idList),
          skippedTruncated: i, archivedTruncated: i, wouldArchiveTruncated: i,
          notAttempted: list(s), notAttemptedCount: i, notAttemptedTruncated: i,
          pendingResolved: obj({ archived: i, dropped: i, failed: i }), remaining: obj({ active: i, completed: i }), cap: i,
        }),
        render: (_args, value) => [{ type: 'text', text: value?.ok === false ? 'task archive unavailable (' + value.code + ')' : JSON.stringify(value) }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const caller = exec.agent
        if (!caller) throw new Error('bbff_team_task_archive requires a calling agent')
        const cls = classify(caller, get, settings())
        if (!canArchive(caller)) throw positionRefusal(cls, 'archive team tasks', { alternative: cls.position === 'solo-root' ? 'Agent Teams is off in this conversation, so there is no team task board to archive.' : '' })
        const service = teams()
        if (!service || typeof service.updateTask !== 'function' || typeof service.listTasks !== 'function') throw new Error('The native Agent Teams service is unavailable, so there is no task board to archive')
        if (service.isEnabled(caller) !== true) throw new Error('Agent Teams is off in this conversation, so there is no team task board to archive')
        const root = rootOf(caller)
        if (!root) throw new Error('this conversation has no resolvable team root')
        const rootId = String(root.id)
        const teamId = rootId
        if (args.task_ids !== undefined && args.all_completed !== undefined) throw new Error('pass either task_ids or all_completed, not both')
        const taskIds = Array.isArray(args.task_ids) ? args.task_ids.map(String) : null
        if (!taskIds && args.all_completed !== true) throw new Error('pass task_ids or all_completed: true')
        const dryRun = args.dry_run === true
        const archivedBy = (tree && tree.nameOf && tree.nameOf(caller)) || String(caller.id)
        const run = async () => {
          const tasks = service.listTasks(caller)
          // The lock file lives beside the journal; the directory must exist first.
          const queueWrite = dryRun ? (async fn => fn()) : (async fn => {
            await mkdir(dirname(store.fileOf(rootId)), { recursive: true, mode: 0o700 })
            return withFileLock(store.fileOf(rootId), fn)
          })
          return queueWrite(async () => {
            const team = await store.openTeam(rootId)
            let pendingResolved = { archived: 0, dropped: 0, failed: 0 }
            if (!dryRun) {
              const resolved = await reconcilePending(team, id => service.getTask(caller, id))
              pendingResolved = { archived: resolved.archived.length, dropped: resolved.dropped.length, failed: resolved.failed }
            }
            const result = await runArchive({
              tasks,
              taskIds,
              allCompleted: args.all_completed === true,
              dryRun,
              team,
              teamId,
              rootSessionId: rootId,
              archivedBy,
              archivedBySessionId: String(caller.id),
              remove: (taskId, expectedRevision) => {
                if (!canArchive(caller)) throw Object.assign(new Error('Task archive authority was withdrawn before deletion'), { code: 'TEAM_TASK_UNAUTHORIZED' })
                return service.updateTask(caller, { taskId, expectedRevision, action: 'delete' }, exec.signal)
              },
              read: id => service.getTask(caller, id),
              ...(now ? { now } : {}),
            })
            const archivedIds = result.archived ?? []
            const boundedArchived = boundedIds(archivedIds)
            const boundedWould = boundedIds(result.wouldArchive ?? [])
            const boundedSkipped = boundedIds(result.skipped.map(item => item.id))
            const unattempted = result.notAttempted && boundedIds(result.notAttempted)
            const reasons = new Map(result.skipped.map(item => [item.id, item.reason]))
            const after = dryRun ? tasks : service.listTasks(caller)
            return {
              ok: true,
              code: 'ok',
              dryRun: result.dryRun === true,
              ...(result.dryRun ? { wouldArchive: boundedWould.ids, wouldArchiveCount: boundedWould.ids.length + (boundedWould.truncated ?? 0) } : { archived: boundedArchived.ids }),
              archivedCount: archivedIds.length,
              skippedCount: result.skipped.length,
              skipped: boundedSkipped.ids.map(id => ({ id, reason: reasons.get(id) })),
              ...(boundedSkipped.truncated ? { skippedTruncated: boundedSkipped.truncated } : {}),
              ...(boundedArchived.truncated ? { archivedTruncated: boundedArchived.truncated } : {}),
              ...(boundedWould.truncated ? { wouldArchiveTruncated: boundedWould.truncated } : {}),
              ...(unattempted ? { notAttempted: unattempted.ids, notAttemptedCount: result.notAttempted.length } : {}),
              ...(unattempted?.truncated ? { notAttemptedTruncated: unattempted.truncated } : {}),
              pendingResolved,
              remaining: { active: after.length, completed: after.filter(task => task.status === 'completed').length },
              cap: effectiveTaskLimit(get),
            }
          })
        }
        if (dryRun) return run()
        // One writer per team file in this process; a second profile cannot open the same root.
        return enqueue(rootId, run)
      },
    })
  }

  function queryTool() {
    return defineTool({
      name: 'bbff_team_task_archive_query',
      description: 'Search this Team\'s archived (completed) tasks: text over subject and description, owner name/id, and archived-at date range, with paging. Pass task_id to get one full archived snapshot. Read-only, for the Team Lead and Team members.',
      parameters: {
        task_id: { ...s, description: 'Return this archived task in full instead of a page.' },
        text: { ...s, description: 'Case-insensitive substring over subject and description.' },
        owner: { ...s, description: 'Owner agent name or session id (substring allowed).' },
        from: { ...s, description: 'Oldest archive date, ISO date or timestamp (inclusive).' },
        to: { ...s, description: 'Newest archive date, ISO date or timestamp (inclusive).' },
        limit: { ...i, description: 'Page size, 1-' + MAX_LIMIT + ' (default ' + DEFAULT_LIMIT + ').' },
        cursor: { ...s, description: 'nextCursor from the previous page.' },
      },
      output: {
        schema: obj({
          ok: req(b), code: req(s), total: i, returned: i, nextCursor: s,
          items: list(obj({ taskId: req(s), revision: i, subject: s, descriptionPreview: s, descriptionTruncated: b, archivedAt: s, archivedBy: s, ownerName: s, ownerId: s, status: s, blockedBy: list(s), writeScopes: list(s) })),
          task: obj({ taskId: req(s), revision: i, subject: s, description: s, status: s, blockedBy: list(s), writeScopes: list(s), ownerId: s, ownerName: s, teamId: s, archivedAt: s, archivedBy: s, confirmedAt: s }),
        }),
        render: (_args, value) => [{ type: 'text', text: value?.ok === false ? 'task archive unavailable (' + value.code + ')' : JSON.stringify(value) }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const caller = exec.agent
        if (!caller) throw new Error('bbff_team_task_archive_query requires a calling agent')
        // Same audience as the native board: any agent whose team tree has Agent
        // Teams on can read it. Members are classified `child` by classify(), so a
        // position check would refuse exactly the callers the README promises.
        const service = teams()
        if (!service || typeof service.listTasks !== 'function') return { ok: false, code: 'no-team-service' }
        let enabled = false
        try { enabled = service.isEnabled(caller) === true } catch { enabled = false }
        if (!enabled) throw positionRefusal(classify(caller, get, settings()), 'read the team task archive', { allowed: ['lead', 'member'], alternative: 'Agent Teams is off in this conversation, so it has no team archive.' })
        const root = rootOf(caller)
        if (!root) return { ok: false, code: 'no-team-root' }
        const team = await store.readTeam(String(root.id))
        const entries = team.entries()
        if (args.task_id !== undefined && String(args.task_id).trim()) {
          const entry = entries.get(String(args.task_id).trim())
          if (!entry) return { ok: false, code: 'not-found' }
          return { ok: true, code: 'ok', task: { ...entry } }
        }
        const page = queryArchive(entries, { text: args.text ?? '', owner: args.owner ?? '', from: args.from ?? '', to: args.to ?? '', limit: args.limit, cursor: args.cursor ?? null })
        return { ok: true, code: 'ok', total: page.total, returned: page.returned, ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }), items: page.items }
      },
    })
  }

  const tools = [archiveTool(), queryTool()]

  function detach(agent) {
    const dispose = attached.get(agent)
    if (!dispose) return
    attached.delete(agent)
    try { dispose() } catch { /* disposers are idempotent by contract */ }
  }
  function sync(agent) {
    if (!agent) return
    if (!isLead(agent)) return detach(agent)
    if (attached.has(agent)) return
    let systemPrompt
    try { systemPrompt = agent.ctx?.get?.('systemPrompt') } catch { systemPrompt = undefined }
    if (!systemPrompt || typeof systemPrompt.context !== 'function') return
    const dispose = systemPrompt.context({
      name: 'bbff-team.task-archive-reminder', order: 92, interpolate: false, required: true,
      text: assembly => {
        if (assembly.scope !== agent) return ''
        try {
          if (!isLead(agent) || !toolVisible(agent, 'bbff_team_task_archive')) return ''
          const tasks = boardTasks(agent)
          if (!tasks) return ''
          // Only tasks that could actually leave the board count: a completed task
          // that still blocks something stays, so it cannot keep the line alive.
          const plannable = planArchive(tasks, { allCompleted: true }).order.length
          return archiveReminder({ completed: plannable, active: tasks.length, maxTasks: effectiveTaskLimit(get) })
        } catch (error) { warn(error); return '' }
      },
    })
    attached.set(agent, dispose)
  }
  ctx.on('agent/created', ({ agent }) => { try { sync(agent) } catch (error) { warn(error) } })
  ctx.on('agent/disposed', ({ agent }) => detach(agent))
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'team/mode') return
    const agent = get('agents')?.get?.(session.id)
    if (!agent) return
    queueMicrotask(() => { try { sync(agent) } catch (error) { warn(error) } })
  })
  ctx.effect(() => () => { for (const agent of [...attached.keys()]) detach(agent) }, 'team:task-archive')
  for (const agent of get('agents')?.list?.() || []) { try { sync(agent) } catch (error) { warn(error) } }
  return { tools, sync, store, dispose: () => { for (const agent of [...attached.keys()]) detach(agent) } }
}
