import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readdir,realpath,rename} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {DREAMING_PROFILE,isPort,isV2,managedRows,newInstance} from './state.mjs';
import {sameIdentity} from './windows.mjs';

const err=(code,message=code)=>Object.assign(Error(message),{code,status:409});
const seal=s=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
function staticState(s){const {revision,...value}=s;return value;}

export function bootstrapTopology({paths,store,run,adapter,stopping=()=>false,serviceIdentity=()=>null}){
  const stopped=s=>managedRows(s).every(([,r])=>!r.launch&&!r.process&&!r.operation&&r.desired==='stopped');
  async function preflightEscape(s,receipt){
    if(isV2(s)&&s.topology.phase==='partitioned')return 'The existing partitioned Hub must keep its current escape profile.';
    if(stopping()||!stopped(s))return 'Stop the current managed instance through Hub before applying this change.';
    if(receipt){
      if(receipt.after!==seal(staticState(s)))return 'The instance configuration changed after setup. Undo will not overwrite it.';
      for(const row of receipt.created??[])try{await run(['profiles','bootstrap-escrow-check',row.name,row.seal]);}
      catch{return 'A profile created during setup has changed. Undo will retain it rather than overwrite it.';}
    }else try{await run(['profiles','bootstrap-clean-host']);}
    catch{return 'Shared profile patches would affect the clean recovery instance. Remove the shared override first.';}
    try{
      const found=await adapter.inventory('profile-setup'), hub=serviceIdentity();
      if(found.uninspectablePids?.length||found.processes.some(x=>(!x.ownerId||x.ownerId===found.ownerId)&&!sameIdentity(x,hub)))return 'Another possible DSH profile writer is running. Close it explicitly before applying setup.';
    }catch{return 'The current Windows writer state could not be verified.';}
    return null;
  }
  async function configure(choice,before){
    const current=await run(['profiles','bootstrap-recovery',choice.escape]), proven=JSON.parse(current);
    if(proven.profileDir!==join(paths.home,'profiles',choice.escape)||proven.storageRoot!==join(proven.profileDir,'storages'))throw err('PROFILE_READBACK_FAILED');
    const blocker=await preflightEscape(store.snapshot());if(blocker)throw err('PROFILE_BUSY',blocker);
    await store.mutate(s=>{
      if(seal(staticState(s))!==seal(staticState(before))||!stopped(s))throw err('STALE_PLAN');
      const main=s.profile??paths.profile, publicPort=isV2(s)?s.escapePort??3080:s.instances[main].publicPort??3080;
      if(!isPort(publicPort)||publicPort===s.hubPort||Object.hasOwn(s.instances,choice.escape))throw err('PROFILE_READBACK_FAILED');
      const others=Object.fromEntries(Object.keys(s.instances).map(k=>[k,newInstance()]));
      Object.assign(s,{schemaVersion:2,profile:main,escapeProfile:choice.escape,escapePort:publicPort,defaultWorkProfile:null,topology:{phase:'fresh'},workspaceRules:[],
        profiles:{...Object.fromEntries(Object.keys(others).map(k=>[k,{...s.profiles?.[k],awaitingIsolation:true}])),[choice.escape]:{bootstrapRecovery:true,createdByHub:true}},instances:{...others,[choice.escape]:newInstance({publicPort})}});
      delete s.worker;
    });
    return seal(staticState(store.snapshot()));
  }
  async function created(name,source){
    const s=store.snapshot();if(!isV2(s))return; // Native profile is eligible for a later setup; don’t change schema here.
    await store.mutate(next=>{
      if(Object.hasOwn(next.instances,name)||name===DREAMING_PROFILE)throw err('PROFILE_EXISTS');
      next.profiles[name]={createdByHub:true,bootstrapSource:source,awaitingIsolation:true};next.instances[name]=newInstance();
    });
  }
  async function undo(receipt,preserve){
    if(!receipt||await preflightEscape(store.snapshot(),receipt))throw err('UNDO_CONFLICT','A profile or launch changed after setup; nothing was replaced.');
    const escrow=join(paths.run,'profile-setup-undo-'+randomUUID());
    if(relative(paths.run,escrow).startsWith('..'))throw err('UNDO_CONFLICT');
    await preserve();
    await mkdir(escrow,{mode:0o700});
    let moved=0;
    try{
      for(const row of receipt.created){
        await run(['profiles','bootstrap-escrow-check',row.name,row.seal]);
        if(!rowName(row.name))throw err('UNDO_CONFLICT');
        const from=join(paths.home,'profiles',row.name), destination=join(escrow,row.name);
        const st=await lstat(from);if(st.isSymbolicLink()||!st.isDirectory()||relative(from,await realpath(from)))throw err('UNDO_CONFLICT');
        await rename(from,destination);moved++;
      }
      await store.mutate(s=>{
        if(seal(staticState(s))!==receipt.after)throw err('UNDO_CONFLICT');
        const next=structuredClone(receipt.before), revision=s.revision;
        for(const key of Object.keys(s))delete s[key];Object.assign(s,next,{revision});
      });
    }catch(error){if(moved)throw Object.assign(err('PROFILE_SETUP_REPAIR_REQUIRED','Undo stopped after preserving profiles in the private Hub escrow.'),{partial:true});throw error;}
  }
  return {preflightEscape,configure,created,undo};
}
const rowName=name=>typeof name==='string'&&/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)&&!name.endsWith('.');
