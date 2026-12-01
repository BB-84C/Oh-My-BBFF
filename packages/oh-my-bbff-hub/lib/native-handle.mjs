import {createRequire} from 'node:module';
import {setTimeout as pause} from 'node:timers/promises';
import {channel} from 'node:diagnostics_channel';

const require=createRequire(import.meta.url);
const EPOCH=504911232000000000n, MAX_U64=(1n<<64n)-1n;
const fault=(code,message,cause)=>Object.assign(Error(message,{cause}),{code});
const PROCESS_QUERY_LIMITED_INFORMATION=0x1000, SYNCHRONIZE=0x100000;
const WAIT_OBJECT_0=0, WAIT_TIMEOUT=258, ERROR_INVALID_PARAMETER=87, ERROR_ACCESS_DENIED=5;
const invalid=h=>h==null||h===0n||h===-1n||h===MAX_U64;

function ticks(value){
  if(typeof value!=='string'||!/^[1-9]\d{0,19}$/.test(value)||BigInt(value)>MAX_U64)throw fault('INVALID_CREATION_TIME','Invalid Windows creation time');
  return BigInt(value);
}
// Win32 FILETIME uses 100 ns since 1601; 0.3.x Win32_Process reports UTC
// .NET ticks since year 1, converted to WMI's microsecond precision.
export const legacyTicks=filetime=>(((ticks(filetime)+EPOCH)/10n)*10n).toString();
export const legacyBirthMatches=(filetime,key)=>(ticks(filetime)+EPOCH)/10n===ticks(key)/10n;

