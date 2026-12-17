/** DSH convention adapter. No Host imports, context lookup or storage ownership. */
import reviewedNativeContent from './native-content-manifest.json' with {type:'json'}
export const DSH_ADAPTER_CONTRACT = 1
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const freeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}
const object = value => !!value && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string'
const nonnegative = value => Number.isFinite(value) && value >= 0
const positive = value => Number.isFinite(value) && value > 0
const unique = values => [...new Set(values)]
const sorted = values => unique(values).sort((a,b) => a < b ? -1 : a > b ? 1 : 0)
/** Locale namespace owning this adapter's dictionaries (locale/*.json in the SDK). */
export const SDK_NAMESPACE = 'oh-my-bbff-sdk'
/** Marker field identifying a locale message reference: `{ $bbff: 'message', key, params?, ns? }`. */
export const MESSAGE_REF_MARKER = 'bbff-message'
/**
 * Build a locale message reference. Host code emits references, never text: the
 * client resolves `{key, params}` through the owning package's dictionary.
 * @param key - flat dictionary key inside the owning namespace's `ui` map.
 * @param params - `{name}` interpolation values.
 * @param ns - owning locale namespace (package name); omitted for same-package refs.
 */
export function msg(key, params, ns) {
  const value = { $bbff: MESSAGE_REF_MARKER, key: String(key) }
  if (object(params) && Object.keys(params).length) value.params = { ...params }
  if (string(ns) && ns) value.ns = ns
  return freeze(value)
}
/** True for a locale message reference produced by {@link msg}. */
export function isMessageRef(value) {
  return object(value) && value.$bbff === MESSAGE_REF_MARKER && string(value.key) && value.key !== ''
}
/** Attach the SDK namespace to a same-package reference (diagnostics are SDK-owned). */
const sdkRef = reference => isMessageRef(reference)
  ? (reference.ns ? reference : msg(reference.key, reference.params, SDK_NAMESPACE))
  : msg(reference, undefined, SDK_NAMESPACE)
const diag = (inference, reference) => freeze({ code: inference, inference, severity: 'warning', reason: sdkRef(reference) })
const result = (value, diagnostics = []) => freeze({ value, complete: diagnostics.length === 0, diagnostics })
const missing = (inference, reference) => [diag(inference, reference)]
export const MCP_RESOURCE_TOOL_NAMES = /* @__PURE__ */ Object.freeze(['list_mcp_resources','list_mcp_resource_templates','read_mcp_resource'])
export const MCP_RESOURCE_SECTION_NAME = 'mcp-resource-servers'
export const MCP_SECTION_ORDER_KEY = 'MCP_SERVERS'
export const SKILL_TOOL_NAME = 'skill'
export const DSH_PROJECTION_KEYS = /* @__PURE__ */ Object.freeze({ 'context-pressure': 'contextPressure', 'model-selection': 'modelSelection' })
const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const RESERVED_TRANSPORT = 'run_code'
const RESOURCE_HEADING = '## MCP resource servers\n\n'
const RESOURCE_PREFIX = 'Use list_mcp_resources, list_mcp_resource_templates, or read_mcp_resource with one of these names as the server argument: '
const REMINDER_OPEN = '<system-reminder>'
const REMINDER_CLOSE = '</system-reminder>'
const validServers = values => sorted((Array.isArray(values) ? values : []).filter(value => string(value) && MCP_SERVER_NAME_PATTERN.test(value)))
export function parseMcpToolName(name, knownServers = [], serverHints = []) {
  if (!string(name) || !name.startsWith('mcp__')) return result(null)
  const matchRows = (values,basis) => validServers(values).filter(server => name.startsWith('mcp__' + server + '__') && name.length > server.length + 7).map(server => ({server,basis}))
  const known = matchRows(knownServers,'known').sort((a,b) => b.server.length-a.server.length || a.server.localeCompare(b.server))
  const hints = matchRows(serverHints,'hint').filter(row => !known.some(other => other.server === row.server)).sort((a,b) => b.server.length-a.server.length || a.server.localeCompare(b.server))
  const candidates = [...known,...hints]
  const selected = known[0] || hints[0]
  const diagnostics = []
  let server, basis, suffix
  if (selected) {
    ({server,basis} = selected); suffix = name.slice(('mcp__' + server + '__').length)
    if (basis === 'hint') diagnostics.push(diag('mcp-tool-name', msg("diag.mcp-tool-name.server-attribution-uses-an-unobserved-rule-namespace")))
  } else {
    const match = /^mcp__(.+?)__(.+)$/.exec(name)
    if (!match || !MCP_SERVER_NAME_PATTERN.test(match[1])) return result(null,missing('mcp-tool-name', msg("diag.mcp-tool-name.malformed-mcp-public-tool-name")))
    server = match[1]; suffix = match[2]; basis = 'fallback'
    diagnostics.push(diag('mcp-tool-name', msg("diag.mcp-tool-name.server-attribution-is-an-uncorroborated-naming-fallb")))
  }
  return result({server,suffix,basis,uncertain:basis !== 'known',candidates,ambiguous:unique(candidates.map(row=>row.server)).length > 1,diagnostics},diagnostics)
}
export function reservedTool(name) {
  return name === RESERVED_TRANSPORT ? freeze({reason:msg('diag.reserved-tool-transport', undefined, SDK_NAMESPACE)}) : undefined
}
export function mcpSectionName(server) {
  if (!string(server) || !MCP_SERVER_NAME_PATTERN.test(server)) throw new TypeError('Invalid MCP server identity')
  return 'mcp:' + server
}
export function serverFromMcpSectionName(name) {
  if (!string(name) || !name.startsWith('mcp:')) return result(null)
  const server = name.slice(4)
  return MCP_SERVER_NAME_PATTERN.test(server) ? result(server) : result(null,missing('mcp-section-name', msg("diag.mcp-section-name.malformed-mcp-section-identity")))
}
export function serversFromSections(evidence) {
  const names = [], diagnostics = []
  if (!Array.isArray(evidence)) return result([],missing('mcp-section-name', msg("diag.mcp-section-name.section-evidence-is-unavailable")))
  for (const view of evidence) {
    if (!view?.complete) diagnostics.push(diag('mcp-section-name', msg("diag.mcp-section-name.a-mask-free-section-view-is-incomplete")))
    if (!Array.isArray(view?.sections)) continue
    for (const section of view.sections) {
      const parsed = serverFromMcpSectionName(section?.name)
      if (parsed.value) names.push(parsed.value)
      diagnostics.push(...parsed.diagnostics)
    }
  }
  return result(sorted(names),diagnostics)
}
export function isMcpResourceTool(name) { return MCP_RESOURCE_TOOL_NAMES.includes(name) }
export function resourceServerArgument(name,args) { return isMcpResourceTool(name) && object(args) && string(args.server) ? args.server : undefined }
export function skillNameArgument(name,args) { return name === SKILL_TOOL_NAME && object(args) && string(args.name) ? args.name : undefined }
export function scanConfiguredServers(rows,{traversalComplete} = {}) {
  const servers = new Map(), diagnostics = []
  if (!traversalComplete || !Array.isArray(rows)) diagnostics.push(diag('configured-mcp', msg("diag.configured-mcp.configured-entry-traversal-is-incomplete")))
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.packageName !== MCP_CLIENT && row?.moduleName !== MCP_CLIENT) continue
    let name
    try { name = row.config?.serverName } catch {}
    if (!string(name) || !MCP_SERVER_NAME_PATTERN.test(name)) {
      diagnostics.push(diag('configured-mcp', msg("diag.configured-mcp.an-mcp-client-entry-has-no-readable"))); continue
    }
    const previous = servers.get(name)
    const states = [...(previous?.states || []),...(typeof row.enabled === 'boolean' ? [row.enabled] : [])]
    const sources = sorted([...(previous?.sources || []),...(string(row.source) ? [row.source] : [])])
    servers.set(name,{name,sources,states})
  }
  const value = [...servers.values()].sort((a,b)=>a.name.localeCompare(b.name)).map(({name,sources,states}) => {
    const distinct = unique(states)
    if (distinct.length > 1) diagnostics.push(diag('configured-mcp', msg("diag.configured-mcp.repeated-server-configuration-has-conflicting-enable")))
    return {name,...(distinct.length === 1 ? {enabled:distinct[0]} : {}),sources}
  })
  return result(value,diagnostics)
}
export function parseResourceSection(section) {
  if (!section || (section.name === MCP_RESOURCE_SECTION_NAME && string(section.text) && !section.text.trim())) return result([])
  const diagnostics = () => missing('resource-section', msg("diag.resource-section.the-native-mcp-resource-section-envelope-cannot"))
  if (section.name !== MCP_RESOURCE_SECTION_NAME || !string(section.text) || !section.text.startsWith(RESOURCE_HEADING + RESOURCE_PREFIX) || section.text.length > 1048576) return result([],diagnostics())
  const body = section.text.slice((RESOURCE_HEADING + RESOURCE_PREFIX).length).trim()
  if (!body.endsWith('.')) return result([],diagnostics())
  try {
    const names = JSON.parse(body.slice(0,-1))
    if (!Array.isArray(names) || names.length > 20000 || names.some(name=>!string(name)||!MCP_SERVER_NAME_PATTERN.test(name))) return result([],diagnostics())
    return result(sorted(names))
  } catch { return result([],diagnostics()) }
}
export function rewriteResourceSection(section,hiddenServers) {
  if (!object(section) || !string(section.name) || !string(section.text)) return result(null,missing('resource-section', msg("diag.resource-section.resource-section-to-rewrite-is-unavailable")))
  const parsed = parseResourceSection(section)
  if (!parsed.complete) return result({name:section.name,text:section.text},parsed.diagnostics)
  const hidden = new Set(validServers(hiddenServers))
  const names = parsed.value.filter(name=>!hidden.has(name))
  if (names.length === parsed.value.length) return result({name:section.name,text:section.text})
  return result(names.length ? {name:MCP_RESOURCE_SECTION_NAME,text:RESOURCE_HEADING + RESOURCE_PREFIX + JSON.stringify(names) + '.'} : null)
}
export function auditRegistrationEvidence(effects,{traversalComplete,familyPackages = [],declaredFamilyPackages = []} = {}) {
  const family = new Set(familyPackages), declared = new Set(declaredFamilyPackages), thirdParty = [], undeclared = []
  let unknownRegistrations = 0, native = 0
  for (const effect of Array.isArray(effects) ? effects : []) {
    if (effect?.label !== 'tools.register()') continue
    const pkg = effect.packageName
    if (!string(pkg) || !pkg) { unknownRegistrations++; continue }
    if (pkg.startsWith('@deepseek-ai/')) native++
    else if (family.has(pkg)) { if (!declared.has(pkg)) undeclared.push(pkg) }
    else thirdParty.push(pkg)
  }
  const diagnostics = traversalComplete ? [] : missing('registration-provenance', msg("diag.registration-provenance.registration-evidence-traversal-is-incomplete"))
  return result({nativeResidueProven:!!traversalComplete && native > 0 && !unknownRegistrations && !thirdParty.length && !undeclared.length,unknownRegistrations,thirdPartyPackages:sorted(thirdParty),undeclaredFamilyPackages:sorted(undeclared)},diagnostics)
}
export function unknownRestrictionNames(message) {
  const match = string(message) && /^tools\.restrict\(\) names unknown global tools?\s+(.+?); known global tools:/.exec(message)
  if (!match) return result(null,missing('restriction-error', msg("diag.restriction-error.unrecognized-restriction-error-no-names-were-guessed")))
  const names = [...match[1].matchAll(/"([A-Za-z0-9_-]{1,64})"/g)].map(row=>row[1])
  return names.length ? result(unique(names)) : result(null,missing('restriction-error', msg("diag.restriction-error.restriction-error-contained-no-valid-exact-names")))
}
export function projectionKey(kind) {
  if (!Object.hasOwn(DSH_PROJECTION_KEYS,kind)) throw new TypeError('Unknown projection convention')
  return DSH_PROJECTION_KEYS[kind]
}
const emptyPressure = () => ({usedTokens:null,windowTokens:null,percent:null,pressureTokens:null,basis:'unavailable',independentSlots:true})
export function contextPressureFacts(projection,{view} = {}) {
  const value = emptyPressure()
  if (projection === undefined || projection === null) return result(value)
  const invalid = () => result(value,missing('context-pressure', msg("diag.context-pressure.malformed-or-mismatched-context-pressure-view")))
  if (!object(projection) || !['state','wire'].includes(view)) return invalid()
  const keys = view === 'state' ? ['contextWindow','pressureTokens','surfaceTokens','sampledSurfaceTokens','claim'] : ['contextWindow','pressureTokens','projectedTokens']
  if (Object.keys(projection).some(key=>!keys.includes(key)) || (view === 'state' && !nonnegative(projection.surfaceTokens))) return invalid()
  for (const key of ['pressureTokens','sampledSurfaceTokens','projectedTokens']) if (projection[key] !== undefined && !nonnegative(projection[key])) return invalid()
  if (projection.contextWindow !== undefined && !positive(projection.contextWindow)) return invalid()
  let used, basis = 'unavailable'
  if (view === 'wire' && nonnegative(projection.projectedTokens)) { used = projection.projectedTokens; basis = 'projected' }
  else if (nonnegative(projection.pressureTokens)) {
    if (view === 'state' && nonnegative(projection.sampledSurfaceTokens)) { used = Math.max(0,projection.pressureTokens + projection.surfaceTokens - projection.sampledSurfaceTokens); basis = 'projected' }
    else { used = projection.pressureTokens; basis = 'last-request' }
  }
  const window = positive(projection.contextWindow) ? projection.contextWindow : null
  return result({usedTokens:used ?? null,windowTokens:window,percent:used === undefined || window === null ? null : Math.round(used/window*10000)/100,pressureTokens:projection.pressureTokens ?? null,basis,independentSlots:true})
}
export function assistantMessageFacts(input,{view} = {}) {
  let message
  if (view === 'message') message = input
  else if (view === 'event') {
    const event = input?.type === 'event' ? input.event : input
    if (event?.type !== 'assistant/message') return result(null)
    message = event.data?.message
  } else return result(null,missing('session-log-events', msg("diag.session-log-events.unknown-assistant-message-input-view")))
  if (!object(message)) return result(null,missing('session-log-events', msg("diag.session-log-events.assistant-message-payload-is-unavailable")))
  if (message.role !== 'assistant') return result(null)
  if (!Array.isArray(message.content)) return result(null,missing('session-log-events', msg("diag.session-log-events.assistant-content-is-not-a-block-array")))
  return result({text:message.content.filter(block=>block?.type === 'text' && string(block.text)).map(block=>block.text).join('\n').trim()})
}
export function modelSelectionFacts(projection,{view} = {}) {
  const value = {mutationSupport:'unverified'}
  if (projection === undefined || projection === null) return result(value)
  const invalid = () => result(value,missing('model-selection', msg("diag.model-selection.malformed-or-mismatched-model-selection-view")))
  if (!object(projection) || !['state','wire'].includes(view)) return invalid()
  const keys = view === 'state' ? ['lastUsed','pending'] : ['lastUsed','next']
  if (Object.keys(projection).some(key=>!keys.includes(key)) || keys.some(key=>!Object.hasOwn(projection,key))) return invalid()
  const validRoute = source => source === null || (object(source) && string(source.provider) && string(source.model) && (source.reasoningEffort === undefined || string(source.reasoningEffort)))
  if (keys.some(key=>!validRoute(projection[key]))) return invalid()
  const route = source => source && string(source.provider) && string(source.model) ? {provider:source.provider,model:source.model,...(string(source.reasoningEffort) ? {effort:source.reasoningEffort} : {})} : undefined
  if (view === 'state') {
    const pending = route(projection.pending), next = pending || route(projection.lastUsed)
    return result({...value,...(pending ? {pending} : {}),...(next ? {next} : {})})
  }
  const next = route(projection.next)
  return result({...value,...(next ? {next} : {})})
}

