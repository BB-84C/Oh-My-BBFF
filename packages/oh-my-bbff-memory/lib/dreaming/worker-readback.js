import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { API_BASE } from '../identity.js'
import { DEFAULT_DATA } from '../defaults.js'
import { dreamingPaths } from './state.js'

const WORKER = 'bbff-dreaming'
export const WORKER_READBACK_PATH = API_BASE + '/worker-readback'

// This row is new even on an unchanged, already mounted 1.0.8 interactive
// Host. Do not replace or fence the live native Session provider on reconcile.
export function applyClientCarrier(ctx) {
  const mount = scope => {
    const persistence = scope.get('sessionPersistence')
    if (!persistence || persistence.memoryProfileRole === 'dreaming') return
    const interactive = persistence.memoryProfileRole === 'interactive'
    if (!interactive && persistence.memoryProfileRole !== undefined) return
    const web = scope.get('webServer')
    if (!web) return
    const paths = dreamingPaths({ home: process.env.DSH_HOME || join(homedir(), DEFAULT_DATA.storage.homeDefaultDirectory) })
    return web.register({ kind: 'exact', path: WORKER_READBACK_PATH, async handler(req, res) {
      res.setHeader('Cache-Control', 'no-store')
      if (req.method !== 'GET') { res.statusCode = 405;res.setHeader('Allow', 'GET');res.end();return }
      const dreaming = interactive ? await readWorkerDreaming({ paths, host: req.headers?.host || '' }) : { kind: 'standalone' }
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: true, dreaming, pollMs: interactive ? DEFAULT_DATA.fields.memoryPollMs.default : null }))
    } })
  }
  if (ctx.get('sessionPersistence')) return mount(ctx)
  const fiber = ctx.inject(['sessionPersistence'], scope => scope.effect(() => mount(scope)))
  return () => fiber?.dispose?.()
}
const identity = value => typeof value === 'string' && /^[a-zA-Z0-9][\w-]{0,180}$/.test(value)
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const port = value => Number.isInteger(value) && value > 0 && value <= 65535
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const utc = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null
const stamp = value => Number.isSafeInteger(value) && value > 0 ? value : null

// The interactive host reads only bounded durable records. It cannot query or
// command the private worker, and never returns a launch/route credential.
async function snapshot(file, limit) {
  try {
    const entry = await lstat(file)
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit || !samePath(await realpath(file), file)) return undefined
    const fd = await open(file, 'r')
    try {
      const bytes = Buffer.alloc(entry.size + 1), { bytesRead } = await fd.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== entry.size) return undefined
      return JSON.parse(bytes.subarray(0, bytesRead))
    } finally { await fd.close() }
  } catch (error) { return error?.code === 'ENOENT' ? null : undefined }
}

function hubLink(hub, routes, host) {
  if (!port(hub?.hubPort)) return null
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)) return `http://127.0.0.1:${hub.hubPort}/#dreaming`
  try {
    if (routes?.schema !== 1 || routes.hubPort !== hub.hubPort || !routes.routes?.some(row => row.authorities?.includes(host))) return null
    const entry = new URL(routes.remoteEntry)
    return entry.protocol === 'https:' && entry.origin + '/' === routes.remoteEntry ? entry.origin + '/#dreaming' : null
  } catch { return null }
}

export async function readWorkerDreaming({ paths, host = '' }) {
  // Resolve the home once; the native and Memory records must stay below it.
  let home
  try { home = await realpath(paths.home) } catch { return { kind: 'hub', available: false, hubUrl: null } }
  const workerRoot = join(home, 'profiles', WORKER, 'storages')
  const [hub, routes, act, state, commission, schedule] = await Promise.all([
    snapshot(join(home, 'hub', 'state.json'), 1024 * 1024),
    snapshot(join(home, 'hub', 'run', 'routes.json'), 128 * 1024),
    snapshot(join(home, 'hub', 'partition', 'activation.json'), 2 * 1024 * 1024),
    snapshot(join(home, 'memory', '.dreaming', 'state.json'), 8 * 1024 * 1024),
    snapshot(join(home, 'memory', '.dreaming', 'worker-commissioning.json'), 16 * 1024),
    snapshot(join(workerRoot, 'schedule.json'), 2 * 1024 * 1024),
  ])
  const view = { kind: 'hub', available: false, hubUrl: hubLink(hub, routes, host) }
  const id = hub?.topology?.activationId, taskId = state?.scheduleTaskId, resident = state?.residentSessionId
  if (hub?.topology?.phase !== 'partitioned' || !hex(id) || act?.phase !== 'activated' || act.approval?.id !== id || act.approval.destinations?.[WORKER] !== workerRoot || !identity(taskId) || !identity(resident)) return view
  if (schedule?.unit?.name !== 'schedule' || ![1, 2].includes(schedule?.unit?.version) || !Object.hasOwn(schedule.tables?.tasks || {}, taskId)) return view
  const task = schedule.tables.tasks[taskId]
  if (task?.record?.id !== taskId || (task.target?.sessionId ?? task.sessionId) !== resident || !['active', 'paused'].includes(task.status)) return view
  const phase = commission === null ? 'required' : commission?.id === id && commission.taskId === taskId && ['armed','prepared'].includes(commission.phase) ? commission.phase : 'unknown'
  const receipt = task.lastDelivery?.messageId, budget = state.wakeBudget
  const matches = typeof receipt === 'string' && state.scheduleLastMessageId === receipt
  const counts = matches && budget?.messageId === receipt && Number.isSafeInteger(budget.limit) && budget.limit > 0 && Number.isSafeInteger(budget.used) && budget.used >= 0 && budget.used <= budget.limit
  return { ...view, available: true, commissioning: phase, schedule: { status: task.status, nextDueAt: task.status === 'active' ? utc(task.record.scheduledAt) : null }, lastWakeAt: stamp(state.lastWakeAt), lastCommitAt: stamp(state.lastCommitAt), lastDeliveryAt: utc(task.lastDelivery?.deliveredAt), latestDeliveryConsumed: matches, wakeBudget: counts ? { limit: budget.limit, used: budget.used } : null,
    healthCode: counts && stamp(budget.exhaustedAt) ? 'wake-budget-exceeded' : state.execution?.lastError ? 'review-error' : null }
}
