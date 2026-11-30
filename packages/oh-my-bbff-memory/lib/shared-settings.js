import { mkdirSync, openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadToggles, saveToggles } from './toggles.js'
import { settingsSnapshot, saveSettingsPatch, validateSettingsPatch } from './settings.js'
import { localeError } from './locale-message.js'

/** Separate from markup transactions; never acquire an additional lock from a callback. */
async function withStoreLock(path, fn) {
  const lock = path + '.lock', deadline = Date.now() + 2000
  mkdirSync(dirname(path), { recursive: true })
  let fd
  while (true) {
    try { fd = openSync(lock, 'wx', 0o600);break }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw new Error('Memory settings writer lock is busy; no change was saved.')
      await sleep(20)
    }
  }
  try { writeFileSync(fd, String(process.pid));return fn() }
  finally { try { closeSync(fd) } finally { unlinkSync(lock) } }
}

export function updateSharedSettings(file, patch, legacy) {
  return withStoreLock(file, () => {
    const before = settingsSnapshot({ file, legacy })
    const validated = validateSettingsPatch(before.settings, patch)
    if (!validated.ok) throw localeError(validated.error)
    saveSettingsPatch({ file, patch, settings: validated.settings })
    return validated.settings
  })
}

export function updateSharedToggles(file, change) {
  return withStoreLock(file, () => {
    const toggles = change(loadToggles({ file, strict: true }))
    saveToggles({ file, toggles });return toggles
  })
}
