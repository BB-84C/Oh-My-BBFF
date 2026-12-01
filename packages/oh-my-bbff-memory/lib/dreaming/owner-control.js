/** Versioned local-owner commands carried by the private worker's existing bearer route. */
import { createHash } from 'node:crypto'
import { updateSharedSettings } from '../shared-settings.js'
import { readCandidate } from './candidates.js'
import { ResidentWriterHeldError } from './resident.js'
import { cadenceMinutes, scheduleCadenceMinutes } from './schedule.js'

export const MANAGE_VERSION = 1
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.includes(key))
const identity = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
const candidateId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const sameRoute = (saved, active) => saved?.provider === active?.provider && saved?.model === active?.model && (saved?.reasoningEffort || null) === (active?.reasoningEffort || null)
const safeRoute = route => identity(route?.provider) && identity(route.model) ? { provider: route.provider, model: route.model, ...(identity(route.reasoningEffort, 128) ? { reasoningEffort: route.reasoningEffort } : {}) } : null
const commands = {
  view: [], models: ['provider', 'model'], candidates: ['cursor'], candidate: ['id'],
  configure: ['settings'], 'retry-apply': [], rotate: [], 'candidate-decision': ['id', 'status', 'reason'],
}
const writes = new Set(['configure', 'retry-apply', 'rotate', 'candidate-decision'])
const beforeCommission = new Set(['view', 'models', 'configure'])
const envelope = ['action', 'version', 'command']
const ownerSettings = ['modelRoute', 'wakeIntervalHours', 'rotationEnabled', 'rotationContextRatio']
class Refusal extends Error {
  constructor(status, code) { super(code);this.status = status;this.code = code }
}
const refuse = (status, code) => { throw new Refusal(status, code) }
const invalid = () => refuse(400, 'invalid-manage-command')
const accepted = (result, status = 200) => [status, { ok: true, result }]
const catalogRow = row => identity(row?.id) && typeof row.name === 'string' ? { id: row.id, name: row.name.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256) } : null
const catalogRows = rows => Array.isArray(rows) ? rows.slice(0, 500).map(catalogRow).filter(Boolean) : []
async function listModels(llm, provider) {
  let timer
  try {
    const entries = await Promise.race([llm.listModels(provider), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('catalogue timeout')), 5000);timer.unref?.() })])
    if (!Array.isArray(entries)) throw new Error('catalogue unavailable')
    return entries
  } finally { clearTimeout(timer) }
}

function candidateRow(file) {
  const status = file.status ?? file.decision?.status ?? 'proposed'
  const { id, bytes, updatedAt } = file
  return { id, file: file.file, bytes, updatedAt, status, revision: hash([id, bytes, updatedAt, status, file.decision?.at ?? null]) }
}

