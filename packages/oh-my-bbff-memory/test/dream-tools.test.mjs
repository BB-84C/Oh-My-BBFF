import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDreamToolDefinitions } from '../lib/dream-tools.js'

test('dream_commit rechecks the live grant at the write boundary', async () => {
  const exec = { agent: { id: 'resident-fixture' }, signal: new AbortController().signal }
  let authorized = true, wrote = false
  const kernel = {
    settings: () => ({ dreamEnabled: true }),
    readState: () => ({ state: { activeRun: { runId: 'review-fixture' } } }),
    async commit({ verifyLease }) {
      verifyLease()
      await Promise.resolve()
      authorized = false
      verifyLease()
      wrote = true
    },
  }
  const commit = createDreamToolDefinitions({ kernel, lease: { describe: () => ({ holder: true }) }, authorize: (agent, name) => authorized && agent === exec.agent && name === 'dream_commit' }).find(tool => tool.name === 'dream_commit')
  await assert.rejects(commit.execute({}, exec), /authority|authoriz/i)
  assert.equal(wrote, false)
})
