import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../lib/dreaming/preset.js'
import { DREAM_TOOL_NAMES } from '../lib/dream-tools.js'

test('the retained Resident root filters own-scope additions from lookup and model declarations', () => {
  const privateTools = DREAM_TOOL_NAMES.map(name => ({ name })), foreign = { name: 'fixture_agent_local' }
  const all = [...privateTools, foreign], agent = { ctx: {} }
  let chosen, enter, guard
  const tools = {
    get: (name, scope) => chosen ? chosen.get(name, scope) : all.find(tool => tool.name === name),
    getAll: scope => chosen ? chosen.getAll(scope) : all,
    include() {},
    setRoot(root) {
      root.include({get: name => all.find(tool => tool.name === name), getAll: () => all})
      chosen = root
    },
    guard(fn) { guard = fn },
  }
  agent.ctx.tools = tools
  apply({ tools, on(name, fn) { assert.equal(name, 'agent/pre-step');enter = fn } })
  assert.deepEqual(tools.getAll(agent), privateTools)
  assert.equal(tools.get(foreign.name, agent), undefined)
  assert.ok(guard({ name: foreign.name }))
  assert.equal(enter({ agent }, () => 'next'), 'next')
  all.splice(0, 1)
  assert.deepEqual(enter({ agent }, () => assert.fail('incomplete Resident set must not reach model')), {kind:'reject'})
})