// Native-name evidence is descriptive. It grants no role entitlement and does not
// establish which same-name definition a particular scope currently resolves.
/** SDK0.1.10: complete reviewed native source coverage; factories have no tool identities. */
export const NATIVE_TOOL_EFFECTS = /* @__PURE__ */ freeze([
  {
    "id": "@deepseek-ai/dsh-cordis-host-runner:caller",
    "kind": "factory",
    "ownerPackage": "@deepseek-ai/dsh-cordis-host-runner",
    "packageVersion": "0.3.0-rc.3",
    "names": [],
    "effect": "unknown",
    "reason": "Dynamic Cordis harness tool factory accepts caller-supplied name and execute body. The native registration bridge cannot determine that plugin-defined effect.",
    "naming": "caller",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 529,
        "kind": "definition",
        "sha256": "ef893c7a76787b4967cc21072d3bc1f43bbc2a9c4a57f4f5cc9099690ecc39ec"
      },
      {
        "file": "lib/index.js",
        "line": 594,
        "kind": "registration",
        "sha256": "5f9024eeba4cefc836899e831ce17280db5ab8077c3e4c63eeaf44aa06afff4d"
      },
      {
        "file": "lib/types/guard.js",
        "line": 634,
        "kind": "registration",
        "sha256": "5f9024eeba4cefc836899e831ce17280db5ab8077c3e4c63eeaf44aa06afff4d"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "cua"
    ],
    "naming": "literal",
    "conditions": [],
    "id": "@deepseek-ai/dsh-cua:cua",
    "effect": "write",
    "reason": "Computer-use tool (const tool = { name: 'cua' }) that drives the desktop through a bridge; it can change external state and run actions, so it is a write capability.",
    "ownerPackage": "@deepseek-ai/dsh-cua",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 3137,
        "kind": "registration",
        "sha256": "4865bdcee2e8182a3d897751d67b5f58f0e5c71b36f3bac653728c0c755f2437"
      },
      {
        "file": "lib/index.js",
        "line": 3235,
        "kind": "registration",
        "sha256": "5a7f2c771446eac18f515129eb389f26cb618fa82b924b878c55110eb69b9de9"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "cua_run_code"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "The named PtcToolRegistry program entry exposes the CUA binding, which can operate desktop applications; observing is not its only effect. It is not the generic reserved run_code transport.",
    "id": "@deepseek-ai/dsh-cua:cua_run_code",
    "ownerPackage": "@deepseek-ai/dsh-cua",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 3229,
        "kind": "definition",
        "sha256": "0c8ca5a3b8bd806acde6706873db58162f7412118d9786983187c420e7588a9f"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-cua:included-registry",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-cua",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 3137,
        "kind": "inclusion",
        "sha256": "0106dcefd19087ee4180e0c12aac0c6feb2ede0b724bd1431aed816c58a0cd00"
      }
    ]
  },
  {
    "kind": "factory",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-experimental-liveshare:caller",
    "effect": "unknown",
    "reason": "Live-share registers confined replacements that shadow an existing deployment tool under that tool's own name; the replacement's effect is the shadowed tool's, which the name alone cannot establish.",
    "ownerPackage": "@deepseek-ai/dsh-experimental-liveshare",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 4477,
        "kind": "registration",
        "sha256": "2b3f81d6e24dde040d222f549fa1d0d837e6d13c2096124592bdc269ee5f181f"
      },
      {
        "file": "lib/index.js",
        "line": 4787,
        "kind": "registration",
        "sha256": "d00a25fed7e82d9db0199d2f832bde47dae4c0fda2b20f9e5aab9282aae80f2c"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "enter_worktree"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Changes the session directory and creates a branch/worktree when needed (src/index.ts:56–68).",
    "id": "@deepseek-ai/dsh-experimental-tool-worktree:enter_worktree",
    "ownerPackage": "@deepseek-ai/dsh-experimental-tool-worktree",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 55,
        "kind": "definition",
        "sha256": "72a47317b8ae43b3c8b0626f779c2fdaa6a2492e7f69aef417bc75183c4cc2ce"
      },
      {
        "file": "lib/index.js",
        "line": 55,
        "kind": "registration",
        "sha256": "218abcd4f4db837b24188f22f13343a043c2f27b46bc378f9981cfcde20f4b87"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "exit_worktree"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Changes the session directory back to the source checkout (src/index.ts:73–82).",
    "id": "@deepseek-ai/dsh-experimental-tool-worktree:exit_worktree",
    "ownerPackage": "@deepseek-ai/dsh-experimental-tool-worktree",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 100,
        "kind": "definition",
        "sha256": "690005a810dc31e240742a5dfb7f9c7814505b4eed69278d322f93470c73d005"
      },
      {
        "file": "lib/index.js",
        "line": 100,
        "kind": "registration",
        "sha256": "af8dfa1c84cd7cafb1dc1cab0dd403ce15ce31f4d26745396f1f854dadcad488"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-mcp-client:status-contribution",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-mcp-client",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/types/status.js",
        "line": 16,
        "kind": "registration",
        "sha256": "2b5af51eccc10f604be4ef19dc6147031cd128849645ebc79f54caec0ba69e6e"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-mcp-client:upstream",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-mcp-client",
    "packageVersion": "0.3.0-rc.3",
    "names": [],
    "effect": "unknown",
    "reason": "Dynamic MCP tool proxies execute upstream-provided definitions. Their effect is owned upstream and cannot be inferred from public name/schema alone.",
    "naming": "upstream",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1101,
        "kind": "definition",
        "sha256": "15611b3c30f43a53c593fc9b30654cfd2986c19c7b8ecae4790fa1e21d1ba5fb"
      },
      {
        "file": "lib/index.js",
        "line": 1846,
        "kind": "registration",
        "sha256": "2b5af51eccc10f604be4ef19dc6147031cd128849645ebc79f54caec0ba69e6e"
      },
      {
        "file": "lib/types/tool-loading.js",
        "line": 43,
        "kind": "definition",
        "sha256": "e2dd3aca0540883305d44e17c20eeec5bbaa539c7576e1ad232b4c8a3dfac72a"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-mcp-resources:list_mcp_resource_templates",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-mcp-resources",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "list_mcp_resource_templates"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-mcp-resources/lib/index.js:138-158",
        "reason": "Shared resource tools are registered while the scope has a resource provider."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 66,
        "kind": "definition",
        "sha256": "ff45dda67e90da31a3448821307175d2396a150d5c698f9501a06c5f8a29772b"
      },
      {
        "file": "lib/index.js",
        "line": 66,
        "kind": "registration",
        "sha256": "2a399f2e90ba5a08e5b0e84712feafde5b388ee734ddcaa9ff2a731146733f5e"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-mcp-resources:list_mcp_resources",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-mcp-resources",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "list_mcp_resources"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-mcp-resources/lib/index.js:138-158",
        "reason": "Shared resource tools are registered while the scope has a resource provider."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 55,
        "kind": "definition",
        "sha256": "39e668857e17cdc03ea14e9642a0c9c37e17181c3a5a76fd841ea8789af678b9"
      },
      {
        "file": "lib/index.js",
        "line": 55,
        "kind": "registration",
        "sha256": "fe823e36f38a0fbf04d679bb6158105922ba9a3b3ebed7053e225c45d39a190c"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-mcp-resources:read_mcp_resource",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-mcp-resources",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "read_mcp_resource"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-mcp-resources/lib/index.js:138-158",
        "reason": "Shared resource tools are registered while the scope has a resource provider."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 77,
        "kind": "definition",
        "sha256": "82b0a5a2910e92087c2112bf8ac8700632c2a68459f89e6f96f03899dcea318b"
      },
      {
        "file": "lib/index.js",
        "line": 77,
        "kind": "registration",
        "sha256": "45d0d4aaa324370096e930f4b866e49f3c13ed7ce46de55b03e65052a41adc65"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-plan-mode:exit_plan_mode",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-plan-mode",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "exit_plan_mode"
    ],
    "effect": "read",
    "reason": "Reviews a plan through the human question channel and may leave the same session plan mode. This is session-only interaction/control, classified read by the reviewed Lead ruling.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 279,
        "kind": "definition",
        "sha256": "3bb558a475604f25ace755a1143ec237486c688d890bd6cfd3140f736ec5aa64"
      },
      {
        "file": "lib/index.js",
        "line": 279,
        "kind": "registration",
        "sha256": "aa76e16e964f51348fab562fbd7b25fa8d0bae509402529eea76747f6deeadf8"
      },
      {
        "file": "lib/types/index.js",
        "line": 261,
        "kind": "definition",
        "sha256": "cbd42a39caf15d6d9b0428bfc1a8ce25c42bff0bc149b5b848a726884c78a8e5"
      },
      {
        "file": "lib/types/index.js",
        "line": 261,
        "kind": "registration",
        "sha256": "ef0a10b85380837a91743efa7d55811e44555bbe9c0948c8fedd643eb1cf3810"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-plan-mode:included-registry",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-plan-mode",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 369,
        "kind": "inclusion",
        "sha256": "905648364da7d6e5d8f0ab1f08819bc07a6e79ea61add83b1f719d9c61b9e10b"
      },
      {
        "file": "lib/types/index.js",
        "line": 364,
        "kind": "inclusion",
        "sha256": "905648364da7d6e5d8f0ab1f08819bc07a6e79ea61add83b1f719d9c61b9e10b"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-plugin-manager:plugin_manager",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-plugin-manager",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "plugin_manager"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-web-app/presets/cordis.patch.yml:131-136",
        "reason": "Cordis preset management rows additionally require profileContext; this does not apply to the separate read-only Inspect tools."
      }
    ],
    "sites": [
      {
        "file": "lib/types/tools.js",
        "line": 76,
        "kind": "definition",
        "sha256": "54429249cac2caf0a8127df4c187c4e63841fca0757bc762fa6a29c4f230addb"
      },
      {
        "file": "lib/types/tools.js",
        "line": 76,
        "kind": "registration",
        "sha256": "39cf645cdc9125ebe4a3863dd20b7e1df3b508248b105061a23469c5b52924cf"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-plugin-market:plugin_market",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-plugin-market",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "plugin_market"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-plugin-market/lib/types/tools.js:49-54",
        "reason": "Tool installation waits for the optional pluginMarket service."
      },
      {
        "source": "@deepseek-ai/dsh-web-app/presets/cordis.patch.yml:131-136",
        "reason": "Cordis preset management rows additionally require profileContext; this does not apply to the separate read-only Inspect tools."
      }
    ],
    "sites": [
      {
        "file": "lib/types/tools.js",
        "line": 80,
        "kind": "definition",
        "sha256": "d3bb33eee8a7473e6057bada2f40136237df1dfba608f3a37f163b93cb4fb798"
      },
      {
        "file": "lib/types/tools.js",
        "line": 80,
        "kind": "registration",
        "sha256": "816e9579727a5b72fab3fe25bff690131028ef695de7fe959ebdf0c288003cc0"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-subagent:structured_output",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-subagent",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "structured_output"
    ],
    "effect": "read",
    "reason": "Captures the current child's final structured answer and concludes its own turn. This is session-local result/bookkeeping, not filesystem/external mutation or new delegation.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-subagent/lib/index.js:1807",
        "reason": "The result-capture tool is attached only when the child has outputSchema; it does not create another child."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1089,
        "kind": "registration",
        "sha256": "f794275cb49c93ff188a236ebcfe56a455312a2cdcdb35e8dab2e68f04f8cb82"
      },
      {
        "file": "lib/types/structured.js",
        "line": 53,
        "kind": "registration",
        "sha256": "68c5eb9eb606177604ff4cded740c9b5eea6d2466e085e497ed102044dde1c55"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "user_terminal_list"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Lists user-controlled side-panel terminals; runs nothing (description).",
    "id": "@deepseek-ai/dsh-terminal-panel:user_terminal_list",
    "ownerPackage": "@deepseek-ai/dsh-terminal-panel",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 555,
        "kind": "definition",
        "sha256": "6ac4e49147718b381dcfb52a8aea8faa1f8d7490b5b75993fa7cab13d43c6d0d"
      },
      {
        "file": "lib/index.js",
        "line": 555,
        "kind": "registration",
        "sha256": "98cffc1898ec004134b187a32aa065c80b8947596ca2d03885b63f48a89fca28"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "user_terminal_read"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Reads the rendered screen of a user-controlled terminal; runs nothing (description).",
    "id": "@deepseek-ai/dsh-terminal-panel:user_terminal_read",
    "ownerPackage": "@deepseek-ai/dsh-terminal-panel",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 610,
        "kind": "definition",
        "sha256": "87d8fc088c9a9184be26af6b52f1b38bb49f492223222e6502558c75b8694b6b"
      },
      {
        "file": "lib/index.js",
        "line": 610,
        "kind": "registration",
        "sha256": "5306dd70ae5c9dfdf43e12f3f407dc647adccc75927a3013d4bed9767f1c7b81"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "timeline_pull"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "unknown",
    "reason": "New native identity in 0.3; effect not approved.",
    "id": "@deepseek-ai/dsh-timeline:timeline_pull",
    "ownerPackage": "@deepseek-ai/dsh-timeline",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1665,
        "kind": "definition",
        "sha256": "fb9ba2daf71a1a6af343c4e215c6bb39af2abb35efa6b77f3c36eaecd610801b"
      },
      {
        "file": "lib/index.js",
        "line": 1665,
        "kind": "registration",
        "sha256": "00cff3bd336839cf638dba2d2f010ac5c49c61665ae575b62e78581474277f75"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "timeline_read"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Projects existing Timeline tasks, annotations and progress from session state (src/tools.ts:383–493).",
    "id": "@deepseek-ai/dsh-timeline:timeline_read",
    "ownerPackage": "@deepseek-ai/dsh-timeline",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1727,
        "kind": "definition",
        "sha256": "1d3c0ef281795c03ab7cd853ee1d198ea6ba967d1b747ddbc9ffe2ef7f8695c8"
      },
      {
        "file": "lib/index.js",
        "line": 1727,
        "kind": "registration",
        "sha256": "8a2c51375c87ef1b75d6d412801375e90bc33bd919cba119b35cc274810d97f7"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "timeline_reply"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Appends a durable annotation reply to the session Timeline (src/tools.ts:519–545).",
    "id": "@deepseek-ai/dsh-timeline:timeline_reply",
    "ownerPackage": "@deepseek-ai/dsh-timeline",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1842,
        "kind": "definition",
        "sha256": "326da936ffe0ad559d6ce269d07770dae06af1cebe36eced8f3a47fc89fe6b4d"
      },
      {
        "file": "lib/index.js",
        "line": 1842,
        "kind": "registration",
        "sha256": "0748e358920e721d9eded01a308751b45cf3c4dc8680c4861c2fc4e5894e16a8"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "timeline_tasks"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Patches tasks and appends the updated tree to durable Timeline state (src/tools.ts:192–235).",
    "id": "@deepseek-ai/dsh-timeline:timeline_tasks",
    "ownerPackage": "@deepseek-ai/dsh-timeline",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1525,
        "kind": "definition",
        "sha256": "be64b13a514f52050da193b4d913fa71319c240bdd3b632c491d67ada4c86162"
      },
      {
        "file": "lib/index.js",
        "line": 1663,
        "kind": "registration",
        "sha256": "5f9024eeba4cefc836899e831ce17280db5ab8077c3e4c63eeaf44aa06afff4d"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "timeline_tree"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Creates or selects a tree through durable Timeline records (src/tools.ts:66–109).",
    "id": "@deepseek-ai/dsh-timeline:timeline_tree",
    "ownerPackage": "@deepseek-ai/dsh-timeline",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1445,
        "kind": "definition",
        "sha256": "466821938daec008b25ecf0deea29602ad03cf4f76ed79193aba488c139ba884"
      },
      {
        "file": "lib/index.js",
        "line": 1445,
        "kind": "registration",
        "sha256": "3e37064653d5d88dcb4c244de0a14b0f348ab98255d807cb4348a5d83dc52f40"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-agent-team:included-registry",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-tool-agent-team",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 350,
        "kind": "inclusion",
        "sha256": "d31dfa12be24cb04a44aef2a891f203353c4da8ec6ee2b68cfcfd77775a47831"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "team_task_create"
    ],
    "naming": "literal",
    "conditions": [],
    "packageVersion": "0.3.0-rc.3",
    "effect": "write",
    "reason": "Creates a shared durable Team board task; this is shared-board mutation, not only the calling session's todo bookkeeping.",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 175,
        "kind": "definition",
        "sha256": "dfa69f6e5e4aef060eaf7b890704434b6a013d398b5492dc67ede3ab98dae58b"
      },
      {
        "file": "lib/index.js",
        "line": 175,
        "kind": "registration",
        "sha256": "232fbf9d522564f0c7c2916ade6ff0b704aa625538cf1cb26d6f76c20142640b"
      }
    ],
    "id": "@deepseek-ai/dsh-tool-agent-team:team_task_create",
    "ownerPackage": "@deepseek-ai/dsh-tool-agent-team"
  },
  {
    "kind": "tool",
    "names": [
      "team_task_get"
    ],
    "naming": "literal",
    "conditions": [],
    "packageVersion": "0.3.0-rc.3",
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 264,
        "kind": "definition",
        "sha256": "74a7e0b2a3954d88da03aadb7e55b1079467d4d0e2799c4c90d8a93be98197fb"
      },
      {
        "file": "lib/index.js",
        "line": 264,
        "kind": "registration",
        "sha256": "bd285d377603f3f99e66a4834cee05575b3c8461f60f6a0be646e0d9a20b42bc"
      }
    ],
    "id": "@deepseek-ai/dsh-tool-agent-team:team_task_get",
    "ownerPackage": "@deepseek-ai/dsh-tool-agent-team"
  },
  {
    "kind": "tool",
    "names": [
      "team_task_list"
    ],
    "naming": "literal",
    "conditions": [],
    "packageVersion": "0.3.0-rc.3",
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 212,
        "kind": "definition",
        "sha256": "efbf7783540eac3905553535bd8c4c7f2868ad4f4d7687ef599f3a9492331ddf"
      },
      {
        "file": "lib/index.js",
        "line": 212,
        "kind": "registration",
        "sha256": "2e97d1899fa018bbd8c1a8c1ffd798231b631767e149551bfa3d415159e5722a"
      }
    ],
    "id": "@deepseek-ai/dsh-tool-agent-team:team_task_list",
    "ownerPackage": "@deepseek-ai/dsh-tool-agent-team"
  },
  {
    "kind": "tool",
    "names": [
      "team_task_update"
    ],
    "naming": "literal",
    "conditions": [],
    "packageVersion": "0.3.0-rc.3",
    "effect": "write",
    "reason": "CAS mutation of a shared durable Team board task (including edit/claim/complete/delete); this is shared-board mutation, not a read/report entitlement.",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 281,
        "kind": "definition",
        "sha256": "c2927b718f3833627d4e9a7448561ccd8cd0306c00c262b29186b7d747eec7df"
      },
      {
        "file": "lib/index.js",
        "line": 281,
        "kind": "registration",
        "sha256": "efba4b4ca2ed634d37a9ef7abe39fa3d4409f4a1ababcfec84c24ebcf31e1efc"
      }
    ],
    "id": "@deepseek-ai/dsh-tool-agent-team:team_task_update",
    "ownerPackage": "@deepseek-ai/dsh-tool-agent-team"
  },
  {
    "id": "@deepseek-ai/dsh-tool-ask-user:ask_user_question",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-ask-user",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "ask_user_question"
    ],
    "effect": "read",
    "reason": "Queries the human through the public question channel and returns answers. Question/session bookkeeping does not itself perform the requested business operation.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 66,
        "kind": "definition",
        "sha256": "661f98acd277574f810d9768e9166e72a161c3dd8b05b3165e17858e52b716f6"
      },
      {
        "file": "lib/index.js",
        "line": 66,
        "kind": "registration",
        "sha256": "ba622b0f9288b172697506ccafa92d62b8dd7f31d7fa18da78ceb0dbf04e2636"
      },
      {
        "file": "lib/index.js",
        "line": 224,
        "kind": "definition",
        "sha256": "15684ccaf98767411b55ea19e0dcca7c25ced2dde1535eb38471e1a1fa71507a"
      },
      {
        "file": "lib/index.js",
        "line": 224,
        "kind": "registration",
        "sha256": "3211becd6ebb09f74c9beb3bf997744f7f6a50535caeea2eeb569fdf6f3e3efd"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-bash:bash",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-bash",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "bash"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-web-app/presets/standard.patch.yml:21-26",
        "reason": "Standard selects bash or pwsh by platform."
      },
      {
        "source": "@deepseek-ai/dsh-web-app/presets/minimal.patch.yml:42-68",
        "reason": "Minimal selects the persistent shell owner by platform; regular/persistent names are alternatives, not a unique owner."
      },
      {
        "source": "@deepseek-ai/dsh-tool-bash/lib/index.js:716-727",
        "reason": "Jobs availability re-registers the same shell identity; it does not create a new tool name."
      },
      {
        "source": "@deepseek-ai/dsh-tools/lib/index.js:2969-2982",
        "reason": "Same-layer duplicate registrations fail; nearest-layer definitions win."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 967,
        "kind": "definition",
        "sha256": "9bae0d2b82638d265e72594593541edc01df51db7554304703980c2b4dc02b3a"
      },
      {
        "file": "lib/index.js",
        "line": 1211,
        "kind": "registration",
        "sha256": "e19e755303fea4a6ab7d54c1ee524ef3ef26b81942ea769be27a9a1adb26d59f"
      },
      {
        "file": "lib/index.js",
        "line": 1214,
        "kind": "registration",
        "sha256": "e19e755303fea4a6ab7d54c1ee524ef3ef26b81942ea769be27a9a1adb26d59f"
      },
      {
        "file": "lib/index.js",
        "line": 1218,
        "kind": "registration",
        "sha256": "148699dd70d9aac04aa09d049bf2d7d81c436ec7813019c02876eef3fb97b3b7"
      },
      {
        "file": "lib/index.js",
        "line": 1221,
        "kind": "registration",
        "sha256": "e19e755303fea4a6ab7d54c1ee524ef3ef26b81942ea769be27a9a1adb26d59f"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-bash-persistent:bash",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-bash-persistent",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "bash"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-web-app/presets/standard.patch.yml:21-26",
        "reason": "Standard selects bash or pwsh by platform."
      },
      {
        "source": "@deepseek-ai/dsh-web-app/presets/minimal.patch.yml:42-68",
        "reason": "Minimal selects the persistent shell owner by platform; regular/persistent names are alternatives, not a unique owner."
      },
      {
        "source": "@deepseek-ai/dsh-tools/lib/index.js:2969-2982",
        "reason": "Same-layer duplicate registrations fail; nearest-layer definitions win."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 337,
        "kind": "definition",
        "sha256": "3dc68084d6a5eccfb85cae29e3e29de6a32781aeb8f9f67d0b4f035ca2aa4c6d"
      },
      {
        "file": "lib/index.js",
        "line": 337,
        "kind": "registration",
        "sha256": "832b4d07ed50912d250b1bcc6a1b65e127d233ee9645fcd0db5ba5c9a36168da"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "cordis_inspect"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Lists providers or calls the explicitly read-only inspect query contract (src/index.ts:24–28,44–56).",
    "id": "@deepseek-ai/dsh-tool-cordis:cordis_inspect",
    "ownerPackage": "@deepseek-ai/dsh-tool-cordis",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 27,
        "kind": "definition",
        "sha256": "04eee26523cf989d5f05fdfdd3bd9d7ccc4f08d32fd015f6ab05393802a11af7"
      },
      {
        "file": "lib/index.js",
        "line": 27,
        "kind": "registration",
        "sha256": "4eb0b2fad0c381c3a08983bcff0a0d76fcb46f081dfbe906cc9a40f825aef338"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "document_convert"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Renamed Office tool reads an authorized input; images or converted bytes are returned as tool output or a managed temporary artifact, not written to a caller-selected destination.",
    "id": "@deepseek-ai/dsh-tool-document:document_convert",
    "ownerPackage": "@deepseek-ai/dsh-tool-document",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 512,
        "kind": "definition",
        "sha256": "361a8d1e3655c0c9c8dd953c991d60315d28c47c451e4c7e98dc31b8079bb919"
      },
      {
        "file": "lib/index.js",
        "line": 512,
        "kind": "registration",
        "sha256": "b92759b8997565e492c66c90f96f85f4875cda831c2d8c2f787bede104fc1c37"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "document_recalculate"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Renamed Office tool reads an authorized input; images or converted bytes are returned as tool output or a managed temporary artifact, not written to a caller-selected destination.",
    "id": "@deepseek-ai/dsh-tool-document:document_recalculate",
    "ownerPackage": "@deepseek-ai/dsh-tool-document",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 531,
        "kind": "definition",
        "sha256": "b5604cb83f3db2f6dea7dc1173932dc40c0675d8e5568ea9f91ecd520d067a5b"
      },
      {
        "file": "lib/index.js",
        "line": 531,
        "kind": "registration",
        "sha256": "56c910f6eb3e62f2287f21b4da110001db1d7481c633b7a417958e810d2459ce"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "document_render"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Renamed Office tool reads an authorized input; images or converted bytes are returned as tool output or a managed temporary artifact, not written to a caller-selected destination.",
    "id": "@deepseek-ai/dsh-tool-document:document_render",
    "ownerPackage": "@deepseek-ai/dsh-tool-document",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 454,
        "kind": "definition",
        "sha256": "779ac6d041b9a24219fdca466f19689bac2df9e8cebda449daaaf5225aba0d83"
      },
      {
        "file": "lib/index.js",
        "line": 454,
        "kind": "registration",
        "sha256": "bdd3ea118452531bc15cef27833127b542ef9add5a46131c76c8ce40aaec874d"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-document:included-registry",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-tool-document",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 550,
        "kind": "inclusion",
        "sha256": "d31dfa12be24cb04a44aef2a891f203353c4da8ec6ee2b68cfcfd77775a47831"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "change_host"
    ],
    "naming": "literal",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-exec-host:change_host",
    "effect": "write",
    "reason": "Updates the persisted session execution host or its directory (src/change-host.ts:108–133).",
    "ownerPackage": "@deepseek-ai/dsh-tool-exec-host",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 150,
        "kind": "definition",
        "sha256": "6cc3421d9e9aee26a077f09727f63d85e548d8f56257ff2208ba5bbb770c6240"
      },
      {
        "file": "lib/index.js",
        "line": 914,
        "kind": "registration",
        "sha256": "3891bd8839e6cbcaf218cfd7cbb430edc9ca543cda794391214e725634a7c243"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "list_host"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Lists configured aliases; does not connect or change selection (src/list-host.ts:5–8,34).",
    "id": "@deepseek-ai/dsh-tool-exec-host:list_host",
    "ownerPackage": "@deepseek-ai/dsh-tool-exec-host",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 252,
        "kind": "definition",
        "sha256": "368d66ece5dc47132ae2e5c3b3a2accbda36a67859f7b424223df204c710da80"
      },
      {
        "file": "lib/index.js",
        "line": 910,
        "kind": "registration",
        "sha256": "4d68393d64721d8613a6ed84444bc2083e64ba6124f2ed02251a588063d37964"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "apply_patch"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Creates, updates, deletes or moves workspace text files through one patch (dsh-tool-fs lib/index.js apply_patch description); a file mutation capability like edit/write.",
    "id": "@deepseek-ai/dsh-tool-fs:apply_patch",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1419,
        "kind": "definition",
        "sha256": "8be87d70d2223ada872be403410573b616a830f370cc08a10ed661a7e4eb12e3"
      },
      {
        "file": "lib/index.js",
        "line": 1419,
        "kind": "registration",
        "sha256": "c00984ab9491b070adff0a36dbc144522f0e21c47ebe4708da002ec61549a426"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-fs:edit",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "edit"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-fs/lib/index.js:1194-1227",
        "reason": "Registration follows read/readImage/write/edit switches; read_image additionally needs attachments."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1496,
        "kind": "definition",
        "sha256": "21bd5229949772f5ad99950f1bafd8e2fb993f30c55e579d178358d69c07c43d"
      },
      {
        "file": "lib/index.js",
        "line": 1496,
        "kind": "registration",
        "sha256": "791d721842e7ec988b29adb5ce5e655c5651d0af0faeb67811ad8cb0e787430d"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-fs:read",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "read"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-fs/lib/index.js:1194-1227",
        "reason": "Registration follows read/readImage/write/edit switches; read_image additionally needs attachments."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 278,
        "kind": "definition",
        "sha256": "32536db9d444356872765541b499a5f5c3f633e0d35e056ffe309eb06122da9c"
      },
      {
        "file": "lib/index.js",
        "line": 278,
        "kind": "registration",
        "sha256": "accebd0a12d280afac34e5af3109d42c4559761b2f7a5a29d9e107a952610ed0"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-fs:read_image",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "read_image"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-fs/lib/index.js:1194-1227",
        "reason": "Registration follows read/readImage/write/edit switches; read_image additionally needs attachments."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1861,
        "kind": "definition",
        "sha256": "576e6c0e13152e655f55d788e2a65f9eb3f40a3eb3c3529611e55770a9603c73"
      },
      {
        "file": "lib/index.js",
        "line": 1861,
        "kind": "registration",
        "sha256": "b4aa3228d31f3ff734e2e39bab9447a070137479e378ca2a335b7bc5abe468d8"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-fs:write",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "write"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-fs/lib/index.js:1194-1227",
        "reason": "Registration follows read/readImage/write/edit switches; read_image additionally needs attachments."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 578,
        "kind": "definition",
        "sha256": "3c249bfeb3ffa6f81fca1c42d11330e8c8bc3b3fd46f4c536e5d27ece185a88d"
      },
      {
        "file": "lib/index.js",
        "line": 578,
        "kind": "registration",
        "sha256": "8b3b6532034718ea68ff87f7793fa0bbf6d22e580e87a0932d7afbd4498ceda3"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-fs-search:glob",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs-search",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "glob"
    ],
    "effect": "read",
    "reason": "Read-only path discovery. Spilling an oversized result into an owned output artifact is harness bookkeeping, not permission to modify user files (Lead ruling).",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 919,
        "kind": "definition",
        "sha256": "72175793e43fca703d422bedf367bab9db678579eedc51e9dd3c259055a60e35"
      },
      {
        "file": "lib/index.js",
        "line": 996,
        "kind": "registration",
        "sha256": "5f9024eeba4cefc836899e831ce17280db5ab8077c3e4c63eeaf44aa06afff4d"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-fs-search:grep",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-fs-search",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "grep"
    ],
    "effect": "read",
    "reason": "Read-only content search. Spilling an oversized result into an owned output artifact is harness bookkeeping, not permission to modify user files (Lead ruling).",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1236,
        "kind": "definition",
        "sha256": "65b36f242e7ab98d749904d97753df53794ec86f4c00c894aafc71d7f3363d4b"
      },
      {
        "file": "lib/index.js",
        "line": 1323,
        "kind": "registration",
        "sha256": "5f9024eeba4cefc836899e831ce17280db5ab8077c3e4c63eeaf44aa06afff4d"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-goal:create_goal",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-goal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "create_goal"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 329,
        "kind": "definition",
        "sha256": "180c259772b72c7ed97603f1bce15ce0d9b365f604a7b8020a57197423d3e555"
      },
      {
        "file": "lib/index.js",
        "line": 329,
        "kind": "registration",
        "sha256": "041bca3bd12e6b9a8c121df4b9a41ceb2255ea013e041c19ddd8bd682073cc49"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-goal:get_goal",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-goal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "get_goal"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 317,
        "kind": "definition",
        "sha256": "3415f1fb60c653ca51b1e96c2541710c7b4a502c36bc6cf106f700d06854c708"
      },
      {
        "file": "lib/index.js",
        "line": 317,
        "kind": "registration",
        "sha256": "1ff7241cfd7f418d1f65226447ded729580d4274bfe14a5edcf35d2faff6d58e"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-goal:update_goal",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-goal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "update_goal"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 356,
        "kind": "definition",
        "sha256": "faf8330a188061d02fe23e6021669b74049cbd54233332130adbcd7d17771709"
      },
      {
        "file": "lib/index.js",
        "line": 356,
        "kind": "registration",
        "sha256": "732fab5e46eac72614bdbf424ad666ff63fa6ad70999029879fbac21bbf50b46"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-jobs:job_kill",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-jobs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "job_kill"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 490,
        "kind": "definition",
        "sha256": "aad50283809fd8aa0cf7cbcbca0dc36e32e25c0903d7f625ffc3b68a6a16a49a"
      },
      {
        "file": "lib/index.js",
        "line": 490,
        "kind": "registration",
        "sha256": "d1cf9862438acff93bd844b69e6cdd541bbda424b3fdc180c5b4043db2d77f19"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-jobs:job_list",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-jobs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "job_list"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 468,
        "kind": "definition",
        "sha256": "415f6a4beea8123b6e7763b5926ee7b1b9d49688e89933c0321e6e7ca0aed3af"
      },
      {
        "file": "lib/index.js",
        "line": 468,
        "kind": "registration",
        "sha256": "097bac708f23c7c655d1d1583642761802f85d3b5c4e31516d5faa62806c1cdf"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-jobs:job_output",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-jobs",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "job_output"
    ],
    "effect": "read",
    "reason": "Reads existing job output/status. Advancing a stream read cursor is harness bookkeeping, not a business write (Lead ruling).",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 374,
        "kind": "definition",
        "sha256": "a6e9353176e3be3d744ca29f1829054f10f332094f0d3dfb6422a509aa4ab719"
      },
      {
        "file": "lib/index.js",
        "line": 374,
        "kind": "registration",
        "sha256": "ee604b7e0f5ab8cceed47f55ece1cef9df7308cb1c705a02932130e9ba80a105"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-present:present",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-present",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "present"
    ],
    "effect": "read",
    "reason": "Session-only presentation of existing regular files. Reads/stats file identities and appends deliverable metadata; never writes those files. Classified read by Lead ruling.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 24,
        "kind": "definition",
        "sha256": "23f0edd7782558174174f6c1fb845be4a700b9d1e9ba1554804326cde3448f6a"
      },
      {
        "file": "lib/index.js",
        "line": 24,
        "kind": "registration",
        "sha256": "a77eb8a5780225f685694c27f5b728953d6b979d51630a19e80325bdf92f408f"
      },
      {
        "file": "lib/types/index.js",
        "line": 22,
        "kind": "definition",
        "sha256": "630b52fcecf49fe013e2af6dcb451bbd7c58076933874d054583d9e37bcb51b2"
      },
      {
        "file": "lib/types/index.js",
        "line": 22,
        "kind": "registration",
        "sha256": "311b368deac6a22cd821051a44f8a1a392081deeefd67a073d3cff8439f09d34"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-pwsh:pwsh",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-pwsh",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "pwsh"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-web-app/presets/standard.patch.yml:21-26",
        "reason": "Standard selects bash or pwsh by platform."
      },
      {
        "source": "@deepseek-ai/dsh-web-app/presets/minimal.patch.yml:42-68",
        "reason": "Minimal selects the persistent shell owner by platform; regular/persistent names are alternatives, not a unique owner."
      },
      {
        "source": "@deepseek-ai/dsh-tool-pwsh/lib/index.js:721-732",
        "reason": "Jobs availability re-registers the same shell identity; it does not create a new tool name."
      },
      {
        "source": "@deepseek-ai/dsh-tools/lib/index.js:2969-2982",
        "reason": "Same-layer duplicate registrations fail; nearest-layer definitions win."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 501,
        "kind": "definition",
        "sha256": "05cd800156ef7428eb46b86111c19e435f2c1b55d25f6d953bd5d45d8eb96e6e"
      },
      {
        "file": "lib/index.js",
        "line": 764,
        "kind": "registration",
        "sha256": "b8c75e04398e9e4e656457b314709273cefb656f606f69dd8e1f2f5a373868bd"
      },
      {
        "file": "lib/index.js",
        "line": 767,
        "kind": "registration",
        "sha256": "b8c75e04398e9e4e656457b314709273cefb656f606f69dd8e1f2f5a373868bd"
      },
      {
        "file": "lib/index.js",
        "line": 771,
        "kind": "registration",
        "sha256": "8d67e8dde833b9cdf2cb44215f451f70d8855df909f65270872600871621e386"
      },
      {
        "file": "lib/index.js",
        "line": 774,
        "kind": "registration",
        "sha256": "b8c75e04398e9e4e656457b314709273cefb656f606f69dd8e1f2f5a373868bd"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-pwsh-persistent:pwsh",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-pwsh-persistent",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "pwsh"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-web-app/presets/standard.patch.yml:21-26",
        "reason": "Standard selects bash or pwsh by platform."
      },
      {
        "source": "@deepseek-ai/dsh-web-app/presets/minimal.patch.yml:42-68",
        "reason": "Minimal selects the persistent shell owner by platform; regular/persistent names are alternatives, not a unique owner."
      },
      {
        "source": "@deepseek-ai/dsh-tools/lib/index.js:2969-2982",
        "reason": "Same-layer duplicate registrations fail; nearest-layer definitions win."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 341,
        "kind": "definition",
        "sha256": "850b2fcdd4b147b791421822fc1068da7adce8655da645ad5b9917e0e0748181"
      },
      {
        "file": "lib/index.js",
        "line": 341,
        "kind": "registration",
        "sha256": "7dd7afaaeaa9d2a3a2ca548bd360c1e55c074feef3da7b431b6f80f1c59c08eb"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-ralph:ralph",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-ralph",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "ralph"
    ],
    "effect": "delegate",
    "reason": "Starts or orchestrates child Agents; this is descriptive effect evidence, not role entitlement.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 323,
        "kind": "definition",
        "sha256": "9690d5a300b61b77e00bdeca04308a83ab3b47a04fc6980d9f770930922a7f4d"
      },
      {
        "file": "lib/index.js",
        "line": 323,
        "kind": "registration",
        "sha256": "8a52dca62c3d60d87ff2324c167e5853274813d4a507124379c8348a220f5759"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-registry-native:native-root",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-tool-registry-native",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 19,
        "kind": "root",
        "sha256": "bea36060d0dbb3fd0d00d126bfe06e51a3ab02b1cbf32a864849477aca611282"
      },
      {
        "file": "lib/index.js",
        "line": 23,
        "kind": "root",
        "sha256": "f9a138f9e4a198f664f066021f9b59e1c6c59b4716b01fc4fc5779eef36fa25a"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [
      "run_code"
    ],
    "naming": "reserved",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-registry-ptc:run_code",
    "effect": "unknown",
    "reason": "The selected root advertises the reserved program entry; sub-dispatch effects depend on the individual bound tool.",
    "reserved": true,
    "ownerPackage": "@deepseek-ai/dsh-tool-registry-ptc",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 460,
        "kind": "definition",
        "sha256": "6a13202e19c71156368c3ef8311b40f0c566cbfea13fa8d9a18d4bee11d4a332"
      },
      {
        "file": "lib/index.js",
        "line": 1379,
        "kind": "root",
        "sha256": "41a9c669bd6f3ae9f996588170ba85681e8b52d15b376cec147924385070cc40"
      },
      {
        "file": "lib/index.js",
        "line": 1423,
        "kind": "definition",
        "sha256": "69f06c197a05aeada3d15d2a30dc15f4a49b5984714023870c6968736bef07f4"
      },
      {
        "file": "lib/types/index.js",
        "line": 145,
        "kind": "root",
        "sha256": "41a9c669bd6f3ae9f996588170ba85681e8b52d15b376cec147924385070cc40"
      },
      {
        "file": "lib/types/index.js",
        "line": 190,
        "kind": "definition",
        "sha256": "7cfa3cba5af727b788b11785faacfa5d8c3e80dd759581f423b183262fb52d96"
      },
      {
        "file": "lib/types/ptc.js",
        "line": 260,
        "kind": "definition",
        "sha256": "6067674e036da82377e1332e804b1e5bece8814c37773bf088100b47299088e5"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-schedule:schedule_create",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-schedule",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "schedule_create"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 519,
        "kind": "definition",
        "sha256": "245c9fa04fd36032d72db632dc133648606a80e886e4758803cb3f0cfe4be646"
      },
      {
        "file": "lib/index.js",
        "line": 519,
        "kind": "registration",
        "sha256": "6c648ddaf3830af4a9c439203b7ce68504b9a5a0c73a497fab8e47736a413cb7"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "schedule_edit"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Updates, pauses, resumes or deletes a durable scheduled task; replaces 0.2.1 schedule_update/schedule_delete.",
    "id": "@deepseek-ai/dsh-tool-schedule:schedule_edit",
    "ownerPackage": "@deepseek-ai/dsh-tool-schedule",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 618,
        "kind": "definition",
        "sha256": "c3a396d966a3aa828c107be8dd4d12d4aee9d82a5601d9ae6076f67ac2af2f45"
      },
      {
        "file": "lib/index.js",
        "line": 618,
        "kind": "registration",
        "sha256": "83f27f77176b177514d22d911ad524221bdac47585924995b0c30f08b3a82b39"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-schedule:schedule_list",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-schedule",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "schedule_list"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 564,
        "kind": "definition",
        "sha256": "2c87afc03492276a9e387dd85542566ad9adf58488c3fdd09dd74d020efa9a7a"
      },
      {
        "file": "lib/index.js",
        "line": 564,
        "kind": "registration",
        "sha256": "a36f9b947dd90b1f5f669bee55174c39092d859f6fde6c3215d6c8ec3c639479"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "schedule_view"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "read",
    "reason": "Reads one scheduled task by id.",
    "id": "@deepseek-ai/dsh-tool-schedule:schedule_view",
    "ownerPackage": "@deepseek-ai/dsh-tool-schedule",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 599,
        "kind": "definition",
        "sha256": "d93448353ded8098df7db92340e33e6e093671bb04f66907f829e4ecd6979582"
      },
      {
        "file": "lib/index.js",
        "line": 599,
        "kind": "registration",
        "sha256": "2c4f516b4e2936d87253fb493e5d6c86606ca5bce0b9d4ce013694c8ae0c6162"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "session_send_message"
    ],
    "naming": "literal",
    "conditions": [],
    "effect": "write",
    "reason": "Resolves the other session and steers its Agent with a new relay message (src/index.ts:100–128).",
    "id": "@deepseek-ai/dsh-tool-session-control:session_send_message",
    "ownerPackage": "@deepseek-ai/dsh-tool-session-control",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 55,
        "kind": "definition",
        "sha256": "8ef6a4bdda7974219490061a8feba003fde0408fa656baf7a2bd10348e03e3fa"
      },
      {
        "file": "lib/index.js",
        "line": 55,
        "kind": "registration",
        "sha256": "a3c677909446a4739802b97191f02076525d16a378ae5ff8fce94e49be216fab"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-session-query:session_event_read",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-session-query",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "session_event_read"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 1002,
        "kind": "definition",
        "sha256": "02176ce4174bb416226ad5edb7a3e456b1282e45ea359d8e355ef7267d1a8f0d"
      },
      {
        "file": "lib/index.js",
        "line": 1002,
        "kind": "registration",
        "sha256": "6ce1613da06b18570562faf37efd5976a54a2f42366f1ecb53df3fcd9fe4786e"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-session-query:session_event_search",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-session-query",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "session_event_search"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 965,
        "kind": "definition",
        "sha256": "8e3f0d6bc02a597cfcfefd978c1f90c57648c21e5c26ad5d3688cecd6ce23059"
      },
      {
        "file": "lib/index.js",
        "line": 965,
        "kind": "registration",
        "sha256": "7fe6f44b20074dbd492d309ed0f0bae742cc830ae45de8220695358792817952"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-session-query:session_event_trace",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-session-query",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "session_event_trace"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 985,
        "kind": "definition",
        "sha256": "7f441a5b77861bc33805281f1400436d4a1e2a8c4ce78def998a5d73a8de303b"
      },
      {
        "file": "lib/index.js",
        "line": 985,
        "kind": "registration",
        "sha256": "8a1f89a4cfaf8e108c3fd0d98d95023d8a8541f2a81fcaad89fe7253021bc2f7"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-session-query:session_search",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-session-query",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "session_search"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 955,
        "kind": "definition",
        "sha256": "5350359481c68f047384fa3dfcdeca23637c52ce8d73204e0c0119f0a5e1d3e5"
      },
      {
        "file": "lib/index.js",
        "line": 955,
        "kind": "registration",
        "sha256": "930de0e8c1fac90635366f5db0c5bb2569ae31952825275d9e77436302f9a276"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-session-query:session_trace",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-session-query",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "session_trace"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 975,
        "kind": "definition",
        "sha256": "e1db15cf3571a86bbb4fd4782ac6f831474087bb15542e747e512a328f5fb4a2"
      },
      {
        "file": "lib/index.js",
        "line": 975,
        "kind": "registration",
        "sha256": "a924f29bbf8dfcebb6d25172f57ad582497531be064ea9a9e7912ae0b2352a09"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-skill:skill",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-skill",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "skill"
    ],
    "effect": "read",
    "reason": "Loads an existing skill body/instructions into the current session context; this does not itself execute scripts or grant tool/MCP permissions.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 732,
        "kind": "definition",
        "sha256": "287c9bb6e13a2ca192dc303249fdb0dbb68c56d6cd86f8fb957bf6d7d263bbac"
      },
      {
        "file": "lib/index.js",
        "line": 838,
        "kind": "registration",
        "sha256": "6ba59c22b2e7c4e551402626cc88faa85ee8fefe5f1b520a4600edc7fd6a85df"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-str-replace-editor:str_replace_editor",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-str-replace-editor",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "str_replace_editor"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 268,
        "kind": "definition",
        "sha256": "291b4ae0313905add23c4a16a3149637ef9355d46ff31ba3ffeafa436b48b510"
      },
      {
        "file": "lib/index.js",
        "line": 268,
        "kind": "registration",
        "sha256": "94a7e28159e4418c61a9fc9edce18b6413b8fae72bc14af0aa42b8d95fe32b6a"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-subagent:list_subagent_models",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-subagent",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "list_subagent_models"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-subagent/lib/index.js:172-173,375",
        "reason": "Model discovery is registered only with a captured model-selection policy."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 166,
        "kind": "definition",
        "sha256": "7f5097ec3a1520ba2b6a185339f6b9e8256dd0ae068634b339e35319c19bc2cd"
      },
      {
        "file": "lib/index.js",
        "line": 166,
        "kind": "registration",
        "sha256": "b063ef2cc73a5cbf3f0558bb127b8b8437154ac3ab8b20a969efd600342a2642"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-subagent:subagent+subagent_fork",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-subagent",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "subagent",
      "subagent_fork"
    ],
    "effect": "delegate",
    "reason": "Starts or orchestrates child Agents; this is descriptive effect evidence, not role entitlement.",
    "naming": "configured",
    "defaultName": "subagent",
    "configProperty": "toolName",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-subagent/lib/index.js:359-375,489-499",
        "reason": "toolName is configurable (default subagent; bundled fork instance uses subagent_fork); mounting depends on its configured provider."
      }
    ],
    "sites": [
      {
        "file": "@deepseek-ai/dsh-base/cordis.patch.yml",
        "line": 416,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-base/cordis.patch.yml",
        "line": 425,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "@deepseek-ai/dsh-sdk-preset/presets/cordis.patch.yml",
        "line": 97,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-sdk-preset/presets/cordis.patch.yml",
        "line": 104,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "@deepseek-ai/dsh-sdk-preset/presets/ptc.patch.yml",
        "line": 101,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-sdk-preset/presets/ptc.patch.yml",
        "line": 108,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "@deepseek-ai/dsh-sdk-preset/presets/standard.patch.yml",
        "line": 101,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-sdk-preset/presets/standard.patch.yml",
        "line": 108,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "@deepseek-ai/dsh-web-app/presets/cordis.patch.yml",
        "line": 96,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-web-app/presets/cordis.patch.yml",
        "line": 103,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "@deepseek-ai/dsh-web-app/presets/ptc.patch.yml",
        "line": 100,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-web-app/presets/ptc.patch.yml",
        "line": 107,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "@deepseek-ai/dsh-web-app/presets/standard.patch.yml",
        "line": 100,
        "kind": "configuration",
        "sha256": "94a168d2da574b00ec6c787377278465271cf2b97e68af076fc3eee87eba8664"
      },
      {
        "file": "@deepseek-ai/dsh-web-app/presets/standard.patch.yml",
        "line": 107,
        "kind": "configuration",
        "sha256": "3fc3e7a2043eba21a31cce3bed8737113bc706f564f093a01a4418155d080270"
      },
      {
        "file": "lib/index.js",
        "line": 337,
        "kind": "definition",
        "sha256": "70e0778bdd6b6c6b4f926026df8f3965c95ee37287789e700bf5d65259d2b8cb"
      },
      {
        "file": "lib/index.js",
        "line": 461,
        "kind": "registration",
        "sha256": "2b5af51eccc10f604be4ef19dc6147031cd128849645ebc79f54caec0ba69e6e"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-subagent-control:interrupt_agent",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-subagent-control",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "interrupt_agent"
    ],
    "effect": "write",
    "reason": "Can interrupt another Agent. Team own-layer definition shadows the global subagent-control definition in Team scopes; both owners are recorded, never chosen by name alone.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 305,
        "kind": "definition",
        "sha256": "2614bbdab905d1ef571c6b00fc28b1339e97109097e137f0291f76de459b1f85"
      },
      {
        "file": "lib/index.js",
        "line": 305,
        "kind": "registration",
        "sha256": "2fc8e10fbd9c8e24a6024cf2636467e364556cf7fb198965859ea87d180b6922"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-subagent-control:list_agents",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-subagent-control",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "list_agents"
    ],
    "effect": "read",
    "reason": "Read-only roster. Native Team own-layer definition shadows global subagent-control/list-agents in Team scopes; outside those scopes the global definition applies. Name alone cannot select an owner.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 31,
        "kind": "definition",
        "sha256": "8546855b1eb1d2409487d9d9349910ceb5f75933380d9af9db1a7c04ede0789f"
      },
      {
        "file": "lib/index.js",
        "line": 98,
        "kind": "registration",
        "sha256": "2b5af51eccc10f604be4ef19dc6147031cd128849645ebc79f54caec0ba69e6e"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-subagent-control:send_message",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-subagent-control",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "send_message"
    ],
    "effect": "write",
    "reason": "Can deliver work to another Agent, continue a session and wake/resume an idle continuable target. Team own-layer definition shadows the global subagent-control definition in Team scopes; both owners are recorded, never chosen by name alone.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 241,
        "kind": "definition",
        "sha256": "f57ab283e3982fba52a3dce1d450f6d890a720b05d5d142e594a539641838597"
      },
      {
        "file": "lib/index.js",
        "line": 282,
        "kind": "registration",
        "sha256": "40156045070657f4d9adf095ea6ffd9663a1424a89267a0eedea7939ce303f7b"
      }
    ]
  },
  {
    "kind": "tool",
    "names": [
      "wait_agent"
    ],
    "naming": "literal",
    "conditions": [],
    "packageVersion": "0.3.0-rc.3",
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 182,
        "kind": "definition",
        "sha256": "d819d8e44d7de1ab724194751b0dc3e70b727622886fcc773f051fc8e1052d7f"
      },
      {
        "file": "lib/index.js",
        "line": 182,
        "kind": "registration",
        "sha256": "329183bb0ac52e542197993c7a3ce327c9fd6c675e993f1a459a0130fe972cd3"
      }
    ],
    "id": "@deepseek-ai/dsh-tool-subagent-control:wait_agent",
    "ownerPackage": "@deepseek-ai/dsh-tool-subagent-control"
  },
  {
    "id": "@deepseek-ai/dsh-tool-terminal:terminal_close",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-terminal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "terminal_close"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 595,
        "kind": "definition",
        "sha256": "0c1c26b052cf8c93577002cb4e14456ebe89ac57b4af50a37206cc07276fbc4a"
      },
      {
        "file": "lib/index.js",
        "line": 595,
        "kind": "registration",
        "sha256": "2d220ce887ea7e8829491cc5cd82e64e5fb2e61a948a8354336f1ba4031e5398"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-terminal:terminal_list",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-terminal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "terminal_list"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 638,
        "kind": "definition",
        "sha256": "bce619f6d97e6bc222d5e5aa971b727c0231168cc3e4182f7d04f94710f3022b"
      },
      {
        "file": "lib/index.js",
        "line": 638,
        "kind": "registration",
        "sha256": "33bf57bc52c422fd48ed1dcc3144efc2d66e38a9fc6ebda52aeb2b0e1ec74c63"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-terminal:terminal_open",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-terminal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "terminal_open"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 274,
        "kind": "definition",
        "sha256": "6bf5f1aefab0488181f03bf5046a72f941a23761404b9a735b9a76bd59565569"
      },
      {
        "file": "lib/index.js",
        "line": 274,
        "kind": "registration",
        "sha256": "85eba148e5723d821ddb4726306cb01e4fd8378ad9b56a217e56aa47e880bd8a"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-terminal:terminal_read",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-terminal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "terminal_read"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 476,
        "kind": "definition",
        "sha256": "d9d37dda7e606a3b5f51f71504357ac87cd55f7fa8724598139e5526187f360f"
      },
      {
        "file": "lib/index.js",
        "line": 476,
        "kind": "registration",
        "sha256": "312d83fd883b01fde6acf0487ea5ec4ba3e6716945d2d1adad5fb1aded5d5332"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-terminal:terminal_send",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-terminal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "terminal_send"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 329,
        "kind": "definition",
        "sha256": "16fd0f624fb8b62613e724c9218a8eada6a83c17779801eee8a5f7929e25a0eb"
      },
      {
        "file": "lib/index.js",
        "line": 329,
        "kind": "registration",
        "sha256": "8163ada404129ee036cd48bd779b2f1f9531b42970cee970e30c5316a2b5a3d0"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-terminal:terminal_signal",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-terminal",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "terminal_signal"
    ],
    "effect": "write",
    "reason": "The named capability can change files, process/runtime control, durable policy or shared state; mixed read/write actions are conservatively classified write.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 541,
        "kind": "definition",
        "sha256": "1c3dcbd5e2aad271d4230e8f1c431c5c9defb49d10cd2ef875953d503ceaf492"
      },
      {
        "file": "lib/index.js",
        "line": 541,
        "kind": "registration",
        "sha256": "47c425c39e225ddf7e80053e622b2413f9c23e16e77b5a0344ed9d661d79cf65"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-todo:todo_write",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-todo",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "todo_write"
    ],
    "effect": "read",
    "reason": "Session-only todo annotation. It appends the owning session todo event, but does not change workspace files, external systems or other Agents; classified read by Lead ruling.",
    "naming": "literal",
    "conditions": [],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 235,
        "kind": "definition",
        "sha256": "3de6ffaa52116c04ad0459e3b44b0154ec81684f367808b9e14c29e14a6acc9a"
      },
      {
        "file": "lib/index.js",
        "line": 235,
        "kind": "registration",
        "sha256": "2582bad67423011069fb59f65f4b4335063281394d2b9d9b096a06c1565e1eb0"
      },
      {
        "file": "lib/types/index.js",
        "line": 113,
        "kind": "definition",
        "sha256": "68f2dfdfbbff413e114bc142e49a315bca8421e76cc862c1d00959510161596e"
      },
      {
        "file": "lib/types/index.js",
        "line": 113,
        "kind": "registration",
        "sha256": "ff8ca0558b02c6a5084b6ef0b3e20f26697d7465077df23b8fb74ed4cc40c102"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-web:included-registry",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-tool-web",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 35,
        "kind": "inclusion",
        "sha256": "c69962086814e33ee96e5ebb3c5b46ef014d62df9bc8c70f3d84b9b72679b058"
      }
    ]
  },
  {
    "kind": "transport",
    "names": [],
    "naming": "caller",
    "conditions": [],
    "id": "@deepseek-ai/dsh-tool-web:registry-tools",
    "effect": "unknown",
    "reason": "Registry composition is not evidence of any additional fixed tool or effect.",
    "ownerPackage": "@deepseek-ai/dsh-tool-web",
    "packageVersion": "0.3.0-rc.3",
    "sites": [
      {
        "file": "lib/index.js",
        "line": 34,
        "kind": "registration",
        "sha256": "5a7f2c771446eac18f515129eb389f26cb618fa82b924b878c55110eb69b9de9"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-web:web_fetch",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-web",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "web_fetch"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-web/lib/index.js:845-875",
        "reason": "Registration follows search/fetch switches; registered tools can remain visible with an unavailable provider."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 841,
        "kind": "definition",
        "sha256": "0444597c912143f7785639dd0565fc7cd93037962522da62f12a33a1b85c153b"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-web:web_search",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-web",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "web_search"
    ],
    "effect": "read",
    "reason": "Reads existing data or performs a query; transient caches, read cursors and normal session bookkeeping do not grant a write capability.",
    "naming": "literal",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-web/lib/index.js:845-875",
        "reason": "Registration follows search/fetch switches; registered tools can remain visible with an unavailable provider."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 357,
        "kind": "definition",
        "sha256": "0db54171baf3d32aa142f3585a207964f9caad5863b3ebf396ad877ebfdb44e4"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-workflow:workflow",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-workflow",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "workflow"
    ],
    "effect": "delegate",
    "reason": "Starts or orchestrates child Agents; this is descriptive effect evidence, not role entitlement.",
    "naming": "configured",
    "defaultName": "workflow",
    "configProperty": "toolName",
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-workflow/lib/index.js:67,270",
        "reason": "toolName is configurable, default workflow; it is not the provider identity."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 272,
        "kind": "definition",
        "sha256": "18224914022994d1b7fd919f1e86850614fa5c59c54684cd499327b3bbef6169"
      },
      {
        "file": "lib/index.js",
        "line": 272,
        "kind": "registration",
        "sha256": "5176ef02a905751777c2c9098369de014e6ba612badbd472c2de2be5eb91e91d"
      },
      {
        "file": "lib/types/index.js",
        "line": 249,
        "kind": "definition",
        "sha256": "123ad0722e96f27a3610986859cc140fb96d4850017d6d505742f4ae81933c20"
      },
      {
        "file": "lib/types/index.js",
        "line": 249,
        "kind": "registration",
        "sha256": "fcb454d919e190b24ac2bcf2320012ddf9b4c21c8146cc7c92459826472ec28a"
      }
    ]
  },
  {
    "id": "@deepseek-ai/dsh-tool-workspace-dependencies:load_workspace_dependencies",
    "kind": "tool",
    "ownerPackage": "@deepseek-ai/dsh-tool-workspace-dependencies",
    "packageVersion": "0.3.0-rc.3",
    "names": [
      "load_workspace_dependencies"
    ],
    "effect": "write",
    "reason": "With config.root configured, first use installs/copies bundled runtime payload into that directory; without it, only resolves/validates paths. Name-level capability is write because installation is supported (Lead ruling).",
    "naming": "literal",
    "conditional": {
      "configProperty": "root",
      "configured": "write",
      "absent": "read"
    },
    "conditions": [
      {
        "source": "@deepseek-ai/dsh-tool-workspace-dependencies/lib/index.js:280-285",
        "reason": "root configured invokes installation (write); root absent resolves/validates existing paths (read)."
      },
      {
        "source": "@deepseek-ai/dsh-sdk-app/cordis.patch.yml:26-33",
        "reason": "Shipped activation uses DSH_PRIMARY_RUNTIME or the bundled-primary-runtime environment fallback."
      }
    ],
    "sites": [
      {
        "file": "lib/index.js",
        "line": 277,
        "kind": "definition",
        "sha256": "385db26e395f683cf37bf75022a484c4a7002aa56d011ac7e300a4a2095420f7"
      },
      {
        "file": "lib/index.js",
        "line": 277,
        "kind": "registration",
        "sha256": "e4d4bd88f321cbd7a5245c4155893b7ac606547bc2dbcb4477a324fed696e27e"
      }
    ]
  }
])
const flattenEffects = table => table.flatMap(row=>row.names.map(name=>[name,row.effect,row.ownerPackage,row.reason]))
const NATIVE_ROWS = /* @__PURE__ */ freeze(flattenEffects(NATIVE_TOOL_EFFECTS))
export function nativeRuntimeGeneration(tools) {
  if (['get','getAll','include'].every(key=>typeof tools?.[key]==='function')) return '0.3'
}
function nativeEffects(tools) {
  return nativeRuntimeGeneration(tools)==='0.3'?{table:NATIVE_TOOL_EFFECTS,rows:NATIVE_ROWS}:{table:[],rows:[]}
}
const TEAM_REPORT_NAMES = /* @__PURE__ */ Object.freeze(['send_message','list_agents','team_task_list','team_task_get','team_task_update','wait_agent'])
export function nativeToolTrait(name, tools) {
  const facts=nativeEffects(tools), rows = facts.rows.filter(row=>row[0] === name)
  if (!rows.length) {
    const upstream=parseMcpToolName(name).value?facts.table.find(row=>row.naming==='upstream'):undefined
    const reason=upstream
      ? msg('diag.native-tool-classes.upstream-effect-is-user-setting', undefined, SDK_NAMESPACE)
      : msg('diag.native-tool-classes.unverified-custom-effect-is-not-read-only', undefined, SDK_NAMESPACE)
    return result({reason},missing('native-tool-classes',reason))
  }
  const effects = unique(rows.map(row=>row[1])), owners = unique(rows.map(row=>row[2])),evidence=unique(rows.map(row=>row[3])).join(' ')
  const diagnostics = owners.length === 1 ? [] : missing('native-tool-classes', msg("diag.native-tool-classes.same-name-native-definitions-have-multiple-owners"))
  if(effects.length!==1||effects[0]==='unknown')diagnostics.push(...missing('native-tool-classes', msg("diag.native-tool-classes.native-name-has-unresolved-or-conflicting-effects")))
  return result({...(effects.length===1&&effects[0]!=='unknown'?{effect:effects[0]}:{}),...(owners.length===1?{ownerPackage:owners[0]}:{}),reason:msg('diag.native-tool-classes.verified-native-effect', { evidence }, SDK_NAMESPACE)},diagnostics)
}
export function nativeToolGroup(group, tools) {
  const facts=nativeEffects(tools)
  if (group === 'team-spawn') return result(sorted(facts.table.filter(row=>row.groups?.includes('team-spawn')).flatMap(row=>row.names)))
  if (group === 'team-report') return result(TEAM_REPORT_NAMES.slice())
  if (group === 'write' || group === 'delegate') {
    // These groups produce denials, not entitlements: missing capability evidence
    // must not remove existing restrictions before the Host connects its registry.
    return result(sorted(NATIVE_ROWS.filter(row=>row[1]===group).map(row=>row[0])))
  }
  return result([],missing('native-tool-classes', msg("diag.native-tool-classes.unknown-native-tool-class")))
}
export function nativeToolSource(name, tools) {
  const owners = sorted(nativeEffects(tools).rows.filter(row=>row[0] === name).map(row=>row[2]))
  return owners.length === 1 ? result({packageName:owners[0]}) : result({},missing('native-tool-classes',owners.length
    ? msg('diag.native-tool-classes.multiple-native-owners-share-this-name')
    : msg('diag.native-tool-classes.unknown-custom-tool-name-has-no-verified-owner')))
}
export function nativeSubagentProvider() { return 'spawn' }
export function nativeCompactCommand() { return freeze({name:'compact',definitionId:'@deepseek-ai/dsh-command-compact'}) }
export function isNativeCompactCommand(definition) {
  if (!object(definition)) return result(false)
  return result(definition.name === 'compact' && definition.definitionId === '@deepseek-ai/dsh-command-compact')
}
export function sessionHeaderFacts(header) {
  if (!object(header) || !string(header.id) || !header.id) return result({isSubagent:false},missing('session-header', msg("diag.session-header.session-header-is-unavailable-or-invalid")))
  const diagnostics = []
  if (header.parentSession !== undefined && (!string(header.parentSession)||!header.parentSession)) diagnostics.push(diag('session-header', msg("diag.session-header.invalid-parent-session-identity")))
  if (header.cwd !== undefined && !string(header.cwd)) diagnostics.push(diag('session-header', msg("diag.session-header.invalid-header-workspace-path")))
  if (header.delegationDepth !== undefined && (!Number.isSafeInteger(header.delegationDepth)||header.delegationDepth < 0)) diagnostics.push(diag('session-header', msg("diag.session-header.invalid-delegation-depth")))
  return result({sessionId:header.id,...(string(header.parentSession)&&header.parentSession ? {parentId:header.parentSession} : {}),...(string(header.cwd)?{cwd:header.cwd}:{}),...(string(header.origin)&&header.origin?{origin:header.origin}:{}),isSubagent:header.origin === 'subagent',...(Number.isSafeInteger(header.delegationDepth)&&header.delegationDepth>=0 ? {depth:header.delegationDepth} : {}),...(string(header.agentPreset)?{presetId:header.agentPreset}:{})},diagnostics)
}