let table;
function loadWin32(){
  if(table)return table;
  const ffi=require('koffi'), dll=ffi.load('kernel32.dll'), handle=ffi.pointer('void');
  const bind=(name,out,args)=>dll.func('__stdcall',name,out,args);
  const open=bind('OpenProcess',handle,['uint32','int','uint32']), error=bind('GetLastError','uint32',[]);
  const close=bind('CloseHandle','int',[handle]), wait=bind('WaitForSingleObject','uint32',[handle,'uint32']);
  const times=bind('GetProcessTimes','int',[handle,'void *','void *','void *','void *']);
  const mem=bind('K32GetProcessMemoryInfo','int',[handle,'void *','uint32']);
  const width=ffi.sizeof('size_t');
  if(width!==4&&width!==8)throw Error('Unsupported PROCESS_MEMORY_COUNTERS ABI');
  const terminate=bind('TerminateProcess','int',[handle,'uint32']);
  const createSnapshot=bind('CreateToolhelp32Snapshot',handle,['uint32','uint32']);
  const first=bind('Process32FirstW','int',[handle,'void *']), next=bind('Process32NextW','int',[handle,'void *']);
  function scan(){
    const h=createSnapshot(2,0);if(invalid(h))throw fault('PROCESS_QUERY_FAILED','Could not capture Windows process table');
    try{
      const offset=width===8?44:36, b=Buffer.alloc(width===8?568:556), result=[];b.writeUInt32LE(b.length);
      if(!first(h,b)){if(error()===18)return result;throw fault('PROCESS_QUERY_FAILED','Could not read Windows process table');}
      do{const end=b.toString('utf16le',offset,offset+520).indexOf('\0');
        result.push({pid:b.readUInt32LE(8),parentPid:b.readUInt32LE(width===8?32:24),image:b.toString('utf16le',offset,end<0?offset+520:offset+end*2)});
      }while(next(h,b));
      if(error()!==18)throw fault('PROCESS_QUERY_FAILED','Windows process snapshot was incomplete');
      return result;
    }finally{close(h);}
  }
  const image=bind('QueryFullProcessImageNameW','int',[handle,'uint32','void *','void *']);
  const session=bind('ProcessIdToSessionId','int',['uint32','void *']);
  const nt=ffi.load('ntdll.dll').func('__stdcall','NtQueryInformationProcess','int32',[handle,'uint32','void *','uint32','void *']);
  const adv=ffi.load('advapi32.dll'), security=(name,out,args)=>adv.func('__stdcall',name,out,args);
  const token=security('OpenProcessToken','int',[handle,'uint32','void *']);
  const securityDescriptor=security('ConvertStringSecurityDescriptorToSecurityDescriptorW','int',['str16','uint32','void *','void *']);
  const getDacl=security('GetSecurityDescriptorDacl','int',[handle,'void *','void *','void *']);
  const setSecurity=security('SetNamedSecurityInfoW','uint32',['str16','uint32','uint32',handle,handle,handle,handle]);
  const localFree=bind('LocalFree',handle,[handle]);
  function secureDirectory(path,sid){
    if(!/^S-\d(?:-\d+)+$/.test(sid))throw fault('PROCESS_QUERY_FAILED','Cannot establish private Hub ACL');
    const data=Buffer.alloc(width), sddl=`D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)`;
    if(!securityDescriptor(sddl,1,data,null))throw fault('PROCESS_QUERY_FAILED','Cannot build private Hub ACL');
    const sd=ffi.decode(data,'void *');
    try{
      const present=Buffer.alloc(4), output=Buffer.alloc(width), defaulted=Buffer.alloc(4);
      if(!getDacl(sd,present,output,defaulted)||!present.readInt32LE())throw fault('PROCESS_QUERY_FAILED','Cannot read private Hub DACL');
      const dacl=ffi.decode(output,'void *');
      if(!dacl)throw fault('PROCESS_QUERY_FAILED','Missing private Hub DACL');
      // SE_FILE_OBJECT + PROTECTED_DACL_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
      // Inheritable ACEs also propagate to existing inheriting children.
      const result=setSecurity(path,1,0x80000004,null,null,dacl,null);
      if(result!==0)throw fault('PROCESS_QUERY_FAILED',`Cannot apply private Hub ACL (Win32 ${result})`);
    }finally{localFree(sd);}
  }
  const tokenInfo=security('GetTokenInformation','int',[handle,'uint32','void *','uint32','void *']);
  const sidSize=security('GetLengthSid','uint32',[handle]);
  function owner(h){
    const data=Buffer.alloc(width);
    if(!token(h,0x0008,data))throw fault('PROCESS_QUERY_FAILED','Could not query process owner');
    const t=ffi.decode(data,'void *'), need=Buffer.alloc(4);
    try{
      tokenInfo(t,1,null,0,need);
      const size=need.readUInt32LE();if(!size||size>1024)throw fault('PROCESS_QUERY_FAILED','Invalid native process owner length');
      const b=Buffer.alloc(size);if(!tokenInfo(t,1,b,b.length,need))throw fault('PROCESS_QUERY_FAILED','Could not read process owner');
      const sid=ffi.decode(b,'void *'), len=sidSize(sid);
      if(len<8||len>68)throw fault('PROCESS_QUERY_FAILED','Invalid native process owner SID');
      const bytes=Buffer.from(ffi.decode(sid,'uint8',len)), n=bytes[1];
      if(n*4+8!==len)throw fault('PROCESS_QUERY_FAILED','Invalid native process owner SID');
      return `S-${bytes[0]}-${bytes.readUIntBE(2,6)}${Array.from({length:n},(_,i)=>'-'+bytes.readUInt32LE(8+i*4)).join('')}`;
    }finally{close(t);}
  }
  function command(h){
    const need=Buffer.alloc(4);nt(h,60,null,0,need);
    const size=need.readUInt32LE(), head=width*2;
    if(size<=head||size>128*1024)throw fault('PROCESS_QUERY_FAILED','Invalid native command-line length');
    const b=Buffer.alloc(size);if(nt(h,60,b,b.length,need)<0)throw fault('PROCESS_QUERY_FAILED','Could not read process command line');
    const len=b.readUInt16LE();if(!len||len%2!==0||head+len>b.length)throw fault('PROCESS_QUERY_FAILED','Invalid native command-line payload');
    return b.toString('utf16le',head,head+len);
  }
  return table={
    open(pid,signal){const h=open(PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE|(signal?1:0),0,pid);return invalid(h)?{error:error()}:{handle:h};},
    close,wait:h=>wait(h,0),scan,secureDirectory,terminate:h=>terminate(h,1),
    metadata(h,pid){
      const cap=Buffer.alloc(4), binary=Buffer.alloc(32768*2), ls=Buffer.alloc(4);cap.writeUInt32LE(binary.length/2);
      if(!image(h,0,binary,cap)||!session(pid,ls))throw fault('PROCESS_QUERY_FAILED','Could not read compatibility process metadata');
      const basic=Buffer.alloc(width*6);
      if(nt(h,0,basic,basic.length,null)<0)throw fault('PROCESS_QUERY_FAILED','Could not read native process parent');
      const inherited=width===8?basic.readBigUInt64LE(width*5):BigInt(basic.readUInt32LE(width*5));
      if(inherited>0xffffffffn)throw fault('PROCESS_QUERY_FAILED','Invalid native process parent');
      return {executable:binary.toString('utf16le',0,cap.readUInt32LE()*2),commandLine:command(h),sessionId:ls.readUInt32LE(),ownerId:owner(h),parentPid:Number(inherited)};
    },
    filetime(h){
      const b=Buffer.alloc(32);
      if(!times(h,b.subarray(0,8),b.subarray(8,16),b.subarray(16,24),b.subarray(24,32)))throw fault('PROCESS_QUERY_FAILED','Cannot read process creation time');
      return b.readBigUInt64LE().toString();
    },
    rss(h){
      const b=Buffer.alloc(8+8*width);b.writeUInt32LE(b.length);
      if(!mem(h,b,b.length))return null;
      return width===4?b.readUInt32LE(8+width):Number(b.readBigUInt64LE(8+width));
    }
  };
}

