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
export function nativeContentManifest(root=process.env.BBFF_NATIVE_RC1) {
  if(typeof root!=='string'||!isAbsolute(root))throw Error('Supply BBFF_NATIVE_RC1 as an absolute installed @deepseek-ai directory')
  const agent=manifestOf(join(root,'dsh-agent'))
  if(agent.name!=='@deepseek-ai/dsh-agent'||agent.version!=='0.3.0-rc.1')throw Error('BBFF_NATIVE_RC1 must contain the reviewed DSH 0.3.0-rc.1 published bytes')
  const owners=[...new Set(DSH_CONVENTIONS.map(row=>row.ownerPackage))].filter(name=>name.startsWith('@deepseek-ai/')).sort()
  const manifest={}
  for(const owner of owners){
    const dir=join(root,owner.split('/')[1]), {name,version}=manifestOf(dir), files=sites(dir)
    if(name!==owner||!files.length)throw Error('Missing native identity or runtime bytes: '+owner)
    manifest[owner]={observedVersions:[version],recipes:[{generation:'0.3',files,hashes:[fingerprintNativePackage(dir,owner,files)]}]}
  }
  return JSON.stringify(manifest,null,2)+'\n'
}
if (process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  if(process.argv.length>3)throw Error('Pass only one reviewed @deepseek-ai root')
  process.stdout.write(nativeContentManifest(process.argv[2]))
}
