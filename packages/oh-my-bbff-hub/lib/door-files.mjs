import {createHash,randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {lstat,mkdir,readFile,readdir,realpath,rename,writeFile} from 'node:fs/promises';
import {dirname,join,relative,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {doorDirectory,doorReleasePaths} from './door-control.mjs';

const require=createRequire(import.meta.url), pkg=fileURLToPath(new URL('../',import.meta.url));
const closure=[
  'bin/bbff-door.mjs','scripts/run-door-hidden.vbs','scripts/door-service.ps1',
  'lib/atomic.mjs','lib/storage-atomic.js','lib/door-contract.mjs','lib/door-paths.js',
  'lib/door-control.mjs','lib/door-files.mjs','lib/door-route-reader.mjs','lib/door-runtime.mjs','lib/private-snapshot.mjs',
  'lib/native-route.mjs','lib/native-handle.mjs','lib/native-handshake.mjs',
  'lib/remote/door-devices.mjs','lib/remote/door-gate.mjs'
];

async function filesAt(root,dir=root){
  const rows=[];
  for(const item of await readdir(dir,{withFileTypes:true})){
    const path=join(dir,item.name), key=relative(root,path).split(sep).join('/');
    if(item.isDirectory()&&!item.isSymbolicLink())rows.push(...await filesAt(root,path));
    else if(item.isFile()&&!item.isSymbolicLink())rows.push([key,path]);
    else throw Error('Unsafe file in door runtime closure');
  }
  return rows;
}
function hashFiles(rows){
  const hash=createHash('sha256');
  for(const [name,bytes] of [...rows].sort(([a],[b])=>a<b?-1:a>b?1:0)){
    hash.update(JSON.stringify([name,bytes.length])+'\n');hash.update(bytes);
  }
  return hash.digest('hex');
}
async function readRows(rows){
  let size=0;const out=[];
  for(const [name,path] of rows){
    const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.size>64*2**20||(size+=st.size)>96*2**20)throw Error('Door runtime closure is unsafe or too large');
    out.push([name,await readFile(path)]);
  }
  return out;
}
async function dependencyRoot(name,from){
  let root=dirname(await realpath(from.resolve(name)));
  for(;;){
    let manifest;
    try{manifest=JSON.parse(await readFile(join(root,'package.json'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
    if(manifest?.name===name)return root;
    const next=dirname(root);if(next===root)throw Error('Cannot find the door dependency package root');root=next;
  }
}

export async function verifyDoorFiles(paths,digest,layout='short'){
  const release=doorReleasePaths(paths,digest,layout);
  if(await realpath(release.dir)!==release.dir||hashFiles(await readRows(await filesAt(release.dir)))!==digest)throw Error('Staged door file-set verification failed');
  return release;
}

export async function stageDoorFiles(paths){
  const root=doorDirectory(paths);await mkdir(root,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
  if(await realpath(root)!==root||!(await lstat(root)).isDirectory())throw Error('Unsafe staged door root');
  const koffi=await dependencyRoot('koffi',require), optional=`@koromix/koffi-win32-${process.arch}`;
  const native=dirname(await realpath(createRequire(join(koffi,'package.json')).resolve(optional+'/package.json'))), yaml=await dependencyRoot('yaml',require);
  const packages=[[koffi,'koffi'],[yaml,'yaml'],[native,optional]], rows=closure.map(name=>[name,join(pkg,name)]);
  for(const [dep,name] of packages)for(const [f,path] of await filesAt(dep))rows.push([`node_modules/${name}/${f}`,path]);
  const bytes=await readRows(rows);bytes.push(['package.json',Buffer.from('{"type":"module"}\n')]);
  const digest=hashFiles(bytes), release=doorReleasePaths(paths,digest);
  try{await lstat(release.dir);await verifyDoorFiles(paths,digest);return {digest,...release};}catch(e){if(e.code!=='ENOENT')throw e;}
  const draft=join(root,'stage-'+randomUUID());await mkdir(draft,{mode:0o700});
  for(const [name,data] of bytes){const path=join(draft,name);await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,data,{flag:'wx',mode:0o600});}
  if(hashFiles(await readRows(await filesAt(draft)))!==digest)throw Error('Staged door files do not match the package');
  await rename(draft,release.dir);await verifyDoorFiles(paths,digest);return {digest,...release};
}
