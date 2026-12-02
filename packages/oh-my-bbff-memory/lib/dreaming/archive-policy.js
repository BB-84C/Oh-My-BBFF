/** Native archive is intake policy, not session storage or a second mutable ledger. */
import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { containsPath, pathKey, workspaceOwner } from '../workspace-routing.js'

export const ARCHIVE_POLICY_UNAVAILABLE = 'archive-policy-unavailable'
export const ARCHIVE_POLICY_CHANGED = 'archive-policy-changed'
const MAX_WORKSPACE_BYTES = 16 * 1024 * 1024
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const id = value => typeof value === 'string' && value.length > 0 && value.trim() === value
const profileName = v => typeof v === 'string' && /^[a-zA-Z0-9][\w.-]{0,63}$/.test(v)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const exact = (value, keys) => record(value) && Object.keys(value).every(k => keys.includes(k))
const invalid = () => { throw new Error('Invalid native archive policy.') }
function sequence(value) {
  if (!Array.isArray(value) || value.some(x => !id(x))) invalid()
  const set = new Set(value)
  if (set.size !== value.length) invalid()
  return set
}
const denied = profile => Object.assign(new Error('Dreaming skipped review because a native archive source could not be verified.'), { code: ARCHIVE_POLICY_UNAVAILABLE, ...(profile ? { profile } : {}) })

function parse(home, policy) {
  if (!exact(policy, ['schemaVersion','defaultProfile','workspaceRules','privateWorkspace','workProfiles']) || policy.schemaVersion !== 1 || !Array.isArray(policy.workProfiles) || !policy.workProfiles.length || policy.workProfiles.length > 64 || !Array.isArray(policy.workspaceRules) || policy.workspaceRules.length > 4096) invalid()
  const base = pathKey(home), profiles = new Set(), roots = new Set()
  const workProfiles = policy.workProfiles.map(row => {
    if (!exact(row,['name','storageRoot','mayBeAbsent']) || !profileName(row.name) || profiles.has(row.name) || (row.mayBeAbsent !== undefined && typeof row.mayBeAbsent !== 'boolean')) invalid()
    const key = pathKey(row.storageRoot)
    if (key === base || !containsPath(base,key) || roots.has(key)) invalid()
    profiles.add(row.name);roots.add(key)
    return { name: row.name, storageRoot: row.storageRoot, mayBeAbsent: row.mayBeAbsent === true }
  })
  if (!profiles.has(policy.defaultProfile)) invalid()
  const mapped = new Set(), workspaceRules = policy.workspaceRules.map(row => {
    if (!exact(row,['path','profile']) || !profiles.has(row.profile)) invalid()
    const path = pathKey(row.path)
    if (mapped.has(path)) invalid()
    mapped.add(path);return { path, profile: row.profile }
  }).sort((a,b) => b.path.length-a.path.length || a.path.localeCompare(b.path))
  let privateWorkspace
  if (policy.privateWorkspace !== undefined) {
    const row=policy.privateWorkspace
    if (!exact(row,['path','profile']) || !profileName(row.profile) || profiles.has(row.profile)) invalid()
    privateWorkspace={path:pathKey(row.path),profile:row.profile}
  }
  return { defaultProfile: policy.defaultProfile, workspaceRules, privateWorkspace, workProfiles }
}

async function fromWorkspace(root, mayBeAbsent, observed) {
  const path=join(root,'workspace.json');let meta
  try { meta=await lstat(path) } catch (error) {
    if(mayBeAbsent && !observed.has(root) && error.code==='ENOENT')return new Set()
    throw error
  }
  observed.add(root)
  if (!meta.isFile() || meta.isSymbolicLink() || meta.nlink!==1 || meta.size<1 || meta.size>MAX_WORKSPACE_BYTES || pathKey(await realpath(path))!==pathKey(path)) invalid()
  const fd=await open(path,'r');let content
  try {
    const st=await fd.stat()
    if (!st.isFile() || st.nlink!==1 || st.size<1 || st.size>MAX_WORKSPACE_BYTES) invalid()
    // Native stores are replaced atomically; read the one opened generation, with a hard byte cap.
    const buffer=Buffer.alloc(st.size+1);let total=0
    while(total<buffer.length){const {bytesRead}=await fd.read(buffer,total,buffer.length-total,total);if(!bytesRead)break;total+=bytesRead}
    if(total!==st.size) invalid()
    content=buffer.subarray(0,total)
  } finally { await fd.close() }
  const doc=JSON.parse(content.toString('utf8')), global=doc?.global, workspaces=doc?.tables?.workspaces
  if(doc?.unit?.name!=='workspace'||doc.unit.version!==2||global?.initialized!==true||global.pendingMutation!=null||!record(workspaces)) invalid()
  const registered=sequence(global.workspaceIds)
  if(registered.size!==Object.keys(workspaces).length||[...registered].some(key=>!Object.hasOwn(workspaces,key))) invalid()
  if(global.defaultWorkspaceId!==undefined&&!registered.has(global.defaultWorkspaceId)) invalid()
  for(const row of Object.values(workspaces)){if(!record(row))invalid();pathKey(row.path);sequence(row.sessionIds)}
  return sequence(global.archivedSessionIds)
}

function resolvedIds(rows, marked, unknown, includeSubagents) {
  const out=new Set(rows.filter(marked).map(row=>row.id))
  if(!includeSubagents||unknown.size===0)return out
  const byId=new Map(rows.map(row=>[row.id,row])), memo=new Map()
  // Native headers only; never open an ancestor log body just to decide privacy.
  for(const row of rows){
    if(!row.isSubagent||out.has(row.id))continue
    const chain=new Set();let current=row, hidden=false
    for(;;){
      if(memo.has(current.id)){hidden=memo.get(current.id);break;}
      if(out.has(current.id)){hidden=true;break;}
      if(!current.parentId||chain.has(current.id))break
      chain.add(current.id)
      const parent=byId.get(current.parentId)
      if(!parent){hidden=unknown.has(current.parentId);break;}
      current=parent
    }
    for(const id of chain)memo.set(id,hidden)
    if(hidden)out.add(row.id)
  }
  return out
}

export function createArchiveReader({ home, archivePolicy, worker, get }) {
  // A Hub-authorized initially absent store is empty until it first materializes.
  const observed = new Set()
  return async () => {
    if(archivePolicy===undefined&&!worker){
      let ids;try{ids=sequence(get('workspaceRegistry')?.archivedSessionIds)}catch{throw denied()}
      return { revision:digest(['standalone',[...ids].sort()]), select:(rows,include)=>resolvedIds(rows,row=>ids.has(row.id),ids,include) }
    }
    let policy;try{policy=parse(home,archivePolicy)}catch{throw denied()}
    const archives=new Map(), union=new Set()
    // A missing peer makes even unknown-owner archives unknowable; defer the entire wake.
    for(const {name,storageRoot,mayBeAbsent} of policy.workProfiles){
      let ids;try{ids=await fromWorkspace(storageRoot,mayBeAbsent,observed)}catch{throw denied(name)}
      archives.set(name,ids);for(const session of ids)union.add(session)
    }
    return { revision:digest([policy,[...archives].map(([k,v])=>[k,[...v].sort()])]), select:(rows,include)=>resolvedIds(rows,row=>{
      const owner=workspaceOwner(policy,row.sourceCwd??row.cwd)
      return owner===null?union.has(row.id):archives.get(owner)?.has(row.id)===true
    },union,include) }
  }
}
