import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {approvedRecycleExit,pendingRecycleApproval,successorEnvironment} from '../lib/cutover.mjs';
import {approvedBootstrapRecycleExit} from '../lib/profile-setup.mjs';

const op='1'.repeat(8)+'-1111-4111-8111-'+'1'.repeat(12), planId='3'.repeat(64);
test('only a fresh durable confirmed operation can signal a managed recycle',()=>{
  const approval={operationId:op,planId,direction:'apply'};
  const pending={phase:'applying',direction:'apply',accepted:'confirmed',plan:{id:planId,exact:true},exact:{direction:'apply'},operation:{id:op,direction:'apply',state:'pending'}};
  assert.equal(pendingRecycleApproval(pending,approval),true);
  for(const change of [{accepted:null},{phase:'held'},{mutated:true},{worker:{pid:1}},{operation:{...pending.operation,state:'succeeded'}},{exact:{direction:'rollback'}}])assert.equal(pendingRecycleApproval({...pending,...change},approval),false);
  assert.equal(pendingRecycleApproval(pending,{...approval,planId:'a'.repeat(64)}),false);
});

test('native managed wrapper relays only the reserved clean exit, with a bounded sequential handoff',{skip:process.platform!=='win32'},async()=>{
  const area=resolve(process.env.DSH_HUB_NATIVE_TEST_SCRATCH??resolve(import.meta.dirname,'../../../../.dsh/artifacts/next-gen-hub/multi-profile/rehearsal/recycle'));
  assert.match(area,/[\\/]\.dsh[\\/]artifacts[\\/](?:next-gen-hub[\\/]multi-profile[\\/]rehearsal[\\/]|hub-cross-platform[\\/]win-[0-9a-f]{12}-[a-z0-9-]+[\\/]native-scratch$)/i);
  await mkdir(area,{recursive:true});
  const root=await realpath(await mkdtemp(join(area,'wrapper-'))), stub=join(root,'child.cjs');
  await writeFile(stub,`const fs=require('node:fs'), path=require('node:path');
const home=process.env.DSH_HOME, trace=path.join(home,'trace.jsonl'), hold=path.join(home,'child.running');
let rows=[];try{rows=fs.readFileSync(trace,'utf8').trim().split('\\n');}catch(e){if(e.code!=='ENOENT')throw e;}
const lock=fs.openSync(hold,'wx');const index=rows.length;
fs.appendFileSync(trace,JSON.stringify({pid:process.pid,parent:process.ppid,hint:process.env[${JSON.stringify(successorEnvironment)}]||null})+'\\n');
setTimeout(()=>{fs.closeSync(lock);fs.unlinkSync(hold);process.exit(JSON.parse(process.env.BBFF_FIXTURE_EXIT_SEQUENCE)[index]??9);},60);
`);
  const wrapper=fileURLToPath(new URL('../scripts/run-hidden.vbs',import.meta.url)), exec=promisify(execFile), serviceId='f'.repeat(32);
  for(const [name,sequence,managed,observed,exit] of [
    ['ordinary-stop',[0],true,1,0],['crash',[1],true,1,1],['apply-then-stop',[approvedRecycleExit,0],true,2,0],
    ['bootstrap-then-stop',[approvedBootstrapRecycleExit,0],true,2,0],
    ['apply-undo-cap',[approvedRecycleExit,approvedRecycleExit,approvedRecycleExit],true,3,approvedRecycleExit],['unmanaged',[approvedRecycleExit],false,1,approvedRecycleExit]
  ]){
    const home=join(root,name);await mkdir(home);
    const args=['//B','//Nologo',wrapper,home,process.execPath,stub,'46555',serviceId,...(managed?[stub,stub]:[])];
    let code=0;try{await exec('cscript.exe',args,{cwd:home,env:{...process.env,[successorEnvironment]:'inherited-must-clear',BBFF_FIXTURE_EXIT_SEQUENCE:JSON.stringify(sequence)},windowsHide:true,timeout:8000});}catch(e){code=e.code;}
    assert.equal(code,exit,name);
    const rows=(await readFile(join(home,'trace.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(rows.length,observed,name);assert.equal(rows[0].hint,null,name);
    assert.equal(new Set(rows.map(r=>r.parent)).size,1,name);assert.equal(new Set(rows.map(r=>r.pid)).size,observed,name);
    for(const [i,child] of rows.slice(1).entries())assert.equal(child.hint,sequence[i]===approvedBootstrapRecycleExit?'bootstrap:'+serviceId:serviceId,name);
  }
});
