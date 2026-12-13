import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const GiB=2**30, maxBytes=500*2**20, maxFiles=20_000;
const stat=p=>fs.lstat(p).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
const write=(file,data,opts)=>fs.writeFile(file,JSON.stringify(data,null,2)+'\n',opts);
async function checkedDirectory(path){
  const s=await fs.lstat(path);
  assert(s.isDirectory()&&!s.isSymbolicLink()&&await fs.realpath(path)===path,`Unsafe fixture directory: ${path}`);
  return path;
}
async function checkedJson(file){
  const s=await fs.lstat(file);assert(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.size<=1_000_000,`Unsafe fixture receipt: ${file}`);
  return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
}
async function measure(path){
  let bytes=0,files=0,forbidden=0,lastWriteMs=0;
  async function visit(p){
    const s=await stat(p);if(!s)return;
    lastWriteMs=Math.max(lastWriteMs,s.mtimeMs);
    if(['node_modules','_cacache','npm-cache','pnpm-store'].includes(basename(p).toLowerCase()))forbidden++;
    if(s.isDirectory()&&!s.isSymbolicLink())for(const e of await fs.readdir(p))await visit(join(p,e));
    else{files++;if(s.isFile())bytes+=s.size;}
  }
  await visit(path);return {bytes,files,forbidden,lastWriteMs};
}
// Only a payload that this runner created is traversed. At junctions and
// symlinks remove the link itself, never the target (including external stores).
async function purge(path){
  const s=await stat(path);if(!s)return;
  if(s.isDirectory()&&!s.isSymbolicLink()){
    for(const e of await fs.readdir(path))await purge(join(path,e));
    await fs.rmdir(path);
  }else await fs.unlink(path);
}
export async function discardClosedPayload(payload){
  const run=dirname(payload);
  assert.equal(basename(payload),'payload');
  const manifest=await checkedJson(join(run,'run-manifest.json'));
  assert(manifest.kind==='bbff-hub-gate'&&manifest.schema===1&&/^[0-9a-f]{40}$/.test(manifest.commit)&&/^[a-z0-9-]{1,18}$/.test(manifest.label));
  assert.equal(basename(run),`win-${manifest.commit.slice(0,12)}-${manifest.label}`);
  await checkedDirectory(run);
  const lock=await fs.lstat(join(run,'.run.lock'));assert(lock.isFile()&&!lock.isSymbolicLink()&&lock.nlink===1);
  await checkedDirectory(payload);
  for(let n=0;;n++)try{await purge(payload);return;}catch(e){
    if(n>=8||!['EBUSY','EPERM','ENOTEMPTY'].includes(e.code))throw e;
    await sleep(200*(n+1));
  }
}

/** Run layout and cleanup for workspace-owned, reproducible Hub harnesses.
 * The caller places all temporary paths in payload; only explicit evidence
 * files go to evidence. certifyClosed() is called after child custody checks. */
export async function withHubRun({area,commit,label,keepPayload=false,reproduce},body){
  assert(/^[a-f0-9]{40}$/.test(commit)&&/^[a-z0-9-]{1,18}$/.test(label));
  area=await checkedDirectory(resolve(area));
  const run=join(area,`win-${commit.slice(0,12)}-${label}`);
  const manifest=join(run,'run-manifest.json'), evidence=join(run,'evidence'), payload=join(run,'payload');
  const expected={schema:1,kind:'bbff-hub-gate',commit,label};
  let fresh=false;
  try{await fs.mkdir(run);fresh=true;}catch(e){if(e.code!=='EEXIST')throw e;}
  await checkedDirectory(run);
  const lock=join(run,'.run.lock'), handle=await fs.open(lock,'wx');
  try{
    if(fresh){await write(manifest,expected,{flag:'wx'});await fs.mkdir(evidence);}
    else assert.deepEqual(await checkedJson(manifest),expected,'Existing run is not owned by this harness');
    await checkedDirectory(evidence);
    let bytesCleaned=0;
    const before=await measure(run), old=await stat(payload);
    if(old){
      const prior=await checkedJson(join(evidence,'hygiene.json'));
      assert(prior.custodyVerified===true&&prior.debugRetained===true,'Previous payload may still be in use; preserve it for inspection');
      const p=await measure(payload);
      console.log(JSON.stringify({removal:'previous debug payload',path:payload,bytes:p.bytes,lastWriteUtc:new Date(p.lastWriteMs).toISOString(),reproduce,impact:'Only reproducible scratch; prior gate evidence stays'}));
      await discardClosedPayload(payload);bytesCleaned+=p.bytes;
    }
    const gate=join(evidence,'gate.json');
    if(await stat(gate))await write(join(evidence,'prior-gate.json'),await checkedJson(gate));
    const priorGate=await stat(gate);if(priorGate){assert(priorGate.isFile()&&!priorGate.isSymbolicLink());await fs.unlink(gate);}
    await fs.mkdir(payload);
    let custodyVerified=false, error, report;
    try{await body({run,payload,evidence,certifyClosed:()=>{custodyVerified=true;}});}catch(e){error=e;}
    finally{
      const scratch=await measure(payload), peak=await measure(run);
      let cleanupError;
      if(!keepPayload&&custodyVerified)try{
        console.log(JSON.stringify({removal:'completed fixture payload',path:payload,bytes:scratch.bytes,lastWriteUtc:new Date(scratch.lastWriteMs).toISOString(),reproduce,impact:'Removes fixture homes/dependencies/archives only; evidence stays'}));
        await discardClosedPayload(payload);bytesCleaned+=scratch.bytes;
      }catch(e){cleanupError=e;}
      const after=await measure(run);
      const overThresholdObjects=(after.bytes>maxBytes||after.files>maxFiles?1:0)+after.forbidden;
      report={bytesAddedThisRun:Math.max(0,peak.bytes-before.bytes+(old?bytesCleaned-scratch.bytes:0)),totalGiB:after.bytes/GiB,overThresholdObjects,bytesCleaned,
        retainedBytes:after.bytes,retainedFiles:after.files,forbiddenObjects:after.forbidden,custodyVerified,debugRetained:!!(keepPayload&&await stat(payload)),testPassed:!error&&custodyVerified,cleanupError:cleanupError?.code??null};
      await write(join(evidence,'hygiene.json'),report);console.log(JSON.stringify(report));
      if(cleanupError)throw new AggregateError([error,cleanupError].filter(Boolean),'Hub gate cleanup failed');
    }
    if(error)throw error;
    assert(custodyVerified,'Could not prove fixture custody; preserved payload');
    if(!keepPayload)assert.equal(report.overThresholdObjects,0,'Hub evidence exceeded its hygiene budget');
    return {run,evidence,report};
  }finally{await handle.close();await fs.unlink(lock);}
}