function recordedRoute(header) {
  const config=header?.config
  if (!object(config)||!string(config.provider)||!config.provider||!string(config.model)||!config.model||(config.reasoningEffort!==undefined&&(!string(config.reasoningEffort)||!config.reasoningEffort))) return null
  return {provider:config.provider,model:config.model,...(config.reasoningEffort!==undefined?{effort:config.reasoningEffort}:{})}
}
function recordedContext(data) {
  if (!object(data)||!string(data.provider)||!data.provider||!string(data.model)||!data.model) return null
  if (data.contextWindow!==undefined&&(!Number.isSafeInteger(data.contextWindow)||data.contextWindow<=0)) return null
  if (data.systemPromptUpdate!==undefined&&data.systemPromptUpdate!=='in-history') return null
  return {provider:data.provider,model:data.model,...(data.contextWindow!==undefined?{contextWindow:data.contextWindow}:{}),...(data.systemPromptUpdate!==undefined?{systemPromptUpdate:data.systemPromptUpdate}:{})}
}

/** Read request evidence from an already owned Session or ReadonlySessionData; never open or retain storage. */
export async function readSessionRequestFacts(subject, {toSeqExclusive,signal} = {}) {
  const unavailable=()=>result({},missing('session-log-events',msg('diag.session-log-events.session-event-envelope-is-unavailable')))
  try {
    signal?.throwIfAborted()
    if (toSeqExclusive===undefined&&typeof subject?.requestHeader==='function') {
      const header=subject.requestHeader(), metadata=subject.requestContext?.()
      const route=header===undefined?undefined:recordedRoute(header)
      const context=metadata===undefined?undefined:recordedContext(metadata)
      if (route===null||context===null) return unavailable()
      return result({...route&&{route},...context&&{context}})
    }
    const data=subject?.readonlyView?.()??subject
    const count=data?.seq, end=toSeqExclusive??count
    if (typeof data?.readEvents!=='function'||!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(end)||end<0||end>count) return unavailable()
    let route,context
    // Reverse scan at a fixed capture boundary; do not materialize a full log.
    for (let to=end;to>0&&(!route||!context);) {
      const from=Math.max(0,to-256), events=await data.readEvents(from,to)
      signal?.throwIfAborted()
      if (!Array.isArray(events)||events.length!==to-from||events.some((event,i)=>event?.seq!==from+i)) return unavailable()
      for (let i=events.length-1;i>=0&&(!route||!context);i--) {
        const event=events[i]
        if ((event.type!=='request/header'||route)&&(event.type!=='request/context'||context)) continue
        const decoded=sessionEventFacts(event)
        if (!decoded.complete||!decoded.value) return unavailable()
        if (event.type==='request/header') route=decoded.value.route
        else context=decoded.value.context
      }
      to=from
    }
    return result({...route&&{route},...context&&{context}})
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    return unavailable()
  }
}
export function orchestratorServiceName() { return 'orchestrator' }
export function superagentIdentity({sessionId,presetId,orchestrator} = {}) {
  const hinted = (string(presetId)&&/^dsh-superagent/.test(presetId)) || (string(sessionId)&&sessionId.startsWith('worker-')&&object(orchestrator)&&'sources' in orchestrator)
  // The optional plugin's owning package has not been corroborated in this DSH
  // installation. Legacy name/shape hints must not be promoted to verified fact.
  return hinted ? result({foreign:false,basis:'unverified optional orchestration identity'},missing('superagent-identity', msg("diag.superagent-identity.optional-orchestration-identity-needs-verified-owner"))) : result({foreign:false,basis:'no foreign identity evidence'})
}
// SDK0.1.13 additive activity decoding for the Lead activity query. Faithful fields only:
// no verdict, no health label and no inferred failure class. Existing exports stay untouched.
const activityFailureFacts = (value) => {
  if (!object(value) || !string(value.message) || !string(value.code)) return null
  const failure = { message: value.message, code: value.code }
  if (value.status !== undefined) { if (!nonnegative(value.status)) return null; failure.status = value.status }
  if (value.providerRetryAfterMs !== undefined) { if (!nonnegative(value.providerRetryAfterMs)) return null; failure.providerRetryAfterMs = value.providerRetryAfterMs }
  if (value.requestId !== undefined) { if (!string(value.requestId)) return null; failure.requestId = value.requestId }
  if (value.offloadImages !== undefined) { if (!nonnegative(value.offloadImages)) return null; failure.offloadImages = value.offloadImages }
  return failure
}
const activityFinishFacts = (reason) => {
  if (!object(reason) || !string(reason.kind)) return null
  const finish = { kind: reason.kind }
  if (reason.failure !== undefined) {
    const failure = activityFailureFacts(reason.failure)
    if (!failure) return null
    finish.failure = failure
  }
  return finish
}
// Compact stream summary: block kinds present, joined text/reasoning, and the terminal finish.
const activityStreamFacts = (records) => {
  if (!Array.isArray(records)) return null
  const kinds = [], toolCalls = []
  let text = '', reasoning = '', finish = null
  for (const record of records) {
    if (!object(record) || !string(record.type)) return null
    if (record.type === 'text-chunks') {
      if (!Array.isArray(record.texts) || record.texts.some(part => !string(part))) return null
      kinds.push('text'); text += record.texts.join('')
    } else if (record.type === 'reasoning-chunks') {
      if (!Array.isArray(record.texts) || record.texts.some(part => !string(part))) return null
      kinds.push('reasoning'); reasoning += record.texts.join('')
    } else if (record.type === 'tool-call-chunks') {
      if (!string(record.id) || (record.name !== undefined && !string(record.name)) || !Array.isArray(record.args) || record.args.some(part => !string(part))) return null
      kinds.push('tool-call'); toolCalls.push({ id: record.id, ...(record.name !== undefined ? { name: record.name } : {}) })
    } else if (record.type === 'chunk') {
      const chunk = record.chunk
      if (!object(chunk) || !string(chunk.type)) return null
      if (chunk.type === 'finish') { finish = activityFinishFacts(chunk.reason); if (!finish) return null }
      else if (['text-delta', 'reasoning-delta', 'tool-call-delta', 'block-start', 'block-end', 'usage'].includes(chunk.type)) { /* framing only */ }
      else return null
    } else return null
  }
  return { blockKinds: sorted(kinds), text, reasoning, toolCalls, finish }
}
const activityMessageBlocks = (content) => {
  if (!Array.isArray(content)) return null
  const kinds = [], toolCalls = []
  let text = '', reasoning = ''
  for (const block of content) {
    if (!object(block) || !string(block.type)) return null
    if (block.type === 'text') { if (!string(block.text)) return null; kinds.push('text'); text += block.text }
    else if (block.type === 'reasoning') { if (!string(block.text)) return null; kinds.push('reasoning'); reasoning += block.text }
    else if (block.type === 'tool-call') { if (!string(block.id) || !string(block.name) || !string(block.arguments)) return null; kinds.push('tool-call'); toolCalls.push({ id: block.id, name: block.name }) }
    else if (block.type === 'image') { kinds.push('image') }
    else if (block.type === 'file') { kinds.push('file') }
    else kinds.push(String(block.type))
  }
  return { blockKinds: sorted(kinds), text, reasoning, toolCalls }
}
function decodeActivityEvent(type, data) {
  const invalid = { invalid: true }
  if (type === 'tool/call') {
    if (!object(data) || !nonnegative(data.turn) || !nonnegative(data.step) || !string(data.callId) || !data.callId || !string(data.name) || !data.name || !string(data.arguments)) return invalid
    return { fact: { kind: 'tool-call', turn: data.turn, step: data.step, callId: data.callId, name: data.name, arguments: data.arguments } }
  }
  if (type === 'tool/result') {
    const message = data?.message
    if (!object(data) || !nonnegative(data.turn) || !nonnegative(data.step) || !object(message) || message.role !== 'tool' || !string(message.toolCallId) || !message.toolCallId || (message.isError !== undefined && typeof message.isError !== 'boolean')) return invalid
    const blocks = activityMessageBlocks(message.content)
    if (!blocks) return invalid
    let error
    if (data.error !== undefined) {
      const value = data.error
      if (!object(value) || !string(value.name) || !string(value.code) || (value.reason !== undefined && !string(value.reason))) return invalid
      error = { name: value.name, code: value.code, ...(value.reason !== undefined ? { reason: value.reason } : {}) }
    }
    // Native error metadata is optional even when isError is true; preserve its absence.
    return { fact: { kind: 'tool-result', turn: data.turn, step: data.step, callId: message.toolCallId, isError: message.isError === true, text: blocks.text, ...(blocks.blockKinds.includes('image') ? { blockKinds: blocks.blockKinds } : {}), ...(error ? { error } : {}) } }
  }
  if (type === 'job/registered' || type === 'job/settled') {
    const validToolCall = (value) => object(value) && string(value.callId) && string(value.rootCallId)
    if (!object(data) || !string(data.jobId) || !data.jobId || !string(data.owner) || !data.owner || !string(data.kind) || !string(data.label) || !nonnegative(data.startedAt) || (data.toolCall !== undefined && !validToolCall(data.toolCall))) return invalid
    const common = { jobId: data.jobId, owner: data.owner, producerKind: data.kind, label: data.label, startedAt: data.startedAt, ...(data.toolCall !== undefined ? { toolCall: { callId: data.toolCall.callId, rootCallId: data.toolCall.rootCallId } } : {}) }
    if (type === 'job/registered') return { fact: { kind: 'job-registered', ...common } }
    if (!nonnegative(data.finishedAt) || !['completed', 'killed', 'failed'].includes(data.status) || !['producer', 'kill', 'teardown'].includes(data.cause) || typeof data.producerReported !== 'boolean' || (data.detail !== undefined && !string(data.detail))) return invalid
    return { fact: { kind: 'job-settled', ...common, finishedAt: data.finishedAt, status: data.status, cause: data.cause, producerReported: data.producerReported, ...(data.detail !== undefined ? { detail: data.detail } : {}) } }
  }
  if (type === 'assistant/message') {
    if (!object(data) || !nonnegative(data.turn) || !nonnegative(data.step) || !object(data.message) || data.message.role !== 'assistant') return invalid
    const blocks = activityMessageBlocks(data.message.content)
    const stream = activityStreamFacts(data.stream)
    if (!blocks || !stream) return invalid
    return { fact: { kind: 'assistant-message', turn: data.turn, step: data.step, blockKinds: blocks.blockKinds, text: blocks.text, reasoning: blocks.reasoning, textLength: blocks.text.length, reasoningLength: blocks.reasoning.length, toolCalls: blocks.toolCalls, finish: stream.finish, interrupted: data.interrupted === true } }
  }
  if (type === 'assistant/attempt') {
    if (!object(data) || !nonnegative(data.turn) || !nonnegative(data.step)) return invalid
    const stream = activityStreamFacts(data.stream)
    if (!stream) return invalid
    return { fact: { kind: 'assistant-attempt', turn: data.turn, step: data.step, blockKinds: stream.blockKinds, textLength: stream.text.length, reasoningLength: stream.reasoning.length, toolCalls: stream.toolCalls, finish: stream.finish } }
  }
  if (type === 'turn/end') {
    if (!object(data) || !nonnegative(data.turn) || !object(data.reason) || !string(data.reason.kind)) return invalid
    const reason = { kind: data.reason.kind }
    if (data.reason.kind === 'error') {
      const failure = activityFailureFacts(data.reason.error)
      if (!failure) return invalid
      reason.failure = failure
    } else if (data.reason.kind === 'aborted') {
      const cause = data.reason.reason
      if (!object(cause) || !string(cause.kind) || (cause.reason !== undefined && !string(cause.reason))) return invalid
      reason.cause = { kind: cause.kind, ...(cause.reason !== undefined ? { reason: cause.reason } : {}) }
    } // TurnEndReasonMap is merge-extensible: retain an unfamiliar recorded kind, not a closed-list refusal.
    return { fact: { kind: 'turn-end', turn: data.turn, reason } }
  }
  if (type === 'llm/retry') {
    if (!object(data) || !string(data.retryId) || !nonnegative(data.turn) || !nonnegative(data.step) || !string(data.provider) || !['normal', 'always'].includes(data.mode) || !string(data.policyKey) || !nonnegative(data.retry) || !nonnegative(data.delayMs)) return invalid
    const failure = activityFailureFacts(data.failure)
    if (!failure) return invalid
    if (data.mode === 'normal' && !nonnegative(data.maxRetries)) return invalid
    return { fact: { kind: 'llm-retry', retryId: data.retryId, turn: data.turn, step: data.step, provider: data.provider, mode: data.mode, policyKey: data.policyKey, retry: data.retry, ...(data.mode === 'normal' ? { maxRetries: data.maxRetries } : {}), delayMs: data.delayMs, failure } }
  }
  if (type === 'llm/retry-started') {
    if (!object(data) || !string(data.retryId) || !nonnegative(data.turn) || !nonnegative(data.step) || !nonnegative(data.retry)) return invalid
    return { fact: { kind: 'llm-retry-started', retryId: data.retryId, turn: data.turn, step: data.step, retry: data.retry } }
  }
  return null
}
/**
 * SDK0.1.13 additive: decode one committed session event into raw-but-faithful activity fields
 * for the Lead's recent-activity query. Recognized kinds carry exactly the recorded fields; an
 * unrecognized event type returns `{kind:'other', type}` so a consumer can still place it in the
 * window. No verdict, health label, or inferred failure class is produced here.
 * @param input - a stored SessionEvent, or `{type:'event', event}` as some call seams wrap it.
 * @returns the decoded fact plus seq/time metadata; diagnostics instead of a value when malformed.
 */
