/** Session-read budget for Team's cold-session readers.
 *
 * DSH decompresses a whole compressed session log even for a logical `read(offset)`,
 * so hydrating historical logs saturates the host. The policy (owner decision:
 * > 30 MB AND untouched for 7 days) lives once in the family contract; Team resolves
 * the `$DSH_HOME/sessions` root and binds its own settings, so the two thresholds stay
 * settings values rather than call-site literals.
 */
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readdir, stat as statFile } from 'node:fs/promises'
import { SESSION_LOG_FILENAMES, SESSION_READ_SKIP_REASON_KEY, createSessionReadBudget, sessionReadSkipParams, msg } from './bbff-contract.js'

/** `$DSH_HOME/sessions` — where a persisted session log can live. */
export function sessionsRoot() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions')
}

const pathsByRoot = new Map()
const INDEX_TTL_MS = 30000
const sessionIdOK = id => typeof id === 'string' && id && !/[/\\]/.test(id) && !id.includes('..')
async function readIndex(root) {
  const byId = new Map()
  const buckets = await readdir(root, { withFileTypes: true })
  for (const bucket of buckets) if (bucket.isDirectory()) {
    const bucketPath = join(root,bucket.name)
    let dirs
    try { dirs=await readdir(bucketPath,{withFileTypes:true}) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
    for (const dir of dirs) if (dir.isDirectory() && sessionIdOK(dir.name)) {
      const candidates=byId.get(dir.name)||[]; candidates.push(join(bucketPath,dir.name)); byId.set(dir.name,candidates)
    }
  }
  return byId
}
function sessionPaths(root) {
  const now=Date.now(), hit=pathsByRoot.get(root)
  if (hit && now < hit.until) return hit.promise
  const promise=readIndex(root).catch(()=>new Map())
  pathsByRoot.set(root,{until:now+INDEX_TTL_MS,promise})
  if(pathsByRoot.size>8)pathsByRoot.delete(pathsByRoot.keys().next().value)
  return promise
}
async function statLocation(path) {
  try { const info=await statFile(path);return info.isFile()?{sizeBytes:info.size,mtimeMs:info.mtimeMs,path}:null }
  catch { return null }
}
/** One budget per read surface. Prefer native resolved location, otherwise
 * all cold lookups share one bounded id→directory inventory per home. */
export function createTeamSessionBudget(getSettings = () => ({}), { locationOf, sessionsRoot:rootOption, ...options } = {}) {
  const root=resolve(rootOption||sessionsRoot())
  const stat=async (_root,id)=>{
    if(!sessionIdOK(id))return null
    const path=locationOf?.(id)?.path
    if(typeof path==='string' && isAbsolute(path)){
      const rel=relative(root,path), parts=rel.split(sep)
      if(!isAbsolute(rel)&&parts.length===3&&parts[0]!=='..'&&parts[1]===id){
        const seen=await statLocation(path);if(seen)return seen
      }
    }
    const index=await sessionPaths(root)
    for(const dir of index.get(id)||[])for(const filename of SESSION_LOG_FILENAMES){
      const seen=await statLocation(join(dir,filename));if(seen)return seen
    }
    return null
  }
  return createSessionReadBudget({ sessionsRoot: root, getSettings, stat, ...options })
}

/** Localized diagnostic reason for a skipped log (id, size and age are always included). */
export function sessionReadSkipReason(verdict) {
  return msg(verdict && verdict.reasonKey ? verdict.reasonKey : SESSION_READ_SKIP_REASON_KEY, sessionReadSkipParams(verdict))
}
