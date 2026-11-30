// Durable role bindings. Dispatch/hire writes the reserved id before native
// child activation so the role and route attach before the child's first step.
import { DEFAULT_TEAM_SETTINGS } from './team-settings.js'
import { createSharedJson, jsonObject } from './shared-store.js'

export function createBindingStore(path, { getLimit = () => DEFAULT_TEAM_SETTINGS.bindingLimit } = {}) {
  const empty = () => ({ version: 1, bindings: {}, activeFormations: {}, retention: { evicted: 0, blocked: 0, lastEvicted: [] } })
  const store = createSharedJson(path, { empty, label: 'Role binding storage', decode(value) {
    if (!jsonObject(value?.bindings) || (value.version !== undefined && value.version !== 1) || (value.activeFormations !== undefined && !jsonObject(value.activeFormations))) throw new Error('Invalid role binding document')
    for (const [id, binding] of Object.entries(value.bindings)) if (!jsonObject(binding) || binding.sessionId !== id || typeof binding.role !== 'string') throw new Error('Invalid role binding record: ' + id)
    return { ...empty(), ...value }
  } })
  const limitOf = () => { const value = getLimit(); return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TEAM_SETTINGS.bindingLimit }
  const overTarget = value => Math.max(0, Object.keys(value.bindings).length - limitOf())
  const field = (map, id) => Object.hasOwn(map, id) ? map[id] : null
  const peek = fn => { try { return fn(store.read()) } catch { return null } }

  return {
    assertReadable() { store.read() },
    diagnostics() {
      try {
        const value = store.read(), excess = overTarget(value)
        // A local registry cannot certify that a cold row is unowned elsewhere.
        // Keep durable bindings, including one-shot admission reservations.
        return { ...empty().retention, ...value.retention, blocked: excess, overTarget: excess, complete: true, failedLoad: false, loadError: null, limit: limitOf(), count: Object.keys(value.bindings).length, settingPath: 'settings.bindingLimit' }
      } catch (error) { return { complete: false, failedLoad: true, loadError: error.message, limit: limitOf(), count: null, overTarget: null, settingPath: 'settings.bindingLimit' } }
    },
    applyFormation(leadId, formationId, updates) {
      return store.transaction(async (value, write) => {
        value.activeFormations = { ...value.activeFormations, [leadId]: formationId }
        for (const { sessionId, ...binding } of updates) {
          const before = field(value.bindings, sessionId)
          value.bindings = { ...value.bindings, [sessionId]: { ...binding, sessionId, createdAt: binding.createdAt || before?.createdAt || Date.now() } }
        }
        await write()
      })
    },
    getActiveFormation(leadId) { return peek(value => field(value.activeFormations, leadId)) },
    get(sessionId) { return peek(value => field(value.bindings, sessionId)) },
    set(sessionId, binding) {
      return store.transaction(async (value, write) => {
        const record = { ...binding, sessionId, createdAt: binding.createdAt || Date.now() }
        value.bindings = { ...value.bindings, [sessionId]: record }
        await write()
        return record
      })
    },
    delete(sessionId, check = () => {}) {
      return store.transaction(async (value, write) => {
        check(field(value.bindings, sessionId))
        if (Object.hasOwn(value.bindings, sessionId)) { delete value.bindings[sessionId]; await write() }
      })
    },
    all() { return peek(value => Object.values(value.bindings)) || [] },
  }
}
