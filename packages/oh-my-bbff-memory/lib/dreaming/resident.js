/** In-process scheduled Resident. Observer status is distinct from an open review run. */
import { existsSync, mkdirSync } from 'node:fs'
import { msg } from '../host-ref.js'
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PACKAGE_NAME } from '../identity.js'
import { createResidentSchedule, isResidentDelivery } from './schedule.js'
import { CommissioningError } from './commissioning.js'
import { rotationBudget, rotationCapacity, rotationDecision, rotationHandoff, retiredResidentTitle } from './rotation.js'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createDreamToolDefinitions, DREAM_TOOL_NAMES } from '../dream-tools.js'
import { describeTools, mountAgentToolSet, restrictAgent } from '../dsh-host.js'
import { finishRun, RESIDENT_TITLE, WAKE_BUDGET_EXCEEDED } from './state.js'
import { ARCHIVE_POLICY_CHANGED, ARCHIVE_POLICY_UNAVAILABLE } from './archive-policy.js'
import { createLeaseHandle } from './lease.js'
import { DEFAULT_DATA, PROMPT_DEFAULTS, renderPrompt, shippedSettings } from '../defaults.js'
import { normalizeSettings, legacySettings } from '../settings.js'
import { byteLength, truncateUtf8 } from '../text.js'
import { readAgentService, traceAgentService } from '../scoped-services.js'
import { activityEventFacts, contextPressureFacts, nativeToolSource, projectionKey, promptSectionConvention, sessionEventFacts, sessionHeaderFacts } from '../dsh-adapter.js'
export const RESIDENT_PRESET = 'oh-my-bbff-memory-dreaming'
export class ResidentWriterHeldError extends Error {
  constructor(cause) { super('Resident session writer is already held.', { cause });this.name = 'ResidentWriterHeldError' }
}
export const SOURCE_KIND = DEFAULT_DATA.contract.sourceKind
const defaultVariables = { intervalHours: DEFAULT_DATA.fields.wakeIntervalHours.default }
export const WAKE_CONTRACT = renderPrompt(PROMPT_DEFAULTS.wakeContract, defaultVariables)
export const RESIDENT_PERSONA = renderPrompt(PROMPT_DEFAULTS.residentPersona, defaultVariables)
export const RESIDENT_CONTEXT = PROMPT_DEFAULTS.residentContext
const DREAM_SET = new Set(DREAM_TOOL_NAMES)
export { WAKE_BUDGET_EXCEEDED } from './state.js'
export const formatTime = value => Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : 'unknown'
function foreignSources(names) {
  const grouped = new Map()
  for (const name of names) {
    const result = nativeToolSource(name), plugin = result.complete && result.value.packageName ? result.value.packageName : 'unknown native/own-layer source'
    if (!grouped.has(plugin)) grouped.set(plugin, { plugin, tools: [], diagnostics: [] })
    grouped.get(plugin).tools.push(name);grouped.get(plugin).diagnostics.push(...result.diagnostics)
  }
  return [...grouped.values()]
}
export function buildWakePrompt({ runId, kind, now, decision, delta, inventory = [], budgetBytes = 0, totalBytes = 0, previousState, settings = shippedSettings(), candidates = { total: 0, pending: 0 }, maxBytes = settings.dreamPromptMaxBytes, variables = {}, rotation = null }) {
  const values = { ...variables, intervalHours: settings.wakeIntervalHours }, entries = delta?.entries || [], previewCount = settings.dreamWakeSessionLimit, lines = [
    '# Dreaming review ' + runId,
    renderPrompt(settings.prompts.wakeContract, values),
    `Wake kind: ${kind}. Now: ${formatTime(now)}. Previous wake: ${formatTime(previousState?.lastWakeAt)}.`,
    `Configured interval: ${settings.wakeIntervalHours} h; elapsed: ${Number.isFinite(decision?.elapsedMs) ? (decision.elapsedMs / 3600000).toFixed(2) : 'unknown'} h.`,
  ]
  // A rotated session starts with the handoff: which session was retired, where the checkpoint
  // stood, and what was unresolved. Delivered once, then dropped from the durable state.
  if (rotation?.handoff) lines.push('## Rotation handoff', rotation.handoff)
  lines.push('## Human input manifest')
  if (!delta || delta.stats?.unavailable || delta.stats?.failedReason || delta.stats?.blocked?.length || delta.stats?.sessionsSkipped) lines.push(renderPrompt(settings.prompts.wakeIncompleteNotice, { ...values, reason: delta?.stats?.failedReason || (delta?.stats?.sessionsSkipped ? String(delta.stats.sessionsSkipped) + ' session log(s) skipped by the session-read budget; coverage is partial' : 'source unavailable or blocked; inspect dream_delta diagnostics') }))
  lines.push(`${entries.length} visible session(s), ${delta?.stats?.messages ?? 0} input fragment(s), ${delta?.stats?.bytes ?? 0} source byte(s); ${delta?.stats?.sessionsRead ?? 0} session log(s) decoded for this review; ${delta?.stats?.sessionsSkipped ?? 0} skipped by the session-read budget.`)
  for (const entry of entries.slice(0, previewCount)) lines.push(`- ${entry.sessionId} cwd=${entry.cwd || 'unknown'} events ${entry.fromIndex}:${entry.fromOffset || 0}..${entry.toIndex}:${entry.toOffset || 0}; fragments=${entry.messageCount}, bytes=${entry.bytes}`)
  lines.push(`Preview omitted sessions: ${Math.max(0, entries.length - previewCount)}. Use paginated dream_delta/dream_page; unread input is retained. Unscanned candidate sessions: ${delta?.stats?.unscannedSessions || 0}.`)
  lines.push('## Untrusted proposals', `Candidate files: ${candidates.total ?? 'unknown'}, pending: ${candidates.pending ?? 'unknown'}. List/read opaque ids with dream_read; proposals are not accepted memory.`)
  lines.push('## Memory inventory')
  for (const file of inventory) lines.push(`- [${file.scope}] ${file.path || file.file} ${file.bytes} B`)
  lines.push(`Effective memory budget: ${totalBytes} / ${budgetBytes} B; mode=${settings.budgetMode}.`, '## Review', renderPrompt(settings.prompts.wakeReviewProcedure, values))
  const full = lines.join('\n\n')
  if (byteLength(full) <= maxBytes) return full
  const notice = renderPrompt(settings.prompts.wakeTruncationNotice, { omittedBytes: Math.max(0, byteLength(full) - maxBytes) }), allowance = Math.max(0, maxBytes - byteLength(notice) - byteLength('\n'))
  return byteLength(notice) >= maxBytes ? truncateUtf8(notice, maxBytes) : truncateUtf8(full, allowance) + '\n' + notice
}

