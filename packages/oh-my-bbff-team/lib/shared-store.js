// Shared-home JSON: cache only on the read path, never use it as a write baseline.
import { statSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from './storage-atomic.js'

export function fileIdentity(file) {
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
  let cache, memory = empty(), queue = Promise.resolve()
  function fresh() {
    if (!file) return memory
    try { return decode(JSON.parse(readFileSync(file, 'utf8'))) }
    catch (error) {
      if (error.code === 'ENOENT') return empty()
      throw new Error(`${label} is unreadable: ${error.message}`, { cause: error })
    }
  }
  function read() {
    if (!file) return memory
    try {
      const identity = fileIdentity(file)
      if (cache?.identity !== identity) cache = { identity, value: fresh() }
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
        } else memory = next
      })
    }
    // Bound same-process concurrency without contending with our own SDK lease.
    const result = queue.then(() => file ? withTeamLock(file, run) : run())
    queue = result.catch(() => {})
    return result
  }
  return { read, transaction }
}
