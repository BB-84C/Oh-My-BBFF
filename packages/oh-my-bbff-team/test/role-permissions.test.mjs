import assert from 'node:assert/strict'
import { test } from 'node:test'
import { roleToolDenied, delegationControls } from '../lib/role-permissions.js'
import { capabilityFacts } from '../lib/capability-contract.js'
import { writeTools } from '../lib/catalog.js'

const agent = { id: 'fixture-agent' }
const tools = { get() {}, getAll() {}, include() {} }
const role = { id: 'fixture-read-only', readOnly: true }
const family = { catalog: { nativeToolOwner(name, { agent: actual }) {
  assert.equal(actual, agent)
  return ['timeline_pull', 'new_native_tool'].includes(name) ? { kind: 'dsh' } : undefined
} } }

test('native unknown effects default to denial for read-only roles; external unknown stays user-owned', () => {
  const context = { family, agent, tools }
  for (const name of ['timeline_pull', 'new_native_tool']) {
    assert.match(roleToolDenied(role, name, context) ?? '', /rejects unknown native tool effect/, name)
    assert.equal(roleToolDenied(role, name, { ...context, settings: { unknownToolEffect: 'allow' } }), null, name)
  }
  assert.equal(roleToolDenied(role, 'unattributed_third_party', context), null)
  assert.match(roleToolDenied(role, 'timeline_pull', { tools }) ?? '', /rejects unknown native tool effect/, 'standalone Team still has native manifest evidence')
})

test('desktop program roots are native writes even without live catalog attribution', () => {
  const context = { family, agent, tools, settings: { unknownToolEffect: 'allow' } }
  const candidates = ['cua', 'cua_run_code', 'read', 'write', 'unattributed_third_party']
  assert.deepEqual(candidates.filter(name => !roleToolDenied(role, name, context)), ['read', 'unattributed_third_party'])
  for (const name of ['cua', 'cua_run_code']) {
    const facts = capabilityFacts(name, { tools, snapshot: { entries: [] } })
    assert.deepEqual(facts.ownerPackages, ['@deepseek-ai/dsh-cua'])
    assert.deepEqual(facts.capabilities, ['write'])
    assert(writeTools(tools).includes(name), `static visibility: ${name}`)
    assert.equal(roleToolDenied({ id: 'fixture-writable' }, name, context), null)
  }
})

test('explicit unknown-effect allowance cannot grant known native writes or delegation', () => {
  const context = { tools, settings: { unknownToolEffect: 'allow' } }
  assert.equal(roleToolDenied(role, 'team_task_get', context), null)
  assert.match(roleToolDenied(role, 'team_task_create', context) ?? '', /denies native capabilities write/)
  assert.match(roleToolDenied(role, 'change_host', context) ?? '', /denies native capabilities write/)
  assert.match(roleToolDenied(role, 'bbff_team_task_archive', context) ?? '', /root-session only/)
  assert.match(roleToolDenied(role, 'bbff_team_decision_clear', context) ?? '', /root-session only/)
  assert.deepEqual(new Set(delegationControls({ delegation: { mode: 'none' } }, tools).filter(name => !name.startsWith('bbff_'))), new Set(delegationControls({ delegation: { mode: 'none' } }).filter(name => !name.startsWith('bbff_') && delegationControls({ delegation: { mode: 'none' } }, tools).includes(name))))
})
