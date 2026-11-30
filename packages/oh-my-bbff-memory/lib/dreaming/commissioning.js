/** The worker stays inert until a trusted local operator approves this activation. */
import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '../storage-atomic.js'

const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export class CommissioningError extends Error {
  constructor(code) { super(code);this.code = code }
}
const refuse = code => { throw new CommissioningError(code) }

export function createWorkerCommissioning({ paths, id, resume, readState, getSchedule, verifyRoute, isClosed }) {
  const file = join(paths.dreamingRoot, 'worker-commissioning.json')
  const valid = fingerprint(id) && typeof resume === 'boolean'
  function read() {
    try {
      const info = lstatSync(file)
      if (!info.isFile() || info.nlink !== 1 || info.size > 8192) refuse('commissioning-recovery-required')
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      const route = doc?.route, identity = value => typeof value === 'string' && !!value.trim() && value.length <= 512
      if (doc?.version !== 1 || !fingerprint(doc.id) || !['prepared', 'armed'].includes(doc.phase) || !identity(doc.taskId) || !identity(doc.residentSessionId) || typeof doc.resume !== 'boolean' || !identity(route?.provider) || !identity(route?.model) || route.reasoningEffort !== undefined && !identity(route.reasoningEffort)) refuse('commissioning-recovery-required')
      const { provider, model, reasoningEffort } = route
      return { ...doc, route: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } }
    } catch (error) { if (error.code === 'ENOENT') return null;refuse('commissioning-recovery-required') }
  }
  let committed = null, prepared = false
  try {
    const previous = read()
    if (previous?.phase === 'prepared') prepared = true
    if (valid && previous?.id === id && previous.resume === resume && previous.phase === 'armed' && previous.taskId === readState().scheduleTaskId) committed = previous
  } catch { prepared = true }
  const armed = () => committed !== null
  const view = () => ({ armed: armed(), ...(committed ? { route: committed.route } : {}), ...(prepared && !armed() ? { recoveryRequired: true } : {}) })
  const write = value => writeFileAtomic(file, JSON.stringify(value) + '\n')
  const alive = () => { if (isClosed()) refuse('commissioning-unavailable') }
  const matches = (task, taskId, residentSessionId) => task?.id === taskId && task.target?.kind === 'session' && task.target.sessionId === residentSessionId
  const sameIdentity = (state, taskId, residentSessionId) => !state.stateUnavailable && !state.activeRun && state.scheduleTaskId === taskId && state.residentSessionId === residentSessionId
  async function pause(schedule, taskId, residentSessionId) {
    const task = await schedule.view({ id: taskId })
    if (!matches(task, taskId, residentSessionId)) refuse('commissioning-recovery-required')
    if (task.status === 'paused') return
    if (task.status !== 'active') refuse('commissioning-recovery-required')
    const result = await schedule.edit({ id: taskId, action: 'update', patch: { active: false }, expectedUpdatedAt: task.updatedAt ?? null })
    if (!matches(result, taskId, residentSessionId) || result.status !== 'paused') refuse('commissioning-recovery-required')
  }
  async function arm({ commissioningId, taskId, residentSessionId }) {
    if (!valid || commissioningId !== id) refuse('commissioning-id-mismatch')
    if (!sameIdentity(readState(), taskId, residentSessionId)) refuse('commissioning-identity-mismatch')
    mkdirSync(paths.dreamingRoot, { recursive: true })
    return withFileLock(file, async () => {
      alive()
      const previous = read(), schedule = getSchedule()
      if (!schedule?.view || !schedule?.edit) refuse('commissioning-schedule-unavailable')
      if (previous?.phase === 'prepared') {
        if (previous.id !== id || previous.taskId !== taskId || previous.residentSessionId !== residentSessionId || previous.resume !== resume) refuse('commissioning-recovery-required')
        // Interrupted transition is still fenced. Restore the exact row to paused before retrying.
        try { await pause(schedule, taskId, residentSessionId) } catch { refuse('commissioning-recovery-required') }
      }
      if (previous?.id === id && previous?.taskId === taskId && previous.phase === 'armed') {
        if (previous.resume !== resume) refuse('commissioning-id-mismatch')
        committed = previous;return view()
      }
      const before = await schedule.view({ id: taskId })
      if (!matches(before, taskId, residentSessionId) || before.status !== 'paused') refuse('commissioning-schedule-mismatch')
      const route = await verifyRoute(residentSessionId)
      alive()
      if (!sameIdentity(readState(), taskId, residentSessionId)) refuse('commissioning-identity-mismatch')
      const current = await schedule.view({ id: taskId })
      if (!matches(current, taskId, residentSessionId) || current.status !== 'paused' || current.updatedAt !== before.updatedAt) refuse('commissioning-schedule-mismatch')
      alive()
      const transition = { version: 1, phase: 'prepared', id, taskId, residentSessionId, resume, route }
      await write(transition);prepared = true
      try {
        alive()
        if (resume) {
          const result = await schedule.edit({ id: taskId, action: 'update', patch: { active: true }, expectedUpdatedAt: current.updatedAt ?? null })
          if (!matches(result, taskId, residentSessionId) || result.status !== 'active') refuse('commissioning-resume-failed')
        }
        alive()
        const final = { ...transition, phase: 'armed' }
        await write(final);committed = final;prepared = false
        return view()
      } catch {
        // An edit can commit and then fail to acknowledge. Verify paused before calling this rolled back.
        try { await pause(schedule, taskId, residentSessionId) } catch { refuse('commissioning-recovery-required') }
        refuse('commissioning-arm-failed')
      }
    })
  }
  return { armed, view, arm }
}
