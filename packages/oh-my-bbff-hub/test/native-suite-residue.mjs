// Detect externally launched Scheduler processes which are not children of
// the test-runner job. These are identified by an exact gate-owned path.
import assert from 'node:assert/strict';
import {realpath,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,parse,resolve} from 'node:path';
import {makeHandleAdapter} from '../lib/native-handle.mjs';
const [root,evidence]=process.argv.slice(2), owned=await realpath(root), scope=owned.toLowerCase();
const scratch=process.env.DSH_HUB_NATIVE_TEST_SCRATCH;
assert(scratch&&isAbsolute(scratch)&&dirname(resolve(scratch))===owned&&owned!==parse(owned).root);
assert.equal(dirname(resolve(evidence)),owned,'Residue report must stay inside this fixture');
const adapter=makeHandleAdapter(), hits=[];
for(const row of adapter.scan('fixture-residue')){
  if(row.pid===process.pid||!/^(?:node|dsh|wscript|cscript)\.exe$/i.test(row.image))continue;
  let h;
  try{
    h=adapter.open(row.pid);if(!h?.active())continue;
    const cmd=(h.metadata().commandLine??'').toLowerCase().replaceAll('/','\\');
    if(cmd.includes(scope.replaceAll('/','\\')+'\\'))hits.push({pid:row.pid,image:row.image,filetime:h.filetime});
  }catch(e){if(!['PROCESS_ACCESS_DENIED','PROCESS_GONE','PROCESS_QUERY_FAILED'].includes(e.code))throw e;}
  finally{h?.close();}
}
await writeFile(evidence,JSON.stringify({hits},null,2)+'\n');
assert.deepEqual(hits,[],'An external process still references this exact native fixture tree.');
