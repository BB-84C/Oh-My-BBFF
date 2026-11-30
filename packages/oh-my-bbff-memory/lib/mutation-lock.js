/** Single cooperative writer domain shared by ordinary and Dreaming transactions. */
import { lstatSync, mkdirSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep, parse } from 'node:path'
import { DEFAULT_DATA } from './defaults.js'
import { withFileLock } from './storage-atomic.js'
import { readUtf8Bounded } from './io.js'

function legacyHolder(file) {
  try {
    if (!lstatSync(file).isFile()) return null
    const read = readUtf8Bounded(file, 4096)
    if (read.truncated || !read.validUtf8) return null
    const record = JSON.parse(read.content)
    if (Number.isSafeInteger(record?.pid) && record.pid > 0 && typeof record.token === 'string' && record.token && Number.isFinite(record.at)) return record.pid
  } catch { /* The SDK handles missing, unreadable, or malformed records. */ }
  return null
}

export function withMutationLock(paths, operation) {
  const root = resolve(paths.dreamingRoot), file = resolve(join(root, DEFAULT_DATA.storage.mutationLockFile)), inside = relative(root, file)
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep) || !file.endsWith('.lock') || (paths.home && resolve(paths.home) === parse(resolve(paths.home)).root)) throw new Error('Unsafe Memory mutation lock target.')
  mkdirSync(root, { recursive: true })
  const pid = legacyHolder(file)
  if (pid !== null) throw Object.assign(new Error(`Legacy Memory mutation lock at ${file} records PID ${pid}. Stop every DSH process using this DSH_HOME, confirm PID ${pid} has exited, then delete only this lock file before restarting and retrying. Memory did not remove it.`), { code: 'memory-legacy-mutation-lock' })
  return withFileLock(file.slice(0,-5), operation)
}