/** A query-only handle with explicit lifetime. Null means verified PID absent. */
export function makeHandleAdapter({platform=process.platform,load=loadWin32}={}){
  let native;
  function bindings(){
    if(platform!=='win32')throw fault('WIN32_UNAVAILABLE','Windows process handles require Windows');
    try{return native??=load();}catch(e){throw fault('WIN32_UNAVAILABLE','Cannot load Windows process handle ABI',e);}
  }
  function open(pid,{filetime:expected,creationKey,signal=false}={}){
    if(!Number.isInteger(pid)||pid<1||pid>0xffffffff)throw fault('INVALID_PID','Invalid Windows PID');
    if(signal&&!expected&&!creationKey)throw fault('INVALID_CREATION_TIME','A stop handle requires a recorded birth');
    if(expected!==undefined)ticks(expected);if(creationKey!==undefined)ticks(creationKey);
    const api=bindings(), {handle,error}=api.open(pid,signal);
    if(invalid(handle)){
      if(error===ERROR_INVALID_PARAMETER)return null;
      if(error===ERROR_ACCESS_DENIED)throw fault('PROCESS_ACCESS_DENIED','Cannot open process handle');
      throw fault('PROCESS_QUERY_FAILED','Could not open Windows process handle');
    }
    let filetime;
    try{filetime=api.filetime(handle);ticks(filetime);}catch(e){api.close(handle);throw e;}
    if(expected!==undefined&&filetime!==expected||expected===undefined&&creationKey!==undefined&&!legacyBirthMatches(filetime,creationKey)){api.close(handle);return null;}
    let closed=false;
    const check=()=>{if(closed)throw fault('HANDLE_CLOSED','Windows process handle has been closed');};
    return Object.freeze({pid,filetime,
      active(){check();const status=api.wait(handle);if(status===WAIT_OBJECT_0)return false;if(status===WAIT_TIMEOUT)return true;throw fault('PROCESS_QUERY_FAILED','Could not read process wait state');},
      rss(){check();return api.rss(handle);},
      metadata(){check();return {pid,creationKey:legacyTicks(filetime),...api.metadata(handle,pid)};},
      ...(signal?{terminate(){check();if(!api.terminate(handle)&&api.wait(handle)!==WAIT_OBJECT_0)throw fault('PROCESS_STOP_FAILED','Cannot terminate verified process');}}:{}),
      close(){if(!closed){closed=true;if(!api.close(handle))throw fault('PROCESS_QUERY_FAILED','Could not close process handle');}}
    });
  }
  return {open,scan(reason){channel('bbff.hub.identity.scan').publish({reason});return bindings().scan();},secureDirectory:(path,sid)=>bindings().secureDirectory(path,sid)};
}

/** Do not block the Node event loop or reopen by PID while waiting. */
export async function waitProcessExit(handle,timeout,{now=Date.now,delay=pause}={}){
  const stop=now()+timeout;
  while(handle.active()){
    const remaining=stop-now();if(remaining<=0)return false;
    await delay(Math.min(50,remaining));
  }
  return true;
}
