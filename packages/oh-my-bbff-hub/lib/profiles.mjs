import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,realpath} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {writeFileAtomic} from './atomic.mjs';
import {DREAMING_PROFILE,isInstanceProfile,newInstance} from './state.mjs';
import {entryPath} from './launch.mjs';
import {WIDGETS_ROW,widgetsSupportsRouting} from './foreign-routing.mjs';
import {ADMIN_BUNDLE,verifyAdminPackage} from './admin-provision.mjs';
import {readNpmArchive} from './upgrade-impact.mjs';
import {profilePackageEnv,pnpmFailure} from './profile-package-store.mjs';
import {bootstrapEscrowSeal,bootstrapSourceStamp,readBootstrapSource,sourceBlocked} from './bootstrap-copy.mjs';

const exec=promisify(execFile);
const error=(code,status=409)=>Object.assign(Error(code),{code,status});
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const packageId=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const release=/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
export const isBundle=id=>typeof id==='string'&&id.length<=214&&packageId.test(id);
const registrySpec=/^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([a-z0-9~^*][a-z0-9._+~^*-]*))?$/;
const validatedSpec=spec=>typeof spec==='string'&&spec.length>0&&spec.length<=1024&&!/[\x00-\x1f\x7f]/.test(spec)&&(registrySpec.test(spec)||spec.startsWith('file:')&&isAbsolute(spec.slice(5))&&/\.tgz$/i.test(spec));
const comparable=p=>process.platform==='win32'?p.toLowerCase():p;
async function direct(p,kind){
  const st=await lstat(p);if(st.isSymbolicLink()||!(kind==='file'?st.isFile()&&st.nlink===1:st.isDirectory())||comparable(await realpath(p))!==comparable(p))throw error('PROFILE_UNSAFE');
  return st;
}
const fixed=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app'];
const officialBundle=id=>fixed.includes(id);
const recoveryPatch="- id: storage-json\n  config:\n    root: !!js ctx.get('profileContext').dir + '/storages'\n";

/** Browser text cannot choose argv, the DSH installation, cwd, or an env key.
 * `profiles` is an adapter protocol (DSH rc.2 has no profile-list CLI);
 * only plugin add/remove and composition inspection invoke the native CLI. */
