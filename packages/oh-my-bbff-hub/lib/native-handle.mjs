import {createRequire} from 'node:module';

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
  return table={
    open(pid){const h=open(PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE,0,pid);return invalid(h)?{error:error()}:{handle:h};},
    close,wait:h=>wait(h,0),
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
  function open(pid){
    if(!Number.isInteger(pid)||pid<1||pid>0xffffffff)throw fault('INVALID_PID','Invalid Windows PID');
    const api=bindings(), {handle,error}=api.open(pid);
    if(invalid(handle)){
      if(error===ERROR_INVALID_PARAMETER)return null;
      if(error===ERROR_ACCESS_DENIED)throw fault('PROCESS_ACCESS_DENIED','Cannot open process handle');
      throw fault('PROCESS_QUERY_FAILED','Could not open Windows process handle');
    }
    let filetime;
    try{filetime=api.filetime(handle);ticks(filetime);}catch(e){api.close(handle);throw e;}
    let closed=false;
    const check=()=>{if(closed)throw fault('HANDLE_CLOSED','Windows process handle has been closed');};
    return Object.freeze({pid,filetime,
      active(){check();const status=api.wait(handle);if(status===WAIT_OBJECT_0)return false;if(status===WAIT_TIMEOUT)return true;throw fault('PROCESS_QUERY_FAILED','Could not read process wait state');},
      rss(){check();return api.rss(handle);},
      close(){if(!closed){closed=true;if(!api.close(handle))throw fault('PROCESS_QUERY_FAILED','Could not close process handle');}}
    });
  }
  return {open};
}
