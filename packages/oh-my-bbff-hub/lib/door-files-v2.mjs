import {createHash,randomUUID} from 'node:crypto';
import {cp,lstat,mkdir,readFile,readdir,realpath,rename,writeFile} from 'node:fs/promises';
import {join,relative,sep} from 'node:path';
import {doorDirectory,doorReleasePaths} from './door-control.mjs';
import {stageDoorFiles,verifyDoorFiles} from './door-files.mjs';

async function digestDirectory(root,overrides=new Map()){
  let total=0;const rows=new Map();
  async function walk(dir){
    for(const item of await readdir(dir,{withFileTypes:true})){
      const path=join(dir,item.name);
      if(item.isSymbolicLink())throw Error('Unsafe v2 Door closure');
      if(item.isDirectory()){await walk(path);continue;}
      const s=await lstat(path);
      if(!s.isFile()||s.isSymbolicLink()||s.size>64*2**20||(total+=s.size)>96*2**20)throw Error('Unsafe v2 Door closure');
      rows.set(relative(root,path).split(sep).join('/'),{path,size:s.size});
    }
  }
  await walk(root);for(const [name,data] of overrides)rows.set(name,{data,size:data.length});
  const hash=createHash('sha256');
  for(const name of [...rows.keys()].sort()){const {data,path,size}=rows.get(name), b=data??await readFile(path);if(size!==b.length)throw Error('Door closure changed while staging');hash.update(JSON.stringify([name,size])+'\n');hash.update(b);}
  return hash.digest('hex');
}

/** Add the opted-in runtime to the exact v1 closure. No shared v1 source or
 * already staged release is modified. The old binary remains restorable. */
export async function stageDoorV2(paths){
  const original=await stageDoorFiles(paths), root=doorDirectory(paths), overrides=new Map([
    ['lib/door-runtime.mjs',await readFile(new URL('./door-runtime-v2.mjs',import.meta.url))],
    ['lib/door-route-reader-v2.mjs',await readFile(new URL('./door-route-reader-v2.mjs',import.meta.url))]
  ]);
  const digest=await digestDirectory(original.dir,overrides), release=doorReleasePaths(paths,digest);
  try{await lstat(release.dir);await verifyDoorFiles(paths,digest);return {digest,...release};}catch(e){if(e.code!=='ENOENT')throw e;}
  const draft=join(root,'stage-v2-'+randomUUID());
  await mkdir(draft,{mode:0o700});if(await realpath(draft)!==draft)throw Error('Unsafe v2 Door staging path');
  for(const name of await readdir(original.dir))await cp(join(original.dir,name),join(draft,name),{recursive:true,force:false,errorOnExist:true});
  for(const [name,data] of overrides)await writeFile(join(draft,...name.split('/')),data);
  if(await digestDirectory(draft)!==digest)throw Error('Staged v2 Door files do not match the package');
  if(await realpath(root)!==root)throw Error('Unsafe staged Door root');
  await rename(draft,release.dir);await verifyDoorFiles(paths,digest);return {digest,...release};
}
