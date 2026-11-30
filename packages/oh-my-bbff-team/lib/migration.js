// Locked compatibility seed for installations predating the Crew -> Team rename.
// Copy only the documented files, preserve the original bytes, and never write an
// existing destination. Each seed takes exactly the eventual writer's lock.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { configLockTarget } from './config-store.js'
import { withFileLockSync } from './storage-atomic.js'

export function migrateLegacyData(home, logger) {
  const source = join(home, 'oh-my-bbff-crew')
  const destination = join(home, 'oh-my-bbff-team')
  const copied = [], errors = []
  for (const name of ['bindings.json', 'session-modes.json', 'roles.json']) {
    const from = join(source, name), to = join(destination, name)
    if (!existsSync(from) || existsSync(to)) continue
    try {
      mkdirSync(destination, { recursive: true })
      withFileLockSync(name === 'roles.json' ? configLockTarget(destination) : to, () => {
        if (existsSync(to)) return
        const bytes = readFileSync(from), temporary = to + '.' + randomUUID() + '.tmp'
        try { writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 }); renameSync(temporary, to) }
        finally { try { unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error } }
        copied.push(name)
      })
    } catch (error) { errors.push(`${name}: ${String(error?.message || error)}`) }
  }
  if (errors.length) try { logger?.warn?.(`oh-my-bbff-team migration: ${errors.join('; ')}`) } catch {}
  return { copied, errors }
}