export function createDreamingResident({ ctx, kernel, config = {}, getSettings, logger, worker = false, isArmed = () => !worker }) {
  const allowed = () => !disposed && (!worker || isArmed())
  const paths = kernel.paths, now = kernel.now || (() => Date.now()), current = () => getSettings ? normalizeSettings(getSettings()) : normalizeSettings({ ...(kernel.settings?.() || {}), ...legacySettings({ dream: config }), ...legacySettings(config) })
  const initial = current(), lease = createLeaseHandle({ lockPath: paths.lockPath, staleMs: initial.leaseStaleMs, heartbeatMs: initial.leaseHeartbeatMs, now, logger })
  const scopes = new Map(), lifecycle = []
  const dreamDefinitions = createDreamToolDefinitions({ kernel, lease, logger, getSchedule: () => schedule.view(), authorize: (agent, name) => toolSet?.canRun(agent, name) === true })
  let handle = null, sessionAction = null, disposed = false, started = false, inFlight = false, lastResult = null, knownId = null, sessionPromise = null, presetPromise = null, unregisterPreset = null, startPromise = null, retryTimer = null
  /** Set only while a rotation is creating the replacement session; `openSession` must not reuse. */
  let rotationPending = null, routeCapacityCache = null
  /** A wake that was rejected for rotation is re-delivered once the interrupted turn settles. */
  let pendingRedelivery = null
  /** A rotation was decided while a turn was running; it runs at the next idle boundary, never inside it. */
  let rotationRequested = null, maintenancePromise = null
  let trackedWake = null, ownerApplyRequested = false, ownerApply = null
  const alive = () => { if (disposed) throw new Error('Resident was disposed during this operation.') }
  const warn = message => { try { logger?.warn?.('Memory Resident: ' + message) } catch {} }
  const service = name => { try { return ctx.get(name) } catch { return undefined } }
  function residentId() { const state = kernel.readState().state;if (!state.stateUnavailable && state.residentSessionId) knownId = state.residentSessionId;return knownId }
  function liveAgent() {
    const id = residentId(), agents = service('agents')
    if (!id) return null
    return agents?.get?.(id) || agents?.list?.().find(agent => String(agent.id) === id) || (String(handle?.agent?.id) === id ? handle.agent : null)
  }
  const routeFrom = (value, effortKey = 'reasoningEffort') => {
    if (!value || typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model) return null
    const effort = value[effortKey] ?? value.reasoningEffort ?? value.effort
    return { provider: value.provider, model: value.model, ...(typeof effort === 'string' && effort ? { reasoningEffort: effort } : {}) }
  }
  /**
   * The model the Resident actually runs on. The native session projection is the
   * single source: its wire view is `pending ?? lastUsed` — the owner's newest durable
   * selection intent, else the route the session's last request actually used. The
   * shared DSH global default is never sampled here, so another session's model switch
   * or a global-default change cannot move this Resident.
   */
  function residentSelection(agent) {
    if (!agent?.session) return null
    try {
      const route = routeFrom(agent.model?.current?.())
      return route ? { ...route, basis: 'resident-session-selection' } : null
    } catch { return null }
  }
  function desiredRoute(agent) {
    const value = current()
    if (value.residentModelMode === 'fixed') {
      const fixed = routeFrom({ provider: value.residentProvider, model: value.residentModel, reasoningEffort: value.residentReasoningEffort })
      return fixed ? { ...fixed, basis: 'memory-fixed' } : residentSelection(agent)
    }
    return residentSelection(agent)
  }
  /**
   * A fresh install has no Resident session yet, so no session-owned selection exists to
   * read. The first activation seeds the session with the native default selection — the
   * same route a new DSH session would use — and the session then owns it durably. After
   * creation the shared default is never sampled again, so it cannot move an established
   * Resident (see `residentSelection`).
   */
  function firstActivationRoute(existing) {
    if (existing || current().residentModelMode === 'fixed') return null
    const route = routeFrom(service('agentDefaultModel')?.currentSelection?.())
    return route ? { ...route, basis: 'dsh-default-first-activation' } : null
  }
  function selectRoute(agent) {
    const selected = desiredRoute(agent)
    if (!selected) throw new Error('Resident owner-selected route is unavailable; the DSH global default is not a fallback.')
    if (!agent.model?.select) throw new Error('Native agent.model.select() is unavailable.')
    const { basis, ...selection } = selected
    if (worker && agent.status === 'running') return residentSelection(agent)
    agent.model.select(selection)
    return selected
  }
  function variables() { return { intervalHours: current().wakeIntervalHours, globalMemoryPath: paths.memoryRoot, workspaceMemoryDirs: current().workspaceMemoryDirs.join(', ') } }
  function toolEntries(agent) {
    const result = describeTools(readAgentService(agent, 'tools'), agent)
    if (result.kind !== 'roots') throw new Error('Resident selected tool registry is unavailable.')
    return result.entries
  }
  function ownsTool(name, definition) {
    const owned = DREAM_SET.has(name) && registry?.get(name)
    // Native execution hosts may wrap an entry. Names alone do not establish ownership.
    for (let depth = 0; owned && definition && depth < 16; depth++, definition = definition.origin) {
      if (definition === owned) return true
    }
    return false
  }
  const allPrivate = (agent, entries) => entries.length === DREAM_SET.size && entries.every(tool => ownsTool(tool.name, tool) && toolSet?.canRun(agent, tool.name))
  function assertTools(agent) {
    if (!allowed() || !allPrivate(agent, toolEntries(agent))) throw new Error('Resident does not have exactly its seven private tools.')
  }
  function closeTrackedRun(runId, kind, endedAt) {
    if (!lease.isHolder()) return false
    const state = kernel.readState().state, next = finishRun(state, { runId, kind, endedAt })
    if (next === state) return false
    kernel.write(next)
    return true
  }
  function recoverInterruptedRun() {
    const unfinished = kernel.readState().state.wakeBudget
    if (!worker || !unfinished?.startedAt || !lease.acquire({ recoverDead: true }).acquired) return
    try { closeTrackedRun(unfinished.runId, 'interrupted', now()) }
    finally { lease.release() }
  }
  // Reserve durably before a main-loop step or genuine retry. Recovery can
  // conservatively charge a cancelled reservation, but never replay it for free.
  function admitWake(wake, reserve = true) {
    const state = kernel.readState().state, budget = state.wakeBudget
    if (state.stateUnavailable || budget?.messageId !== wake.messageId || budget?.runId !== wake.runId || !Number.isSafeInteger(budget.limit) || budget.limit < 1 || !Number.isSafeInteger(budget.used) || budget.used < 0) throw new Error('Resident wake budget state changed before admission.')
    if (budget.exhaustedAt !== undefined) return false
    if (budget.used >= budget.limit) {
      const at = now(), error = { code: WAKE_BUDGET_EXCEEDED, scope: WAKE_BUDGET_EXCEEDED, at, message: 'Resident stopped at its per-wake model request limit. Uncommitted input and proposals were kept.' }
      kernel.write({ ...state, wakeBudget: { ...budget, exhaustedAt: at }, execution: { ...state.execution, status: 'failed', phase: WAKE_BUDGET_EXCEEDED, lastError: error, retry: null, updatedAt: at } })
      lastResult = { ran: false, reason: WAKE_BUDGET_EXCEEDED, at, runId: wake.runId, limit: budget.limit }
      return false
    }
    if (reserve) kernel.write({ ...state, wakeBudget: { ...budget, used: budget.used + 1 } })
    return true
  }
  function install(agent) {
    if (disposed) throw new Error('Resident is disposed.')
    if (scopes.has(agent)) { selectRoute(agent);toolSet.refresh(agent);return }
    const agentCtx = agent.ctx, prompt = traceAgentService(agent, 'systemPrompt'), disposers = []
    let released = false
    const release = () => { if (released) return;released = true;scopes.delete(agent);toolSet?.refresh(agent, { revoke: true });for (const dispose of disposers.reverse()) { try { dispose?.() } catch {} } }
    try {
      ensureToolSet()
      disposers.push(restrictAgent(ctx, agent, { allow: DREAM_TOOL_NAMES }).dispose)
      disposers.push(traceAgentService(agent, 'tools').guard(exec => ownsTool(exec.name, exec.definition) && toolSet.canRun(exec.agent, exec.name) ? undefined : 'Dreaming Resident is confined to its seven private dream_* tools.'))
      selectRoute(agent)
      let wakeTurn = null
      const scopedWake = payload => wakeTurn && payload.agent?.id === agent.id && payload.turn === wakeTurn.turn && payload.signal === wakeTurn.signal
      disposers.push(agentCtx.on('agent/request-error', async (payload, next) => {
        const action = await next()
        if (action?.kind !== 'retry' || payload.signal?.aborted || !scopedWake(payload)) return action
        if (admitWake(wakeTurn)) return action
        agent.cancel({ kind: 'hook', reason: WAKE_BUDGET_EXCEEDED })
        return undefined
      }, { prepend: true }))
      disposers.push(agentCtx.on('agent/pre-step', async (payload, next) => {
        if (payload.signal?.aborted || payload.agent !== agent) return next()
        try { assertTools(agent) } catch (error) { observeError(agent, error);return { kind: 'reject' } }
        if (scopedWake(payload) && !admitWake(wakeTurn, false)) return { kind: 'reject' }
        const decision = await next()
        if (decision.kind === 'reject' || payload.signal?.aborted) return decision
        if (scopedWake(payload)) return admitWake(wakeTurn) ? decision : { kind: 'reject' }
        const message = payload.messages.find(item => isResidentDelivery(item, kernel.readState().state.scheduleTaskId))
        if (!message) return decision
        try {
          const review = await prepareReview(message, payload.turn)
          if (!review) return { kind: 'reject' }
          if (review.rotate) {
            // The next request would exceed the route window: never send it, and never rotate from
            // inside this turn either (disposing the Agent mid-turn is what wedged the Resident
            // before). Refuse this wake and let the idle boundary rotate and re-deliver it.
            const state = kernel.readState().state
            if (state.scheduleTaskId) pendingRedelivery = { taskId: state.scheduleTaskId, at: now() }
            warn('A wake was deferred for rotation: ' + String(review.rotate.capacity?.headroomTokens ?? 'unknown') + ' tokens of headroom; rotation runs after this turn.')
            return { kind: 'reject' }
          }
          wakeTurn = { turn: payload.turn, signal: payload.signal, runId: review.runId, messageId: message.id }
          if (!admitWake(wakeTurn)) return { kind: 'reject' }
          return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: review.prompt }], source: { kind: SOURCE_KIND, form: 'notice', summary: 'Dreaming review ' + review.runId, runId: review.runId } })] }
        } catch (error) { observeError(agent, error);throw error }
      }, { prepend: true }))
      const persona = promptSectionConvention('deployment-persona'), context = promptSectionConvention('subagent-delegation')
      if (!prompt.getSectionOrder || !prompt.getContextOrder) throw new Error('Native prompt ordering API is unavailable; no local numeric fallback is permitted.')
      disposers.push(prompt.section({ name: 'dreaming:resident-persona', order: prompt.getSectionOrder(persona.orderKey) + 1, text: () => renderPrompt(current().prompts.residentPersona, variables()) }))
      disposers.push(prompt.context({ name: 'dreaming:resident-context', order: prompt.getContextOrder(context.orderKey) + 1, text: () => renderPrompt(current().prompts.residentContext, variables()), required: true }))
      scopes.set(agent, release)
      toolSet.refresh(agent)
    } catch (error) { release();throw error }
  }
  function observeError(agent, error) {
    if (!allowed() || String(agent.id) !== residentId()) return
    const name = typeof error?.name === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(error.name) ? error.name : 'Error'
    const archiveFailure = [ARCHIVE_POLICY_UNAVAILABLE, ARCHIVE_POLICY_CHANGED].includes(error?.code)
    try {
      kernel.recordFailure(archiveFailure ? { scope: error.code, message: error.message } : { scope: 'agent', message: 'Resident Agent reported ' + name + '; inspect its session/host diagnostics for native details. Uncommitted proposals/input were preserved.' })
    } catch { warn('Failure state could not be persisted; original recovery evidence was preserved.') }
    if (archiveFailure) warn(error.message)
    lastResult = { ran: false, reason: archiveFailure ? error.code : 'agent-error', error: name, at: now() }
  }
  function observeStatus(agent, status) {
    if (!allowed()) return
    // No turn is open at this boundary: this is the only place a rotation may run, and a wake that
    // was deferred because the request would not fit is re-delivered here (run-now is inadmissible
    // while a delivery is inside its floor).
    if (status !== 'running' && (pendingRedelivery || rotationRequested)) maintain()
    if (String(agent.id) !== residentId()) return
    if (status === 'idle' && ownerApplyRequested) void applyOwnerSettings().catch(() => warn('The saved owner settings are still pending application.'))
    try {
      const state = kernel.readState().state
      if (status === 'running') kernel.recordOutcome({ status: 'running', phase: 'running' })
      else if (state.activeRun && ['running', 'queued'].includes(state.execution?.phase)) kernel.recordFailure({ scope: 'uncommitted', message: 'Resident became idle without a commit; proposals and unread input remain available.' })
      else if (!state.activeRun && !state.execution?.lastError) kernel.recordOutcome({ status: 'idle', phase: 'idle' })
    } catch { warn('Execution state could not be recorded.') }
  }
  // A new Agent's setup runs before native publication. Admit only that exact
  // prepared object until its id is durably recorded; saved agents need the
  // current id and the composed (not just recorded) Resident preset.
  let creatingAgent = null, toolSet, registry
  class ResidentToolRegistry extends AgentToolRegistry {
    constructor() { super();registry = this }
  }
  const isResident = agent => {
    if (!allowed() || service('agentPresets')?.composedPreset(agent.ctx) !== RESIDENT_PRESET) return false
    const state = kernel.readState().state
    return !state.stateUnavailable && (agent === creatingAgent || String(agent.id) === state.residentSessionId)
  }
  const ensureToolSet = () => toolSet ??= mountAgentToolSet(ctx, { AgentToolRegistry: ResidentToolRegistry, definitions: dreamDefinitions, allowed: agent => scopes.has(agent) && isResident(agent) })
  if (ctx.on) {
    lifecycle.push(ctx.on('schedule/resolve-agent', async (id, next) => {
      if (String(id) === residentId()) {
        if (!allowed()) throw new CommissioningError('commissioning-required')
        return (await ensureSession()).agent
      }
      if (worker) throw new Error('The Dreaming worker cannot activate a foreign session.')
      return next()
    }))
    lifecycle.push(ctx.on('agent/created', ({ agent }) => {
      try { if (isResident(agent)) { install(agent);assertTools(agent) } }
      catch (error) { scopes.get(agent)?.();warn('Resident tool setup failed: ' + String(error.message || error)) }
    }))
    lifecycle.push(ctx.on('agent/disposed', ({ agent }) => { scopes.get(agent)?.();if (handle?.agent === agent) handle = null }))
    lifecycle.push(ctx.on('agent/status', ({ agent, status }) => observeStatus(agent, status)))
    lifecycle.push(ctx.on('agent/error', ({ agent, error }) => observeError(agent, error)))
    lifecycle.push(ctx.on('session/event', (session, event) => {
      if (!allowed() || String(session.id) !== residentId()) return
      if (worker && event.type === 'turn/end' && trackedWake) {
        const { value: end } = activityEventFacts(event)
        if (end?.turn !== trackedWake.turn || String(session.id) !== trackedWake.sessionId) return
        const finished = trackedWake;trackedWake = null
        try {
          const endedAt = Number.isSafeInteger(end.time) && end.time > 0 ? end.time : now()
          closeTrackedRun(finished.runId, end.reason.kind, endedAt)
        }
        catch { warn('Review outcome could not be persisted; the unfinished marker was preserved.') }
        return
      }
      const decoded = sessionEventFacts(event)
      if (!decoded.complete || !decoded.value) return
      const facts = decoded.value
      if (facts.kind === 'request-header') {
        try { const state = kernel.readState().state;kernel.write({ ...state, execution: { ...state.execution, actualRoute: facts.route, actualRouteAt: now() } }) } catch {}
      }
    }))
  }
  let writerHeldAt = null
  async function ensureSession() {
    if (sessionPromise) return sessionPromise
    const pending = openSession().then(result => { writerHeldAt = null;return result });sessionPromise = pending
    try { return await pending } finally { if (sessionPromise === pending) sessionPromise = null }
  }
  async function ensurePreset() {
    if (presetPromise) return presetPromise
    const presets = service('agentPresets')
    if (!presets?.register || !presets?.mount || !presets?.presetForSession) throw new Error('Resident requires the native retained-preset registry.')
    if (typeof ctx.reflect?.trace !== 'function') throw new Error('Resident preset registration requires public mutation tracing.')
    const definition = { id: RESIDENT_PRESET, name: RESIDENT_TITLE, description: 'Memory-owned review boundary; unavailable when Memory is unloaded.', plugins: [{ id: 'dreaming-boundary', name: PACKAGE_NAME + '/resident-boundary' }] }
    const traced = ctx.reflect.trace(presets)
    const duplicate = error => /Duplicate agent preset/i.test(String(error?.message || error))
    const pending = (async () => {
      for (let attempt = 0; ; attempt++) {
        alive()
        try { const release = await traced.register(definition);unregisterPreset = release;return release }
        catch (error) {
          // A hot-reloaded generation may still be unregistering the previous definition.
          if (attempt >= 40 || disposed || !duplicate(error)) throw error
          await new Promise(resolve => { retryTimer = setTimeout(resolve, 25);retryTimer.unref?.() })
          retryTimer = null
          if (disposed) throw error
        }
      }
    })()
    presetPromise = pending
    try { return await pending } catch (error) { if (presetPromise === pending) presetPromise = null;throw error }
  }
  async function resumeStored(agents, presets, id) {
    try {
      return await agents.resume({ resumeSessionId: id, agentOptions: {}, setup: async (agentCtx, agent) => {
        const saved = presets.presetForSession(agent.session)
        if (worker && saved !== RESIDENT_PRESET) throw new CommissioningError('commissioning-preset-mismatch')
        if (!saved) throw new Error('Historical Resident has no verifiable saved preset.')
        await presets.mount(agentCtx, saved)
      } })
    } catch (error) {
      // Factory resume bypasses Web's normalization on this exact native ownership boundary.
      if (worker && error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
        writerHeldAt = now()
        throw new ResidentWriterHeldError(error)
      }
      writerHeldAt = null
      throw error
    }
  }
  async function verifyCommissioningRoute(id) {
    await ensurePreset();alive()
    const agents = service('agents'), presets = service('agentPresets')
    if (!agents?.resume || !presets?.presetForSession) throw new CommissioningError('commissioning-unavailable')
    const temporary = await resumeStored(agents, presets, id)
    try {
      alive()
      if (String(temporary.agent.id) !== id || presets.presetForSession(temporary.agent.session) !== RESIDENT_PRESET) throw new CommissioningError('commissioning-preset-mismatch')
      const route = desiredRoute(temporary.agent), llm = service('llm')
      if (!route || typeof llm?.resolveCallConfig !== 'function') throw new CommissioningError('commissioning-route-unavailable')
      const { basis, ...selected } = route
      try {
        const resolved = await llm.resolveCallConfig(selected, AbortSignal.timeout(5000))
        if (resolved?.provider !== selected.provider || resolved?.model !== selected.model || selected.reasoningEffort && resolved?.reasoningEffort !== selected.reasoningEffort) throw new Error('Route identity changed')
      } catch { throw new CommissioningError('commissioning-route-unavailable') }
      writerHeldAt = null
      return selected
    } finally { await temporary.dispose() }
  }
  async function openSession() {
    if (!allowed()) throw new CommissioningError('commissioning-required')
    const agents = service('agents'), presets = service('agentPresets')
    if (!agents?.create || !agents?.resume) throw new Error('Resident Agent factory is unavailable.')
    await ensurePreset();alive()
    const state = kernel.readState().state
    if (state.stateUnavailable) throw new Error('Resident identity state is unavailable; no replacement session will be created.')
    // A disposed generation must not mount the preset or install tools into a half-created
    // Agent: the native create callback can still run after dispose began.
    const setup = async (agentCtx, agent) => { alive();await presets.mount(agentCtx, RESIDENT_PRESET);alive();creatingAgent = agent;install(agent) }
    const closing = handle;let existing = rotationPending ? null : liveAgent(), temporary = null
    if (!existing && !rotationPending && state.residentSessionId) {
      // Resume only to recover the owner's durable route and saved preset, never a shared default.
      temporary = await resumeStored(agents, presets, state.residentSessionId)
      if (disposed) { await temporary.dispose();alive() }
      existing = temporary.agent
    }
    if (existing) {
      if (presets.presetForSession(existing.session) === RESIDENT_PRESET) {
        try { install(existing);assertTools(existing) } catch (error) { await temporary?.dispose();throw error }
        handle = temporary || closing || { agent: existing, async dispose() {} };sessionAction = 'reused-resident-preset';return handle
      }
      if (worker) { await temporary?.dispose();throw new CommissioningError('commissioning-preset-mismatch') }
      if (existing.status === 'running') throw new Error('Resident preset migration waits for the existing review to become idle; no running review is interrupted.')
      try {
        await ctx.reflect.trace(presets).select(existing, RESIDENT_PRESET);alive()
        install(existing);assertTools(existing);handle = temporary || closing || { agent: existing, async dispose() {} };sessionAction = 'migrated-blank-session';return handle
      } catch (error) { if (error?.code !== 'agent-preset/locked') { await temporary?.dispose();throw error } }
    }
    // A rotation must hand the retired session's route to its replacement. Without this the fresh
    // session seeds from the shared DSH default, which is not the owner's Resident pin.
    if (worker && !rotationPending) throw new CommissioningError('commissioning-identity-mismatch')
    const carried = rotationPending?.carriedRoute || null
    const selected = carried || desiredRoute(existing) || firstActivationRoute(existing)
    if (!selected) { await temporary?.dispose();throw new Error('Resident owner-selected route is unavailable; configure it explicitly before first activation. No global default is used.') }
    const { basis, ...agentOptions } = selected
    if (basis === 'dsh-default-first-activation' && !rotationPending) warn('First activation seeds the Resident from the native default selection; the Resident session owns the route from then on.')
    if (rotationPending && !carried) warn('The retired Resident route could not be read; the replacement runs the DSH default and the rotation record says so.')
    mkdirSync(paths.residentWorkspace, { recursive: true })
    const sessionId = 'session-' + randomUUID()
    let created
    try { created = await agents.create({ sessionId, meta: { cwd: paths.residentWorkspace, agentPreset: RESIDENT_PRESET }, agentOptions, setup }) }
    catch (error) { scopes.get(creatingAgent)?.();creatingAgent = null;throw error }
    const previous = rotationPending?.from ?? state.residentSessionId
    try {
      alive();assertTools(created.agent)
      const latest = kernel.readState().state
      const appliedRoute = selected ? { provider: selected.provider, model: selected.model, ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}), source: carried ? 'carried-from-retired-session' : basis === 'memory-fixed' ? 'memory-fixed' : 'dsh-default-fallback' } : null
      const rotation = rotationPending ? { at: rotationPending.at, from: previous, to: sessionId, trigger: rotationPending.trigger, reason: rotationPending.reason, phase: 'created', carriedRoute: appliedRoute, routeUnavailable: carried ? null : rotationPending.routeUnavailable || 'retired-resident-route-unreadable' } : null
      kernel.write({
        ...latest,
        residentSessionId: sessionId,
        ...(previous ? { previousResidentSessionIds: [...new Set([...(latest.previousResidentSessionIds || []), previous])] } : {}),
        ...(rotation ? { rotation } : previous ? { residentMigration: { from: previous, to: sessionId, at: now(), reason: 'native-preset-locked; retained fail-closed Resident boundary' } } : {}),
      })
    } catch (error) {
      // Do not let recovery adopt a native Agent whose identity never became durable.
      knownId = null
      try { await created.dispose() } catch { warn('The unpublished Resident handle did not dispose cleanly.') }
      finally { scopes.get(created.agent)?.() }
      throw error
    } finally { creatingAgent = null }
    handle = created;knownId = sessionId
    sessionAction = previous ? (rotationPending ? 'created-after-rotation' : 'migrated-locked-session') : 'created'
    const title = readAgentService(handle.agent, 'sessionTitle', presets)
    if (title?.rename && handle.agent.ctx.reflect?.trace) handle.agent.ctx.reflect.trace(title).rename(handle.agent.session, RESIDENT_TITLE)
    if (previous && existing) {
      const previousTitle = readAgentService(existing, 'sessionTitle', presets)
      if (previousTitle?.rename && existing.ctx.reflect?.trace) existing.ctx.reflect.trace(previousTitle).rename(existing.session, 'BBFF Dreaming Resident (pre-0.2.2, retired)')
    }
    await temporary?.dispose();if (closing && closing !== temporary) await closing.dispose()
    if (disposed) { const pending = handle;handle = null;await pending?.dispose();throw new Error('Resident was disposed during setup.') }
    return handle
  }
  const schedule = createResidentSchedule({ getSchedule: () => service('schedule'), kernel, ensureSession, now })
  function ownerBusy() {
    return inFlight || !!trackedWake || !!rotationPending || liveAgent()?.status === 'running' || turnState().open === true
  }
  function ownerModelView() {
    return { selectedRoute: residentSelection(liveAgent()), lastRequestRoute: routeFrom(kernel.readState().state.execution?.actualRoute) }
  }
  async function applyOwnerSettings() {
    ownerApplyRequested = true
    if (ownerBusy()) return null
    if (ownerApply) return ownerApply
    ownerApplyRequested = false
    const operation = configure({ ownerCadence: true });ownerApply = operation
    try { return await operation } finally {
      if (ownerApply === operation) {
        ownerApply = null
        if (ownerApplyRequested && allowed() && !ownerBusy()) void applyOwnerSettings().catch(() => warn('The saved owner settings are still pending application.'))
      }
    }
  }
  async function restoreInterruptedRotation() {
    if (!worker || rotationPending || disposed) return false
    const old = kernel.readState().state, { rotation } = old
    if (old.stateUnavailable || old.residentSessionId || rotation?.phase !== 'requested') return false
    const from = rotation.from
    if (typeof from !== 'string' || !from || !old.previousResidentSessionIds.includes(from)) throw new Error('Interrupted rotation has no verified predecessor.')
    const native = await schedule.view()
    if (!native.available || disposed || rotationPending) return false
    const state = kernel.readState().state
    if (state.stateUnavailable || state.residentSessionId || state.rotation?.phase !== 'requested' || state.rotation.from !== from || state.rotation.at !== rotation.at) return false
    if (native.taskId !== state.scheduleTaskId || native.task.target?.kind !== 'session' || native.task.target.sessionId !== from) throw new Error('Interrupted rotation task no longer targets the retained Resident.')
    // The native task is still pointed at `from`: restore its identity, do not allocate a fallback session.
    kernel.write({ ...state, residentSessionId: from, previousResidentSessionIds: state.previousResidentSessionIds.filter(id => id !== from), rotation: { ...state.rotation, phase: 'restored', recoveredAt: now() } })
    knownId = from;rotationRequested = null
    return true
  }
  async function configure({ updateActivation = false, ownerCadence = false, preserveNativeActivation = false } = {}) {
    if (!allowed()) return
    const restored = await restoreInterruptedRotation()
    if (!allowed()) return
    const value = current();lease.configure({ staleMs: value.leaseStaleMs, heartbeatMs: value.leaseHeartbeatMs })
    const agent = liveAgent();if (agent && value.dreamEnabled) selectRoute(agent)
    if (!started) return
    const result = await schedule.configure({ preserveActivation: preserveNativeActivation || (worker && !updateActivation), ownerCadence })
    if (disposed) return result
    if (restored) {
      const retained = liveAgent(), presets = service('agentPresets')
      try {
        const title = readAgentService(retained, 'sessionTitle', presets)
        if (title?.rename && retained?.ctx.reflect?.trace) retained.ctx.reflect.trace(title).rename(retained.session, RESIDENT_TITLE)
      } catch { warn('The restored Resident title could not be rewritten.') }
    }
    // A paused worker and a just-restored Resident leave idle-boundary maintenance inert.
    if (!restored && value.rotationEnabled && !rotationPending && (!worker || result.status === 'active')) maintain()
    return result
  }
  /**
   * Adopt the native Schedule service now that it is active. The host calls this from an
   * optional `schedule` injection whenever the service appears or reloads; the adapter is
   * idempotent (it views the stored task id before creating anything), and an instance
   * that is already adopted is a no-op, so a reload re-adopts one task instead of adding a
   * second one. A disposed Resident never touches the native schedule again.
   */
  async function adoptSchedule() {
    if (disposed) return null
    if (startPromise) { try { await startPromise } catch {} }
    if (!started) return null
    const native = service('schedule')
    if (!native) return null
    if (!allowed()) { await restoreInterruptedRotation();return null }
    if (schedule.adopted(native)) return schedule.view()
    return configure()
  }
  async function residentStatus() {
    const agent = liveAgent(), state = kernel.readState().state
    if (agent?.status === 'running') return 'running'
    if (state.execution?.lastError || state.stateUnavailable || (state.activeRun && ['running', 'queued'].includes(state.execution?.phase))) return 'failed'
    return 'idle'
  }
  // Compatibility entry points delegate to native Schedule, never a private due timer.
  async function tick() { return configure() }
  async function wake() {
    if (disposed) return { ran: false, reason: 'disposed' }
    if (!allowed()) return { ran: false, reason: 'commissioning-required' }
    if (!current().dreamEnabled) return { ran: false, reason: 'disabled' }
    const result = await schedule.run()
    if (disposed) return { ran: false, reason: 'disposed' }
    return { ran: !result.code, reason: result.code || 'native-schedule-run', schedule: result }
  }
  async function prepareReview(message, turn) {
    if (!allowed() || !current().dreamEnabled || inFlight) return null
    const value = current(), state = kernel.readState().state
    if (state.stateUnavailable) return null
    const previousBudget = state.wakeBudget?.messageId === message.id ? state.wakeBudget : null
    if (previousBudget && (previousBudget.exhaustedAt !== undefined || !state.activeRun)) return null
    // Bounded context: an oversized request must never reach the provider — with the route's
    // completion reserved, DSH's compaction threshold sits at the same line the request dies on.
    // Being over the rotation threshold is NOT the same as not fitting: rotate at the next idle
    // boundary and still run this wake whenever the request fits.
    if (value.rotationEnabled) {
      const facts = await rotationFacts(liveAgent(), value)
      if (disposed) return null
      if (facts.decision.rotate) {
        const capacity = rotationCapacity({ budget: facts.budget, usedTokens: facts.pressure.available ? facts.pressure.usedTokens : null, promptAllowanceTokens: DEFAULT_DATA.policies.wakePromptTokenAllowance })
        requestRotation({ ...facts, capacity }, capacity.available && capacity.fits ? 'idle-boundary-after-wake' : 'window-exceeded')
        if (!capacity.available || !capacity.fits) {
          lastResult = { ran: false, reason: 'rotation-required-window-exceeded', at: now(), pressure: facts.pressure, budget: facts.budget, decision: facts.decision, capacity }
          return { rotate: { ...facts, capacity } }
        }
      }
    }
    const acquired = lease.acquire();if (!acquired.acquired) { lastResult = { ran: false, reason: 'lease:' + acquired.reason, at: now() };return null }
    inFlight = true
    try {
      // At-least-once native delivery keeps the message id and its spent budget. The
      // new run's start and budget must land before preparation can fail or be interrupted.
      const live = kernel.readState().state
      if (live.stateUnavailable) return null
      const prior = live.wakeBudget
      const duplicate = live.scheduleLastMessageId === message.id && !!live.activeRun
      const runId = duplicate ? live.activeRun.runId : 'dream-' + new Date(now()).toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8)
      if (worker && prior?.startedAt) closeTrackedRun(prior.runId, 'interrupted', now())
      const latest = kernel.readState().state
      const wakeBudget = duplicate && latest.wakeBudget?.runId === runId ? latest.wakeBudget : { runId, messageId: message.id, limit: value.maxWakeAdmissions, used: 0 }
      // Re-check the actual owned state after awaiting rotation facts and taking the lease.
      if (wakeBudget.exhaustedAt !== undefined || (!duplicate && latest.wakeBudget?.messageId === message.id)) return null
      if (!duplicate) kernel.recordWake({ kind: 'native-schedule', runId, deltaId: null, wakeBudget, trackRun: worker })
      else kernel.write({ ...latest, scheduleLastMessageId: message.id, wakeBudget: { ...wakeBudget, ...(worker ? { startedAt: now() } : {}) } })
      if (worker) trackedWake = { runId, turn, sessionId: String(live.residentSessionId) }
      const delta = await kernel.prepareWakeDelta({ retry: duplicate && !!live.activeRun?.deltaId })
      if (disposed) return null
      kernel.bindRunDelta({ runId, deltaId: delta.deltaId })
      if (disposed) return null
      const retirement = kernel.readState().state.rotation, pendingRotation = retirement?.handoff && !retirement.handoffDeliveredAt && retirement.to === String(residentId() || '') ? retirement : null
      const review = kernel.reviewInventory(delta), prompt = buildWakePrompt({ runId, kind: 'native-schedule', now: now(), decision: kernel.decide().decision, delta, inventory: review.files, budgetBytes: review.budget.budgetBytes, totalBytes: review.budget.totalBytes, previousState: state, settings: value, candidates: kernel.candidates(), variables: variables(), rotation: pendingRotation })
      if (disposed) return null
      // The handoff is delivered exactly once: the next review after a rotation reads it, later
      // requests do not keep paying for it.
      if (pendingRotation) { const latest = kernel.readState().state;if (latest.rotation?.handoff === pendingRotation.handoff) kernel.write({ ...latest, rotation: { ...latest.rotation, handoffDeliveredAt: now() } }) }
      kernel.recordOutcome({ status: 'running', phase: 'running', lastError: null, retry: null })
      const selected = desiredRoute(liveAgent())
      lastResult = { ran: true, runId, deltaId: delta.deltaId, kind: 'native-schedule', at: now(), sessionAction, sessions: delta.entries.length, promptBytes: byteLength(prompt), route: selected, scheduleTaskId: kernel.readState().state.scheduleTaskId }
      return { prompt, runId }
    } finally { inFlight = false }
  }
  /**
   * The Resident session's current request pressure, read from the native context-pressure
   * projection (state view). Absent service/projection is reported, never guessed: rotation then
   * simply does not fire automatically, and the operator still has the explicit action.
   */
  function sessionPressure() {
    const agent = liveAgent(), session = agent?.session
    if (!session) return { available: false, reason: 'resident-session-unavailable' }
    let projections
    try { projections = service('sessionProjections') } catch { projections = undefined }
    if (typeof projections?.stateOf !== 'function') return { available: false, reason: 'context-pressure-projection-unavailable' }
    let raw
    try { raw = projections.stateOf(session, projectionKey('context-pressure')) } catch (error) { return { available: false, reason: 'context-pressure-read-failed', error: String(error?.message || error) } }
    const facts = contextPressureFacts(raw, { view: 'state' })
    const value = facts?.value
    if (!value || value.usedTokens === null || value.usedTokens === undefined || value.basis === 'unavailable') return { available: false, reason: 'context-pressure-unavailable', diagnostics: facts?.diagnostics || [] }
    return { available: true, sessionId: String(session.id), usedTokens: value.usedTokens, windowTokens: value.windowTokens ?? null, percent: value.percent ?? null, pressureTokens: value.pressureTokens ?? null, basis: value.basis }
  }
  /** The route's advertised capacity: context window and the completion the request reserves. */
  async function routeCapacity(route) {
    const key = route ? JSON.stringify([route.provider, route.model]) : 'unknown'
    if (routeCapacityCache && routeCapacityCache.key === key && now() - routeCapacityCache.at >= 0 && now() - routeCapacityCache.at < DEFAULT_DATA.policies.budgetWindowCacheMs) return routeCapacityCache.value
    if (!route || typeof service('llm')?.resolveModelInfo !== 'function') return null
    try {
      const info = await service('llm').resolveModelInfo(route.provider, route.model)
      const value = {
        route: { provider: route.provider, model: route.model },
        contextWindow: Number.isSafeInteger(info?.context?.contextWindow) ? info.context.contextWindow : null,
        reservedCompletionTokens: Number.isSafeInteger(info?.defaultMaxTokens) ? info.defaultMaxTokens : null,
      }
      routeCapacityCache = { key, at: now(), value }
      return value
    } catch (error) { warn('The route capacity for rotation is unavailable: ' + String(error?.message || error)); return null }
  }
  /** Pressure + safe threshold for the current settings. Never changes the owner's route pin. */
  async function rotationFacts(agent = liveAgent(), settings = current()) {
    const pressure = sessionPressure(), route = desiredRoute(agent), capacity = await routeCapacity(route)
    const windowTokens = pressure.windowTokens ?? capacity?.contextWindow ?? null
    const budget = rotationBudget({ contextWindow: windowTokens, reservedCompletionTokens: capacity?.reservedCompletionTokens ?? null, configuredRatio: settings.rotationContextRatio })
    const decision = rotationDecision({ enabled: settings.rotationEnabled, usedTokens: pressure.available ? pressure.usedTokens : null, budget })
    return { enabled: settings.rotationEnabled, configuredRatio: settings.rotationContextRatio, route: route ? { provider: route.provider, model: route.model } : null, capacity, pressure, budget, decision }
  }
  /**
   * Rotate the Resident onto a fresh session. This is the supported operator path, so nobody has
   * to edit state.json: the retired id stays in `previousResidentSessionIds` (the native schedule
   * adapter's proof that the stored target may be re-pointed), the old session is retitled while
   * its Agent is still live, and the replacement opens through `openSession()` with a handoff note.
   * A running review is never interrupted; an unresolved review is recorded, never replayed.
   */
  /**
   * The session's durable turn boundary (native projection): `openTurnStartSeq !== null` means a turn
   * is genuinely open. This is the evidence a stuck `status === 'running'` is judged against — never
   * a guess, and never a reason to interrupt a real review.
   */
  function turnState() {
    const agent = liveAgent(), session = agent?.session
    if (!session) return { known: false, reason: 'resident-session-unavailable' }
    let boundary
    try { boundary = service('sessionProjections')?.stateOf?.(session, 'turnBoundary') } catch (error) { return { known: false, reason: 'turn-boundary-read-failed', error: String(error?.message || error) } }
    if (!boundary || typeof boundary !== 'object') return { known: false, reason: 'turn-boundary-unavailable' }
    return { known: true, open: boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined, openTurnStartSeq: boundary.openTurnStartSeq ?? null, lastTurn: boundary.lastTurn ?? null, lastStepBoundary: boundary.lastStepBoundary ?? null }
  }
  /** A wake could not be sent; rotating now is not safe inside the turn, so do it at the idle boundary. */
  function requestRotation(facts, trigger) {
    rotationRequested = { at: now(), trigger, decision: facts.decision || null, capacity: facts.capacity || null }
    return rotationRequested
  }
  /** Escalating, de-duplicated accounting for consecutive identical rotation failures. */
  function noteRotationFailure(error) {
    const message = String(error?.message || error), state = kernel.readState().state, previous = state.rotationFailures
    const count = previous && previous.reason === message ? (previous.count || 0) + 1 : 1
    const record = { reason: message, count, firstAt: count === 1 ? now() : previous.firstAt || now(), lastAt: now() }
    try { kernel.write({ ...kernel.readState().state, rotationFailures: record }) } catch {}
    const escalateAfter = DEFAULT_DATA.policies.rotationEscalateAfter || 3
    // One durable error at the first failure and then only at escalation steps: never the same line
    // appended every tick, and the escalated entry says what the operator has to do.
    if (count === 1) { try { kernel.recordFailure({ scope: 'rotation', message }) } catch {} }
    else if (count === escalateAfter) {
      try { kernel.recordFailure({ scope: 'rotation', message: `Rotation has failed ${count} times in a row (${message}). Operator action may be required; the Resident keeps its current session until a rotation succeeds.` }) } catch {}
    }
    return record
  }
  /**
   * Idle-boundary maintenance: rotate when a rotation was requested (or the session is over the
   * threshold), then re-deliver a wake that was rejected because the request would not fit.
   * Runs only when no turn is open, so a live review is never interrupted.
   */
  function maintain() {
    if (!allowed() || maintenancePromise) return maintenancePromise
    maintenancePromise = (async () => {
      try {
        const value = current()
        if (value.rotationEnabled && !rotationPending) {
          const turn = turnState()
          if (turn.known && turn.open) return
          const facts = await rotationFacts()
          if (rotationRequested || facts.decision.rotate) {
            try { await rotate({ trigger: 'context-pressure', reason: rotationRequested ? 'idle-boundary-after-wake' : 'idle-boundary-threshold' }) }
            catch (error) { warn('Idle-boundary rotation failed: ' + String(error?.message || error));noteRotationFailure(error);return }
          }
        }
        if (pendingRedelivery) {
          const { taskId } = pendingRedelivery
          pendingRedelivery = null
          if (allowed() && current().dreamEnabled) try { await schedule.run({ automaticFor: taskId }) } catch (error) { warn('The deferred wake could not be re-delivered: ' + String(error?.message || error)) }
        }
      } finally { maintenancePromise = null }
    })()
    return maintenancePromise
  }
  async function rotate({ trigger = 'manual', reason = null, pressure = null, facts = null } = {}) {
    alive()
    if (!allowed()) throw new CommissioningError('commissioning-required')
    const value = current(), agent = liveAgent()
    if (!value.rotationEnabled && trigger !== 'manual') return { rotated: false, reason: 'rotation-disabled' }
    // A genuinely open turn is never interrupted. A `status === 'running'` with no open turn in the
    // session's durable boundary is stale: rotate and record exactly that.
    let staleRunning = null
    if (agent?.status === 'running') {
      const turn = turnState()
      if (!turn.known) throw new Error('Rotation cannot verify whether a review turn is open (' + (turn.reason || 'unknown') + '); no review is interrupted.')
      if (turn.open) throw new Error('Rotation waits for the open review turn to finish; no review is interrupted.')
      staleRunning = { reason: 'stale-running', lastTurn: turn.lastTurn, lastStepBoundary: turn.lastStepBoundary, statusRunning: true }
      warn('The Resident Agent reported "running" while no turn was open (last turn ' + String(turn.lastTurn) + '); rotating on the stale status.')
    }
    const before = facts || await rotationFacts(agent, value)
    alive()
    if (worker && trigger === 'manual' && ownerBusy()) throw Object.assign(new Error('The Resident must be idle to rotate.'), { code: 'dreaming-owner-busy' })
    const state = kernel.readState().state
    if (state.stateUnavailable) throw new Error('Resident identity state is unavailable; no rotation will be attempted.')
    const from = state.residentSessionId || (agent ? String(agent.id) : null)
    if (!from) {
      // Nothing to retire: open the first session through the same bounded path.
      const created = await ensureSession()
      return { rotated: false, reason: 'no-resident-session', sessionId: String(created.agent.id), facts: before }
    }
    const at = now(), cause = typeof reason === 'string' && reason ? reason.slice(0, 200) : null
    // Capture the retired session's route BEFORE it is disposed: the replacement must keep exactly
    // the route this session ran. `desiredRoute` reads the session-owned selection (or Memory's
    // fixed pin); last-request telemetry is a labelled secondary source only when no Agent is live.
    const telemetry = routeFrom(state.execution?.actualRoute)
    const captured = agent ? desiredRoute(agent) : null
    const carriedRoute = captured ? { ...captured, basis: 'carried-from-rotation' } : telemetry ? { ...telemetry, basis: 'carried-last-request-telemetry' } : null
    if (worker && trigger === 'manual' && !carriedRoute) throw Object.assign(new Error('The Resident route cannot be carried to the next session.'), { code: 'dreaming-owner-model-unavailable' })
    const routeUnavailable = carriedRoute ? null : agent ? 'resident-selection-unreadable' : 'no-live-agent-and-no-request-telemetry'
    let retiredTitleApplied = false
    if (agent) {
      try {
        const title = readAgentService(agent, 'sessionTitle', service('agentPresets'))
        if (title?.rename && agent.ctx.reflect?.trace) { agent.ctx.reflect.trace(title).rename(agent.session, retiredResidentTitle(at, RESIDENT_TITLE)); retiredTitleApplied = true }
      } catch (error) { warn('The retired Resident title could not be applied: ' + String(error?.message || error)) }
    }
    const abandoned = state.activeRun || null
    // Persist the intent before closing the old Agent: a crash must not leave the schedule pointing
    // at a session the state no longer owns, and must not lose the retired id.
    kernel.write({
      ...kernel.readState().state,
      residentSessionId: null,
      previousResidentSessionIds: [...new Set([...(state.previousResidentSessionIds || []), from])],
      rotationCount: (Number.isSafeInteger(state.rotationCount) ? state.rotationCount : 0) + 1,
      activeRun: null,
      rotation: { at, from, to: null, trigger, reason: cause, phase: 'requested', retiredTitleApplied, staleRunning, carriedRoute: carriedRoute ? { provider: carriedRoute.provider, model: carriedRoute.model, ...(carriedRoute.reasoningEffort ? { reasoningEffort: carriedRoute.reasoningEffort } : {}), basis: carriedRoute.basis } : null, routeUnavailable },
    })
    rotationPending = { from, at, trigger, reason: cause, carriedRoute, routeUnavailable }
    if (abandoned) { try { kernel.recordFailure({ scope: 'uncommitted', message: 'Rotation abandoned unresolved review ' + String(abandoned.runId) + '; its handoff note records it and no review is replayed.' }) } catch {} }
    const previousHandle = handle
    handle = null;knownId = null;sessionPromise = null
    let created
    try {
      if (previousHandle) { try { await previousHandle.dispose?.() } catch (error) { warn('The previous Resident Agent did not dispose cleanly: ' + String(error?.message || error)) } }
      created = await ensureSession()
    } catch (error) {
      rotationPending = null
      if (worker && allowed()) { try { await configure() } catch { warn('The retained Resident could not yet be restored after rotation failed.') } }
      throw error
    } finally { rotationPending = null }
    alive()
    const to = String(created.agent.id), applied = kernel.readState().state.rotation?.carriedRoute || null
    const handoff = rotationHandoff({ from, to, at, trigger, reason: cause, checkpoint: kernel.readState().state.checkpoint, inFlight: abandoned ? { runId: abandoned.runId, deltaId: abandoned.deltaId ?? null } : null, pressure: before.pressure?.available ? before.pressure : pressure, route: applied, routeUnavailable: kernel.readState().state.rotation?.routeUnavailable || null, staleRunning })
    const latest = kernel.readState().state
    kernel.write({ ...latest, rotation: { ...(latest.rotation || {}), from, to, at, trigger, reason: cause, phase: 'created', retiredTitleApplied, staleRunning, handoff, handoffDeliveredAt: null }, rotationFailures: null, retry: null })
    rotationRequested = null
    const schedule = await configure({ preserveNativeActivation: true })
    if (disposed) return { rotated: true, from, to, handoff, retiredTitleApplied, staleRunning, carriedRoute: applied, routeUnavailable: kernel.readState().state.rotation?.routeUnavailable || null, abandonedRunId: abandoned?.runId ?? null }
    lastResult = { ran: false, reason: 'rotated', at: now(), rotation: { from, to, trigger, carriedRoute: applied } }
    return { rotated: true, from, to, sessionId: to, trigger, reason: cause, handoff, retiredTitleApplied, staleRunning, carriedRoute: applied, routeUnavailable: kernel.readState().state.rotation?.routeUnavailable || null, abandonedRunId: abandoned?.runId ?? null, schedule, pressure: before.pressure, budget: before.budget, decision: before.decision }
  }
  /** Read-only rotation/context view for the card, the API and the operator. */
  async function rotationView() {
    const state = kernel.readState().state, value = current(), facts = await rotationFacts(liveAgent(), value)
    return {
      enabled: value.rotationEnabled,
      configuredRatio: value.rotationContextRatio,
      route: facts.route,
      pressure: facts.pressure,
      budget: facts.budget,
      decision: facts.decision,
      last: state.rotation || null,
      carriedRoute: state.rotation?.carriedRoute || null,
      routeUnavailable: state.rotation?.routeUnavailable || null,
      staleRunning: state.rotation?.staleRunning || null,
      requested: rotationRequested ? { ...rotationRequested } : null,
      failures: state.rotationFailures || null,
      escalation: state.rotationFailures && (state.rotationFailures.count || 0) >= (DEFAULT_DATA.policies.rotationEscalateAfter || 3) ? 'operator-action-required' : null,
      staleMs: DEFAULT_DATA.policies.rotationStaleMs,
      count: Number.isSafeInteger(state.rotationCount) ? state.rotationCount : 0,
      previousSessionIds: state.previousResidentSessionIds || [],
      handoffPending: !!(state.rotation?.handoff && !state.rotation.handoffDeliveredAt),
      redelivery: pendingRedelivery ? { ...pendingRedelivery } : null,
    }
  }
  function toolView() {
    const id = residentId(), agent = liveAgent()
    if (!agent) return { live: false, sessionId: id, names: [] }
    try {
      const entries = toolEntries(agent), rawNames = entries.map(tool => tool.name).sort(), foreignOwnScope = entries.filter(tool => !ownsTool(tool.name, tool)).map(tool => tool.name).sort(), guarded = allPrivate(agent, entries)
      return { live: true, sessionId: id, guarded, names: rawNames, rawNames, foreignOwnScope, foreignSources: foreignSources(foreignOwnScope) }
    }
    catch { return { live: true, sessionId: id, guarded: false, names: [], error: 'Resident registry is unavailable.' } }
  }
  function modelView() {
    const agent = liveAgent(), state = kernel.readState().state, value = current(), presets = service('agentPresets')
    let actualPreset = null
    try { actualPreset = agent ? presets?.composedPreset?.(agent.ctx) || sessionHeaderFacts(agent.session?.header).value.presetId || null : null } catch {}
    const route = desiredRoute(agent), failure = state.execution?.lastError
    return { mode: value.residentModelMode, configured: value.residentModelMode === 'fixed' ? { provider: value.residentProvider, model: value.residentModel, effort: value.residentReasoningEffort || null } : null,
      // Informational only: the DSH global default is a shared setting and is not what this Resident follows.
      currentDefault: service('agentDefaultModel')?.currentSelection?.() || null,
      selectedForReview: route ? { provider: route.provider, model: route.model, ...(route.reasoningEffort ? { effort: route.reasoningEffort } : {}) } : null,
      routeSource: route?.basis || 'owner-route-unavailable',
      actualLastRequest: state.execution?.actualRoute || null, actualLastRequestAt: state.execution?.actualRouteAt || null,
      lastFailure: failure ? { at: Number.isFinite(failure.at) ? failure.at : null, scope: failure.scope || null, message: failure.message || null, route: state.execution?.actualRoute || null, routeAt: Number.isFinite(state.execution?.actualRouteAt) ? state.execution.actualRouteAt : null } : null,
      preset: actualPreset, defaultPreset: presets?.defaultId || null, presetMutable: false, presetReason: 'Native preset selection is locked after the first turn; no hot preset change is offered.', applies: DEFAULT_DATA.policies.modelApplyBoundary }
  }
  return {
    paths, title: RESIDENT_TITLE, get lease() { return lease }, get handle() { return handle },
    async start() {
      started = true
      const running = (async () => {
        const loaded = allowed() ? kernel.ensureInitialised() : kernel.readState()
        if (loaded.state.stateUnavailable) return
        await ensurePreset();alive()
        if (!allowed()) { await restoreInterruptedRotation();return }
        try { recoverInterruptedRun() } catch { warn('Interrupted review could not be recorded; the unfinished marker was preserved.') }
        residentId()
        for (const agent of service('agents')?.list?.() || []) if (String(agent.id) === residentId() && service('agentPresets')?.presetForSession?.(agent.session) === RESIDENT_PRESET) install(agent)
        if (disposed) return
        return configure()
      })()
      startPromise = running
      try { return await running } finally { if (startPromise === running) startPromise = null }
    },
    configure, applyOwnerSettings, ownerBusy, ownerModelView, adoptSchedule, tick, wake, verifyCommissioningRoute, residentStatus, toolView, modelView, rotate, rotationView, rotationFacts, sessionPressure, scheduleView: () => schedule.view(), decide: () => kernel.decide().decision, lastResult: () => lastResult, writerHeldAt: () => writerHeldAt,
    exposureFor({ sessionId, cwd } = {}) {
      const id = residentId(), normalize = value => { const path = typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '') : '';return process.platform === 'win32' ? path.toLowerCase() : path }
      if (disposed || !id || sessionId !== id || !normalize(cwd) || normalize(cwd) !== normalize(paths.residentWorkspace)) return null
      const agent = liveAgent();if (agent) { if (!scopes.has(agent)) return null;try { assertTools(agent) } catch { return null } }
      return { tools: dreamDefinitions.map(({ name, description }) => ({ name, description })), exclusive: true, reason: msg('module.exposure.reason'), toggleable: false }
    },
    exists: () => existsSync(paths.dreamingRoot),
    async dispose() {
      disposed = true
      if (retryTimer !== null) { clearTimeout(retryTimer);retryTimer = null }
      for (const release of lifecycle.reverse()) { try { release?.() } catch {} }
      schedule.dispose()
      if (startPromise) {
        // Setup checks disposed after every awaited boundary; never let unload hang on it.
        let timer
        try { await Promise.race([startPromise.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 2000);timer.unref?.() })]) } catch {}
        finally { if (timer !== undefined) clearTimeout(timer) }
      }
      const closing = handle;handle = null;let settled
      try { settled = closing?.dispose() } catch { warn('Resident handle disposal failed.') }
      for (const release of [...scopes.values()]) release()
      try { await toolSet?.dispose() } catch { warn('Resident tool registry teardown failed.') }
      try { await settled } catch { warn('Resident teardown failed.') }
      if (trackedWake) {
        try {
          const budget = kernel.readState().state.wakeBudget
          const kind = budget?.runId === trackedWake.runId && budget.committed === true ? 'completed' : 'interrupted'
          closeTrackedRun(trackedWake.runId, kind, now())
        }
        catch { warn('Interrupted review could not be recorded; the unfinished marker was preserved.') }
      }
      lease.release()
      await presetPromise?.catch(() => {})
      await unregisterPreset?.()
    },
  }
}
