import assert from 'node:assert/strict'
import test from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SkillRegistry, renderSkillContent } from '@deepseek-ai/dsh-skill'
import { createScope } from '@deepseek-ai/dsh-scope'
import * as filesystem from '@deepseek-ai/dsh-skill-filesystem'
import * as entry from '../index.js'
import { RELEASE_SKILLS } from '../scripts/package-gate.js'

async function registry(t) {
  const ctx = new Context()
  new SkillRegistry(ctx)
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(entry)
  return ctx
}

test('native scoped registration shadows a host runtime duplicate and restores on disposal', async t => {
  const ctx = await registry(t)
  const removeGlobal = ctx.skills.register({ name: 'writing-plans', description: 'Global runtime override.', content: 'Global body.', source: 'runtime' })
  assert.equal((await ctx.skills.get('writing-plans')).content, 'Global body.')
  const key = {}, scope = createScope(ctx, key)
  await scope.ctx.plugin(entry)
  const scoped = await ctx.skills.get('writing-plans', { scope: key })
  assert.equal(scoped.provider, 'oh-my-bbff-superpowers')
  assert.match(scoped.content, /Durable Plans/)
  assert.equal((await ctx.skills.get('writing-plans')).content, 'Global body.')
  await scope.dispose()
  assert.equal((await ctx.skills.get('writing-plans', { scope: key })).content, 'Global body.')
  removeGlobal()
  assert.equal((await ctx.skills.snapshot()).complete, true)
  assert.deepEqual((await ctx.skills.list()).map(item => item.name).sort(), RELEASE_SKILLS)
})

test('the installed Creator catalog is preserved when exactly eight Superpowers skills are mounted', async t => {
  const ctx = new Context()
  new SkillRegistry(ctx)
  t.after(() => ctx.fiber.dispose())
  const presetRoot = dirname(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-agent-preset'))))
  await ctx.plugin(filesystem, { includeDefaultRoots: false, bundledSkillDir: join(presetRoot, 'skills'), watch: false })
  const stock = await ctx.skills.snapshot()
  assert.equal(stock.complete, true)
  assert(stock.skills.some(item => item.name === 'dsh-doc'))
  const stockDefinitions = await Promise.all(stock.skills.map(item => ctx.skills.get(item.name)))

  await ctx.plugin(entry)
  const snapshot = await ctx.skills.snapshot()
  assert.equal(snapshot.complete, true)
  assert.deepEqual(snapshot.skills.filter(item => item.provider !== entry.name), stock.skills)
  assert.deepEqual(snapshot.skills.filter(item => item.provider === entry.name).map(item => item.name).sort(), RELEASE_SKILLS)
  for (const native of stockDefinitions) {
    const after = await ctx.skills.get(native.name)
    assert.deepEqual(after, native)
    assert(renderSkillContent(after).includes(`<skill_content name="${native.name}">`))
  }
})