export function nativeProfileRunner({home,entry,dshNode=process.execPath,env=process.env}){
  let native;
  async function load(){
    const bin=await entryPath(entry??env.DSH_BIN), req=createRequire(bin);
    const boot=await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href);
    const {PROFILE_TEMPLATES}=await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-official-bundles')).href);
    const registry=join(home,boot.PROFILES_DIR);await direct(registry,'dir').catch(e=>{if(e.code!=='ENOENT')throw e;});
    const launcher=async args=>{
      const mutatesPackage=args[0]==='plugin'&&args[1]==='--profile'&&['add','remove'].includes(args[3]);
      const childEnv=mutatesPackage?await profilePackageEnv(home,boot.resolveProfileDir(args[2],home),env):env;
      try{return (await exec(dshNode,[bin,...args],{env:{...childEnv,DSH_HOME:home},cwd:home,windowsHide:true,timeout:100_000,maxBuffer:4*1024*1024})).stdout;}
      catch(e){if(mutatesPackage)throw pnpmFailure(e);throw e;}
    };
    return {bin,boot,registry,launcher,templates:PROFILE_TEMPLATES,installAnchor:()=>req.resolve('@deepseek-ai/dsh/package.json')};
  }
  const profileDir=async(n,profile,privateWorker=false)=>{
    if(!isInstanceProfile(profile)&&!(privateWorker&&profile===DREAMING_PROFILE))throw error('NOT_FOUND',404);
    const dir=n.boot.resolveProfileDir(profile,home);await direct(dir,'dir');await direct(join(dir,'package.json'),'file');return dir;
  };
  async function describe(n,name,privateWorker=false){
    const dir=await profileDir(n,name,privateWorker), manifest=n.boot.readProfileManifest('Hub',dir);
    const bundles=manifest.dsh?.profile?.bundles;
    if(!Array.isArray(bundles)||bundles.some(id=>!isBundle(id))||new Set(bundles).size!==bundles.length)throw error('PROFILE_UNSAFE');
    const rows=[];
    for(const id of bundles){
      let info=null, enabled=false;
      try{
        const pkg=n.boot.resolveBundleDir('Hub',id,n.bin,dir);
        info=n.boot.readProfileManifest('Hub',pkg);
        n.boot.assertBundlePlatform(info.dsh?.bundle?.platforms,process.platform);
        const compatibility=n.boot.evaluatePluginCompatibility(info,n.boot.readProfileVersionExemptions(dir));
        enabled=!!info.dsh?.bundle&&(!compatibility||compatibility.exempted===true);
      }catch{}
      let spec=manifest.dependencies?.[id];
      if(typeof spec==='string'&&spec.startsWith('file:'))spec='file:'+resolve(dir,spec.slice(5));
      rows.push({id,version:release.test(info?.version??'')?info.version:null,enabled,sharedHome:info?.['oh-my-bbff']?.sharedHome===1,spec:officialBundle(id)?null:spec??(info?.version?`${id}@${info.version}`:null)});
    }
    return {name,isWeb:fixed.every(x=>bundles.includes(x)),bundles:rows};
  }
  async function stockPackages(n,dir){
    const m=n.boot.readProfileManifest('Hub',dir), selected=m.dsh?.profile?.bundles, deps=Object.keys(m.dependencies??{}), bare=n.templates.web.bundles;
    if(JSON.stringify(selected)===JSON.stringify(bare)&&!deps.length)return false;
    if(JSON.stringify(selected)!==JSON.stringify([...bare,ADMIN_BUNDLE])||deps.length!==1||deps[0]!==ADMIN_BUNDLE)throw error('STOCK_NOT_PRISTINE');
    try{await verifyAdminPackage(await realpath(n.boot.resolveBundleDir('Hub',ADMIN_BUNDLE,n.bin,dir)));}
    catch{throw error('ADMIN_BUNDLE_UNVERIFIED');}
    return true;
  }
  return async argv=>{
    const n=await (native??=load().catch(e=>{native=null;throw e;}));
    if(argv[0]==='profiles'&&argv[1]==='list'&&argv.length===2){
      const names=(await readdir(n.registry).catch(e=>{if(e.code==='ENOENT')return [];throw e;})).filter(name=>!name.startsWith('.'));const profiles=[];
      for(const name of names.filter(isInstanceProfile).sort()){
        // An unknown, empty, non-Web or unsafe directory is not a managed Web
        // profile, but remains in `names` so create refuses that spelling.
        try{const row=await describe(n,name);if(row.isWeb)profiles.push(row);}catch(e){if(e.code!=='ENOENT'&&e.code!=='PROFILE_UNSAFE')throw e;}
      }
      return JSON.stringify({profiles,names:[...new Set([...names,...Object.keys(n.templates)])]});
    }
    if(argv[0]==='profiles'&&argv[1]==='upgrade-compatibility'&&argv.length===5){
      const [, ,name,candidate,version]=argv, dir=await profileDir(n,name,true);
      const packages=candidate? [JSON.parse(candidate)]:(await describe(n,name,true)).bundles.map(b=>n.boot.readProfileManifest('Hub',n.boot.resolveBundleDir('Hub',b.id,n.bin,dir)));
      const runtime=version||n.boot.readProfileManifest('Hub',resolve(n.installAnchor(),'..')).version;
      const exemptions=n.boot.readProfileVersionExemptions(dir), incompatible=[];
      for(const pkg of packages){
        const check=n.boot.evaluatePluginCompatibility(pkg,exemptions,runtime);
        if(check&&!check.exempted)incompatible.push(check.name);
        else if(candidate)n.boot.assertBundlePlatform(pkg.dsh?.bundle?.platforms,process.platform);
      }
      return JSON.stringify({runtime,incompatible});
    }
    if(argv[0]==='profiles'&&argv[1]==='composition-facts'&&argv.length===3){
      const name=argv[2], dir=await profileDir(n,name,true), {bundles}=await describe(n,name,true), layers=[], hashes=[];
      for(const bundle of bundles.filter(x=>x.enabled)){
        if(!bundle.version)throw error('COMPOSITION_UNVERIFIED');
        const packageDir=n.boot.resolveBundleDir('Hub',bundle.id,n.bin,dir);
        const info=n.boot.readProfileManifest('Hub',packageDir);
        layers.push({packageName:bundle.id,packageDir});
        for(const p of n.boot.bundlePatchPaths(packageDir,info.dsh.bundle)){
          const f=await lstat(p);if(!f.isFile()||f.isSymbolicLink()||f.size>16*1024*1024)throw error('COMPOSITION_UNVERIFIED');
          hashes.push(createHash('sha256').update(await readFile(p)).digest('hex'));
        }
      }
      const resolution=await n.boot.createRuntimeResolution({installAnchor:n.installAnchor(),home,profile:{dir,layers,skippedBundles:bundles.filter(x=>!x.enabled).map(x=>({packageName:x.id}))}});
      return JSON.stringify({bundles:bundles.map(({id,version,enabled})=>({id,version,enabled})),bundleLayers:hashes,
        versions:Object.fromEntries([...bundles.map(x=>[x.id,x.version]),...resolution.entries.map(x=>[x.name,x.version??null])])});
    }
    if(argv[0]==='profiles'&&argv[1]==='capabilities'&&argv.length===3){
      const p=await describe(n,argv[2],true);
      return JSON.stringify(p.bundles.filter(r=>r.enabled&&/^oh-my-bbff(?:-|$)/.test(r.id)).map(({id,sharedHome})=>({id,sharedHome})));
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-source-stamp'&&argv.length===3){
      return await bootstrapSourceStamp(await profileDir(n,argv[2]),n.boot.PROFILE_PATCH_FILENAME);
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-source'&&argv.length===3){
      const dir=await profileDir(n,argv[2]);
      const profile=await describe(n,argv[2]);
      if(!profile.isWeb)throw sourceBlocked('The source is not a verified native Web profile.');
      if(profile.bundles.some(x=>x.id===ADMIN_BUNDLE))throw sourceBlocked('The recovery-only Hub admin bundle cannot be copied.');
      const {seal}=await readBootstrapSource(dir,n.boot.PROFILE_PATCH_FILENAME);
      return JSON.stringify({seal});
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-create'&&argv.length===7){
      const [, ,name,kind,source,expectedSeal,pin]=argv;
      if(!isInstanceProfile(name)||!['profile','clean-dsh','clean-dsh-bbff','recovery'].includes(kind)||Object.keys(n.templates).some(k=>k.toLowerCase()===name.toLowerCase()))throw error('INVALID_PROFILE',400);
      const original=kind==='profile'?await describe(n,source):null;
      if(original?.bundles.some(x=>x.id===ADMIN_BUNDLE))throw sourceBlocked('The recovery-only Hub admin bundle cannot be copied.');
      const plan=kind==='profile'?await readBootstrapSource(await profileDir(n,source),n.boot.PROFILE_PATCH_FILENAME):null;
      if(plan&&plan.seal!==expectedSeal)throw error('STALE_SOURCE');
      if(kind==='clean-dsh-bbff'&&!/^\d+\.\d+\.\d+$/.test(pin))throw error('BBFF_NOT_AVAILABLE');
      await mkdir(n.registry,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});await direct(n.registry,'dir');
      if((await readdir(n.registry)).some(k=>k.toLowerCase()===name.toLowerCase()))throw error('PROFILE_EXISTS');
      const dest=n.boot.resolveProfileDir(name,home);
      try{await mkdir(dest,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw error('PROFILE_EXISTS');throw e;}
      try{
        await direct(dest,'dir');n.boot.initProfile(dest,n.templates.web.bundles);
        if(plan?.patch||kind==='recovery')await writeFileAtomic(join(dest,n.boot.PROFILE_PATCH_FILENAME),plan?.patch??recoveryPatch);
        for(const spec of plan?.specs??(kind==='clean-dsh-bbff'?[`oh-my-bbff@${pin}`]:[]))await n.launcher(['plugin','--profile',name,'add',spec]);
        await mkdir(join(dest,'storages'),{mode:0o700});await direct(join(dest,'storages'),'dir');
        const effective=await n.launcher(['--profile',name,'--dump-config']);
        if(!/^- id: webserver\s*$/m.test(effective)||!/^- id: web-runtime\s*$/m.test(effective))throw error('PROFILE_READBACK_FAILED');
        const verified=await describe(n,name);
        if(!verified.isWeb||verified.bundles.some(x=>!x.enabled)||plan?.ids.some(id=>!verified.bundles.some(x=>x.id===id)))throw error('PROFILE_READBACK_FAILED');
        if(plan?.patch&&!plan.patch.equals(await readFile(join(dest,n.boot.PROFILE_PATCH_FILENAME))))throw error('PROFILE_READBACK_FAILED');
        const seal=kind==='recovery'||kind==='clean-dsh-bbff'?await bootstrapEscrowSeal(dest):(await readBootstrapSource(dest,n.boot.PROFILE_PATCH_FILENAME)).seal;
        const drift=original?{
          versions:original.bundles.filter(x=>verified.bundles.find(y=>x.id===y.id)?.version!==x.version).map(x=>x.id),
          order:JSON.stringify(original.bundles.map(x=>x.id))!==JSON.stringify(verified.bundles.map(x=>x.id))
        }:null;
        return JSON.stringify({name,seal,...(drift&&(drift.versions.length||drift.order)?{drift}:{})});
      }catch(cause){throw Object.assign(Error('The new profile could not be fully verified. Its files were preserved for local repair.',{cause}),{code:'PROFILE_READBACK_FAILED',status:409,partial:true});}
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-clean-host'&&argv.length===2){
      const homePatch=join(home,n.boot.PROFILE_PATCH_FILENAME);
      try{await direct(homePatch,'file');if(n.boot.loadOverlayPatches('Hub',homePatch).length)throw error('STOCK_NOT_PRISTINE');}
      catch(e){if(e.code!=='ENOENT')throw e;}
      return '';
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-recovery'&&argv.length===3){
      const dir=await profileDir(n,argv[2]), adminInstalled=await stockPackages(n,dir);
      if(await readFile(join(dir,n.boot.PROFILE_PATCH_FILENAME),'utf8')!==recoveryPatch)throw error('STOCK_NOT_PRISTINE');
      const root=join(dir,'storages');await direct(root,'dir');
      const homePatch=join(home,n.boot.PROFILE_PATCH_FILENAME);
      try{await direct(homePatch,'file');if(n.boot.loadOverlayPatches('Hub',homePatch).length)throw error('STOCK_NOT_PRISTINE');}
      catch(e){if(e.code!=='ENOENT')throw e;}
      return JSON.stringify({profileDir:dir,storageRoot:root,adminInstalled});
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-escrow-seal'&&argv.length===3)return bootstrapEscrowSeal(await profileDir(n,argv[2]));
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-escrow-check'&&argv.length===4){
      const dir=await profileDir(n,argv[2]);
      if(await bootstrapEscrowSeal(dir)!==argv[3])throw error('UNDO_CONFLICT');
      return '';
    }
    if(argv[0]==='profiles'&&argv[1]==='initialize'&&argv.length===4){
      const [, ,name,base]=argv;
      if(!isInstanceProfile(name)||Object.keys(n.templates).some(k=>k.toLowerCase()===name.toLowerCase()))throw error('PROFILE_EXISTS');
      const source=await profileDir(n,base), dest=n.boot.resolveProfileDir(name,home);
      const patchFile=join(source,n.boot.PROFILE_PATCH_FILENAME);
      let patch=null;
      try{if((await direct(patchFile,'file')).size>2**20)throw error('PROFILE_UNSAFE');patch=await readFile(patchFile);}
      catch(e){if(e.code!=='ENOENT')throw e;}
      if((await readdir(n.registry)).some(k=>k.toLowerCase()===name.toLowerCase()))throw error('PROFILE_EXISTS');
      // Atomic reservation. Unlike --from-default-profile, native initProfile
      // only fills absent files and cannot replace a concurrently created tree.
      try{await mkdir(dest,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw error('PROFILE_EXISTS');throw e;}
      await direct(dest,'dir');n.boot.initProfile(dest,n.templates.web.bundles);
      if(patch)await writeFileAtomic(join(dest,n.boot.PROFILE_PATCH_FILENAME),patch);
      return '';
    }
    if(argv[0]==='profiles'&&argv[1]==='memory-role'&&argv.length===3){
      const name=argv[2], dir=await profileDir(n,name,true), profile=await describe(n,name,true), worker=name===DREAMING_PROFILE;
      const id='oh-my-bbff-memory', role=worker?'dreaming':'interactive';
      if(!profile.isWeb||!profile.bundles.some(row=>row.id===id&&row.enabled)||profile.bundles.some(row=>row.id==='oh-my-bbff-scope'||worker&&!officialBundle(row.id)&&row.id!==id))throw error('MEMORY_ROLE_INCOMPATIBLE');
      const pkg=n.boot.resolveBundleDir('Hub',id,n.bin,dir), manifest=n.boot.readProfileManifest('Hub',pkg);
      const resolved=await realpath(pkg), exported=async (key,limit)=>{
        const spec=manifest.exports?.[key];
        if(typeof spec!=='string'||!/^\.\/(?:[\w-]+\/)*[\w.-]+$/.test(spec)||spec.split('/').some((p,i)=>i&&['.','..'].includes(p)))throw error('MEMORY_ROLE_INCOMPATIBLE');
        const path=join(resolved,spec), st=await lstat(path);
        if(!st.isFile()||st.isSymbolicLink()||st.size>limit||comparable(await realpath(path))!==comparable(path))throw error('MEMORY_ROLE_INCOMPATIBLE');
        return path;
      };
      await Promise.all([exported(`./${role}`,2**20),exported('./profile-persistence',2**20),...(worker?[exported('./resident-boundary',2**20)]:[])]);
      const patch=await readFile(await exported(`./${role}.patch.yml`,65536),'utf8');
      return JSON.stringify({sharedHome:manifest['oh-my-bbff']?.sharedHome===1,abi:manifest['oh-my-bbff']?.memoryRoleContract,patch,
        widgetsRouting:!worker&&widgetsSupportsRouting(profile.bundles.find(row=>row.id===WIDGETS_ROW))});
    }
    if(argv[0]==='profiles'&&argv[1]==='derivative-root'&&argv.length===4){
      const target=await profileDir(n,argv[2]);await profileDir(n,argv[3]);
      const storageRoot=join(target,'storages');
      await mkdir(storageRoot,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});await direct(storageRoot,'dir');
      return JSON.stringify({storageRoot,profileDir:target});
    }
    if(argv[0]==='profiles'&&argv[1]==='worker'&&argv.length===2)return JSON.stringify(await describe(n,DREAMING_PROFILE,true));
    if(argv[0]==='profiles'&&argv[1]==='stock'&&argv.length===3){
      const dir=await profileDir(n,argv[2]), adminInstalled=await stockPackages(n,dir);
      for(const p of [join(home,n.boot.PROFILE_PATCH_FILENAME),join(dir,n.boot.PROFILE_PATCH_FILENAME)]){
        try{await direct(p,'file');}catch(e){if(e.code==='ENOENT')continue;throw e;}
        // No expressions or inherited provider/app rows. The native patch
        // reader is the authority on the YAML file's semantics.
        if(n.boot.loadOverlayPatches('Hub',p).length)throw error('STOCK_NOT_PRISTINE');
      }
      return JSON.stringify({adminInstalled});
    }
    if(argv[0]==='plugin'&&argv[1]==='--profile'&&argv.length===5&&['add','remove'].includes(argv[3])){
      await profileDir(n,argv[2],true);
      if(argv[3]==='add'){
        if(!validatedSpec(argv[4]))throw error('INVALID_SPEC',400);
        if(argv[4].startsWith('file:'))await direct(resolve(argv[4].slice(5)),'file');
      }else if(!isBundle(argv[4])||officialBundle(argv[4]))throw error('INVALID_BUNDLE',400);
      return await n.launcher(argv);
    }
    if(argv[0]==='--profile'&&argv.length===3&&argv[2]==='--dump-config'){
      await profileDir(n,argv[1]);return await n.launcher(argv);
    }
    throw error('INVALID_PROFILE_COMMAND',400);
  };
}

