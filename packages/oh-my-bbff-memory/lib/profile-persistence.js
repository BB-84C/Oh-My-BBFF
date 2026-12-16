/** P3 admission at the native persistence boundary, before a writer can mutate the log. */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { realpathSync } from 'node:fs'
import { dreamingPaths, loadState } from './dreaming/state.js'
import { sessionHeaderFacts } from './dsh-adapter.js'
import { rootContext } from './dsh-host.js'
import { DEFAULT_DATA } from './defaults.js'

function canonical(path) {
  if (typeof path !== 'string' || !path) return null
  let normalized = resolve(path)
  try { normalized = realpathSync(normalized) } catch {}
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}
const reject = () => Object.assign(new Error('This profile does not own the requested Session writer.'), { code:'bbff/session-profile-mismatch' })

export function createProfilePersistence(backend, { paths, role }) {
  if (!['interactive','dreaming'].includes(role)) throw new Error('Unknown Memory persistence role.')
  const home = canonical(paths.residentWorkspace)
  const isReserved = facts => canonical(facts.cwd) === home || facts.presetId === 'oh-my-bbff-memory-dreaming'
  const getState = () => loadState({statePath:paths.statePath,now:Date.now()}).state
  const identities = state => [state.residentSessionId,...state.previousResidentSessionIds]
  return {
    identity: backend.identity,
    memoryProfileRole: role,
    stat: (...args) => backend.stat(...args), list: (...args) => backend.list(...args), flush: (...args) => backend.flush(...args),
    async create(header, options) {
      const decoded = sessionHeaderFacts(header), facts = decoded.value
      if (!decoded.complete || !facts.sessionId) throw reject()
      const state = getState()
      if (role === 'interactive' ? isReserved(facts) || identities(state).includes(facts.sessionId) : state.stateUnavailable || canonical(facts.cwd) !== home || facts.presetId !== 'oh-my-bbff-memory-dreaming') throw reject()
      return backend.create(header, options)
    },
    async open(id, access, options) {
      if (access === 'read') return backend.open(id,access,options)
      if (access !== 'write') throw reject()
      const state = getState()
      if (role === 'interactive' && identities(state).includes(String(id))) throw reject()
      if (role === 'dreaming' && (state.stateUnavailable || state.residentSessionId !== String(id))) throw reject()
      const record = await backend.stat(id,options)
      options?.signal?.throwIfAborted?.()
      if (record) {
        const decoded = sessionHeaderFacts(record.header)
        if (!decoded.complete || decoded.value.sessionId !== String(id) || (role === 'interactive' ? isReserved(decoded.value) : canonical(decoded.value.cwd) !== home)) throw reject()
      } else throw reject()
      // Refuse unknown metadata rather than racing a foreign Session created after stat().
      return backend.open(id,access,options)
    },
  }
}

export const name = 'oh-my-bbff-memory-profile-persistence'
// An ESM hot reload can replace this module, but not the root context or the realm.
const restartFence = Symbol.for('oh-my-bbff.memory.profile-persistence-mounted')
const mountedRoots = globalThis[restartFence] ||= new WeakSet()
export async function apply(ctx, config) {
  const { role, ...nativeConfig } = config
  const allowedRole = role === 'interactive' || role === 'dreaming'
  if (!allowedRole) throw new Error('Memory persistence requires a fixed interactive/dreaming profile role.')
  const root = rootContext(ctx)
  if (!root) throw new Error('The Cordis Host root is unavailable for split Memory persistence.')
  if (mountedRoots.has(root) || ctx.get('sessionPersistence')) throw new Error('Split Memory persistence is restart-only; do not replace a live Session provider.')
  mountedRoots.add(root)
  try {
    // Both services ship with DSH. Resolve JSONL beside the host's DSH tools rather than install a second runtime copy.
    const native = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
    const backendPlugin = await import(pathToFileURL(native.resolve('@deepseek-ai/dsh-session-persistence-jsonl')).href)
    const paths = dreamingPaths({ home: process.env.DSH_HOME || join(homedir(), DEFAULT_DATA.storage.homeDefaultDirectory) })
    const isolated = ctx.isolate('sessionPersistence')
    const backend = isolated.plugin(backendPlugin, nativeConfig)
    await backend.await()
    const raw = isolated.get('sessionPersistence')
    if (!raw?.stat || !raw?.open || !raw?.create || !raw?.list || !raw?.flush) throw new Error('The guarded DSH persistence backend is unavailable.')
    ctx.provide('sessionPersistence', createProfilePersistence(raw, { paths, role }))
  } catch (error) { mountedRoots.delete(root);throw error }
}
