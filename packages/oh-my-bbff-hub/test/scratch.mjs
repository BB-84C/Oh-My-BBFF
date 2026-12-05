import {lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,parse,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';

// Anchor at the Hub package, not an assumed parent of the repository. This
// also works in a source-only release-gate archive with no .git directory.
const packageRoot=realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const inside=(parent,child)=>{const rel=relative(parent,child);return rel!==''&&rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel);};
function physical(path){
  try{lstatSync(path);}catch(e){
    if(e.code!=='ENOENT')throw e;
    const parent=dirname(path);
    if(parent===path)throw Error('Unverified Hub test scratch path');
    return join(physical(parent),parse(path).base);
  }
  return realpathSync(path);
}
export function testScratch(scope,{override=process.env.DSH_HUB_NATIVE_TEST_SCRATCH}={}){
  if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(scope)||override!=null&&!isAbsolute(override))throw Error('Unsafe Hub test scratch scope');
  const root=physical(resolve(override??join(packageRoot,'.test-artifacts')));
  if(root===parse(root).root||override==null&&!inside(packageRoot,root))throw Error('Hub test scratch escaped its owner');
  const target=physical(join(root,scope));
  if(!inside(root,target))throw Error('Hub test scratch scope escaped its root');
  return target;
}