function normalized(value){
  if(!Array.isArray(value?.profiles)||!Array.isArray(value.names)||value.names.some(x=>typeof x!=='string'))throw error('PROFILE_UNAVAILABLE',503);
  const names=new Set();
  for(const p of value.profiles){
    if(!isInstanceProfile(p?.name)||names.has(p.name.toLowerCase())||typeof p.isWeb!=='boolean'||!Array.isArray(p.bundles)||p.bundles.some(b=>!isBundle(b?.id)||b.version!==null&&!release.test(b.version??'')||typeof b.enabled!=='boolean'||b.spec!==null&&typeof b.spec!=='string')||new Set(p.bundles.map(x=>x.id)).size!==p.bundles.length)throw error('PROFILE_UNAVAILABLE',503);
    names.add(p.name.toLowerCase());
  }
  return value;
}
const signature=rows=>rows.map(({id,version,enabled,spec})=>[id,version,enabled,spec]);
const specFor=r=>r.spec?.startsWith('file:')?r.spec:r.version?`${r.id}@${r.version}`:r.spec;
const same=(a,b)=>a&&b&&a.version===b.version&&a.enabled===b.enabled&&specFor(a)===specFor(b);
const byId=rows=>new Map(rows.map(x=>[x.id,x]));
const deltaOf=(actual,base)=>{
  const a=byId(actual), b=byId(base);
  return {add:actual.filter(x=>!b.has(x.id)).map(x=>x.id),remove:base.filter(x=>!a.has(x.id)).map(x=>x.id),replace:actual.filter(x=>b.has(x.id)&&!same(x,b.get(x.id))).map(x=>x.id)};
};
const blankDelta=()=>({add:[],remove:[],replace:[]});
const deltaFor=meta=>meta?.delta??blankDelta();
const revision=p=>hash(signature(p.bundles));
// Store hashes, not package sources or local archive paths, in Hub lineage.
const bundleFacts=rows=>Object.fromEntries(rows.filter(r=>!officialBundle(r.id)).map(r=>[r.id,hash([r.version,r.enabled,specFor(r)])]));
function driftFor(p,meta){
  const expected=meta.compositionFacts;
  if(!expected||typeof expected!=='object'||Array.isArray(expected)||Object.entries(expected).some(([id,digest])=>!isBundle(id)||!/^[a-f0-9]{64}$/.test(digest)))
    return {state:'untracked',added:[],removed:[],changed:[]};
  const actual=bundleFacts(p.bundles), added=Object.keys(actual).filter(id=>!Object.hasOwn(expected,id)).sort(),
    removed=Object.keys(expected).filter(id=>!officialBundle(id)&&!Object.hasOwn(actual,id)).sort(),
    changed=Object.keys(actual).filter(id=>Object.hasOwn(expected,id)&&actual[id]!==expected[id]).sort();
  return {state:added.length||removed.length||changed.length?'changed':'clean',added,removed,changed};
}

