// check-package.mjs — the meta bundle's publish gate.
//
// A meta bundle has no runtime code, so the gate checks the three things that carry all of its
// effect: the manifest is a bundle, the dependency set pins exactly the four family packages to
// this release, and the patch inserts exactly their rows with the same id and inject list that
// each package's own patch uses (a divergence would create a duplicate loader row instead of
// converging in a mixed install).
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = path => readFileSync(join(root, path), 'utf8')
const manifest = JSON.parse(read('package.json'))
const FAMILY = [
  'oh-my-bbff-widgets',
  'oh-my-bbff-team',
  'oh-my-bbff-memory',
  'oh-my-bbff-superpowers'
]

// 1. manifest shape
assert.equal(manifest.name, 'oh-my-bbff', 'package name must be oh-my-bbff')
assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'version must be semver')
assert.equal(manifest.license, 'MIT')
assert.equal(manifest.type, 'module')
assert.equal(manifest.main, './index.js')
assert.equal(manifest.engines?.dsh, '>=0.3.0-rc.1 <0.4', 'engines.dsh must match the family baseline')
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'must declare dsh.bundle.patch')
assert.equal(manifest.repository?.url, 'git+https://github.com/BB-84C/Oh-My-BBFF.git')
assert.equal(manifest.repository?.directory, 'packages/oh-my-bbff')
assert.equal(manifest.homepage, 'https://github.com/BB-84C/Oh-My-BBFF#readme')
assert.equal(manifest.bugs?.url, 'https://github.com/BB-84C/Oh-My-BBFF/issues')
for (const file of ['index.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
  assert(manifest.files.includes(file), 'files must ship ' + file)
}
// The Plugins page renders a package icon from an exported ./icon (the mechanism Widgets and
// Superpowers use). The bundle reuses the family-root icon, no separate artwork.
assert.equal(manifest.exports?.['./icon'], './icon.svg', 'must export ./icon so the Plugins page shows the family icon')
assert(/^<svg[\s>]/.test(read('icon.svg').trim()), 'icon.svg must be an SVG document')
for (const script of ['prepack', 'check']) {
  assert.equal(manifest.scripts?.[script], 'node scripts/check-package.mjs', script + ' must run this gate')
}

// 2. the entry module is a no-op
const entry = read('index.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim()
assert.equal(entry, 'export {};', 'index.js must be an empty module (no runtime side effects)')

// 3. dependencies pin exactly the four family packages, each to that package's own version. The
// bundle's version is the release marker, not a requirement that a patch release moves all four
// packages: a release that ships one fix must still pin the untouched members exactly.
const deps = Object.entries(manifest.dependencies ?? {})
assert.deepEqual(deps.map(([name]) => name).sort(), [...FAMILY].sort(), 'dependencies must be exactly the four family packages')
for (const [name, range] of deps) {
  const sibling = JSON.parse(read(join('..', name, 'package.json')))
  assert.equal(sibling.name, name)
  assert.equal(range, sibling.version, name + ' must be pinned exactly to that package own version, like the official dsh bundles pin their packages')
}

// 4. Every inserted row must match its package-owned declaration in family order.
// Also retain Team's exact native patch: dsh-base supplies the row, and a
// replacement config must preserve defaultEnabled alongside the cap.
const TEAM_OVERRIDE = [
  '- id: agent-team',
  "  name: '@deepseek-ai/dsh-agent-team'",
  '  config:',
  '    defaultEnabled: false',
  '    maxTasks: 10000',
]
const patchRows = rows(read('cordis.patch.yml'), 'cordis.patch.yml', true)
const ownRows = FAMILY.flatMap(id => {
  const sibling = JSON.parse(read(join('..', id, 'package.json')))
  assert.equal(sibling.name, id)
  assert.equal(sibling.version, manifest.dependencies[id], id + ' must be released at the version the bundle pins')
  assert.equal(sibling.dsh?.bundle?.patch, './cordis.patch.yml', id + ' must itself be a bundle')
  const own = rows(read(join('..', id, 'cordis.patch.yml')), id + '/cordis.patch.yml', id === 'oh-my-bbff-team')
  assert.deepEqual(own.map(row => row.id), id === 'oh-my-bbff-memory' ? ['bbff-memory-ui', id] : [id])
  return own
})
assert.deepEqual(patchRows, ownRows, 'meta bundle rows must match the package declarations')

// 5. docs exist and carry this release
assert(read('README.md').trim().length > 200, 'README.md must be a real page')
assert.match(read('CHANGELOG.md'), new RegExp('^## ' + manifest.version.replaceAll('.', '\\.') + ' ', 'm'), 'CHANGELOG.md must open with this release')

console.log('PASS oh-my-bbff meta bundle gate: four exact pins, component rows and native Team task override, docs present at ' + manifest.version)

// A deliberately strict line parser: only the insert block and, for Team and
// the umbrella, the exact trailing native override are allowed.
function rows(text, label, withTeamOverride = false) {
  const lines = text.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim() && !line.trimStart().startsWith('#'))
  if (withTeamOverride) {
    assert.deepEqual(lines.slice(-TEAM_OVERRIDE.length), TEAM_OVERRIDE, label + ': expected the exact native Team task override')
    lines.splice(-TEAM_OVERRIDE.length)
  }
  assert.equal(lines.shift(), '- insert:', label + ': expected one insert block')
  const result = []
  let current
  let inject
  for (const line of lines) {
    const id = line.match(/^ {4}- id: (\S+)$/)
    if (id) {
      if (current) result.push(current)
      current = { id: id[1], name: undefined, inject: [] }
      inject = undefined
      continue
    }
    if (!current) throw new Error(label + ': unexpected line outside a row: ' + line)
    const name = line.match(/^ {6}name: '([^']+)'$/)
    if (name) {
      if (current.name !== undefined) throw new Error(label + ': duplicate name in ' + current.id)
      current.name = name[1]
      continue
    }
    if (line === '      config:' && current.id === 'bbff-memory-ui' && current.clientOnly === undefined) {
      current.clientOnly = false
      continue
    }
    if (line === '        clientOnly: true' && current.id === 'bbff-memory-ui' && current.clientOnly === false) {
      current.clientOnly = true
      continue
    }
    if (line === '      inject:') {
      if (inject) throw new Error(label + ': duplicate inject block in ' + current.id)
      inject = current.inject
      continue
    }
    const item = line.match(/^ {8}- (\S+)$/)
    if (item) {
      if (!inject) throw new Error(label + ': inject item before inject: in ' + current.id)
      inject.push(item[1])
      continue
    }
    if (/^ {6}\S/.test(line) || /^ {8}\S/.test(line)) throw new Error(label + ': unexpected row field: ' + line)
    throw new Error(label + ': unexpected line: ' + line)
  }
  if (current) result.push(current)
  for (const row of result) if (!row.name) throw new Error(label + ': row without name: ' + row.id)
  return result
}