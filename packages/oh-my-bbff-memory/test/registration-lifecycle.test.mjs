import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerOwnedRoute } from '../lib/owned-route.js'

/** Exercise owning-fiber cleanup, not a plug-in apply() return value. */
async function verifyRegistrationReplacement(register) {
  const active = new Map(), route = { kind: 'exact', path: '/fixture' }
  const server = { register(row) {
    assert.ok(!active.has(row.path), 'duplicate route survived its old fiber')
    active.set(row.path, row)
    return () => { active.delete(row.path) }
  } }
  const mount = () => {
    const effects = []
    const cleanup = register({ effect(fn) { effects.push(fn()) } }, server, route)
    return { cleanup, async dispose() { for (const fn of effects.reverse()) await fn() } }
  }
  const a = mount();assert.equal(active.size, 1)
  await a.dispose();assert.equal(active.size, 0, 'unowned registration survived disposal')
  const b = mount();assert.equal(active.size, 1)
  await a.cleanup();assert.equal(active.get(route.path), route, 'stale disposer removed a replacement route')
  await b.dispose();assert.equal(active.size, 0)
}

test('fiber scope releases exact route and can register it again', async () => {
  await verifyRegistrationReplacement(registerOwnedRoute)
})
test('lifecycle fixture detects raw unowned register, even with an apply disposer', async () => {
  await assert.rejects(verifyRegistrationReplacement((_ctx, server, route) => server.register(route)), /unowned registration survived disposal/)
})