export function activityEventFacts(input) {
  const event = input?.type === 'event' ? input.event : input
  if (!object(event) || !string(event.type) || !event.type) return result(null, missing('session-log-events', msg("diag.session-log-events.session-event-envelope-is-unavailable")))
  if ((event.seq !== undefined && (!Number.isSafeInteger(event.seq) || event.seq < 0 || Object.is(event.seq, -0))) || (event.time !== undefined && !Number.isSafeInteger(event.time))) return result(null, missing('session-log-events', msg("diag.session-log-events.activity-event-has-invalid-seq-time-metadata")))
  const activity = decodeActivityEvent(event.type, event.data)
  if (activity === null) {
    const known = sessionEventFacts(event)
    if (known.value) return result({ ...known.value, ...(event.seq !== undefined ? { seq: event.seq } : {}), ...(event.time !== undefined ? { time: event.time } : {}) }, known.diagnostics)
    if (known.diagnostics.length) return known
    return result({ kind: 'other', eventType: event.type, ...(event.seq !== undefined ? { seq: event.seq } : {}), ...(event.time !== undefined ? { time: event.time } : {}) })
  }
  if (activity.invalid) return result(null, missing('session-log-events', msg("diag.session-log-events.recognized-session-event-has-malformed-payload")))
  return result({ ...activity.fact, ...(event.seq !== undefined ? { seq: event.seq } : {}), ...(event.time !== undefined ? { time: event.time } : {}) })
}
export function sessionEventFacts(input) {
  const event=input?.type === 'event' ? input.event : input
  const decoded=decodeSessionEventFacts(event)
  if(!decoded.value)return decoded
  if((event.seq !== undefined && (!Number.isSafeInteger(event.seq) || event.seq < 0 || Object.is(event.seq,-0))) || (event.time !== undefined && !Number.isSafeInteger(event.time)))return result(null,missing('session-log-events', msg("diag.session-log-events.recognized-session-event-has-invalid-seq-time")))
  return result({...decoded.value,...(event.seq !== undefined ? {seq:event.seq} : {}),...(event.time !== undefined ? {time:event.time} : {})},decoded.diagnostics)
}
function decodeSessionEventFacts(input) {
  const event = input?.type === 'event' ? input.event : input
  if (!object(event) || !string(event.type)) return result(null,missing('session-log-events', msg("diag.session-log-events.session-event-envelope-is-unavailable-2")))
  const data = event.data
  const invalid = () => result(null,missing('session-log-events', msg("diag.session-log-events.recognized-session-event-has-malformed-payload-2")))
  if (event.type === 'user/message') {
    if(!object(data) || data.role !== 'user' || !object(data.source) || !string(data.source.kind) || !data.source.kind || !Array.isArray(data.content) || data.content.some(block=>block?.type === 'text' && !string(block.text)))return invalid()
    // A user ROLE is not a human source: injected instructions/goal continuations
    // are also user-role messages. This is the native activity consumer predicate.
    return result({kind:'user-message',text:data.content.filter(block=>block?.type === 'text').map(block=>block.text).join('\n'),source:data.source.kind,isHuman:data.source.kind === 'user'})
  }
  if (event.type === 'assistant/message') {
    const message = assistantMessageFacts(event,{view:'event'})
    return result(message.value ? {kind:'assistant-message',message:message.value} : null,message.diagnostics)
  }
  if (event.type === 'turn/start') return object(data) && Number.isSafeInteger(data.turn) ? result({kind:'turn-start',turn:data.turn}) : invalid()
  if (event.type === 'todo/write') {
    if (!Array.isArray(data?.todos) || data.todos.some(row=>!string(row?.content)||!['pending','in_progress','completed'].includes(row.status))) return invalid()
    return result({kind:'todo-write',todos:data.todos.map(row=>({content:row.content,status:row.status}))})
  }
  if (event.type === 'goal/change') {
    if (!object(data) || data.kind !== 'goal/change' || data.version !== 1) return invalid()
    const identity = value => string(value) && value.length > 0
    const integer = value => Number.isSafeInteger(value) && value >= 0
    const revision = value => integer(value) && value > 0
    if (data.operation === 'clear') {
      // Native clear carries a GoalRef plus clearedAt, not another goal snapshot.
      if ((data.cleared !== undefined && (!object(data.cleared) || !identity(data.cleared.id) || !revision(data.cleared.revision))) || (data.clearedAt !== undefined && !integer(data.clearedAt))) return invalid()
      return result({kind:'goal-change',goal:null,...(data.cleared ? {clearedId:data.cleared.id,revision:data.cleared.revision} : {}),...(data.clearedAt !== undefined ? {updatedAt:data.clearedAt} : {})})
    }
    if (!['create','edit','pause','resume','complete','block'].includes(data.operation) || !object(data.goal) || !string(data.goal.objective) || !revision(data.goal.maxGoalRounds)) return invalid()
    const goal=data.goal
    if ((goal.id !== undefined && !identity(goal.id)) || (goal.revision !== undefined && !revision(goal.revision)) || (data.createdAt !== undefined && !integer(data.createdAt)) || (data.updatedAt !== undefined && !integer(data.updatedAt)) || (data.createdAt !== undefined && data.updatedAt !== undefined && data.updatedAt < data.createdAt) || (goal.phase !== undefined && !['active','paused','blocked','complete'].includes(goal.phase))) return invalid()
    return result({kind:'goal-change',goal:{...(goal.id !== undefined ? {id:goal.id} : {}),...(goal.revision !== undefined ? {revision:goal.revision} : {}),objective:goal.objective,maxRounds:goal.maxGoalRounds,...(goal.phase !== undefined ? {status:goal.phase} : {}),...(data.createdAt !== undefined ? {createdAt:data.createdAt} : {}),...(data.updatedAt !== undefined ? {updatedAt:data.updatedAt} : {})}})
  }
  // SDK0.1.11 additive persisted selection intent; not a wire `next` guess.
  if (event.type === 'model/selection') {
    if (!object(data)||!string(data.provider)||!data.provider||!string(data.model)||!data.model||(data.reasoningEffort !== undefined && (!string(data.reasoningEffort)||!data.reasoningEffort))) return invalid()
    return result({kind:'model-selection',route:{provider:data.provider,model:data.model,...(data.reasoningEffort !== undefined ? {effort:data.reasoningEffort} : {})}})
  }
  if (event.type === 'request/header') {
    const route=recordedRoute(data?.header)
    return route?result({kind:'request-header',route}):invalid()
  }
  if (event.type === 'request/context') {
    const context=recordedContext(data)
    return context?result({kind:'request-context',context}):invalid()
  }
  // SDK0.1.12: parent-owned discovery fact, distinct from the child's descriptor.
  // SDK0.1.14: catalog payload v3 (DSH 0.2.2) adds the sibling-unique agent name.
  if (event.type === 'subagent/catalog') {
    if (!object(data)||Object.keys(data).some(key=>!['version','childId','childCreatedAt','mode','label','name'].includes(key))||!string(data.childId)||!Number.isSafeInteger(data.childCreatedAt)||data.childCreatedAt<0||(data.label!==undefined&&!string(data.label))) return invalid()
    const named=data.version===3&&['continuable','external'].includes(data.mode)&&string(data.name)&&/^[a-z][a-z0-9-]{0,31}$/.test(data.name)
    const valid=named||(data.name===undefined&&((['one-shot','continuable'].includes(data.mode)&&[0,1].includes(data.version))||(data.mode==='external'&&data.version===2)||(data.mode==='unknown'&&data.version===1)))
    if(!valid||(data.mode==='continuable'&&!string(data.label)))return invalid()
    return result({kind:'subagent-catalog',child:{sessionId:data.childId,createdAt:data.childCreatedAt,mode:data.mode,...(data.label!==undefined?{label:data.label}:{}),...(named?{name:data.name}:{})}})
  }
  if (event.type === 'subagent/descriptor') {
    if (!object(data)||!string(data.id)) return invalid()
    return result({kind:'subagent-descriptor',childId:data.id,...(string(data.description)?{description:data.description}:{}),mode:['one-shot','continuable'].includes(data.mode)?data.mode:'unknown'})
  }
  if (event.type === 'team/member') {
    const member=data?.member
    if (!object(member)||!string(member.id)) return invalid()
    return result({kind:'team-member',member:{sessionId:member.id,...(string(member.name)?{name:member.name}:{}),...(string(member.role)?{role:member.role}:{}),...(string(member.status)?{status:member.status}:{})}})
  }
  return result(null)
}
export function promptSectionConvention(kind) {
  const values = {
    'team-policy':{key:'team:policy',orderKey:'TEAM_POLICY'},
    'deployment-persona':{key:'deployment:persona-prefix',orderKey:'DEPLOYMENT_PERSONA_PREFIX'},
    // Native delegation context keys are tool:<configured toolName>:depth.
    // There is no one universal concrete key. Only the order key is stable.
    'subagent-delegation':{key:'',orderKey:'SUBAGENT_DELEGATION'},
    mcp:{key:'mcp:',orderKey:MCP_SECTION_ORDER_KEY},
  }
  if (!Object.hasOwn(values,kind)) throw new TypeError('Unknown prompt convention')
  return freeze(values[kind])
}
export function wrapSystemReminder(text) { return REMINDER_OPEN + '\n' + String(text ?? '').replaceAll(REMINDER_CLOSE,'<\\/system-reminder>') + '\n' + REMINDER_CLOSE }
export function nativePresentationMode() { return 'native' }
export function resourceAddress(input) {
  const invalid = () => result({openable:false},missing('resource-address', msg("diag.resource-address.unsupported-resource-kind-mode-or-invalid-identity")))
  const valid = value => string(value) && value.length > 0 && !value.includes('\0')
  if (!object(input)) return invalid()
  try {
    if (input.kind === 'subagent') {
      if (!valid(input.parentId) || !valid(input.childId) || (input.mode !== undefined && !['one-shot','continuable','unknown'].includes(input.mode))) return invalid()
      const mode=input.mode ?? 'unknown'
      const query=new URLSearchParams({parent:input.parentId,mode})
      return result({address:'dsh-resource://subagentchat/session/'+encodeURIComponent(input.childId)+'?'+query.toString(),resourceKind:'subagentchat',navigationTarget:{parentSessionId:input.parentId,childSessionId:input.childId,mode},openable:true})
    }
    // Native SessionTarget is an id, not a resource protocol/URI.
    if (input.kind === 'session' && valid(input.sessionId)) return result({navigationTarget:input.sessionId,openable:true})
    if (input.kind === 'file' && valid(input.sessionId) && valid(input.path)) {
      // Exact dsh-util-workspace-path sessionFileAddress grammar; no filesystem I/O.
      const encodeSegment = segment => encodeURIComponent(segment).replace(/%3A/gi,':')
      const normalized=input.path.replace(/\\/g,'/').replace(/^(?:\.\/)+/,'')
      return result({address:'dsh-resource://file/session/'+encodeSegment(input.sessionId)+'/'+normalized.split('/').map(encodeSegment).join('/'),resourceKind:'text',openable:true})
    }
  } catch { /* Unencodable UTF-16 is invalid data, not a thrown host action. */ }
  return invalid()
}
export function resolvedGoalDefaults(config) {
  return object(config)&&Number.isSafeInteger(config.defaultMaxGoalRounds)&&config.defaultMaxGoalRounds>0 ? result({maxGoalRounds:config.defaultMaxGoalRounds}) : result({},missing('goal-defaults', msg("diag.goal-defaults.resolved-native-goal-default-is-unavailable")))
}
export function instructionLoaderFacts({resolvedConfig,fileEvidence = [],loadEvidence} = {}) {
  const diagnostics=[], files=[]
  const config=object(resolvedConfig)?resolvedConfig:null
  const names = config && Array.isArray(config.instructionFileCandidates) && Array.isArray(config.localInstructionFileCandidates) ? [...config.instructionFileCandidates,...config.localInstructionFileCandidates] : []
  const validName=name=>string(name)&&name&&!['.','..'].includes(name)&&!/[\\/]/.test(name)
  const candidates=names.every(validName)?unique(names):[]
  const maxBytes=config&&Number.isFinite(config.maxBytes)&&config.maxBytes>=0?config.maxBytes:undefined
  if (!config || maxBytes === undefined || !candidates.length) diagnostics.push(diag('instruction-loader', msg("diag.instruction-loader.effective-native-instruction-configuration-is-unknow")))
  const message=loadEvidence?.message
  const source=message?.source
  const rendered=loadEvidence?.rendered
  const messageText=Array.isArray(message?.content)?message.content.filter(part=>part?.type==='text'&&string(part.text)).map(part=>part.text).join('\n'):''
  // A supplied render trace is useful only when corroborated by genuine admitted
  // producer-tagged message text. A digest alone never proves included bytes.
  const admitted=message?.role==='user'&&source?.kind==='agent-instructions'&&source?.form==='instructions'&&Array.isArray(source.changes)
    &&object(rendered)&&string(rendered.text)&&rendered.text.length>0&&messageText.includes(rendered.text)
    &&Array.isArray(rendered.omitted)&&Array.isArray(rendered.truncated)
  for (const file of Array.isArray(fileEvidence)?fileEvidence:[]) {
    const path=string(file?.absolutePath)?file.absolutePath:string(file?.path)?file.path:null
    if (!path) { diagnostics.push(diag('instruction-loader', msg("diag.instruction-loader.an-instruction-file-fact-has-no-exact"))); continue }
    const bytes=nonnegative(file.bytes)?file.bytes:undefined
    let status='unknown',loadedBytes,reason=msg('diag.instruction-loader.no-evidence-for-actual-injected-bytes', undefined, SDK_NAMESPACE)
    if (file.exists === false && file.evidence === 'current-stat') { status='missing'; reason=msg('diag.instruction-loader.current-file-state-is-missing', undefined, SDK_NAMESPACE) }
    if (admitted && source.changes.some(change=>['set','replace'].includes(change.action)&&change.path===path)) {
      const omitted=rendered.omitted.find(row=>row.absolutePath===path || (file.displayPath&&row.displayPath===file.displayPath))
      const truncated=rendered.truncated.find(row=>row.absolutePath===path || (file.displayPath&&row.displayPath===file.displayPath))
      if (omitted) { status='over-budget'; loadedBytes=0; reason=msg('diag.instruction-loader.file-exceeds-batch-budget', undefined, SDK_NAMESPACE) }
      else if (truncated && nonnegative(truncated.includedBytes)) { status='truncated'; loadedBytes=truncated.includedBytes; reason=msg('diag.instruction-loader.file-injected-prefix-only', undefined, SDK_NAMESPACE) }
      else if (string(file.content)&&string(file.displayPath)&&rendered.text.includes('Instructions from: '+file.displayPath+'\n\n'+file.content.replaceAll(REMINDER_CLOSE,'<\\/system-reminder>'))) { status='loaded'; loadedBytes=new TextEncoder().encode(file.content).length; reason=msg('diag.instruction-loader.full-body-present-in-render', undefined, SDK_NAMESPACE) }
    }
    if (status==='unknown') diagnostics.push(diag('instruction-loader', msg("diag.instruction-loader.file-identity-existence-does-not-establish-full")))
    files.push({path,status,...(bytes!==undefined?{bytes}:{}),...(loadedBytes!==undefined?{loadedBytes}:{}),reason})
  }
  return result({candidates,...(maxBytes!==undefined?{maxBytes}:{}),files},diagnostics)
}

