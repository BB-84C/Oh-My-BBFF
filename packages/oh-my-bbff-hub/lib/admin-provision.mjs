import {createHash} from 'node:crypto';
import {lstat,mkdir,readFile,realpath,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {ADMIN_CREDENTIAL,ADMIN_GRANT_FILE,authenticateAdminGrant,issueAdminGrant} from './mcp/index.mjs';
import {bootstrapPinsFor} from './model-catalogue.mjs';

export const ADMIN_BUNDLE='oh-my-bbff-hub-admin';
const catalogue=Object.freeze({
  '0.1.2':Object.freeze({version:'0.1.2',digest:'a01a9acc8908b09d7a24d9537bb0a02bf43b50d8a8e75e043ff22629c44da8d3',
    members:Object.freeze({'package.json':'9f926a90148fdd279bee86b170670532f85131afcbd801eb0ec51b5fc4ef6252','cordis.patch.yml':'7a166609876d7c10d03e16a1afe4a3d219f9634a19c1601dca4c142a6a9503e4'})}),
  '1.2.0':Object.freeze({version:'1.2.0',digest:'b25500ecb63edb48bd112bb7b187fbd6e352ec1f92471cfce593c23565329c5e',
    members:Object.freeze({'package.json':'7015231299c9999f67f5fe8844a1abfc8d70d3ed5fe16dc3d50ac70f1b03d80c','cordis.patch.yml':'7a166609876d7c10d03e16a1afe4a3d219f9634a19c1601dca4c142a6a9503e4'})})
});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const installFile=paths=>join(paths.auth,'admin-escape-v1.json');
export const adminGrantPath=paths=>join(paths.auth,ADMIN_GRANT_FILE);
const fault=()=>Object.assign(Error('The Hub admin bundle or its local credential could not be verified.'),{code:'ADMIN_BUNDLE_UNVERIFIED',status:409});
const sha=/^[a-f0-9]{64}$/;
function verifiedPin(catalog,version){
  const row=Object.hasOwn(catalog,version)?catalog[version]:null;
  if(!row||row.version!==version||!sha.test(row.digest??'')||Object.keys(row.members??{}).length!==2||!['package.json','cordis.patch.yml'].every(k=>sha.test(row.members[k]??'')))throw fault();
  return row;
}
export function adminBundlePin(release,pins=catalogue){return verifiedPin(pins,bootstrapPinsFor(release)?.admin);}
const runtimeRelease=run=>run(['profiles','runtime-release']);
const setupCauses=Object.freeze({
  state:'could not read the saved Hub state',
  credentials:'the native DSH credentials service is unavailable',
  running:'the escape instance is not stopped',
  stock:'the escape profile did not pass the stock composition check',
  optOut:'could not verify the recorded admin opt-out',
  writers:'could not verify the escape profile has no competing DSH writer',
  grant:'could not verify or write the native admin credential and grant',
  artifact:'the embedded administrator archive did not match its pinned bytes',
  cache:'could not verify the private cache copy of the administrator archive',
  install:'the native DSH package install did not succeed',
  verify:'native readback did not verify the installed administrator bundle',
  receipt:'could not save the administrator bundle installation receipt'
});
export function adminSetupWarning(stage,error){
  const reason=Object.hasOwn(setupCauses,stage)?setupCauses[stage]:'could not verify optional escape provisioning';
  // Codes convey the failing precondition without paths, argv or secrets.
  const code=typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{1,72}$/.test(error.code)?` (${error.code})`:'';
  return `Hub is available. The optional escape management bundle was not provisioned: ${reason}${code}.`;
}


async function bytes(file,limit,{installedMember=false}={}){
  const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||!installedMember&&st.nlink!==1||st.size>limit||await realpath(file)!==file)throw fault();
  return readFile(file);
}
async function readJson(file){try{return JSON.parse(await bytes(file,8192));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
export async function adminGrant(paths){
  const grant=await readJson(adminGrantPath(paths));
  if(grant&&!(grant.version===1&&/^[a-f0-9-]{36}$/i.test(grant.id??'')&&/^[a-f0-9]{64}$/.test(grant.tokenSha256??'')&&Object.keys(grant).length===3))throw fault();
  return grant;
}
/** A completed grant can be checked without taking a write lock or reissuing it. */
export async function hasVerifiedAdminGrant(paths,credentials){
  const saved=await adminGrant(paths);
  if(!saved)return false;
  const existing=(await credentials.resolve(ADMIN_CREDENTIAL))?.value;
  return !!authenticateAdminGrant(saved,existing);
}
async function privateAuth(paths){
  await mkdir(paths.auth,{recursive:true,mode:0o700});const st=await lstat(paths.auth);
  if(!st.isDirectory()||st.isSymbolicLink()||await realpath(paths.auth)!==paths.auth)throw fault();
}
export async function ensureAdminGrant(paths,credentials){
  if(!credentials?.resolve||!credentials?.set)return null;
  await privateAuth(paths);const file=adminGrantPath(paths);
  return withFileLock(file,async()=>{
    const stored=await adminGrant(paths), existing=(await credentials.resolve(ADMIN_CREDENTIAL))?.value;
    if(stored&&existing){if(!authenticateAdminGrant(stored,existing))throw fault();return stored;}
    if(existing)throw fault(); // do not overwrite an unrelated credential, or trust env
    const {token,grant}=issueAdminGrant();
    await credentials.set(ADMIN_CREDENTIAL,token);
    try{await writeFileAtomic(file,JSON.stringify(grant)+'\n');}
    catch(e){await credentials.unset?.(ADMIN_CREDENTIAL);throw e;}
    return grant;
  });
}
export async function removeAdminGrant(paths,credentials){
  const file=adminGrantPath(paths);
  if(!await adminGrant(paths))return;
  return withFileLock(file,async()=>{
    const grant=await adminGrant(paths);if(!grant)return;
    // Disable server access before any fallible credential cleanup.
    await unlink(file);
    const existing=(await credentials?.resolve?.(ADMIN_CREDENTIAL))?.value;
    if(authenticateAdminGrant(grant,existing))await credentials?.unset?.(ADMIN_CREDENTIAL);
  });
}
export async function verifyAdminPackage(dir){
  // pnpm may hardlink these members to its same-volume content store.
  // Admit only the exact pinned bytes in the resolved native package root.
  const manifest=await bytes(join(dir,'package.json'),8192,{installedMember:true});
  let pkg;try{pkg=JSON.parse(manifest);}catch{throw fault();}
  if(pkg?.name!==ADMIN_BUNDLE)throw fault();
  const {members}=verifiedPin(catalogue,pkg.version);
  if(hash(manifest)!==members['package.json']||hash(await bytes(join(dir,'cordis.patch.yml'),8192,{installedMember:true}))!==members['cordis.patch.yml'])throw fault();
  return pkg.version;
}
export async function refreshAdminOptOut(paths,profile,installed,credentials){
  const marker=await readJson(installFile(paths));
  if(marker?.profile===profile&&!installed){await removeAdminGrant(paths,credentials);return true;}
  return false;
}
export async function provisionAdminEscape({paths,profile,kind='stock',run,release,step=()=>{},replaceVerifiedSource=false}){
  if(!await adminGrant(paths))return false;
  const markerPath=installFile(paths), marker=await readJson(markerPath);
  const before=JSON.parse(await run(['profiles',kind,profile]));
  if(marker&&marker.profile===profile&&!before.adminInstalled&&!replaceVerifiedSource)return false; // user explicitly removed it
  step('artifact');
  const observed=await runtimeRelease(run), {version,digest}=adminBundlePin(observed);
  if(release!==undefined&&release!==observed||before.adminInstalled&&before.adminVersion!==version)throw fault();
  if(!before.adminInstalled){
    const basename=`${ADMIN_BUNDLE}-${version}.tgz`, packaged=fileURLToPath(new URL(`../admin-dist/${basename}`,import.meta.url));
    // pnpm can hardlink installed Hub files on the same volume. This read
    // permits hardlinks only for the exact pinned distributed artifact.
    const data=await bytes(packaged,8192,{installedMember:true});if(hash(data)!==digest)throw fault();
    step('cache');const cached=join(paths.auth,basename);
    let existing;try{existing=await bytes(cached,8192);}catch(e){if(e.code!=='ENOENT')throw e;}
    if(existing&&hash(existing)!==digest)throw fault();
    if(!existing)await writeFileAtomic(cached,data);
    if(hash(await bytes(cached,8192))!==digest)throw fault();
    step('install');if(await runtimeRelease(run)!==observed)throw fault();
    await run(['plugin','--profile',profile,'add','file:'+cached.replaceAll('\\','/')]);
    step('verify');const after=JSON.parse(await run(['profiles',kind,profile]));if(after.adminInstalled!==true||after.adminVersion!==version||await runtimeRelease(run)!==observed)throw fault();
  }
  step('receipt');if(marker?.profile!==profile)await writeFileAtomic(markerPath,JSON.stringify({version:1,profile})+'\n');
  return true;
}

export async function uninstallEscapeAdmin({paths,profile,kind,run,credentials,stopAndProve}){
  const present=profile?JSON.parse(await run(['profiles',kind,profile])).adminInstalled:false;
  if(!present&&!await adminGrant(paths))return false;
  if(!credentials?.resolve||!credentials?.unset)throw fault();
  if(present){
    await stopAndProve(profile);
    await run(['plugin','--profile',profile,'remove',ADMIN_BUNDLE]);
    if(JSON.parse(await run(['profiles',kind,profile])).adminInstalled)throw fault();
  }
  await removeAdminGrant(paths,credentials);return true;
}

// Only used on the verified escape bundle. Native row config is whole-value.
export async function adminPortOverride({paths,profile,kind,run,port}){
  if(port===3079||!await adminGrant(paths))return null;
  if(!JSON.parse(await run(['profiles',kind,profile])).adminInstalled)return null;
  return `- id: bbff-hub-admin-mcp\n  config:\n    transport: streamable-http\n    serverName: hub-admin\n    url: 'http://127.0.0.1:${port}/mcp'\n    headers:\n      Authorization: 'Bearer \${credential:${ADMIN_CREDENTIAL}}'\n    expandTemplates: true\n    failOnStartupError: false\n    startupTimeoutMs: 1200\n    reconnect:\n      enabled: false\n`;
}