/** No model or candidate writes are available through the public status readback. */
export function createOwnerControl({ resident, settings, file, legacy, get, isArmed, isClosed }) {
  const state = () => { const s = resident.kernel.readState().state;if (s.stateUnavailable) refuse(503, 'worker-state-unavailable');return s }
  const alive = (requiresArmed = true) => { if (isClosed()) refuse(503, 'worker-state-unavailable');if (requiresArmed && !isArmed()) refuse(409, 'commissioning-required') }
  async function view() {
    const schedule = await resident.scheduleView(), s = state(), saved = settings(), { selectedRoute, lastRequestRoute } = resident.ownerModelView()
    const modelRoute = saved.residentModelMode === 'fixed' ? safeRoute({ provider: saved.residentProvider, model: saved.residentModel, reasoningEffort: saved.residentReasoningEffort }) : null
    const configured = { modelRoute, wakeIntervalHours: saved.wakeIntervalHours, rotationEnabled: saved.rotationEnabled, rotationContextRatio: saved.rotationContextRatio }
    const minutes = scheduleCadenceMinutes(schedule.task)
    const armed = isArmed(), pending = armed ? [] : ['commissioning']
    if (modelRoute && !sameRoute(modelRoute, selectedRoute)) pending.push('model')
    if (minutes !== cadenceMinutes(saved.wakeIntervalHours)) pending.push('cadence')
    return { revision: hash([armed, s.residentSessionId, schedule.taskId, schedule.task?.updatedAt ?? null, schedule.status ?? null, configured]), settings: configured,
      effective: { modelRoute: safeRoute(selectedRoute), lastRequestRoute: safeRoute(lastRequestRoute), wakeIntervalHours: minutes === null ? null : minutes / 60 }, pending }
  }
  async function models({ provider, model }) {
    if ((provider !== undefined && !identity(provider)) || (model !== undefined && (!identity(provider) || !identity(model)))) invalid()
    const llm = get('llm')
    try {
      if (provider === undefined) return { providers: catalogRows(llm.listProviders()) }
      if (model === undefined) return { models: catalogRows(await listModels(llm, provider)) }
      const info = await llm.resolveModelInfo(provider, model, AbortSignal.timeout(5000))
      if (info?.provider !== provider || info?.id !== model) throw new Error('unknown route')
      const reasoning = info.reasoning
      return { reasoningEfforts: catalogRows(reasoning?.efforts), defaultEffort: identity(reasoning?.defaultEffort, 128) ? reasoning.defaultEffort : null }
    } catch { refuse(503, 'catalog-unavailable') }
  }
  function candidate(id) {
    if (!candidateId(id)) invalid()
    let output
    // Leave room for JSON escaping and metadata under the Hub's 64 KiB readback limit.
    try { output = readCandidate({ paths: resident.paths, id, maxBytes: Math.min(settings().toolReadMaxBytes, 8192) }) } catch { refuse(404, 'candidate-not-found') }
    const { content, includedBytes, truncated } = output
    return { item: candidateRow(output), content, includedBytes, truncated, trusted: false }
  }
  async function validatePatch(value) {
    if (!exact(value, ownerSettings) || !Object.keys(value).length) invalid()
    const patch = { ...value };delete patch.modelRoute
    if (Object.hasOwn(value, 'modelRoute')) {
      const route = value.modelRoute
      if (!exact(route, ['provider', 'model', 'reasoningEffort']) || !identity(route.provider) || !identity(route.model) || (Object.hasOwn(route, 'reasoningEffort') && !identity(route.reasoningEffort, 128))) invalid()
      try {
        const llm = get('llm'), catalogue = await listModels(llm, route.provider)
        if (catalogue.length && !catalogue.some(row => row?.id === route.model)) throw new Error('model not in the native catalogue')
        const resolved = await llm.resolveCallConfig(route, AbortSignal.timeout(5000))
        if (resolved?.provider !== route.provider || resolved?.model !== route.model || (route.reasoningEffort && resolved?.reasoningEffort !== route.reasoningEffort)) throw new Error('route changed')
      } catch { refuse(400, 'model-route-unavailable') }
      Object.assign(patch, { residentModelMode: 'fixed', residentProvider: route.provider, residentModel: route.model, residentReasoningEffort: route.reasoningEffort || '' })
    }
    return patch
  }
  async function applyAndRead() {
    // Once saved, even a writer conflict is an application failure, not an unsaved refusal.
    if (isArmed()) { try { await resident.applyOwnerSettings() } catch {} }
    alive(false)
    const result = await view()
    return accepted(result, result.pending.length ? 202 : 200)
  }
  let tail = Promise.resolve()
  const serial = fn => { const entry = tail.then(fn, fn);tail = entry.catch(() => {});return entry }
  return async body => {
    try {
      if (body.version !== MANAGE_VERSION) refuse(400, 'unsupported-manage-version')
      const key = body.command
      if (typeof key !== 'string' || !Object.hasOwn(commands, key)) invalid()
      const mutates = writes.has(key)
      if (!exact(body, [...envelope, ...commands[key], ...(mutates ? ['confirm', 'expectedRevision'] : [])])) invalid()
      if (mutates && body.confirm !== true) refuse(400, 'confirmation-required')
      if (mutates && (!identity(body.expectedRevision, 64))) invalid()
      const requiresArmed = !beforeCommission.has(key)
      alive(requiresArmed);state()
      if (key === 'view') return accepted(await view())
      if (key === 'models') return accepted(await models(body))
      if (key === 'candidate') return accepted(candidate(body.id))
      if (key === 'candidates') {
        if (body.cursor !== undefined && (!Number.isSafeInteger(body.cursor) || body.cursor < 0)) invalid()
        const { total, pending, nextCursor, items } = resident.kernel.candidates({ cursor: body.cursor, limit: 40, includeReviewed: true })
        return accepted({ total, pending, nextCursor, items: items.map(candidateRow) })
      }
      return await serial(async () => {
        alive(requiresArmed);state()
        if (key === 'candidate-decision') {
          if (!['reviewed', 'rejected'].includes(body.status) || typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > settings().stageReasonMaxChars) invalid()
          const { item } = candidate(body.id)
          if (item.revision !== body.expectedRevision) refuse(409, 'stale-revision')
          if (item.status !== 'proposed') refuse(409, 'candidate-already-decided')
          try { await resident.kernel.decideCandidate({ ids: [body.id], status: body.status, reason: body.reason.trim(), actor: 'owner', onlyProposed: true }) }
          catch (error) {
            if (error?.code === 'memory-candidate-unknown') refuse(404, 'candidate-not-found')
            if (error?.code === 'memory-candidate-already-decided') refuse(409, 'candidate-already-decided')
            throw error
          }
          const result = candidate(body.id)
          if (result.item.status !== body.status) refuse(503, 'worker-operation-failed')
          return accepted(result)
        }
        if ((await view()).revision !== body.expectedRevision) refuse(409, 'stale-revision')
        if (key === 'configure') {
          const patch = await validatePatch(body.settings)
          alive(false)
          if ((await view()).revision !== body.expectedRevision) refuse(409, 'stale-revision')
          try { await updateSharedSettings(file, patch, legacy) }
          catch (error) { if (error?.code === 'memory-settings-invalid') invalid();throw error }
          return applyAndRead()
        }
        if (key === 'retry-apply') return applyAndRead()
        if (resident.ownerBusy()) refuse(409, 'worker-busy')
        const result = await resident.rotate({ trigger: 'manual' })
        if (!result.rotated) refuse(503, 'worker-operation-failed')
        return accepted({ from: result.from, to: result.to, view: await view() })
      })
    } catch (error) {
      if (error instanceof Refusal) return [error.status, { ok: false, code: error.code }]
      if (error instanceof ResidentWriterHeldError) return [409, { ok: false, code: 'writer-held' }]
      if (error?.code === 'dreaming-owner-busy') return [409, { ok: false, code: 'worker-busy' }]
      if (error?.code === 'dreaming-owner-model-unavailable') return [400, { ok: false, code: 'model-route-unavailable' }]
      return [503, { ok: false, code: 'worker-operation-failed' }]
    }
  }
}
