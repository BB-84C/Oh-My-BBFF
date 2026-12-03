/** Emit candidate package content attestations for explicitly reviewed native roots. */
import {createHash} from 'node:crypto'
import {readdirSync,readFileSync} from 'node:fs'
import {isAbsolute,join,relative} from 'node:path'
import {DSH_CONVENTIONS} from '../dsh-adapter.js'

const roots=process.argv.slice(2)
if(!roots.length||roots.some(root=>!isAbsolute(root)))throw Error('Pass absolute paths to reviewed @deepseek-ai roots')
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function sites(root,dir=join(root,'lib')){
  return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const full=join(dir,entry.name)
    return entry.isDirectory()?sites(root,full):entry.isFile()&&entry.name.endsWith('.js')?[relative(root,full).replaceAll('\\','/')]:[]
  }).sort()
}
const manifest={}
for(const owner of [...new Set(DSH_CONVENTIONS.map(row=>row.ownerPackage))].sort()){
  if(!owner.startsWith('@deepseek-ai/'))continue
  const packages=roots.map(root=>join(root,owner.split('/')[1])),files=sites(packages[0])
  if(!files.length||packages.some(dir=>JSON.stringify(sites(dir))!==JSON.stringify(files)))throw Error('Owning runtime file set changed: '+owner)
  manifest[owner]={observedVersions:[...new Set(packages.map(dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8')).version))],files,hashes:[...new Set(packages.map(dir=>sha(files.map(file=>file+'\0'+sha(readFileSync(join(dir,file)))+'\n').join(''))))]}
}
console.log(JSON.stringify(manifest,null,2))