export function recordProfileLineage(base,derived){
  if(!base?.isWeb||!derived?.isWeb||base.name===derived.name)throw error('BASE_UNAVAILABLE');
  return {derivedFrom:base.name,baseRevision:revision(base),baseBundles:base.bundles.map(b=>b.id),delta:deltaOf(derived.bundles,base.bundles),compositionFacts:bundleFacts(derived.bundles)};
}

export function profileManager({store,run,stopped,verifyOffline,attach,refresh=()=>{},workerStatus=()=>null,busy=()=>false,exclusive=fn=>fn(),liveGeneration=()=>null,editLive}){
  const plans=new Map(), snapshot=store.snapshot;
  const baseName=()=>snapshot().defaultWorkProfile;
  const inventory=async()=>{
    try{return normalized(JSON.parse(await run(['profiles','list'])));}
    catch(e){if(e.status)throw e;throw error('PROFILE_UNAVAILABLE',503);}
  };
  const current=(d,profile)=>d.profiles.find(x=>x.name===profile&&x.isWeb);
  const metaOf=key=>snapshot().profiles[key]??{};
  const publicRecord=(p,base)=>{
    const meta=metaOf(p.name), ownRevision=revision(p), role=p.name===DREAMING_PROFILE?'dreaming':p.name===snapshot().escapeProfile?'escape':'work';
    const derived=base&&meta.derivedFrom===base.name&&p.name!==base.name?base:null;
    const tracked=derived&&typeof meta.baseRevision==='string'&&/^[a-f0-9]{64}$/.test(meta.baseRevision)&&['add','remove','replace'].every(k=>Array.isArray(meta.delta?.[k]));
    const baseRevision=tracked?meta.baseRevision:null, delta=derived?(tracked?meta.delta:deltaOf(p.bundles,derived.bundles)):blankDelta();
    const sync=!derived?'not-applicable':!tracked?'untracked':baseRevision===revision(derived)?'current':'available';
    return {profile:p.name,role,revision:hash([ownRevision,meta]),derivedFrom:derived?.name??null,baseRevision,sync,busy:busy(p.name),delta};
  };
  const existing=(inv,key)=>{const p=current(inv,key);if(!p)throw error('NOT_FOUND',404);return p;};
  async function selected(inv,key){
    if(key!==DREAMING_PROFILE)return existing(inv,key);
    if(!workerStatus())throw error('NOT_FOUND',404);
    const p=JSON.parse(await run(['profiles','worker']));
    if(p?.name!==key||!p.isWeb||!Array.isArray(p.bundles)||p.bundles.some(b=>!isBundle(b.id)))throw error('PROFILE_UNAVAILABLE',503);
    return p;
  }
  const base=(inv)=>current(inv,baseName());
  const registry=(inv)=>({revision:hash([baseName(),inv.names.slice().sort(),inv.profiles.map(p=>[p.name,revision(p),metaOf(p.name)])]),baseProfile:base(inv)?.name??null,profiles:inv.profiles.filter(p=>p.isWeb).map(p=>{
    const {delta,...record}=publicRecord(p,base(inv));return record;
  })});
  function check(inv,key,expected,p=existing(inv,key)){
    const r=publicRecord(p,base(inv));
    if(r.revision!==expected)throw error('STALE_REVISION');
    if(r.role==='escape')throw error('PROTECTED_PROFILE');
    return {native:p,record:r};
  }
  async function proveStopped(key){if(!stopped(key)||!await verifyOffline(key))throw error('PROFILE_MUST_STOP');}
  async function composition(key){
    if(key===DREAMING_PROFILE)return selected(null,key);
    const dump=await run(['--profile',key,'--dump-config']);
    if(!/^- id: webserver\s*$/m.test(dump)||!/^- id: web-runtime\s*$/m.test(dump))throw error('PROFILE_READBACK_FAILED');
    const p=existing(await inventory(),key);
    if(p.bundles.some(r=>!r.enabled))throw error('PROFILE_READBACK_FAILED');
    return p;
  }
  async function setMeta(key,fields){await store.mutate(s=>{s.profiles[key]={...s.profiles[key],...fields};});}
  async function clearActivation(key,generation){
    if(metaOf(key).pendingActivation?.generation!==generation)return;
    await store.mutate(s=>{
      const meta=s.profiles[key];if(meta?.pendingActivation?.generation!==generation)return;
      delete meta.pendingActivation;
      if(meta.pendingRestart?.generation===generation)delete meta.pendingRestart;
    });
  }
  const shownMarker=(marker,key,p)=>marker?.generation===liveGeneration(key)&&p.bundles.some(b=>b.id===marker.bundle&&b.version===marker.version)?marker:null;
  async function install(key,row){if(row.id===ADMIN_BUNDLE)throw error('PROTECTED_PROFILE');const spec=specFor(row);if(!validatedSpec(spec))throw error('PROFILE_SPEC_UNAVAILABLE');await run(['plugin','--profile',key,'add',spec]);}
  function planChanges(inv,key,expected){
    const b=base(inv), {native:p,record:r}=check(inv,key,expected);
    if(!b||r.derivedFrom!==b.name)throw error('BASE_UNAVAILABLE');
    if(r.sync==='untracked')throw error('BASELINE_UNAVAILABLE');
    const {delta}=r, a=byId(p.bundles), source=byId(b.bundles), mine=new Set([...delta.add,...delta.replace]), tombstones=new Set(delta.remove);
    const next=new Map([...source].filter(([id])=>!tombstones.has(id)&&!mine.has(id)));
    const conflicts=[];
    for(const id of mine){if(a.has(id))next.set(id,a.get(id));else conflicts.push({id,code:'DELTA_MISSING'});}
    for(const id of delta.add)if(source.has(id)&&!same(source.get(id),a.get(id)))conflicts.push({id,code:'BASE_DELTA_CONFLICT'});
    for(const r of next.values())if(!officialBundle(r.id)&&!same(r,a.get(r.id))&&!validatedSpec(specFor(r)))conflicts.push({id:r.id,code:'PROFILE_SPEC_UNAVAILABLE'});
    const add=[...next.keys()].filter(id=>!a.has(id)), remove=[...a.keys()].filter(id=>!next.has(id)), replace=[...next].filter(([id,x])=>a.has(id)&&!same(x,a.get(id))).map(([id,x])=>({id,fromVersion:a.get(id).version,toVersion:x.version}));
    return {changes:{fromBaseRevision:r.baseRevision,toBaseRevision:revision(b),add,remove,replace,conflicts,canApply:!conflicts.length&&stopped(key)},next};
  }
  return {
    clearActivation,
    async seedBaselines(){
      const before=snapshot(), missing=(s,k)=>Object.hasOwn(s.instances??{},k)&&k!==s.escapeProfile&&!s.profiles[k]?.compositionFacts&&!s.profiles[k]?.unverified&&!s.profiles[k]?.awaitingIsolation;
      if(!Object.keys(before.instances??{}).some(k=>missing(before,k)))return;
      const discovered=(await inventory()).profiles.filter(p=>p.isWeb&&missing(before,p.name)&&p.bundles.every(b=>b.version&&b.enabled));
      if(discovered.length)await store.mutate(s=>{for(const p of discovered)if(missing(s,p.name))s.profiles[p.name]={...s.profiles[p.name],compositionFacts:bundleFacts(p.bundles)};});
    },
    async list(){
      const list=registry(await inventory()), worker=workerStatus();
      if(worker)list.profiles.push({profile:DREAMING_PROFILE,role:'dreaming',status:worker.status,desired:worker.desired,busy:busy(DREAMING_PROFILE),lastError:worker.lastError});
      return list;
    },
    async inspect(key){
      const privateWorker=key===DREAMING_PROFILE, inv=privateWorker?null:await inventory(), p=await selected(inv,key), r=publicRecord(p,inv?base(inv):null);
      return {...r,drift:driftFor(p,metaOf(key)),pendingActivation:shownMarker(metaOf(key).pendingActivation,key,p),pendingRestart:shownMarker(metaOf(key).pendingRestart,key,p),bundles:p.bundles.map(({id,version,enabled})=>({id,version,enabled,source:officialBundle(id)?'native':r.derivedFrom?([...r.delta.add,...r.delta.replace].includes(id)?'delta':'base'):'delta'})),models:r.role==='escape'?'native-default':'hub-managed',can:{editBundles:r.role!=='escape'&&!r.busy&&(stopped(key)||!privateWorker&&!!editLive&&!!liveGeneration(key)),removeBundles:r.role!=='escape'&&!r.busy&&stopped(key),previewSync:r.sync==='available'&&!r.busy}};
    },
    async prepareCreate({profile,fromBase,expectedRevision}){
      if(!isInstanceProfile(profile)||profile.toLowerCase()==='hub')throw error('INVALID_PROFILE',400);
      const inv=await inventory();
      if([...inv.names,...Object.keys(snapshot().instances)].some(k=>k.toLowerCase()===profile.toLowerCase()))throw error('PROFILE_EXISTS');
      const b=base(inv);
      if(!b||b.name!==fromBase)throw error('BASE_UNAVAILABLE');
      if(registry(inv).revision!==expectedRevision)throw error('STALE_REVISION');
      return ()=>exclusive(async()=>{
        const latest=await inventory();if([...latest.names,...Object.keys(snapshot().instances)].some(k=>k.toLowerCase()===profile.toLowerCase()))throw error('PROFILE_EXISTS');
        if(registry(latest).revision!==expectedRevision)throw error('STALE_REVISION');
        const source=base(latest);
        await run(['profiles','initialize',profile,source.name]);
        await setMeta(profile,{unverified:true,derivedFrom:source.name,baseRevision:revision(source),delta:blankDelta()});
        for(const r of source.bundles.filter(x=>!officialBundle(x.id)))await install(profile,r);
        const p=await composition(profile), d=deltaOf(p.bundles,source.bundles);
        if(d.add.length||d.remove.length||d.replace.length)throw error('PROFILE_READBACK_FAILED');
        await store.mutate(s=>{s.profiles[profile].unverified=false;s.profiles[profile].createdByHub=true;s.profiles[profile].baseBundles=source.bundles.map(b=>b.id);s.profiles[profile].compositionFacts=bundleFacts(p.bundles);s.instances[profile]=newInstance();});
        await attach(profile);refresh();
      });
    },
    async prepareBundle(key,{action,spec,bundleId,expectedRevision,liveOnly=false}){
      if(action==='add'&&!validatedSpec(spec)||action==='remove'&&(!isBundle(bundleId)||officialBundle(bundleId)))throw error('INVALID_SPEC',400);
      if(!['add','remove'].includes(action))throw error('BAD_REQUEST',400);
      if(action==='add'){
        const id=spec.startsWith('file:')?(await readNpmArchive(spec).catch(()=>{throw error('NATIVE_ARCHIVE_UNVERIFIED');})).manifest?.name:registrySpec.exec(spec)?.[1];
        if(id===ADMIN_BUNDLE)throw error('PROTECTED_PROFILE');
      }
      const worker=key===DREAMING_PROFILE;
      const inventoryForEdit=()=>worker?Promise.resolve({profiles:[]}):inventory();
      const first=await inventoryForEdit();check(first,key,expectedRevision,await selected(first,key));
      const generation=action==='add'&&!worker&&!stopped(key)&&editLive?liveGeneration(key):null;
      if(liveOnly&&!generation)throw error('NATIVE_PROFILE_CHANGED');
      if(!generation)await proveStopped(key);
      const readback=async(inv,p,live)=>{
        const changed=live?existing(await inventory(),key):await composition(key), current=byId(changed.bundles), b=base(inv), old=byId(p.bundles);
        const changedIds=[...new Set([...current.keys(),...old.keys()])].filter(id=>!current.has(id)||!old.has(id)||!same(current.get(id),old.get(id)));
        const requestedId=live?.bundle??(action==='add'?registrySpec.exec(spec)?.[1]:bundleId);
        if(live&&(current.get(requestedId)?.version!==live.version||live.application==='unchanged'&&changedIds.length))throw error('PROFILE_READBACK_FAILED');
        if(action==='remove'&&(current.has(bundleId)||changedIds.some(id=>id!==bundleId))||action==='add'&&(requestedId?!current.has(requestedId)||changedIds.some(id=>id!==requestedId):changedIds.length!==1||!current.has(changedIds[0])))throw error('PROFILE_READBACK_FAILED');
        const updated=deltaFor(metaOf(key)), added=new Set(updated.add), removed=new Set(updated.remove), replaced=new Set(updated.replace);
        const inherited=new Set(metaOf(key).baseBundles??b?.bundles.map(x=>x.id)??[]);
        for(const id of changedIds){if(!current.has(id)){added.delete(id);replaced.delete(id);if(inherited.has(id))removed.add(id);}else{removed.delete(id);(inherited.has(id)?replaced:added).add(id);}}
        if(!worker&&live?.application!=='unchanged'){
          const marker=live?{bundle:requestedId,version:live.version,generation}:null;
          const recorded=metaOf(key).compositionFacts??bundleFacts(p.bundles), facts=bundleFacts(changed.bundles);
          const nextFacts={...recorded};for(const id of changedIds){if(Object.hasOwn(facts,id))nextFacts[id]=facts[id];else delete nextFacts[id];}
          await setMeta(key,{unverified:false,compositionFacts:nextFacts,...(metaOf(key).derivedFrom?{delta:{add:[...added],remove:[...removed],replace:[...replaced]}}:{}),
            pendingActivation:marker,pendingRestart:live?.application==='restart-required'?marker:null});
        }
        return publicRecord(changed,b).revision;
      };
      return async()=>{
        if(!generation)return exclusive(async()=>{
          const inv=await inventoryForEdit(), {native:p}=check(inv,key,expectedRevision,await selected(inv,key));
          await proveStopped(key);
          if(action==='remove'&&!p.bundles.some(x=>x.id===bundleId))throw error('NOT_FOUND',404);
          if(!worker)await setMeta(key,{unverified:true});
          await run(['plugin','--profile',key,action,action==='add'?spec:bundleId]);
          await readback(inv,p,null);
        });
        const {inv,p}=await exclusive(async()=>{
          const inv=await inventoryForEdit(), {native:p}=check(inv,key,expectedRevision,await selected(inv,key));
          if(generation!==liveGeneration(key))throw error('NATIVE_PROFILE_CHANGED');
          if(metaOf(key).pendingRestart?.generation===generation)throw error('NATIVE_PLUGIN_RESTART_PENDING');
          return {inv,p};
        });
        let revision;
        const onSaved=live=>exclusive(async()=>{
          if(generation!==liveGeneration(key))throw error('NATIVE_PROFILE_CHANGED');
          revision=await readback(inv,p,live);
        });
        // The HTTP action queue owns this profile, not the entire fleet,
        // while native package installation or fiber readback awaits I/O.
        const live=await editLive(key,{spec,onSaved},generation);
        if(revision===undefined)await onSaved(live);
        if(generation!==liveGeneration(key))throw error('NATIVE_PROFILE_CHANGED');
        if(live.application==='applied')await clearActivation(key,generation);
        if(live.application==='restart-required')return {...live,generation,revision};
        return live;
      };
    },
    async previewSync(key,expected){
      const inv=await inventory(), {changes}=planChanges(inv,key,expected), planId=randomUUID(), expiresAt=Date.now()+120_000;
      for(const [id,p] of plans)if(p.expiresAt<Date.now())plans.delete(id);
      if(plans.size>=128)throw error('ACTION_PENDING');
      plans.set(planId,{key,expected,expiresAt,changes});return {planId,expiresAt,...changes};
    },
    async prepareSync(key,planId){
      const plan=plans.get(planId);if(!plan||plan.key!==key||plan.expiresAt<Date.now())throw error('STALE_PLAN');
      await proveStopped(key);
      return ()=>exclusive(async()=>{
        plans.delete(planId);if(plan.expiresAt<Date.now())throw error('STALE_PLAN');
        const inv=await inventory();let trial;
        try{trial=planChanges(inv,key,plan.expected);}catch(e){if(e.code==='STALE_REVISION')throw error('STALE_PLAN');throw e;}
        if(hash(trial.changes)!==hash(plan.changes)||!trial.changes.canApply)throw error('STALE_PLAN');
        await proveStopped(key);await setMeta(key,{unverified:true});
        const {changes,next}=trial;
        for(const id of changes.remove)await run(['plugin','--profile',key,'remove',id]);
        for(const id of [...changes.add,...changes.replace.map(x=>x.id)])await install(key,next.get(id));
        const p=await composition(key), have=byId(p.bundles);
        if(have.size!==next.size||[...next].some(([id,b])=>!same(b,have.get(id))))throw error('PROFILE_READBACK_FAILED');
        await setMeta(key,{unverified:false,baseRevision:changes.toBaseRevision,baseBundles:base(inv).bundles.map(x=>x.id),compositionFacts:bundleFacts(p.bundles)});
      });
    }
  };
}
