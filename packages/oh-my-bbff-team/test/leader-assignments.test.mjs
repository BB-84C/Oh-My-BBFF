import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCatalog, SEED_ROLES } from '../lib/catalog.js'
import { createEnforcer } from '../lib/enforcer.js'

// The Agent object survives the native Team toggle. Match the scoped registry
// lifecycle without a model or on-disk session; wire-level tests cover DSH's diff.
test('a live root flips Orchestrator → Lead → Orchestrator using the same scoped provider', () => {
  let enabled = false, dispatch = true
  const entries = new Map()
  const prompt = {
    section: () => () => {}, getSectionOrder: () => 600, getContextOrder: () => 120,
    context(entry) { assert(!entries.has(entry.name)); entries.set(entry.name, entry); return () => entries.delete(entry.name) },
  }
  const tools = { get: name => name === 'bbff_team_dispatch' && dispatch ? {} : undefined }
  const agent = { id: 'fixture-root', session: { header: { id: 'fixture-root' } }, ctx: { get: name => ({ systemPrompt: prompt, tools })[name], reflect: { trace: x => x } } }
  const enforcer = createEnforcer({ get: name => name === 'agentTeams' ? { isEnabled: () => enabled } : undefined }, {
    getCatalog: () => buildCatalog(SEED_ROLES, []), bindings: { get: () => null },
    tree: { leadOf: () => agent, nameOf: () => 'fixture-root', membersOf: () => [] },
    getFormationState: () => ({ activeFormation: 'current-formation', formations: [] }),
  })
  try {
    const policy = enforcer.install(agent)
    assert.equal(policy.position, 'solo-root')
    const provider = entries.get('bbff-team.leader-assignments')
    assert(provider, 'The inactive root needs the provider before switching to Leader')
    const current = () => provider.text({ scope: agent })
    assert.equal(current(), '')
    enabled = true
    assert.equal(enforcer.ensure(agent), policy)
    assert.equal(entries.get(provider.name), provider)
    assert.match(current(), /Active formation: current-formation/)
    assert.equal(provider.text({ scope: {} }), '')
    dispatch = false
    assert.equal(current(), '')
    dispatch = true
    enabled = false
    assert.equal(enforcer.ensure(agent), policy)
    assert.equal(current(), '')
  } finally { enforcer.disposeAll() }
  assert.equal(entries.size, 0)
})
