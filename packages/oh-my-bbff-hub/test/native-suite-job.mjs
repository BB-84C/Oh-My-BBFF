// Test-only outer custody: the named job is held by the gate process, not by
// the test runner. Detached libuv children still inherit membership. Inspect
// after runner exit, then close the kill-on-close job even on assertion errors.
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const require=createRequire(import.meta.url), ffi=require('koffi'), k=ffi.load('kernel32.dll');
const bind=(name,type,args)=>k.func('__stdcall',name,type,args), ptr='void *';
const make=bind('CreateJobObjectW',ptr,[ptr,'str16']), open=bind('OpenJobObjectW',ptr,['uint32','int','str16']);
const close=bind('CloseHandle','int',[ptr]), current=bind('GetCurrentProcess',ptr,[]);
const set=bind('SetInformationJobObject','int',[ptr,'int',ptr,'uint32']);
const query=bind('QueryInformationJobObject','int',[ptr,'int',ptr,'uint32',ptr]);
const assign=bind('AssignProcessToJobObject','int',[ptr,ptr]), last=bind('GetLastError','uint32',[]);
const win=(ok,label)=>{if(!ok)throw Error(`${label} failed (Win32 ${last()})`);return ok;};
const tag='DSH_HUB_FIXTURE_JOB';
const width=ffi.sizeof('size_t');
if(process.env[tag]){
  const name=process.env[tag];
  // The test runner's children inherit the job; they need not open it again.
  delete process.env[tag];
  const job=win(open(0x0001,0,name),'Open isolated fixture job');
  try{win(assign(job,current()),'Assign native test runner to fixture job');}finally{close(job);}
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [evidence,...args]=process.argv.slice(2), name='Local\\BBFF-fixture-'+randomUUID();
  if(!evidence||!args.length||width!==4&&width!==8)throw Error('Missing fixture suite arguments');
  const job=win(make(null,name),'Create isolated fixture job');
  try{
    const limit=Buffer.alloc(width===8?144:112);limit.writeUInt32LE(0x2000,16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win(set(job,9,limit,limit.length),'Enable fixture kill on last handle close');
    const child=spawn(process.execPath,['--import',import.meta.url,...args],{stdio:'inherit',env:{...process.env,[tag]:name},windowsHide:true});
    const [code,signal]=await once(child,'exit');
    const ids=Buffer.alloc(8+32768*width);
    win(query(job,3,ids,ids.length,null),'Query live fixture job processes');
    const assigned=ids.readUInt32LE(0), listed=ids.readUInt32LE(4), pids=[];
    for(let i=0;i<listed;i++)pids.push(width===8?Number(ids.readBigUInt64LE(8+i*width)):ids.readUInt32LE(8+i*width));
    await writeFile(evidence,JSON.stringify({code,signal,assigned,listed,pids},null,2)+'\n');
    if(assigned!==0||listed!==0){console.error(`Native fixture leaked ${assigned} live process(es): ${pids.join(', ')}. Closing its owned job.`);process.exitCode=1;}
    else if(code!==0||signal)process.exitCode=code||1;
  }finally{close(job);}
}
