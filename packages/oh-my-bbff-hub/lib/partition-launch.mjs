import {createHash,randomBytes} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readFile,realpath,mkdir,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,parse,relative,resolve} from 'node:path';
import {withFileLock} from './atomic.mjs';
import {sameIdentity} from './windows.mjs';

export const WORKER='bbff-dreaming';
export const CONTROL_PATH='/oh-my-bbff-memory/dreaming/control';
export const CONTROL_ENV='BBFF_DREAMING_CONTROL_TOKEN';
const STORAGE="ctx.get('profileContext').dir + '/storages'";
const hex=/^[a-f0-9]{64}$/;
const hash=b=>createHash('sha256').update(b).digest('hex');
const normal=s=>process.platform==='win32'?resolve(s).toLowerCase():resolve(s);
const same=(a,b)=>normal(a)===normal(b);
const disabledRows=['session-controller','job-controller','terminal-controller','workspace-files','settings-controller','workspace-controller','api-remotes','mcp-manager','cordis-host-runner','cordis-inspect-providers','web-runtime','connection','client-hmr','modules','file-upload','cordis-client-runner','ui-settings-account','ui-account-notifications','ui-theme','ui-shortcuts','ui-layout','ui-renderer','ui-session','ui-sidebar','ui-sidebar-right','ui-sidebar-documentpreview','ui-sidebar-browser','ui-sidebar-terminal','ui-sidebar-files','ui-settings','ui-settings-general','ui-settings-models','ui-plugin-manager','ui-settings-plugin-inventory','ui-conversation','ui-approval','ui-chat','ui-brand-official','ui-attachment','ui-file-drag','ui-tool','ui-cordis','ui-deliverables','ui-workspace','ui-workflow-run','ui-input-trigger','ui-commands','ui-skill','ui-agent-team','ui-subagent','ui-reference','ui-secret-mask','ui-jobs','ui-schedule','ui-goal','ui-message-feedback','ui-model-selection','ui-permission','ui-agent-preset'];
async function artifactDigest(file){const h=createHash('sha256');for await(const b of createReadStream(file))h.update(b);return h.digest('hex');}
async function directDir(p,label){
  if(!isAbsolute(p)||resolve(p)===parse(resolve(p)).root||!(await lstat(p)).isDirectory()||!same(await realpath(p),p))throw Error(`Unsafe or aliased ${label} root`);
  return resolve(p);
}
async function regular(p,{allowHardlink=false}={}){const st=await lstat(p);if(!st.isFile()||st.isSymbolicLink()||!allowHardlink&&st.nlink!==1)throw Error('Invalid pinned file');return readFile(p);}
const lexKey=(a,b)=>a<b?-1:a>b?1:0;
function inspectSchedule(files,id){
  const w=files[0]?.tables?.tasks,d=files[1]?.tables?.tasks;
  if(files.some(f=>f.unit?.name!=='schedule'||![1,2].includes(f.unit.version))||!w||!d||typeof w!=='object'||typeof d!=='object'||Array.isArray(w)||Array.isArray(d)||Object.keys(w).some(k=>Object.hasOwn(d,k))||Object.hasOwn(w,id)||Object.keys(d).length!==1||d[id]?.record.id!==id||d[id].status==='active')throw Error('Schedule ownership must be disjoint, with exactly one paused Resident in the worker');
}
export async function openPartition(config){
  const {home,manifest,approval,residentTaskId,memory}=config;
  if(!isAbsolute(home)||!isAbsolute(manifest)||!hex.test(approval??'')||typeof residentTaskId!=='string'||!residentTaskId||!memory||!isAbsolute(memory.tarball)||!hex.test(memory.sha256??''))throw Error('Complete partition activation proof and pinned Memory tarball required');
  const base=await directDir(home,'home'), localManifest=relative(base,resolve(manifest));
  if(!localManifest||localManifest.startsWith('..')||isAbsolute(localManifest)||!same(await realpath(manifest),manifest))throw Error('Missing canonical partition activation manifest');
  const raw=await regular(manifest), activated=JSON.parse(raw);
  if(activated.phase!=='activated'||activated.approval?.direction!=='split'||activated.approval.id!==approval)throw Error('Partition activation manifest is not committed or approved');
  const {id,differences,...facts}=activated.approval;
  if(id!==hash(JSON.stringify(facts)))throw Error('Partition activation fingerprint mismatch');
  const profiles=[], schedules=[];
  for(const [name,key,role] of [['web','web','interactive'],[WORKER,'dreaming','dreaming']]){
    const profileDir=await directDir(join(base,'profiles',name),'profile');
    const storageRoot=await directDir(join(profileDir,'storages'),'storage');
    if(!same(storageRoot,facts.destinations?.[key]??base)||(config[key]&&!same(await directDir(config[key],'assigned storage'),storageRoot)))throw Error('Manifest storage root differs from the canonical profile root');
    const schedule=await regular(join(storageRoot,'schedule.json'));
    if(hash(schedule)!==facts.outputs?.[key]?.['schedule.json'])throw Error('Native schedule bytes no longer match the approved partition');
    schedules.push(JSON.parse(schedule));
    const pkg=JSON.parse(await regular(join(profileDir,'package.json'))), dependency=pkg.dependencies?.['oh-my-bbff-memory'];
    if(typeof dependency!=='string'||!dependency.startsWith('file:')||!same(resolve(profileDir,dependency.slice(5)),memory.tarball))throw Error('Pinned Memory dependency is not installed in this profile');
    if(name===WORKER){
      const permitted=['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','oh-my-bbff-memory'];
      const bundles=pkg.dsh?.profile?.bundles;
      if(!Array.isArray(bundles)||[...bundles].sort(lexKey).join('\n')!==[...permitted].sort(lexKey).join('\n')||Object.keys(pkg.dependencies).some(k=>k!=='oh-my-bbff-memory'))throw Error('Dreaming profile includes non-worker bundles');
    }
    const rolePatch=await regular(join(profileDir,'node_modules','oh-my-bbff-memory',`${role}.patch.yml`),{allowHardlink:true});
    if(hash(rolePatch)!==memory.patchSha256?.[role])throw Error('Pinned Memory role overlay mismatch');
    profiles.push({name,profileDir,storageRoot,rolePatch:rolePatch.toString('utf8')});
  }
  if(same(profiles[0].storageRoot,profiles[1].storageRoot))throw Error('Profile storage roots are aliased');
  inspectSchedule(schedules,residentTaskId);
  if((await lstat(memory.tarball)).isSymbolicLink()||await artifactDigest(memory.tarball)!==memory.sha256)throw Error('Pinned Memory archive mismatch');
  return {profiles,scheduleOwner:WORKER,activationDigest:hash(raw),approval};
}
export function partitionStartup(){let tail=Promise.resolve();return fn=>{const result=tail.then(fn);tail=result.catch(()=>{});return result;};}
export function overlayFor(p){
  const blocks=[p.rolePatch.trimEnd(),`- id: storage-json\n  config:\n    root: !!js ${STORAGE}`,'- id: schedule\n  disabled: true'];
  if(p.name===WORKER)for(const id of disabledRows)if(id!=='session-controller')blocks.push(`- id: ${id}\n  disabled: true`);
  return blocks.join('\n')+'\n';
}
export function assertComposition(dump,profile){
  const sections=new Map();let current;
  for(const line of dump.split(/\r?\n/)){
    const m=line.match(/^- id: ([\w.-]+)\s*$/);
    if(m){if(sections.has(m[1]))throw Error('Ambiguous DSH composition row');current=[];sections.set(m[1],current);}
    else if(current)current.push(line);
  }
  const down=id=>sections.get(id)?.some(line=>/^  disabled: true\s*$/.test(line));
  const worker=profile===WORKER, role=worker?'worker':'interactive';
  if(!sections.get('storage-json')?.includes('    root: !!js '+STORAGE)||down('storage-json'))throw Error('Wrong effective storage root for profile');
  if(!down('schedule'))throw Error('Schedule must be disabled during commissioning');
  if(!sections.has('bbff-memory-'+role)||down('bbff-memory-'+role)||!sections.get(`bbff-memory-${role}-persistence`)?.includes(`    role: ${worker?'dreaming':'interactive'}`)||!down('session-persistence-jsonl')||!down('oh-my-bbff-memory')||sections.has(`bbff-memory-${worker?'interactive':'worker'}`))throw Error('Wrong effective Memory composition or persistence role');
  if(worker){for(const id of disabledRows)if(sections.has(id)&&!down(id))throw Error(`Unsafe enabled worker row: ${id}`);}
}
export async function workerSecret(paths){
  const file=join(paths.auth,'dreaming-control.key');
  return withFileLock(file,async()=>{
    let value;try{value=(await regular(file)).toString('ascii');}
    catch(e){if(e.code!=='ENOENT')throw e;value=randomBytes(32).toString('base64url');await writeFile(file,value,{flag:'wx',mode:0o600});}
    if(!/^[\w-]{43}$/.test(value))throw Error('Invalid private Dreaming control key');
    return value;
  });
}
export async function privateWorkerPaths(paths,worker){
  const cwd=join(paths.home,'dreaming');await mkdir(cwd,{recursive:true,mode:0o700});await directDir(cwd,'worker cwd');
  return {...paths,profile:WORKER,cwd,profileDir:worker.profileDir};
}
/** Only the other fully recorded generation can be a known peer. */
export function peerOf(store,profile,proof){
  return async item=>{
    const other=profile==='web'?WORKER:'web', peer=store.snapshot().instances[other];
    return !!peer?.launch&&peer.launch.activationDigest===proof.activationDigest&&sameIdentity(item,peer.process);
  };
}
