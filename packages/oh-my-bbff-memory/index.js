/** Default composite for existing single-process profiles. P3 profiles select explicit subpath entries. */
import { PACKAGE_NAME, MODULE_ID, VERSION, API_BASE, SETTINGS_SECTION } from './lib/identity.js'
import { msg } from './lib/host-ref.js'
import { MEMORY_TOOL_NAMES, MEMORY_TOOL_TRAITS } from './lib/memory-tools.js'
import { DREAM_TOOL_NAMES, DREAM_TOOL_TRAITS } from './lib/dream-tools.js'
import { applyMemoryHost } from './lib/host.js'
import { createResidentRuntime } from './lib/resident-runtime.js'
import { applyClientCarrier } from './lib/dreaming/worker-readback.js'
export const name = PACKAGE_NAME
export const inject = ['workingDirectory', 'webServer', 'tools']
export const FAMILY_DESCRIPTOR = Object.freeze({ contract: 1, id: MODULE_ID, title: msg('module.title'), description: msg('module.description'), version: VERSION, packageName: PACKAGE_NAME, apiBase: API_BASE, locale: { dir: 'locale' }, ui: { cards: ['memory', 'dreaming'], settings: true }, tools: [...MEMORY_TOOL_NAMES, ...DREAM_TOOL_NAMES], toolTraits: { ...MEMORY_TOOL_TRAITS, ...DREAM_TOOL_TRAITS }, permissionLayer: { title: msg('module.permissionLayer.title'), settingsSectionId: SETTINGS_SECTION }, exclusiveTools: { tools: [...DREAM_TOOL_NAMES], reason: msg('module.exclusiveTools.reason') } })
export function apply(ctx, config = {}) {
  // The bundle's independent package-root row carries only dsh.client.
  if (config.clientOnly === true) return applyClientCarrier(ctx)
  const mount = scope => {
    if (scope.get('sessionPersistence')?.memoryProfileRole !== undefined) throw new Error('Legacy Memory cannot activate in a split profile; check the Memory role patch order.')
    return applyMemoryHost(scope, config, { descriptor: FAMILY_DESCRIPTOR, createResident: createResidentRuntime })
  }
  // Wait for the provider when Loader activates Memory first. Do not mistake a
  // temporarily absent split provider for an unmarked legacy provider.
  if (ctx.get('sessionPersistence')) return mount(ctx)
  if (typeof ctx.inject !== 'function') throw new Error('Memory cannot verify its Session persistence role.')
  const fiber = ctx.inject(['sessionPersistence'], scope => { mount(scope) })
  return () => fiber?.dispose?.()
}
