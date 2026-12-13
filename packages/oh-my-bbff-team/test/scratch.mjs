// Test scratch lives inside this checkout's own artifact tree, never at a drive
// root and never outside the workspace: a copied or shallow package must fail
// loudly instead of creating directories somewhere the test does not own.
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const WORKSPACE_PACKAGE = 'oh-my-bbff'

/** The repository root that contains this test, found by its workspace manifest. */
export function repositoryRoot(start = dirname(fileURLToPath(import.meta.url))) {
  let at = start
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(at, 'package.json'), 'utf8'))
      if (manifest?.name === WORKSPACE_PACKAGE) return at
    } catch { /* keep walking */ }
    const parent = dirname(at)
    if (parent === at) break
    at = parent
  }
  throw new Error('test scratch requires an Oh-My-BBFF checkout: walked up from ' + start + ' without finding the ' + WORKSPACE_PACKAGE + ' workspace package')
}

function assertSegment(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\\/:<>"|?*\u0000-\u001f]/.test(value)) throw new Error('unsafe test scratch segment: ' + String(value))
}

/**
 * Resolve and create `<workspace>/.dsh/artifacts/<name>` for one test file.
 * @param name - task directory below `.dsh/artifacts`.
 * @returns the created absolute directory.
 */
export function artifactsRoot(name) {
  assertSegment(name)
  const workspace = dirname(repositoryRoot())
  const artifacts = resolve(workspace, '.dsh', 'artifacts')
  const target = resolve(artifacts, name)
  if (workspace === parse(workspace).root) throw new Error('test scratch must not resolve to a drive root: ' + workspace)
  const inside = relative(artifacts, target)
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) throw new Error('test scratch escapes the workspace artifact tree: ' + target)
  mkdirSync(target, { recursive: true })
  return target
}

/** Create one owned fixture directory below the artifact tree. */
export function artifactsTemp(name, prefix) {
  assertSegment(prefix)
  return mkdtempSync(join(artifactsRoot(name), prefix))
}
