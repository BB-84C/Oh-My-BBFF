// Per-root modes. Ancestry is resolved by the shared family service, never this store.
import { DEFAULT_TEAM_SETTINGS } from './team-settings.js'
import { createSharedJson, jsonObject } from './shared-store.js'
export const SESSION_MODES = Object.freeze(['auto','orchestrator','leader','off'])
export const DEFAULT_SESSION_MODE = SESSION_MODES[0]
export function createSessionModes(path, { getLimit = () => DEFAULT_TEAM_SETTINGS.sessionModeLimit } = {}) {
  const empty = () => ({ version: 1, modes: {}, retention: { evicted: 0, blocked: 0, lastEvicted: [] } })
  const store = createSharedJson(path, { empty, label: 'Session mode storage', decode(value) {
    if (!jsonObject(value?.modes) || (value.version !== undefined && value.version !== 1)) throw new Error('Invalid session mode document')
    for (const [id, row] of Object.entries(value.modes)) if (!jsonObject(row) || !SESSION_MODES.includes(row.mode)) throw new Error('Invalid stored mode: ' + id)
    return { ...empty(), ...value }
  } })
  const limitOf = () => { const value = getLimit(); return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TEAM_SETTINGS.sessionModeLimit }
  return {
    assertReadable() { store.read() },
    get(rootId) {
      try { return store.read().modes[String(rootId || '')]?.mode ?? DEFAULT_SESSION_MODE } catch { return null }
    },
    set(rootId, mode, beforeWrite = () => {}) {
      const id = String(rootId || '')
      if (!id) throw new Error('session id required')
      if (!SESSION_MODES.includes(mode)) throw new Error('mode must be one of ' + SESSION_MODES.join(', '))
      return store.transaction(async (value, write) => {
        // Admit storage before a native mode switch; a busy lock cannot leave a native-only change.
        await beforeWrite(value.modes[id]?.mode ?? DEFAULT_SESSION_MODE)
        if (mode === DEFAULT_SESSION_MODE) delete value.modes[id]
        else value.modes = { ...value.modes, [id]: { mode, at: Date.now() } }
        await write()
        return mode
      })
    },
    diagnostics() {
      try {
        // Absence from the local process says nothing about ownership elsewhere.
        const value = store.read(), count = Object.keys(value.modes).length, limit = limitOf(), excess = Math.max(0, count - limit)
        return { ...empty().retention, ...value.retention, blocked: excess, overTarget: excess, failedLoad: false, complete: true, loadError: null, limit, count, settingPath: 'settings.sessionModeLimit' }
      } catch (error) { return { failedLoad: true, complete: false, loadError: error.message, limit: limitOf(), count: null, overTarget: null, settingPath: 'settings.sessionModeLimit' } }
    },
  }
}
export function effectiveRootMode(mode, teamAvailable) {
  if (mode === 'off') return 'off'
  if (mode === 'orchestrator') return 'orchestrator'
  return teamAvailable ? 'leader' : 'orchestrator'
}
