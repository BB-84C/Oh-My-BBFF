// Durable role bindings. Dispatch/hire writes the reserved id before native
// child activation so the role and route attach before the child's first step.
import { DEFAULT_TEAM_SETTINGS } from './team-settings.js'
import { createSharedJson, jsonObject, freezeTeamDocument, observeTeam } from './shared-store.js'

export function createBindingStore(path, { getLimit = () => DEFAULT_TEAM_SETTINGS.bindingLimit, onChange = () => {} } = {}) {
  const empty = () => ({ version: 1, bindings: {}, activeFormations: {}, retention: { evicted: 0, blocked: 0, lastEvicted: [] } })
  const store = createSharedJson(path, { empty, label: 'Role binding storage', decode(value) {
    if (!jsonObject(value?.bindings) || (value.version !== undefined && value.version !== 1) || (value.activeFormations !== undefined && !jsonObject(value.activeFormations))) throw new Error('Invalid role binding document')
    for (const [id, binding] of Object.entries(value.bindings)) if (!jsonObject(binding) || binding.sessionId !== id || typeof binding.role !== 'string') throw new Error('Invalid role binding record: ' + id)
    return { ...empty(), ...value }
  } })
  const limitOf = () => { const value = getLimit(); return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TEAM_SETTINGS.bindingLimit }
  const field = (map, id) => Object.hasOwn(map, id) ? map[id] : null
  const peek = fn => { try { return fn(store.read()) } catch { return null } }
  function diagnostics() {
    return observeTeam(diagnostics, () => {
      const limit = limitOf()
      try {
        const value = store.read(), count = Object.keys(value.bindings).length, excess = Math.max(0, count - limit)
        // A local registry cannot certify that a cold row is unowned elsewhere.
        return freezeTeamDocument({ ...empty().retention, ...value.retention, blocked: excess, overTarget: excess, complete: true, failedLoad: false, loadError: null, limit, count, settingPath: 'settings.bindingLimit' })
      } catch (error) { return Object.freeze({ complete: false, failedLoad: true, loadError: error.message, limit, count: null, overTarget: null, settingPath: 'settings.bindingLimit' }) }
    })
  }
  return {
    assertReadable() { store.read() }, diagnostics,
    applyFormation(leadId, formationId, updates) {
      return store.transaction(async (value, write) => {
        value.activeFormations = { ...value.activeFormations, [leadId]: formationId }
        for (const { sessionId, ...binding } of updates) {
          const before = field(value.bindings, sessionId)
          value.bindings = { ...value.bindings, [sessionId]: { ...binding, sessionId, createdAt: binding.createdAt || before?.createdAt || Date.now() } }
        }
        await write()
        onChange(leadId, updates.map(({ sessionId }) => sessionId))
      })
    },
    getActiveFormation(leadId) { return peek(value => field(value.activeFormations, leadId)) },
    get(sessionId) { return peek(value => field(value.bindings, sessionId)) },
    set(sessionId, binding) {
      return store.transaction(async (value, write) => {
        const record = { ...binding, sessionId, createdAt: binding.createdAt || Date.now() }
        value.bindings = { ...value.bindings, [sessionId]: record }
        await write()
        onChange(record.leadId || record.ownerId || sessionId, [sessionId])
        return record
      })
    },
    delete(sessionId, check = () => {}) {
      return store.transaction(async (value, write) => {
        const prior = field(value.bindings, sessionId)
        check(prior)
        if (prior) { delete value.bindings[sessionId]; await write(); onChange(prior.leadId || prior.ownerId || sessionId, [sessionId]) }
      })
    },
    all() { return peek(value => Object.values(value.bindings)) || [] },
  }
}
