/** Single cooperative writer domain shared by ordinary and Dreaming transactions. */
import { mkdirSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep, parse } from 'node:path'
import { DEFAULT_DATA } from './defaults.js'
import { withFileLock } from './storage-atomic.js'

export function withMutationLock(paths, operation) {
  const root = resolve(paths.dreamingRoot), file = resolve(join(root, DEFAULT_DATA.storage.mutationLockFile)), inside = relative(root, file)
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep) || !file.endsWith('.lock') || (paths.home && resolve(paths.home) === parse(resolve(paths.home)).root)) throw new Error('Unsafe Memory mutation lock target.')
  mkdirSync(root, { recursive: true })
  return withFileLock(file.slice(0,-5), operation)
}
