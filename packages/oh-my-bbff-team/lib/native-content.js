/** Host-side observation; the pure adapter only compares projected digests. */
import {createHash} from 'node:crypto'
import {readFileSync,realpathSync,statSync} from 'node:fs'
import {isAbsolute,join,relative,sep} from 'node:path'
import {nativePackageEvidenceRecipes} from './dsh-adapter.js'

const cache=new Map()
const stamp=s=>`${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
function fileDigest(path){
  const stat=statSync(path,{bigint:true})
  if(!stat.isFile())throw Error('Expected a regular native evidence file')
  const id=stamp(stat), prior=cache.get(path)
  if(prior?.id===id)return prior.digest
  const digest=createHash('sha256').update(readFileSync(path)).digest('hex')
  if(stamp(statSync(path,{bigint:true}))!==id)throw Error('Native evidence file changed during observation')
  if(cache.size>=1024)cache.delete(cache.keys().next().value)
  cache.set(path,{id,digest})
  return digest
}
function ownedFile(base,file){
  const path=realpathSync(join(base,file)), rel=relative(base,path)
  if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('Native evidence leaves the package')
  return path
}
/** Shared recipe for the reviewed manifest generator and the Host reader. */
export function fingerprintNativePackage(dir,name,files){
  const base=realpathSync(dir), manifest=JSON.parse(readFileSync(ownedFile(base,'package.json'),'utf8'))
  if(manifest.name!==name)throw Error('Native package identity mismatch')
  // Key order inside conditional exports/imports is significant to Node; preserve it.
  const entryMap=['name','type','main','exports','imports'].map(field=>[field,Object.hasOwn(manifest,field),manifest[field]])
  const hash=createHash('sha256').update(JSON.stringify(entryMap)+'\n')
  for(const file of files)hash.update(file+'\0'+fileDigest(ownedFile(base,file))+'\n')
  return hash.digest('hex')
}
/** Package identity comes from the loader, not from a version or a caller-selected search root. */
export function readNativeContent(info,generation){
  if(typeof info?.dir!=='string'||!isAbsolute(info.dir))return undefined
  let observed
  for(const {files,hashes} of nativePackageEvidenceRecipes(info.name,generation)) {
    try {
      const sha256=fingerprintNativePackage(info.dir,info.name,files)
      const evidence={name:info.name,version:info.version,generation,sha256}
      if(hashes.includes(sha256))return evidence
      observed??=evidence
    } catch { /* Other releases may put the same contract in different files. */ }
  }
  return observed
}
