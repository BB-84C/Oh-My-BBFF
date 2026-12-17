/** Emit deterministic evidence from the exact reviewed DSH 0.3 package tree. */
import {readdirSync,readFileSync} from 'node:fs'
import {isAbsolute,join,relative,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {DSH_CONVENTIONS} from '../dsh-adapter.js'
import {fingerprintNativePackage} from '../native-content.js'

const manifestOf=dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))
function sites(root,dir=join(root,'lib')) {
  return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>{
    const file=join(dir,entry.name)
    return entry.isDirectory()?sites(root,file):entry.isFile()&&entry.name.endsWith('.js')?[relative(root,file).replaceAll('\\','/')]:[]
  }).sort()
}
export function nativeContentManifest(rc1=process.env.BBFF_NATIVE_RC1,rc3=process.env.BBFF_NATIVE_RC3) {
  const releases=[['BBFF_NATIVE_RC1','0.3.0-rc.1',rc1],['BBFF_NATIVE_RC3','0.3.0-rc.3',rc3]]
  for(const [variable,version,root] of releases){
    if(typeof root!=='string'||!isAbsolute(root))throw Error(`Supply ${variable} as an absolute installed @deepseek-ai directory`)
    const agent=manifestOf(join(root,'dsh-agent'))
    if(agent.name!=='@deepseek-ai/dsh-agent'||agent.version!==version)throw Error(`${variable} must contain the reviewed DSH ${version} published bytes`)
  }
  const owners=[...new Set(DSH_CONVENTIONS.map(row=>row.ownerPackage))].filter(name=>name.startsWith('@deepseek-ai/')).sort()
  const manifest={}
  for(const owner of owners){
    const entry=manifest[owner]={observedVersions:[],recipes:[]}
    for(const [,expected,root] of releases){
      const dir=join(root,owner.split('/')[1]), {name,version}=manifestOf(dir), files=sites(dir)
      if(name!==owner||version!==expected||!files.length)throw Error(`Wrong native identity or missing runtime bytes: ${owner}@${expected}`)
      entry.observedVersions.push(version)
      const recipe=entry.recipes.find(row=>row.files.length===files.length&&row.files.every((file,index)=>file===files[index]))
      const hash=fingerprintNativePackage(dir,owner,files)
      if(!recipe)entry.recipes.push({generation:'0.3',files,hashes:[hash]})
      else if(!recipe.hashes.includes(hash))recipe.hashes.push(hash)
    }
  }
  return JSON.stringify(manifest,null,2)+'\n'
}
if (process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  if(process.argv.length>4)throw Error('Pass only the reviewed rc.1 and rc.3 @deepseek-ai roots')
  process.stdout.write(nativeContentManifest(process.argv[2],process.argv[3]))
}
