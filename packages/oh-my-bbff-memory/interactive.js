import { PACKAGE_NAME, MODULE_ID, VERSION, API_BASE, SETTINGS_SECTION } from './lib/identity.js'
import { msg } from './lib/host-ref.js'
import { MEMORY_TOOL_NAMES, MEMORY_TOOL_TRAITS } from './lib/memory-tools.js'
import { applyMemoryHost } from './lib/host.js'
export const name = PACKAGE_NAME + '-interactive'
export const inject = ['workingDirectory', 'webServer', 'tools', 'sessionPersistence']
export const FAMILY_DESCRIPTOR = Object.freeze({ contract: 1, id: MODULE_ID, title: msg('module.title'), description: msg('module.description'), version: VERSION, packageName: PACKAGE_NAME, apiBase: API_BASE, locale: { dir: 'locale' }, ui: { cards: ['memory', 'dreaming'], settings: true }, tools: [...MEMORY_TOOL_NAMES], toolTraits: MEMORY_TOOL_TRAITS, permissionLayer: { title: msg('module.permissionLayer.title'), settingsSectionId: SETTINGS_SECTION } })
export function apply(ctx, config = {}) {
  if (ctx.get('sessionPersistence')?.memoryProfileRole !== 'interactive') throw new Error('Interactive Memory requires the interactive Session persistence role; check the split profile patch.')
  return applyMemoryHost(ctx, config, { descriptor: FAMILY_DESCRIPTOR })
}
