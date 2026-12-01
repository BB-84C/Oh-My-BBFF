// Shared-home JSON: cache only on the read path, never use it as a write baseline.
import { statSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { withFileLock, writeFileAtomic } from './storage-atomic.js'

const observations = new AsyncLocalStorage()
export function withTeamRead(fn, { fresh = false } = {}) {
  const current = observations.getStore()
  if (!fresh && current?.active) return fn()
  const state = { active: true, values: new Map() }
  const release = () => { state.active = false; state.values.clear() }
  return observations.run(state, () => {
    try {
      const result = fn()
      if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release)
      release(); return result
    } catch (error) { release(); throw error }
  })
}
export function observeTeam(key, read) {
  const state = observations.getStore()
  if (!state?.active) return read()
  if (!state.values.has(key)) {
    try { state.values.set(key, { value: read() }) }
    catch (error) { state.values.set(key, { error }) }
  }
  const result = state.values.get(key)
  if ('error' in result) throw result.error
  return result.value
}
export const freezeTeamDocument = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTeamDocument(child)
    Object.freeze(value)
  }
  return value
}
const identityKey = file => 'identity:' + file
export function fileIdentity(file) {
  return observeTeam(identityKey(file), () => freshIdentity(file))
}
function freshIdentity(file) {
  if (!file) return 'memory'
  try {
    const s = statSync(file, { bigint: true })
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing'
    throw error
  }
}

export async function withTeamLock(file, fn) {
  await mkdir(dirname(file), { recursive: true })
  return withFileLock(file, fn)
}

export const jsonObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function createSharedJson(file, { empty, decode, label }) {
  let cache, memory = freezeTeamDocument(empty()), queue = Promise.resolve()
  function fresh() {
    if (!file) return memory
    try { return decode(JSON.parse(readFileSync(file, 'utf8'))) }
    catch (error) {
      if (error.code === 'ENOENT') return empty()
      throw new Error(`${label} is unreadable: ${error.message}`, { cause: error })
    }
  }
  function read() { return observeTeam(read, readCurrent) }
  function readCurrent() {
    if (!file) return memory
    try {
      const identity = fileIdentity(file)
      if (cache?.identity !== identity) cache = { identity, value: freezeTeamDocument(fresh()) }
      return cache.value
    } catch (error) {
      // Another process's Windows rename can briefly deny a stat or read.
      // Retain the last good view, and retry on the next read without caching
      // the error or ever using this cache as a mutation baseline.
      if (cache && process.platform === 'win32' && ['EPERM','EBUSY'].includes(error.cause?.code || error.code)) return cache.value
      throw error
    }
  }
  function transaction(fn) {
    const run = async () => {
      const value = file ? fresh() : structuredClone(memory)
      return fn(value, async (next = value) => {
        if (file) {
          try { await writeFileAtomic(file, JSON.stringify(next, null, 2)) }
          finally { cache = undefined }
        } else memory = freezeTeamDocument(next)
      })
    }
    // Bound same-process concurrency without contending with our own SDK lease.
    const result = queue.then(() => file ? withTeamLock(file, run) : run())
    queue = result.catch(() => {})
    return result
  }
  return { read, transaction }
}
