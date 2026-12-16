import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,realpath} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {partitionPaths,vetPartitionPath} from './migrate-storages.mjs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {isMap,isScalar,isSeq,parse as parseYaml,parseDocument} from 'yaml';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {DREAMING_PROFILE,isInstanceProfile,newInstance} from './state.mjs';
import {entryPath} from './launch.mjs';
import {WIDGETS_ROW,widgetsSupportsRouting} from './foreign-routing.mjs';
import {ADMIN_BUNDLE,verifyAdminPackage} from './admin-provision.mjs';
import {bootstrapPinsFor} from './model-catalogue.mjs';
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
const copyRoot="ctx.get('profileContext').dir + '/storages'";
const recoveryPatch=`- id: storage-json\n  config:\n    root: !!js ${copyRoot}\n`;
// Persist only these two rows. The managed overlay still proves the effective
// root and supplies the compatible interactive Memory role. A manual copy
// must not instantiate the legacy Resident before Web is ever started.
function planCopyPatch(bytes,{newCopy=false}={}){
  const text=bytes.toString('utf8');
  if(!Buffer.from(text).equals(bytes))throw error('COPY_STORAGE_UNVERIFIED');
  const doc=parseDocument(text,{strict:true,uniqueKeys:true,keepSourceTokens:true});
  if(doc.errors.length||!isSeq(doc.contents)||doc.warnings.some(w=>!w.message.includes('tag:yaml.org,2002:js')))throw error('COPY_STORAGE_UNVERIFIED');
  try{doc.toJS({maxAliasCount:0});}catch{throw error('COPY_STORAGE_UNVERIFIED');}
  const seq=doc.contents, rows=seq.items.filter(isMap);
  const storage=rows.findLast(r=>r.get('id')==='storage-json');
  const memory=rows.findLast(r=>r.get('id')==='oh-my-bbff-memory');
  const root=storage?.getIn(['config','root'],true), own=isScalar(root)&&root.tag==='tag:yaml.org,2002:js'&&root.value===copyRoot&&storage.get('disabled')!==true;
  if(own&&memory?.get('disabled')===true)return bytes;
  // Never replace an existing copy's explicitly changed storage root.
  if(storage&&!own&&!newCopy)throw error('COPY_STORAGE_OVERRIDE_CONFLICT');
  let at, add;
  if(seq.flow){
    at=seq.items.length?seq.items.at(-1).range[1]:seq.srcToken?.end?.find(x=>x.type==='flow-seq-end')?.offset;
    const rows=[];
    if(!own)rows.push(`{ id: storage-json, config: { root: !!js ${JSON.stringify(copyRoot)} } }`);
    if(memory?.get('disabled')!==true)rows.push('{ id: oh-my-bbff-memory, disabled: true }');
    add=(seq.items.length?', ':'')+rows.join(', ');
  }else{
    at=seq.range[1];
    const endline=text.includes('\r\n')?'\r\n':'\n', block=(own?'':recoveryPatch)+(memory?.get('disabled')===true?'':'- id: oh-my-bbff-memory\n  disabled: true\n');
    add=(at&&!text.slice(0,at).endsWith('\n')?endline:'')+block.replaceAll('\n',endline);
  }
  if(!Number.isSafeInteger(at))throw error('COPY_STORAGE_UNVERIFIED');
  return Buffer.from(text.slice(0,at)+add+text.slice(at));
}
function proveCopyStorage(dump){
  const row=dump.split(/^(?=- id: )/m).find(section=>/^- id: storage-json\s*$/m.test(section));
  if(!row?.split(/\r?\n/).includes(`    root: !!js ${copyRoot}`)||/^  disabled: true/m.test(row))throw error('COPY_STORAGE_UNVERIFIED');
}

/** Browser text cannot choose argv, the DSH installation, cwd, or an env key.
 * `profiles` is an adapter protocol (DSH rc.2 has no profile-list CLI);
 * only plugin add/remove and composition inspection invoke the native CLI. */
