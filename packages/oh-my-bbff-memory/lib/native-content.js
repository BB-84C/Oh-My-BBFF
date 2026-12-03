/** Host-side observation; the pure adapter only compares projected digests. */
import {createHash} from 'node:crypto'
import {readFileSync,realpathSync,statSync} from 'node:fs'
import {isAbsolute,join,relative,sep} from 'node:path'
import {nativePackageFiles} from './dsh-adapter.js'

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
/** Package identity comes from the loader, not from a version or a caller-selected search root. */
export function readNativeContent(info){
  const files=nativePackageFiles(info?.name)
  if(!files?.length||typeof info.dir!=='string'||!isAbsolute(info.dir))return undefined
  try{
    const base=realpathSync(info.dir), hash=createHash('sha256')
    for(const file of files){
      const path=realpathSync(join(base,file)), rel=relative(base,path)
      if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))return undefined
      hash.update(file+'\0'+fileDigest(path)+'\n')
    }
    return {name:info.name,version:info.version,sha256:hash.digest('hex')}
  }catch{return undefined}
}
