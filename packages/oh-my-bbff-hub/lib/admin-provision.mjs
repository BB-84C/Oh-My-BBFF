import {createHash} from 'node:crypto';
import {lstat,mkdir,readFile,realpath,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {withFileLock,writeFileAtomic} from './atomic.mjs';
import {ADMIN_CREDENTIAL,ADMIN_GRANT_FILE,authenticateAdminGrant,issueAdminGrant} from './mcp/index.mjs';

export const ADMIN_BUNDLE='oh-my-bbff-hub-admin';
export const ADMIN_VERSION='0.1.0';
const basename=`${ADMIN_BUNDLE}-${ADMIN_VERSION}.tgz`;
const digest='0c3481bff9f0cb561d6c4ad33c860446f745cfcb13fe9458c67e0c1dba71fad4';
const members={'package.json':'873eeeb0f429fdc7ce0db9e1813f8228ffbadebeac4d9ce53062d3b480ec3202','cordis.patch.yml':'8ef9bfd3683c98835ae46b7bcf840932b93d7c349046db1aebeea97d9b2f0974'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const packaged=fileURLToPath(new URL(`../admin-dist/${basename}`,import.meta.url));
const installFile=paths=>join(paths.auth,'admin-escape-v1.json');
export const adminGrantPath=paths=>join(paths.auth,ADMIN_GRANT_FILE);
const fault=()=>Object.assign(Error('The Hub admin bundle or its local credential could not be verified.'),{code:'ADMIN_BUNDLE_UNVERIFIED',status:409});

async function bytes(file,limit){
  const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>limit||await realpath(file)!==file)throw fault();
  return readFile(file);
}
async function readJson(file){try{return JSON.parse(await bytes(file,8192));}catch(e){if(e.code==='ENOENT')return null;throw e;}}
export async function adminGrant(paths){
  const grant=await readJson(adminGrantPath(paths));
  if(grant&&!(grant.version===1&&/^[a-f0-9-]{36}$/i.test(grant.id??'')&&/^[a-f0-9]{64}$/.test(grant.tokenSha256??'')&&Object.keys(grant).length===3))throw fault();
  return grant;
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
    if(stored){if(!authenticateAdminGrant(stored,existing))throw fault();return stored;}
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
  for(const [name,expected] of Object.entries(members))if(hash(await bytes(join(dir,name),8192))!==expected)throw fault();
}
export async function refreshAdminOptOut(paths,profile,installed,credentials){
  const marker=await readJson(installFile(paths));
  if(marker?.profile===profile&&!installed){await removeAdminGrant(paths,credentials);return true;}
  return false;
}
export async function provisionAdminEscape({paths,profile,kind='stock',run}){
  if(!await adminGrant(paths))return false;
  const markerPath=installFile(paths), marker=await readJson(markerPath);
  const before=JSON.parse(await run(['profiles',kind,profile]));
  if(marker&&marker.profile===profile&&!before.adminInstalled)return false; // user explicitly removed it
  if(!before.adminInstalled){
    const data=await bytes(packaged,8192);if(hash(data)!==digest)throw fault();
    const cached=join(paths.auth,basename);
    let existing;try{existing=await bytes(cached,8192);}catch(e){if(e.code!=='ENOENT')throw e;}
    if(existing&&hash(existing)!==digest)throw fault();
    if(!existing)await writeFileAtomic(cached,data);
    await run(['plugin','--profile',profile,'add','file:'+cached.replaceAll('\\','/')]);
    if(!JSON.parse(await run(['profiles',kind,profile])).adminInstalled)throw fault();
  }
  if(marker?.profile!==profile)await writeFileAtomic(markerPath,JSON.stringify({version:1,profile})+'\n');
  return true;
}

// Only used on the verified escape bundle. Native row config is whole-value.
export async function adminPortOverride({paths,profile,kind,run,port}){
  if(port===3079||!await adminGrant(paths))return null;
  if(!JSON.parse(await run(['profiles',kind,profile])).adminInstalled)return null;
  return `- id: bbff-hub-admin-mcp\n  config:\n    transport: streamable-http\n    serverName: hub-admin\n    url: 'http://127.0.0.1:${port}/mcp'\n    headers:\n      Authorization: 'Bearer \${credential:${ADMIN_CREDENTIAL}}'\n    expandTemplates: true\n    failOnStartupError: false\n    startupTimeoutMs: 1200\n    reconnect:\n      enabled: false\n`;
}
