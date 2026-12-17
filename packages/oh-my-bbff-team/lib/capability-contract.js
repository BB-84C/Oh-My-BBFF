// Capability blacklists consume the inspected native directory and family ownership.
// This is package capability data, never a role -> tool-name routing table.
import { NATIVE_TOOL_EFFECTS, nativeRuntimeGeneration, nativeToolTrait, nativeToolGroup, reservedTool } from './dsh-adapter.js'
import { TEAM_TOOL_EFFECTS } from './tool-contract.js'
export function nativeWriteTools(tools) {
  return nativeToolGroup('write',tools).value
}
const denyGroups = new Map() // keyed by generation, not by mutable Agent layers
function deniedNativeEffects(name, tools) {
  const generation = nativeRuntimeGeneration(tools) ?? 'unavailable'
  if (!denyGroups.has(generation)) denyGroups.set(generation, [['write',new Set(nativeWriteTools(tools))],['delegate',new Set(nativeToolGroup('delegate',tools).value)]])
  return denyGroups.get(generation).filter(([,names]) => names.has(name)).map(([effect]) => effect)
}
export const DENY_CAPABILITIES = Object.freeze(['write', 'execute', 'delegate', 'web'])
const EXECUTION_PACKAGES = new Set([
  '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-bash-persistent',
  '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-pwsh-persistent',
  '@deepseek-ai/dsh-tool-terminal', '@deepseek-ai/dsh-cordis-host-runner',
  '@deepseek-ai/dsh-plugin-manager', '@deepseek-ai/dsh-plugin-market',
])
const WEB_PACKAGES = new Set(['@deepseek-ai/dsh-tool-web'])
const nativeRowsByName = new Map()
for (const row of NATIVE_TOOL_EFFECTS) for (const name of row.names || []) {
  const values = nativeRowsByName.get(name) || []; values.push(row); nativeRowsByName.set(name, values)
}
export function capabilityFacts(name, { family, snapshot, tools } = {}) {
  if (reservedTool(name)) return { managed: false, reserved: true, capabilities: [], basis: 'reserved transport; evaluate terminal capabilities' }
  let directory = snapshot
  try { directory ||= family?.catalog?.snapshot?.() } catch {}
  const entry = directory?.entries?.find(row => row.kind === 'tool' && row.name === name)
  let descriptor
  try { descriptor = family?.list?.().find(row => row.compatible !== false && row.tools?.includes(name)) } catch {}
  const native = nativeToolTrait(name, tools).value
  const nativeDenies = deniedNativeEffects(name, tools)
  const rows = nativeRowsByName.get(name) || []
  const owner = entry?.owner?.kind
  // A positively attributed external/MCP owner wins over same-name evidence.
  if (owner && !['dsh','bbff','unknown'].includes(owner)) return { managed: false, capabilities: [], basis: 'external catalog owner: ' + owner }
  const teamEffect = Object.hasOwn(TEAM_TOOL_EFFECTS, name) ? TEAM_TOOL_EFFECTS[name] : undefined
  const ownerKind = owner === 'dsh' || owner === 'bbff' ? owner : descriptor || teamEffect ? 'bbff'
    : native.ownerPackage || native.effect || nativeDenies.length || rows.length ? 'dsh' : undefined
  if (!ownerKind) return { managed: false, capabilities: [], basis: 'no native/family ownership evidence' }
  const capabilities = new Set(), owners = new Set()
  if (ownerKind === 'dsh') {
    for (const effect of nativeDenies) capabilities.add(effect)
    for (const owner of new Set([native.ownerPackage,...rows.map(row => row.ownerPackage)].filter(Boolean))) {
      owners.add(owner)
      if (EXECUTION_PACKAGES.has(owner) && native.effect !== 'read' && !rows.some(row => row.ownerPackage === owner && row.effect === 'read')) capabilities.add('execute')
      if (WEB_PACKAGES.has(owner)) capabilities.add('web')
    }
  }
  if (['write', 'delegate'].includes(teamEffect)) capabilities.add(teamEffect)
  const trait = descriptor?.toolTraits?.[name]
  if (trait?.effect && ['write', 'delegate'].includes(trait.effect)) capabilities.add(trait.effect)
  if (entry?.effect && ['write', 'delegate'].includes(entry.effect)) capabilities.add(entry.effect)
  // Future additive descriptors/catalog rows can declare finer capability facts.
  for (const value of [...(trait?.capabilities || []), ...(entry?.capabilities || [])]) if (DENY_CAPABILITIES.includes(value)) capabilities.add(value)
  return { managed: true, owner: ownerKind, capabilities: [...capabilities], ownerPackages: [...owners], basis: descriptor ? 'compatible family descriptor and current catalog' : 'inspected native contract and current catalog ownership' }
}
export function roleCapabilityDenies(role) {
  const values = new Set(role?.tools?.denyEffects || [])
  if (role?.readOnly) for (const value of ['write', 'execute', 'delegate']) values.add(value)
  if (role?.delegation?.mode === 'none') values.add('delegate')
  return [...values]
}
export function expandedCapabilityBlacklist(role, names, context = {}) {
  const denied = new Set(roleCapabilityDenies(role))
  return [...new Set(names)].flatMap(name => {
    const facts = capabilityFacts(name, context), matches = facts.capabilities.filter(value => denied.has(value))
    return facts.managed && matches.length ? [{ name, denyEffects: matches, facts }] : []
  })
}
/** Only verified bundled/native locations or explicit family ownership are auto-managed.
 * User/project/custom skills (including a user shadow of a bundled name) stay user-owned.
 */
export function managedSkillFacts(summary) {
  if (!summary) return { managed: false, basis: 'unobserved skill' }
  if (['dsh', 'bbff'].includes(summary.owner?.kind)) return { managed: true, basis: 'catalog ownership: ' + summary.owner.kind }
  const source = summary.skillSource || summary.source
  if (source === 'bundled') return { managed: true, basis: 'native bundled source' }
  const locations = [summary.path, summary.resourceBase?.kind === 'directory' ? summary.resourceBase.path : null].filter(value => typeof value === 'string').map(value => value.replaceAll('\\', '/'))
  if (locations.some(value => /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@deepseek-ai\/dsh-[^/]+|oh-my-bbff-[^/]+)\//.test(value))) return { managed: true, basis: 'installed DSH/BBFF package resource path' }
  return { managed: false, basis: 'user/project/custom or unverified source; no automatic default restriction' }
}
