import {lstat,readFile} from 'node:fs/promises';
import {writeFileAtomic} from './atomic.mjs';
import {legacyBirthMatches} from './native-handle.mjs';

export const actorReceipt=(paths,generation)=>paths.generation(generation).receipt.replace(/\.json$/,'.actor.json');
const fault=message=>Object.assign(Error(message),{code:'GENERATION_UNVERIFIED'});
const key=r=>r?.launch&&r?.process?`${r.launch.generation}:${r.process.pid}:${r.process.creationKey}`:null;

async function readActor(paths,row){
  const file=actorReceipt(paths,row.launch.generation);let data;
  try{
    const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size>1024)throw fault('Unsafe generation identity receipt');
    data=JSON.parse(await readFile(file,'utf8'));
  }catch(e){if(e.code==='ENOENT')return null;throw e;}
  if(data.version!==1||data.generation!==row.launch.generation||data.specDigest!==row.launch.specDigest||data.pid!==row.process.pid||typeof data.filetime!=='string'||!/^[1-9]\d{0,19}$/.test(data.filetime))throw fault('Generation identity receipt contradicts saved state');
  return data;
}
async function saveActor(paths,row,handle){
  await writeFileAtomic(actorReceipt(paths,row.launch.generation),JSON.stringify({version:1,generation:row.launch.generation,specDigest:row.launch.specDigest,pid:handle.pid,filetime:handle.filetime})+'\n');
}

/** Own at most one detached generation handle for this launcher. */
export function generationHandles({paths,handles,prove=async()=>({state:'retry'}),retained=true}){
  let current, ended=false;
  function drop(){const a=current;current=null;a?.handle.close();}
  function remember(row,handle){if(!retained||ended)return;drop();current={key:key(row),handle};}
  async function recordSpawn(spec,pid){
    if(ended)throw fault('Generation launcher closed');
    const handle=handles.open(pid);if(!handle)throw fault('Spawned generation exited before identity capture');
    try{
      const identity=handle.metadata();
      if(!handle.active())throw fault('Spawned generation exited before identity capture');
      const row={launch:{generation:spec.generation,specDigest:spec.digest},process:identity};
      await saveActor(paths,row,handle);remember(row,handle);return identity;
    }finally{if(current?.handle!==handle)handle.close();}
  }
  async function adopt(row){
    const id=key(row);if(!id||ended)return {state:'unknown',reason:'No verified generation identity'};
    const existing=current?.key===id;
    if(current&&!existing)drop();
    const handle=existing?current.handle:handles.open(row.process.pid);
    if(!handle)return {state:'gone'};
    try{
      if(!handle.active())return {state:'gone'};
      if(!existing){
        const receipt=await readActor(paths,row);
        if(receipt){if(receipt.filetime!==handle.filetime)return {state:'gone'};}
        else{
          // A valid fresh native handshake admits an existing legacy actor.
          // A hung legacy actor retains custody only if its recorded WMI birth
          // agrees; its Web listener is not admitted by that fallback proof.
          const result=await prove(row);
          if(result.state!=='verified'){
            if(!legacyBirthMatches(handle.filetime,row.process.creationKey))return {state:'gone'};
            if(result.state==='contradiction')return {state:'conflict',reason:'Native listener contradicted saved generation'};
          }
          if(!handle.active())return {state:'gone'};
          await saveActor(paths,row,handle);
        }
        remember(row,handle);
      }
      return {state:'owned',identity:{...row.process,rss:handle.rss()}};
    }finally{
      if(current?.handle!==handle)handle.close();
    }
  }
  return {recordSpawn,adopt,held:row=>current?.key===key(row)?current.handle:null,
    async birth(row){return current?.key===key(row)?current.handle.filetime:(await readActor(paths,row))?.filetime;},
    retire(row){if(current?.key===key(row))drop();},
    close(){ended=true;drop();}};
}
