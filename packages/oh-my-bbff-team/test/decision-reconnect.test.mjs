import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

// Exercise the shipped ModuleLoader factory, not a copied helper.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const exportPoint = '    function DecisionSession('
const fixture = source.replace(exportPoint, `    globalThis.decisionFixture = {
      reduce: typeof decisionReadState === 'function' && decisionReadState,
      decode: typeof decodeDecisionView === 'function' && decodeDecisionView,
    }; return {};
${exportPoint}`)
const sandbox = { window: { __ModuleLoader__: { load({ factory }) { factory(() => ({ createElement() {} })) } } } }
runInNewContext(fixture, sandbox)
const { reduce, decode } = sandbox.decisionFixture
const empty = { failures: 0, view: null }
const good = { available: true, pending: [{ id: 'draft', title: 'Draft question', options: [] }], answered: [] }

test('one transport failure keeps the last good view and backs off', () => {
  assert.equal(typeof reduce, 'function')
  const cached = reduce(empty, good, 100)
  const first = reduce(cached, null, 200)
  const second = reduce(first, null, first.retryAt)
  assert.equal(first.view, good)
  assert.equal(first.phase, 'reconnecting')
  assert.equal(second.view, good)
  assert.equal(second.phase, 'reconnecting')
  assert(first.retryAt - 200 > 1800)
  assert(second.retryAt - first.retryAt > first.retryAt - 200)
})

test('persistent errors are explicit and recovery resets the backoff', () => {
  assert.equal(typeof reduce, 'function')
  let state = reduce(empty, good, 0)
  for (let i = 0; i < 9; i++) state = reduce(state, null, state.retryAt || 0)
  assert.equal(state.phase, 'unavailable')
  assert.equal(state.view, good)
  const recovered = reduce(state, { available: false }, 90000)
  assert.equal(recovered.phase, 'ready')
  assert.equal(recovered.view.available, false)
  assert.equal(recovered.failures, 0)
  assert.equal(recovered.retryAt, 0)
})

test('malformed data cannot replace a good view or masquerade as an empty inbox', () => {
  assert.equal(typeof decode, 'function')
  assert.equal(decode(good), good)
  for (const value of [undefined, { error: 'unavailable' }, { available: true }, { available: false, error: 'error' }, { available: true, pending: [null], answered: [] }]) {
    assert.throws(() => decode(value), /unavailable/)
  }
})

test('transient-read feedback never implies that a submit failed', () => {
  for (const lang of ['en', 'zh']) {
    const copy = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8')).ui
    assert(copy['decision.read.reconnecting'])
    assert(copy['decision.read.unavailable'])
    assert(copy['decision.submit.uncertain'])
    assert.notEqual(copy['decision.read.unavailable'], copy['decision.submit.uncertain'])
  }
})