export function nativeProfileRunner({home,entry,dshNode=process.execPath,env=process.env}){
  // app-boot owns native libraries as well as configuration parsing. A Hub
  // on an older carrier must not import those libraries into its own process.
  if(comparable(resolve(dshNode))!==comparable(resolve(process.execPath))){
    const worker=fileURLToPath(new URL('./native-profile-worker.mjs',import.meta.url));
    return async argv=>new Promise((complete,reject)=>{
      const child=execFile(dshNode,[worker,home,entry??env.DSH_BIN??''],{cwd:home,env,windowsHide:true,timeout:argv[1]==='runtime-identity'?8000:120000,maxBuffer:8*1024*1024},(failure,stdout)=>{
        if(failure){reject(error('NATIVE_PROFILE_PROBE_FAILED'));return;}
        let wire;try{wire=JSON.parse(stdout);}catch{reject(error('NATIVE_PROFILE_PROBE_FAILED'));return;}
        if(wire?.ok===true&&typeof wire.value==='string'){complete(wire.value);return;}
        if(wire?.error&&typeof wire.error.message==='string'){
          const {cause,...facts}=wire.error;reject(Object.assign(Error(facts.message),facts,cause?{cause}:{}));return;
        }
        reject(error('NATIVE_PROFILE_PROBE_FAILED'));
      });
      child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(argv));
    });
  }
  let native;
  async function load(){
    const bin=await entryPath(entry??env.DSH_BIN), req=createRequire(bin);
    const boot=await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href);
    const {PROFILE_TEMPLATES}=await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-official-bundles')).href);
    const registry=join(home,boot.PROFILES_DIR);await direct(registry,'dir').catch(e=>{if(e.code!=='ENOENT')throw e;});
    const launcher=async args=>{
      const mutatesPackage=args[0]==='plugin'&&args[1]==='--profile'&&['add','remove'].includes(args[3]);
      const childEnv=mutatesPackage?await profilePackageEnv(boot.resolveProfileDir(args[2],home),env):env;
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
      rows.push({id,version:release.test(info?.version??'')?info.version:null,enabled,sharedHome:info?.['oh-my-bbff']?.sharedHome===1,spec:typeof spec==='string'?spec:null});
    }
    return {name,isWeb:fixed.every(x=>bundles.includes(x)),bundles:rows};
  }
  function bundleLayer(n,dir,packageName){
    const packageDir=n.boot.resolveBundleDir('Hub',packageName,n.bin,dir), info=n.boot.readProfileManifest('Hub',packageDir);
    const patchPaths=n.boot.bundlePatchPaths(packageDir,info.dsh.bundle);
    // DSH's read-only resolver needs the actual ordered inserts, not just
    // package locations. Do not use loadProfileDirectory: it can rewrite the manifest.
    return {packageName,packageDir,patchPaths,patches:patchPaths.flatMap(path=>n.boot.loadOverlayPatches('Hub',path))};
  }
  function profileResolution(n,dir,name,layers,bundles){
    const patchPath=join(dir,n.boot.PROFILE_PATCH_FILENAME);
    return n.boot.createRuntimeResolution({installAnchor:n.installAnchor(),home,profile:{name,dir,layers,patchPath,
      patches:n.boot.loadOptionalPatches('Hub',patchPath)??[],skippedBundles:bundles.filter(x=>!x.enabled).map(x=>({packageName:x.id,reason:'Bundle did not verify'}))}});
  }
  async function capabilityManifest(n,dir,profile,id){
    const declared=profile.bundles.find(x=>x.id===id);
    if(declared&&!declared.enabled)throw error('COMPOSITION_UNVERIFIED');
    const layers=profile.bundles.filter(x=>x.enabled).map(({id})=>bundleLayer(n,dir,id));
    const resolution=await profileResolution(n,dir,profile.name,layers,profile.bundles);
    const chosen=resolution.entries.find(x=>x.name===id);
    const root=chosen?.packageDir??(declared?n.boot.resolveBundleDir('Hub',id,n.bin,dir):null);
    return root?n.boot.readProfileManifest('Hub',root):null;
  }
  async function stockPackages(n,dir){
    const m=n.boot.readProfileManifest('Hub',dir), selected=m.dsh?.profile?.bundles, deps=Object.keys(m.dependencies??{}), bare=n.templates.web.bundles;
    if(JSON.stringify(selected)===JSON.stringify(bare)&&!deps.length)return false;
    if(JSON.stringify(selected)!==JSON.stringify([...bare,ADMIN_BUNDLE])||deps.length!==1||deps[0]!==ADMIN_BUNDLE)throw error('STOCK_NOT_PRISTINE');
    try{return await verifyAdminPackage(await realpath(n.boot.resolveBundleDir('Hub',ADMIN_BUNDLE,n.bin,dir)));}
    catch{throw error('ADMIN_BUNDLE_UNVERIFIED');}
  }
  return async argv=>{
    const n=await (native??=load().catch(e=>{native=null;throw e;}));
    if(argv[0]==='profiles'&&argv.length===2){
      if(argv[1]==='runtime-release')return (await n.launcher(['--version'])).trim();
      if(argv[1]==='runtime-identity')return JSON.stringify({exe:await realpath(process.execPath),entry:n.bin,release:n.boot.readProfileManifest('Hub',resolve(n.installAnchor(),'..')).version,node:process.version});
    }
    if(argv[0]==='profiles'&&argv[1]==='custody-layout'&&argv.length===3){
      const target=argv[2], stock=n.templates.web?.bundles;
      if(!isInstanceProfile(target)||target.toLowerCase()==='web'||!Array.isArray(stock))throw error('PROFILE_UNSAFE');
      return JSON.stringify({profiles:n.registry,source:n.boot.resolveProfileDir('web',home),target:n.boot.resolveProfileDir(target,home),patch:n.boot.PROFILE_PATCH_FILENAME,stock});
    }
    if(argv[0]==='profiles'&&argv[1]==='custody-init'&&argv.length===3){
      const stage=argv[2], root=dirname(stage), stock=n.templates.web?.bundles;
      if(basename(stage)!=='web'||dirname(root)!==partitionPaths(home).meta||!/^\.bbff-web-[\dTZ-]+-[a-f\d]{64}$/.test(basename(root))||!Array.isArray(stock))throw error('PROFILE_UNSAFE');
      n.boot.initProfile(await vetPartitionPath(home,stage,{required:true}),stock);
      return '';
    }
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
        const layer=bundleLayer(n,dir,bundle.id);
        layers.push(layer);
        for(const p of layer.patchPaths){
          const f=await lstat(p);if(!f.isFile()||f.isSymbolicLink()||f.size>16*1024*1024)throw error('COMPOSITION_UNVERIFIED');
          hashes.push(createHash('sha256').update(await readFile(p)).digest('hex'));
        }
      }
      const resolution=await profileResolution(n,dir,name,layers,bundles);
      return JSON.stringify({bundles:bundles.map(({id,version,enabled})=>({id,version,enabled})),bundleLayers:hashes,
        versions:Object.fromEntries([...bundles.map(x=>[x.id,x.version]),...resolution.entries.map(x=>[x.name,x.version??null])])});
    }
    if(argv[0]==='profiles'&&argv[1]==='widgets-routing'&&argv.length===3){
      const name=argv[2], dir=await profileDir(n,name,true), profile=await describe(n,name,true);
      const meta=await capabilityManifest(n,dir,profile,WIDGETS_ROW);
      return JSON.stringify({widgetsRouting:widgetsSupportsRouting(meta&&{enabled:true,version:meta.version}),widgetsInstalled:!!meta,foreignSessionRoutingNoRevisionRestore:meta?.['oh-my-bbff']?.foreignSessionRoutingNoRevisionRestore===1});
    }
    if(argv[0]==='profiles'&&argv[1]==='dreaming-archive-capability'&&argv.length===3){
      const name=argv[2], dir=await profileDir(n,name,true), profile=await describe(n,name,true);
      const meta=await capabilityManifest(n,dir,profile,'oh-my-bbff-memory');
      return JSON.stringify(meta?.bbff?.dreamingArchivePolicy===1);
    }
    if(argv[0]==='profiles'&&argv[1]==='dreaming-archive-base'&&argv.length>=3){
      await profileDir(n,argv[2]);
      return n.launcher(['--profile',argv[2],...argv.slice(3).flatMap(p=>['--patch',p]),'--dump-config']);
    }
    if(argv[0]==='profiles'&&argv[1]==='capabilities'&&argv.length===3){
      const p=await describe(n,argv[2],true);
      return JSON.stringify(p.bundles.filter(r=>r.enabled&&/^oh-my-bbff(?:-|$)/.test(r.id)).map(({id,sharedHome})=>({id,sharedHome})));
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-source-stamp'&&argv.length===3){
      return await bootstrapSourceStamp(await profileDir(n,argv[2]),n.boot.PROFILE_PATCH_FILENAME);
    }
    if(argv[0]==='profiles'&&['bootstrap-source','switch-source'].includes(argv[1])&&argv.length===3){
      const dir=await profileDir(n,argv[2]);
      const profile=await describe(n,argv[2]);
      if(!profile.isWeb)throw sourceBlocked('The source is not a verified native Web profile.');
      const admin=profile.bundles.find(x=>x.id===ADMIN_BUNDLE);
      if(admin){
        if(argv[1]!=='switch-source'||argv[2]!=='web')throw sourceBlocked('The recovery-only Hub admin bundle cannot be copied.');
        await verifyAdminPackage(await realpath(n.boot.resolveBundleDir('Hub',ADMIN_BUNDLE,n.bin,dir)));
      }
      const {seal}=await readBootstrapSource(dir,n.boot.PROFILE_PATCH_FILENAME);
      return JSON.stringify({seal,...(admin?{admin:true}:{})});
    }
    async function verifyCreated(name,{isolated=false,source=null}={}){
      const dir=await profileDir(n,name), first=(await readBootstrapSource(dir,n.boot.PROFILE_PATCH_FILENAME)).seal;
      await direct(join(dir,'storages'),'dir');
      const dump=await n.launcher(['--profile',name,'--dump-config']);
      if(!/^- id: webserver\s*$/m.test(dump)||!/^- id: web-runtime\s*$/m.test(dump))throw error('PROFILE_WEB_LAYERS_MISSING');
      const verified=await describe(n,name);
      if(!verified.isWeb||verified.bundles.some(x=>!x.enabled))throw error('PROFILE_BUNDLES_UNVERIFIED');
      if(source){
        const original=await describe(n,source), changes=compareBundles(verified.bundles,original.bundles);
        if(!original.isWeb||changes.add.length||changes.remove.length||changes.replace.length)throw error('PROFILE_BUNDLES_UNVERIFIED');
      }
      if(isolated)proveCopyStorage(dump);
      if((await readBootstrapSource(dir,n.boot.PROFILE_PATCH_FILENAME)).seal!==first)throw error('STALE_SOURCE');
      return {name,seal:first};
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-adopt'&&[4,5].includes(argv.length)&&isInstanceProfile(argv[2])&&['partitioned','isolated'].includes(argv[3])&&(argv.length===4||isInstanceProfile(argv[4])))return JSON.stringify(await verifyCreated(argv[2],{isolated:argv[3]==='isolated',source:argv[4]}));
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-create'&&argv.length===7){
      const [, ,name,kind,source,expectedSeal,pin]=argv;
      const switchCopy=kind==='switch-copy', localCopy=kind==='isolated-copy', copy=kind==='profile'||switchCopy||localCopy;
      if(!isInstanceProfile(name)||!['profile','isolated-copy','switch-copy','clean-dsh','clean-dsh-bbff','recovery'].includes(kind)||Object.keys(n.templates).some(k=>k.toLowerCase()===name.toLowerCase()))throw error('INVALID_PROFILE',400);
      const original=copy?await describe(n,source):null;
      const sourceDir=copy?await profileDir(n,source):null;
      const plan=copy?await readBootstrapSource(sourceDir,n.boot.PROFILE_PATCH_FILENAME):null;
      if(original?.bundles.some(x=>x.id===ADMIN_BUNDLE)){
        if(!switchCopy||source!=='web')throw sourceBlocked('The recovery-only Hub admin bundle cannot be copied.');
        await verifyAdminPackage(await realpath(n.boot.resolveBundleDir('Hub',ADMIN_BUNDLE,n.bin,sourceDir)));
        original.bundles=original.bundles.filter(x=>x.id!==ADMIN_BUNDLE);
        plan.bundles=plan.bundles.filter(id=>id!==ADMIN_BUNDLE);
        const at=plan.ids.indexOf(ADMIN_BUNDLE);if(at>=0){plan.ids.splice(at,1);plan.specs.splice(at,1);}
      }
      if(switchCopy&&plan.patch){
        const id='bbff-hub-admin-mcp', text=plan.patch.toString('utf8');
        const doc=parseDocument(text,{strict:true,uniqueKeys:true,customTags:tags=>tags});
        const rows=(doc.contents?.items??[]).filter(r=>isMap(r)&&r.get('id')===id);
        let patch=text;
        for(const row of rows.reverse()){
          const start=text.lastIndexOf('\n',row.range[0]-1)+1;
          if(!/^\s*-\s*$/.test(text.slice(start,row.range[0])))throw sourceBlocked('Hub admin configuration is not a separable top-level patch row.',[id]);
          patch=patch.slice(0,start)+patch.slice(row.range[2]);
        }
        if(patch.includes(id)||patch.includes(ADMIN_BUNDLE))throw sourceBlocked('An indirect Hub admin configuration cannot be separated from the Web patch.',[id]);
        plan.patch=Buffer.from(patch);
      }
      let installs=plan?.specs;
      if(switchCopy){
        if(source!=='web'||!original?.isWeb||original.bundles.some(b=>!b.enabled||!b.version))throw sourceBlocked('The Web template has unresolved installed bundle versions.');
        // Native pnpm preferences can grant build execution. Do not copy a
        // source policy or silently drop approvals that were used by Web.
        const config=join(sourceDir,'pnpm-workspace.yaml'), st=await direct(config,'file');
        if(st.size>65536)throw sourceBlocked('Web’s pnpm build policy could not be verified.');
        const workspace=parseYaml(await readFile(config,'utf8'));
        if(Object.keys(workspace??{}).some(k=>['allowBuilds','onlyBuiltDependencies','onlyBuiltDependenciesFile','ignoredBuiltDependencies','neverBuiltDependencies','dangerouslyAllowAllBuilds'].includes(k)))throw sourceBlocked('Review Web’s native pnpm build approvals before using Copy and reset.');
        installs=plan.specs.map((spec,i)=>{
          const id=plan.ids[i], row=original.bundles.find(b=>b.id===id);
          if(!row?.version||!row.enabled)throw sourceBlocked('Web has a dependency that is not a verified installed bundle.',[id]);
          if(spec.startsWith('file:')){
            if(!row.spec?.startsWith('file:'))throw sourceBlocked('The selected package source cannot be verified.',[id]);
            return spec;
          }
          if(spec.includes('@npm:'))throw sourceBlocked('A registry alias cannot be safely copied as an exact native bundle.',[id]);
          return `${id}@${row.version}`;
        });
      }
      if(plan&&plan.seal!==expectedSeal)throw error('STALE_SOURCE');
      if(kind==='clean-dsh-bbff'&&bootstrapPinsFor((await n.launcher(['--version'])).trim())?.umbrella!==pin)throw error('BOOTSTRAP_RUNTIME_UNVERIFIED');
      await mkdir(n.registry,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});await direct(n.registry,'dir');
      if((await readdir(n.registry)).some(k=>k.toLowerCase()===name.toLowerCase()))throw error('PROFILE_EXISTS');
      const dest=n.boot.resolveProfileDir(name,home);
      try{await mkdir(dest,{mode:0o700});}catch(e){if(e.code==='EEXIST')throw error('PROFILE_EXISTS');throw e;}
      let step='initialize';
      try{
        await direct(dest,'dir');n.boot.initProfile(dest,n.templates.web.bundles);
        const patchFile=join(dest,n.boot.PROFILE_PATCH_FILENAME);
        const patch=localCopy?planCopyPatch(plan.patch??await readFile(patchFile),{newCopy:true}):plan?.patch??(kind==='recovery'?Buffer.from(recoveryPatch):null);
        if(patch)await writeFileAtomic(patchFile,patch);
        step='install';
        for(const spec of installs??(kind==='clean-dsh-bbff'?[`oh-my-bbff@${pin}`]:[]))await n.launcher(['plugin','--profile',name,'add',spec]);
        // Native install writes the package graph, but also reorders the
        // profile layer list. Preserve the verified source order and shipped
        // layers that have no separate dependency declaration.
        step='manifest';
        if(plan){const copied=n.boot.readProfileManifest('Hub',dest);n.boot.writeProfileManifest(dest,{...copied,dsh:{...copied.dsh,profile:{...copied.dsh.profile,bundles:plan.bundles}}});}
        step='storage';
        if(!switchCopy){await mkdir(join(dest,'storages'),{mode:0o700});await direct(join(dest,'storages'),'dir');}
        step='dump-config';
        const effective=await n.launcher(['--profile',name,'--dump-config']);
        if(!/^- id: webserver\s*$/m.test(effective)||!/^- id: web-runtime\s*$/m.test(effective))throw error('PROFILE_WEB_LAYERS_MISSING');
        step='installed-bundles';
        const verified=await describe(n,name);
        if(!verified.isWeb||verified.bundles.some(x=>!x.enabled)||plan?.ids.some(id=>!verified.bundles.some(x=>x.id===id))||kind==='clean-dsh-bbff'&&!verified.bundles.some(x=>x.id==='oh-my-bbff'&&x.version===pin&&x.enabled))throw error('PROFILE_BUNDLES_UNVERIFIED');
        step='patch-readback';
        if(patch&&!patch.equals(await readFile(patchFile)))throw error('PROFILE_PATCH_CHANGED');
        if(localCopy)proveCopyStorage(effective);
        step='destination-seal';
        const seal=kind==='recovery'||kind==='clean-dsh-bbff'?await bootstrapEscrowSeal(dest):(await readBootstrapSource(dest,n.boot.PROFILE_PATCH_FILENAME)).seal;
        const delta=original?compareBundles(verified.bundles,original.bundles):null;
        const drift=delta&&(delta.add.length||delta.remove.length||delta.replace.length)?{...delta,versions:delta.replace,order:false}:null;
        if(switchCopy&&(drift||!await readBootstrapSource(sourceDir,n.boot.PROFILE_PATCH_FILENAME).then(x=>x.seal===expectedSeal)))throw error('STALE_SOURCE');
        return JSON.stringify({name,seal,...(drift?{drift}:{})});
      }catch(cause){throw Object.assign(Error('The new profile could not be fully verified. Its files were preserved for local repair.',{cause}),{code:'PROFILE_READBACK_FAILED',status:409,partial:true,step});}
    }
    if(argv[0]==='profiles'&&argv[1]==='copy-patch'&&(argv.length===4&&argv[3]==='check'||argv.length===5&&argv[3]==='repair')){
      const name=argv[2];if(name==='web')throw error('PROTECTED_PROFILE');
      const dir=await profileDir(n,name), file=join(dir,n.boot.PROFILE_PATCH_FILENAME);
      const read=async()=>{if((await direct(file,'file')).size>2**20)throw error('COPY_STORAGE_UNVERIFIED');return readFile(file);};
      const stamp=bytes=>createHash('sha256').update(bytes).digest('hex');
      if(argv[3]==='check'){const bytes=await read();return JSON.stringify({ready:planCopyPatch(bytes).equals(bytes),stamp:stamp(bytes)});}
      return withFileLock(file,async()=>{
        const before=await read(), next=planCopyPatch(before);
        if(next.equals(before))return '{"repaired":false}';
        if(stamp(before)!==argv[4])throw error('STALE_SOURCE');
        const homePatch=join(home,n.boot.PROFILE_PATCH_FILENAME);
        try{await direct(homePatch,'file');if(n.boot.loadOverlayPatches('Hub',homePatch).length)throw error('COPY_STORAGE_UNVERIFIED');}
        catch(e){if(e.code!=='ENOENT')throw e;}
        if(!before.equals(await read()))throw error('STALE_SOURCE');
        await writeFileAtomic(file,next);
        if(!next.equals(await read()))throw error('COPY_STORAGE_UNVERIFIED');
        proveCopyStorage(await n.launcher(['--profile',name,'--dump-config']));
        return '{"repaired":true}';
      });
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-clean-host'&&argv.length===2){
      const homePatch=join(home,n.boot.PROFILE_PATCH_FILENAME);
      try{await direct(homePatch,'file');if(n.boot.loadOverlayPatches('Hub',homePatch).length)throw error('STOCK_NOT_PRISTINE');}
      catch(e){if(e.code!=='ENOENT')throw e;}
      return '';
    }
    if(argv[0]==='profiles'&&argv[1]==='bootstrap-recovery'&&argv.length===3){
      const dir=await profileDir(n,argv[2]), adminVersion=await stockPackages(n,dir), adminInstalled=!!adminVersion;
      if(await readFile(join(dir,n.boot.PROFILE_PATCH_FILENAME),'utf8')!==recoveryPatch)throw error('STOCK_NOT_PRISTINE');
      const root=join(dir,'storages');await direct(root,'dir');
      const homePatch=join(home,n.boot.PROFILE_PATCH_FILENAME);
      try{await direct(homePatch,'file');if(n.boot.loadOverlayPatches('Hub',homePatch).length)throw error('STOCK_NOT_PRISTINE');}
      catch(e){if(e.code!=='ENOENT')throw e;}
      return JSON.stringify({profileDir:dir,storageRoot:root,adminInstalled,...(adminInstalled?{adminVersion}:{})});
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
      const dir=await profileDir(n,argv[2]), adminVersion=await stockPackages(n,dir), adminInstalled=!!adminVersion;
      for(const p of [join(home,n.boot.PROFILE_PATCH_FILENAME),join(dir,n.boot.PROFILE_PATCH_FILENAME)]){
        try{await direct(p,'file');}catch(e){if(e.code==='ENOENT')continue;throw e;}
        // No expressions or inherited provider/app rows. The native patch
        // reader is the authority on the YAML file's semantics.
        if(n.boot.loadOverlayPatches('Hub',p).length)throw error('STOCK_NOT_PRISTINE');
      }
      return JSON.stringify({adminInstalled,...(adminInstalled?{adminVersion}:{})});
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
const specFor=r=>r.spec?.startsWith('file:')?r.spec:r.version?`${r.id}@${r.version}`:r.spec;
// Compare the installed version together with its normalised dependency
// source. Registry version selectors with the same resolved pin are equal;
// local tarball paths and aliases remain distinct sources.
const bundleIdentity=r=>[r.version,r.enabled,r.spec===null?null:r.spec?.startsWith('npm:')?r.spec:specFor(r)];
const same=(a,b)=>!!a&&!!b&&hash(bundleIdentity(a))===hash(bundleIdentity(b));
const byId=rows=>new Map(rows.map(x=>[x.id,x]));
function diffFacts(actual,baseline){
  const ids=Object.keys(actual).sort(), prior=Object.keys(baseline).sort();
  return {add:ids.filter(id=>!Object.hasOwn(baseline,id)),remove:prior.filter(id=>!Object.hasOwn(actual,id)),replace:ids.filter(id=>Object.hasOwn(baseline,id)&&actual[id]!==baseline[id])};
}
const changed=d=>d.add.length+d.remove.length+d.replace.length>0;
const bundleFacts=(rows,{excludeCore=false}={})=>Object.fromEntries(rows.filter(r=>!excludeCore||!officialBundle(r.id)).map(r=>[r.id,hash(bundleIdentity(r))]).sort(([a],[b])=>a.localeCompare(b)));
export const compareBundles=(actual,baseline)=>diffFacts(bundleFacts(actual),bundleFacts(baseline));
const deltaOf=compareBundles;
const blankDelta=()=>({add:[],remove:[],replace:[]});
const deltaFor=meta=>meta?.delta??blankDelta();
const revision=p=>hash(bundleFacts(p.bundles));
const compositionFacts=rows=>bundleFacts(rows,{excludeCore:true});
const validFacts=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.entries(value).every(([id,digest])=>isBundle(id)&&/^[a-f0-9]{64}$/.test(digest));
function driftFor(p,meta){
  const expected=meta.compositionFacts;
  if(!validFacts(expected))return {state:'untracked',added:[],removed:[],changed:[]};
  const d=diffFacts(compositionFacts(p.bundles),Object.fromEntries(Object.entries(expected).filter(([id])=>!officialBundle(id))));
  return {state:changed(d)?'changed':'clean',added:d.add,removed:d.remove,changed:d.replace};
}
function templateDifference(profile,base,meta){
  const before=byId(profile.bundles), source=byId(base.bundles), next=new Map(before), tracked=validFacts(meta.inheritedFacts);
  const raw=deltaFor(meta), overrides=Object.fromEntries(['add','remove','replace'].map(k=>[k,Array.isArray(raw[k])?raw[k]:[]]));
  for(const [id,b] of source){
    if(officialBundle(id)||id===ADMIN_BUNDLE)continue;
    const actual=before.get(id);
    if(tracked&&overrides.remove.includes(id))continue;
    if(actual&&[...overrides.add,...overrides.replace].includes(id))continue;
    if(tracked&&actual&&Object.hasOwn(meta.inheritedFacts,id)&&hash(bundleIdentity(actual))!==meta.inheritedFacts[id])continue;
    next.set(id,b);
  }
  if(tracked)for(const [id,b] of before){
    if(officialBundle(id)||id===ADMIN_BUNDLE||id==='oh-my-bbff-memory'||source.has(id)||[...overrides.add,...overrides.replace].includes(id))continue;
    if(Object.hasOwn(meta.inheritedFacts,id)&&hash(bundleIdentity(b))===meta.inheritedFacts[id])next.delete(id);
  }
  const d=compareBundles([...next.values()],profile.bundles), replace=d.replace.map(id=>({id,fromVersion:before.get(id).version,toVersion:next.get(id).version}));
  const details=[...d.add.map(id=>({action:'add',id,fromVersion:null,toVersion:next.get(id).version})),...replace.map(x=>({action:'update',...x})),...d.remove.map(id=>({action:'remove',id,fromVersion:before.get(id).version,toVersion:null}))];
  return {next,add:d.add,remove:d.remove,replace,details,baseline:tracked?'tracked':'conservative',...(tracked?{}:{notice:'No plugins will be removed because an original inheritance record is unavailable.'})};
}
export function recordProfileLineage(base,derived,{trackInheritance=false}={}){
  if(!base?.isWeb||!derived?.isWeb||base.name===derived.name)throw error('BASE_UNAVAILABLE');
  const d=deltaOf(derived.bundles,base.bundles), inherited=base.bundles.filter(b=>same(b,byId(derived.bundles).get(b.id)));
  return {derivedFrom:base.name,baseRevision:revision(base),baseBundles:base.bundles.map(b=>b.id),delta:d,compositionFacts:compositionFacts(derived.bundles),...(trackInheritance?{inheritedFacts:bundleFacts(inherited)}:{})};
}

export function profileManager({store,run,stopped,verifyOffline,attach,reservePort=()=>null,refresh=()=>{},workerStatus=()=>null,busy=()=>false,exclusive=fn=>fn(),liveGeneration=()=>null,editLive}){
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
    const incomplete=meta.unverified===true&&!Object.hasOwn(snapshot().instances,p.name);
    const derived=base&&meta.derivedFrom===base.name&&p.name!==base.name?base:null;
    const diff=derived?templateDifference(p,derived,meta):null;
    const baseRevision=meta.baseRevision??null, delta=derived?(meta.delta??deltaOf(p.bundles,derived.bundles)):blankDelta();
    const sync=!diff?'not-applicable':diff.details.length?'available':'current';
    return {profile:p.name,label:typeof meta.label==='string'?meta.label:null,role,revision:hash([ownRevision,meta]),derivedFrom:derived?.name??null,baseRevision,sync,incomplete,busy:busy(p.name),delta};
  };
  const orphan=(inv,key)=>inv.names.includes(key)&&metaOf(key).unverified===true&&!Object.hasOwn(snapshot().instances,key)?{name:key,bundles:[],isWeb:false}:null;
  const existing=(inv,key)=>{const p=current(inv,key)??orphan(inv,key);if(!p)throw error('NOT_FOUND',404);return p;};
  async function selected(inv,key){
    if(key!==DREAMING_PROFILE)return existing(inv,key);
    if(!workerStatus())throw error('NOT_FOUND',404);
    const p=JSON.parse(await run(['profiles','worker']));
    if(p?.name!==key||!p.isWeb||!Array.isArray(p.bundles)||p.bundles.some(b=>!isBundle(b.id)))throw error('PROFILE_UNAVAILABLE',503);
    return p;
  }
  const base=(inv)=>current(inv,baseName());
  function localSources(inv){
    const rows=new Map();
    for(const p of inv.profiles)for(const r of p.bundles){
      if(r.id===ADMIN_BUNDLE||!r.enabled||!r.version||!r.spec)continue;
      const spec=specFor(r);if(!validatedSpec(spec))continue;
      const sourceId=hash([r.id,r.version,spec]);
      if(!rows.has(sourceId))rows.set(sourceId,{id:r.id,version:r.version,spec,sourceId,profiles:[]});
      rows.get(sourceId).profiles.push(p.name);
    }
    return [...rows.values()].sort((a,b)=>a.id.localeCompare(b.id)||a.version.localeCompare(b.version)||a.sourceId.localeCompare(b.sourceId));
  }
  const registry=(inv)=>({revision:hash([baseName(),inv.names.slice().sort(),inv.profiles.map(p=>[p.name,revision(p),metaOf(p.name)])]),baseProfile:base(inv)?.name??null,profiles:[...inv.profiles.filter(p=>p.isWeb),...inv.names.filter(key=>!current(inv,key)).map(key=>orphan(inv,key)).filter(Boolean)].map(p=>{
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
    const {next,...changes}=templateDifference(p,b,metaOf(key)), a=byId(p.bundles), conflicts=[];
    for(const x of next.values())if(!officialBundle(x.id)&&!same(x,a.get(x.id))&&!validatedSpec(specFor(x)))conflicts.push({id:x.id,code:'PROFILE_SPEC_UNAVAILABLE'});
    const generation=editLive&&!stopped(key)?liveGeneration(key):null;
    return {changes:{...changes,fromBaseRevision:r.baseRevision,toBaseRevision:revision(b),conflicts,canApply:!!changes.details.length&&!conflicts.length&&(stopped(key)||!!generation)},next,generation};
  }
  return {
    clearActivation,
    async seedBaselines(){
      const before=snapshot(), missing=(s,k)=>Object.hasOwn(s.instances??{},k)&&k!==s.escapeProfile&&!s.profiles[k]?.compositionFacts&&!s.profiles[k]?.unverified&&!s.profiles[k]?.awaitingIsolation;
      if(!Object.keys(before.instances??{}).some(k=>missing(before,k)))return;
      const discovered=(await inventory()).profiles.filter(p=>p.isWeb&&missing(before,p.name)&&p.bundles.every(b=>b.version&&b.enabled));
      if(discovered.length)await store.mutate(s=>{for(const p of discovered)if(missing(s,p.name))s.profiles[p.name]={...s.profiles[p.name],compositionFacts:compositionFacts(p.bundles)};});
    },
    async list(){
      const list=registry(await inventory()), worker=workerStatus();
      if(worker)list.profiles.push({profile:DREAMING_PROFILE,role:'dreaming',status:worker.status,desired:worker.desired,busy:busy(DREAMING_PROFILE),lastError:worker.lastError});
      return list;
    },
    async localBundles(key){
      const inv=await inventory();const p=await selected(inv,key);if(p.name===snapshot().escapeProfile)throw error('PROTECTED_PROFILE');
      return {items:localSources(inv).map(({spec,...row})=>row)};
    },
    async resolveLocalBundle(sourceId){
      if(typeof sourceId!=='string'||!/^[a-f0-9]{64}$/.test(sourceId))throw error('INVALID_SPEC',400);
      const selected=localSources(await inventory()).find(r=>r.sourceId===sourceId);
      if(!selected)throw error('LOCAL_BUNDLE_CHANGED');return selected.spec;
    },
    async setLabel(key,{label,expectedRevision}){
      if(label!==null&&(typeof label!=='string'||!label.trim()||label.length>64||/[\x00-\x1f\x7f]/.test(label)))throw error('INVALID_LABEL',400);
      return exclusive(async()=>{
        const inv=await inventory(), {record}=check(inv,key,expectedRevision);
        if(record.role!=='work'||!Object.hasOwn(snapshot().instances??{},key))throw error('PROTECTED_PROFILE');
        await store.mutate(s=>{
          if(!Object.hasOwn(s.instances,key))throw error('NOT_FOUND',404);
          const meta=s.profiles[key]??={};if(label===null)delete meta.label;else meta.label=label.trim();
        });
        return {profile:await this.inspect(key)};
      });
    },
    async inspect(key){
      const privateWorker=key===DREAMING_PROFILE, inv=privateWorker?null:await inventory(), p=await selected(inv,key), r=publicRecord(p,inv?base(inv):null);
      return {...r,drift:driftFor(p,metaOf(key)),pendingActivation:shownMarker(metaOf(key).pendingActivation,key,p),pendingRestart:shownMarker(metaOf(key).pendingRestart,key,p),bundles:p.bundles.map(({id,version,enabled})=>({id,version,enabled,source:officialBundle(id)?'native':r.derivedFrom?([...r.delta.add,...r.delta.replace].includes(id)?'delta':'base'):'delta'})),models:r.role==='escape'?'native-default':'hub-managed',can:{renameLabel:r.role==='work'&&Object.hasOwn(snapshot().instances??{},key),reuseLocalBundle:!r.incomplete&&r.role!=='escape',editBundles:!r.incomplete&&r.role!=='escape'&&!r.busy&&(stopped(key)||!privateWorker&&!!editLive&&!!liveGeneration(key)),removeBundles:!r.incomplete&&r.role!=='escape'&&!r.busy&&stopped(key),previewSync:r.sync==='available'&&!r.busy}};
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
        const allocation=await reservePort(profile,{kind:'profile',profile:source.name});
        await run(['profiles','initialize',profile,source.name]);
        await setMeta(profile,{unverified:true,derivedFrom:source.name,baseRevision:revision(source),delta:blankDelta()});
        for(const r of source.bundles.filter(x=>!officialBundle(x.id)))await install(profile,r);
        const p=await composition(profile), d=deltaOf(p.bundles,source.bundles);
        if(d.add.length||d.remove.length||d.replace.length)throw error('PROFILE_READBACK_FAILED');
        await store.mutate(s=>{s.profiles[profile].unverified=false;s.profiles[profile].createdByHub=true;s.profiles[profile].baseBundles=source.bundles.map(b=>b.id);s.profiles[profile].compositionFacts=bundleFacts(p.bundles);s.instances[profile]=newInstance({publicPort:allocation?.port??null});});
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
          const recorded=metaOf(key).compositionFacts??compositionFacts(p.bundles), facts=compositionFacts(changed.bundles);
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
      const inv=await inventory(), {changes,generation}=planChanges(inv,key,expected), planId=randomUUID(), expiresAt=Date.now()+120_000;
      for(const [id,p] of plans)if(p.expiresAt<Date.now())plans.delete(id);
      if(plans.size>=128)throw error('ACTION_PENDING');
      plans.set(planId,{key,expected,expiresAt,changes,generation});return {planId,expiresAt,...changes};
    },
    async prepareSync(key,planId){
      const plan=plans.get(planId);if(!plan||plan.key!==key||plan.expiresAt<Date.now()||!plan.changes.canApply)throw error('STALE_PLAN');
      if(!plan.generation)await proveStopped(key);
      const admit=async()=>{
        plans.delete(planId);if(plan.expiresAt<Date.now())throw error('STALE_PLAN');
        const inv=await inventory();let trial;
        try{trial=planChanges(inv,key,plan.expected);}catch(e){if(e.code==='STALE_REVISION')throw error('STALE_PLAN');throw e;}
        if(trial.generation!==plan.generation||hash(trial.changes)!==hash(plan.changes)||!trial.changes.canApply)throw error('STALE_PLAN');
        return {inv,trial};
      };
      const readSyncBack=async(p,inv,changes)=>{
        const b=base(inv);
        const old=metaOf(key), next={baseRevision:changes.toBaseRevision,baseBundles:b.bundles.map(x=>x.id),compositionFacts:compositionFacts(p.bundles)};
        // An old "base contained id" hint is not evidence of inheritance.
        if(validFacts(old.inheritedFacts)){
          const facts={...old.inheritedFacts}, by=byId(p.bundles);
          for(const x of changes.details){if(x.action==='remove')delete facts[x.id];else if(by.has(x.id))facts[x.id]=hash(bundleIdentity(by.get(x.id)));}
          next.inheritedFacts=facts;
        }
        await setMeta(key,{...next,unverified:false});
      };
      if(!plan.generation)return ()=>exclusive(async()=>{
        const {inv,trial:{changes,next}}=await admit();await proveStopped(key);await setMeta(key,{unverified:true});
        for(const id of changes.remove)await run(['plugin','--profile',key,'remove',id]);
        for(const id of [...changes.add,...changes.replace.map(x=>x.id)])await install(key,next.get(id));
        const p=await composition(key);if(changed(compareBundles(p.bundles,[...next.values()])))throw error('PROFILE_READBACK_FAILED');
        await readSyncBack(p,inv,changes);
      });
      return async()=>{
        const {inv,trial:{changes,next,generation}}=await exclusive(admit);
        if(metaOf(key).pendingRestart?.generation===generation)throw error('NATIVE_PLUGIN_RESTART_PENDING');
        let expected=byId(existing(inv,key).bundles), last=null;
        for(const change of changes.details){
          if(generation!==liveGeneration(key))throw error('NATIVE_PROFILE_CHANGED');
          const isRemove=change.action==='remove', target=next.get(change.id), candidate=new Map(expected);
          if(isRemove)candidate.delete(change.id);else candidate.set(change.id,target);
          const observed=await inventory();
          if(changed(compareBundles(existing(observed,key).bundles,[...expected.values()]))||revision(base(observed))!==changes.toBaseRevision)throw error('STALE_PLAN');
          const onSaved=async saved=>await exclusive(async()=>{
            if(generation!==liveGeneration(key))throw error('NATIVE_PROFILE_CHANGED');
            const p=existing(await inventory(),key);
            if(changed(compareBundles(p.bundles,[...candidate.values()])))throw error('PROFILE_READBACK_FAILED');
            await readSyncBack(p,inv,{...changes,details:[change]});
            const marker=isRemove?null:{bundle:change.id,version:target.version,generation};
            await setMeta(key,{pendingActivation:marker,pendingRestart:saved.application==='restart-required'?marker:null});
            expected=candidate;
          });
          last=await editLive(key,isRemove?{remove:change.id,onSaved}:{spec:specFor(target),onSaved},generation);
          if(expected!==candidate)await onSaved(last);
          if(last.application==='restart-required')return last; // a new preview is required for any remaining edit
          if(last.application==='applied')await clearActivation(key,generation);
        }
        return last;
      };
    }
  };
}
