import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { withFileLock } from './storage-atomic.js'
import { loadToggles, saveToggles } from './toggles.js'
import { settingsSnapshot, saveSettingsPatch, validateSettingsPatch } from './settings.js'
import { localeError } from './locale-message.js'

function withStoreLock(file, fn) {
  mkdirSync(dirname(file), { recursive: true })
  return withFileLock(file, fn)
}

export function updateSharedSettings(file, patch, legacy) {
  return withStoreLock(file, async () => {
    const before = settingsSnapshot({ file, legacy })
    const validated = validateSettingsPatch(before.settings, patch)
    if (!validated.ok) throw Object.assign(localeError(validated.error), { code: 'memory-settings-invalid' })
    await saveSettingsPatch({ file, patch, settings: validated.settings })
    return validated.settings
  })
}

export function updateSharedToggles(file, change) {
  return withStoreLock(file, async () => {
    const toggles = change(loadToggles({ file, strict: true }))
    await saveToggles({ file, toggles });return toggles
  })
}