const BASIS_ROWS = /* @__PURE__ */ Object.freeze([
  ['mcp-tool-name',MCP_CLIENT,'Public server-qualified names; longest known/hint namespace before fallback.'],
  ['configured-mcp',MCP_CLIENT,'Configured serverName metadata; never a negative roster.'],
  ['mcp-section-name',MCP_CLIENT,'mcp:<server> section identities in mask-free views.'],
  ['resource-section','@deepseek-ai/dsh-mcp-resources','Native resource section JSON envelope and safe rewrite.'],
  ['resource-tool-names','@deepseek-ai/dsh-mcp-resources','Three native resource dispatch tools and server argument.'],
  ['reserved-transport','@deepseek-ai/dsh-tools','Reserved presentation transport corroborated only in non-native schemas.'],
  ['restriction-error','@deepseek-ai/dsh-tools','Exact unknown-global-name rejection syntax.'],
  ['registration-provenance','@deepseek-ai/dsh-tools','Public registration labels and resolved owner evidence, not counts per name.'],
  ['skill-dispatch','@deepseek-ai/dsh-tool-skill','Native skill loading tool and name argument.'],
  ['skill-name','@deepseek-ai/dsh-skill','Native kebab-case skill namespace.'],
  ['subagent-provider','@deepseek-ai/dsh-subagent-spawn-in-process','Native factory default spawn; actual registry/configuration remains authoritative.'],
  ['compact-command','@deepseek-ai/dsh-command-compact','Native compact command name and definition identity.'],
  ['session-header','@deepseek-ai/dsh-session','Native session header ancestry, cwd, origin and depth fields.'],
  ['session-log-events','@deepseek-ai/dsh-session','Versioned native event envelopes, optional seq/time and normalized message payloads.'],
  ['session-log-events','@deepseek-ai/dsh-api-session-controller','Native genuine-human user/message source predicate (activity metadata1874 and forwarder3002).'],
  ['prompt-sections','@deepseek-ai/dsh-system-prompt','Public section/context order keys; no numeric fallback.'],
  ['system-reminder-wrapper','@deepseek-ai/dsh-agent-instructions','Native instruction frame with escaped closing marker.'],
  ['native-presentation','@deepseek-ai/dsh-tools','Explicit scoped native presentation, not ownership.'],
  ['resource-address','@deepseek-ai/dsh-client-resources','Native resource protocol model; host-computed addresses and kinds.'],
  ['resource-address','@deepseek-ai/dsh-util-workspace-path','Pure sessionFileAddress codec for native file paths.'],
  ['resource-address','@deepseek-ai/dsh-client-ui-sidebar-documentpreview','Native registered file preview Sidebar kind text (client.js1053,1079–1085).'],
  ['resource-address','@deepseek-ai/dsh-client-ui-subagent','Native subagentchat address, mode and Sidebar kind.'],
  ['resource-address','@deepseek-ai/dsh-api-session-controller','Native SessionTarget id/direct-parent data; no fake root-session URI.'],
  ['session-log-events','@deepseek-ai/dsh-goal','Native goal/change identity, revision, epoch timestamps and clear tombstone.'],
  ['instruction-loader','@deepseek-ai/dsh-agent-instructions','Effective per-provider config; genuine admission/render evidence, never existence alone.'],
  ['goal-defaults','@deepseek-ai/dsh-goal','Resolved defaultMaxGoalRounds value.'],
  ['model-selection','@deepseek-ai/dsh-agent','Native state pending differs from wire next; Agent-owned since 0.2.1-alpha.4; select through agent.model.select().'],
  ['context-pressure','@deepseek-ai/dsh-token-meter','Explicit state/wire occupancy with native signed surface projection.'],
  ['retained-composition','@deepseek-ai/dsh-agent-preset-registry','Retired generations held by live Agents; current leases do not cover them.'],
  ['superagent-identity','unresolved:optional-orchestrator-owner','Legacy preset/worker/service hints are not verified owning-package evidence.'],
])
const reviewed = /* @__PURE__ */ freeze(reviewedNativeContent)
/** Restrict candidate recipes to the runtime's observed registry generation. */
export function nativePackageEvidenceRecipes(name,generation) {
  if (!Object.hasOwn(reviewed,name)||(generation!=='0.3')) return []
  return (reviewed[name].recipes??[]).filter(row=>row.generation===generation)
}
export function verifyNativeContent(basis,evidence,generation) {
  const name=basis?.ownerPackage
  return typeof name==='string' && evidence?.name===name && evidence.generation===generation && nativePackageEvidenceRecipes(name,generation).some(row=>row.hashes.includes(evidence.sha256))
}
const makeManifest = () => [
  ...BASIS_ROWS.map(([inference,ownerPackage,convention])=>({inference,ownerPackage,convention,evidenceRequired:convention})),
  ...sorted(NATIVE_ROWS.map(row=>row[2])).map(ownerPackage=>({inference:'native-tool-classes',ownerPackage,convention:'Inspected exact native definitions; not per-scope ownership or role entitlement.',evidenceRequired:'Matching reviewed native source content and observed tool identity.'})),
]
export const DSH_CONVENTIONS = /* @__PURE__ */ freeze(makeManifest().map(row=>({...row,verifiedPackageVersions:reviewed[row.ownerPackage]?.observedVersions??[]})))
/** @deprecated Descriptive versions of reviewed specimens only; use verifyNativeContent. */
export const VERIFIED_PACKAGE_VERSIONS = /* @__PURE__ */ freeze(Object.fromEntries(Object.entries(reviewed).map(([name,row])=>[name,row.observedVersions])))
