import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createDecisionStore, createDecisionGate, decisionReminder, deliverAnswer } from '../lib/decision-store.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../.dsh/artifacts/decision-inbox')
const question = (title, kind = 'single') => ({ title, referenceMarkdown: '**Evidence**', kind, allowCustom: true,
  options: [{ id: 'a', label: 'Option A', recommended: true }, { id: 'b', label: 'Option B' }] })
function fixture(t) {
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'store-test-'))
  t.after(() => rmSync(dir, { recursive: true }))
  return { dir, store: createDecisionStore(dir) }
}

test('ten decisions, partial submit of four, six remain; re-open and isolate by root', t => {
  const { dir, store } = fixture(t)
  const items = Array.from({ length: 10 }, (_, index) => store.post('lead-one', question(`Question ${index}`, index === 1 ? 'multi' : 'single')))
  const batch = { batchId: 'batch-one', answers: [
    { id: items[0].id, optionIds: ['a'] }, { id: items[1].id, optionIds: ['a', 'b'], custom: 'Also C' },
    { id: items[2].id, optionIds: [], custom: 'Custom only' }, { id: items[3].id, optionIds: ['b'] },
  ] }
  const receipt = store.submit('lead-one', batch, 7)
  assert.equal(receipt.answers.length, 4)
  assert.equal(store.count('lead-one'), 6)
  assert.equal(store.view('lead-one').answered.length, 4)
  const reopened = createDecisionStore(dir)
  assert.equal(reopened.view('lead-one').pending.length, 6)
  assert.equal(reopened.view('lead-two').pending.length, 0)
  assert.equal(reopened.submit('lead-one', batch, 9).messageId, receipt.messageId)
  assert.throws(() => reopened.submit('lead-one', { ...batch, answers: batch.answers.slice(1) }, 9), { code: 'conflict' })
  reopened.mark('lead-one', batch.batchId, 'queued')
  assert.equal(reopened.submit('lead-one', batch, 9).delivery, 'queued')
})

test('query is bounded, clear is explicit and idempotent, wrong roots do not mutate', t => {
  const { store } = fixture(t)
  const a = store.post('lead-one', question('A')), b = store.post('lead-one', question('B'))
  const page = store.query('lead-one', { limit: 1 })
  assert.equal(page.pendingCount, 2)
  assert.equal(page.items.length, 1)
  assert.equal(store.query('lead-one', { limit: 1, cursor: page.nextCursor }).items.length, 1)
  assert.deepEqual(store.clear('lead-two', [a.id]).cleared, [])
  assert.deepEqual(store.clear('lead-one', [a.id, a.id]).cleared, [a.id])
  assert.deepEqual(store.clear('lead-one', [a.id]).unchanged, [a.id])
  assert.deepEqual(store.query('lead-one').items.map(item => item.id), [b.id])
  assert.throws(() => store.clear('lead-one', []), { code: 'invalid' })
  assert.throws(() => store.view('../foreign'), { code: 'invalid' })
})

test('invalid or stale rows reject the whole explicit batch', t => {
  const { store } = fixture(t)
  const q = question('Question')
  assert.throws(() => store.post('lead-one', { ...q, options: [q.options[0], q.options[0]] }), { code: 'invalid' })
  assert.throws(() => store.post('lead-one', { ...q, options: [], allowCustom: false }), { code: 'invalid' })
  const a = store.post('lead-one', q), b = store.post('lead-one', { ...q, allowCustom: false })
  for (const answer of [
    { id: b.id, optionIds: [] }, { id: b.id, optionIds: ['not-an-option'] },
    { id: b.id, optionIds: ['a', 'b'] }, { id: b.id, optionIds: ['a', 'a'] },
    { id: b.id, optionIds: [], custom: 'Not allowed' },
  ]) {
    assert.throws(() => store.submit('lead-one', { batchId: 'bad', answers: [{ id: a.id, optionIds: ['a'] }, answer] }, 0), { code: 'invalid' })
    assert.equal(store.count('lead-one'), 2)
  }
  store.clear('lead-one', [b.id])
  assert.throws(() => store.submit('lead-one', { batchId: 'stale', answers: [{ id: b.id, optionIds: ['a'] }] }, 0), { code: 'conflict' })
  assert.equal(store.view('lead-one').answered.length, 0)
})

test('gate fails closed without throwing and the current reminder contains only the count', () => {
  const gate = createDecisionGate(agent => { if (agent.broken) throw new Error('unavailable'); return agent.position === 'lead' })
  assert.equal(gate({ position: 'lead' }), true)
  for (const agent of [undefined, { position: 'child' }, { position: 'solo-root' }, { broken: true }]) assert.equal(gate(agent), false)
  assert.equal(decisionReminder(10), 'Pending decisions: 10')
  assert.equal(decisionReminder(6), 'Pending decisions: 6')
  assert.equal(decisionReminder(0), '')
})

test('deliver exactly the given message via followup when idle, inject when running', () => {
  const delivered = [], message = { id: 'stable' }
  const agent = { status: 'idle', followup: m => delivered.push(['wake', m]), inject: m => delivered.push(['next', m]) }
  deliverAnswer(agent, message)
  agent.status = 'running'
  deliverAnswer(agent, message)
  assert.deepEqual(delivered, [['wake', message], ['next', message]])
})
