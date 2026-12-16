import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const text = path => readFile(join(root, path), 'utf8')
async function markdown(directory) {
  const files = []
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name)
    if (item.isDirectory()) files.push(...await markdown(path))
    else if (item.name.endsWith('.md')) files.push(path)
  }
  return files
}
const retired = /\b(?:noProgress|spawn_teammate|agent_id|ownerId|maxMembers|spawnTeammate|tryMembership|listMembers|waitForChange|agent-experience|cordis-plugin-development|cordis-composition-reference|editing-cordis-compositions|office_\w+|working_directory|setExecutor)\b|Team\s*≥\s*0\.9\.1|\.opencode\/artifacts/u
const retiredDelegationCwd = /\bsubagent(?:_fork)?\s*\(\s*\{[^}]*\bcwd\s*:/u
const retiredToolVisibility = /\b(?:tools\.register\([^)]*\bwhen\b|tool(?: registration)?\s+`when`)/iu

test('all eight skills and references avoid retired DSH and BBFF calls', async () => {
  const files = await markdown(join(root, 'skills'))
  assert.equal(files.length, 18)
  for (const path of files) {
    const source = await readFile(path, 'utf8')
    for (const pattern of [retired, retiredDelegationCwd, retiredToolVisibility]) assert.doesNotMatch(source, pattern, path)
  }
})

test('native team guidance reads the DSH 0.3 list_agents envelope', async () => {
  const leading = await text('skills/bbff-team-leading/SKILL.md')
  assert.match(leading, /list_agents[^\n]*\{running, limit, agents\}/)
  assert.match(leading, /`agents`[^\n]*`name`[^\n]*`status`[^\n]*`description`/)
  const triage = await text('skills/bbff-team-leading/references/member-triage.md')
  assert.match(triage, /list_agents[^\n]*`agents`[^\n]*`running`[^\n]*`limit`/)
})

test('lead instructions use named agents, inbox-only waits and current model evidence', async () => {
  const leading = await text('skills/bbff-team-leading/SKILL.md')
  for (const expected of ['Use Agent Teams', 'per-root', 'reviewer/checker', 'send_message({agent', 'maxActiveSubagents', 'no native member-count cap', 'dsh-doc', 'task-board changes do not wake', 'next request', 'committed request header']) assert(leading.includes(expected), expected)
  assert.match(leading, /list_agents[^\n]*`name`[^\n]*`status`[^\n]*`description`/)
  const triage = await text('skills/bbff-team-leading/references/member-triage.md')
  assert.match(triage, /interrupt_agent[^\n]*off by default/)
  assert.match(triage, /if[^\n]*exposed[^\n]*authorized/i)
  assert.match(await text('skills/writing-plans/SKILL.md'), /owner[^\n]*native name/)
  assert.match(await text('skills/bbff-team-member/SKILL.md'), /send_message\(\{agent: "lead", message\}\)/)
})

test('the package declares shared-home compatibility to Hub', async () => {
  const info = JSON.parse(await text('package.json'))
  assert.equal(info['oh-my-bbff']?.sharedHome, 1)
})

test('packaging uses a shipped runtime resolver rather than the test-only preloader', async () => {
  const info = JSON.parse(await text('package.json'))
  assert.equal(info.version, '1.2.0')
  assert.equal(info.engines.dsh, '>=0.3.0-rc.1 <0.4')
  assert.equal(info.engines.node, '^24.22.3 || >=26.13.1')
  assert(info.files.includes('scripts/dsh-runtime.mjs'))
  assert.equal(info.scripts.prepack, 'node scripts/dsh-runtime.mjs --release --write-manifest')
  assert(!Object.values(info.scripts).some(script => script.includes('dsh-test-runtime')))
})
