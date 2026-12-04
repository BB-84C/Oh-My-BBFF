import {createRequire} from 'node:module';
import {isAbsolute} from 'node:path';

const req=createRequire(import.meta.url), decode=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const fault=(message,code='DARWIN_IDENTITY_UNVERIFIED')=>Object.assign(Error(message),{code});
const pidOK=pid=>Number.isInteger(pid)&&pid>0&&pid<=0x7fffffff;
const usec=(sec,micro)=>sec*1000000n+micro;
export const darwinBirthPattern=/^darwin:\d{1,20}:\d{1,20}$/;
export const darwinBirthOrder=(a,b)=>darwinBirthPattern.test(a)&&darwinBirthPattern.test(b)&&a.split(':')[1]===b.split(':')[1]&&BigInt(a.split(':')[2])<=BigInt(b.split(':')[2]);
export const sameDarwinIdentity=(a,b)=>!!a&&!!b&&a.platform==='darwin'&&b.platform==='darwin'&&a.pid===b.pid&&a.creationKey===b.creationKey&&a.ownerId===b.ownerId&&a.sessionId===b.sessionId&&a.executable===b.executable&&a.commandLine===b.commandLine;
function readCString(buffer,offset,limit=buffer.length){
  const end=buffer.indexOf(0,offset);
  if(end<offset||end>=limit)throw fault('Invalid macOS process string.');
  return [decode.decode(buffer.subarray(offset,end)),end+1];
}
// KERN_PROCARGS2: argc, exec path, NUL padding, argc argv strings, then env.
// Do not decode any byte beyond the counted arguments.
export function decodeProcargs2(raw){
  if(!Buffer.isBuffer(raw)||raw.length<8)throw fault('Invalid macOS argv frame.');
  const argc=raw.readInt32LE(0);
  if(argc<1||argc>32768)throw fault('Invalid macOS argument count.');
  let [exe,at]=readCString(raw,4);
  if(!isAbsolute(exe))throw fault('macOS process has no absolute executable.');
  while(at<raw.length&&raw[at]===0)at++;
  const argv=[];
  for(let i=0;i<argc;i++){const [x,end]=readCString(raw,at);argv.push(x);at=end;}
  return {exe,argv};
}

export function decodeBSDInfo(raw,pid,boot){
  if(raw.length!==136||raw.readUInt32LE(12)!==pid)throw fault('Invalid macOS process record.');
  const sec=raw.readBigUInt64LE(120),micro=raw.readBigUInt64LE(128);
  if(sec===0n||micro>999999n)throw fault('Invalid macOS process birth.');
  return {pid,creationKey:`darwin:${boot}:${usec(sec,micro)}`,parentPid:raw.readUInt32LE(16),uid:raw.readUInt32LE(20),ruid:raw.readUInt32LE(28),comm:readCString(Buffer.concat([raw.subarray(48,64),Buffer.alloc(1)]),0)[0],dead:raw.readUInt32LE(4)===5||!!(raw.readUInt32LE(0)&4)};
}

let native;
export function darwinNative(){
  if(native)return native;
  if(process.platform!=='darwin'||!['arm64','x64'].includes(process.arch))throw fault('No verified macOS process ABI for this platform.','DARWIN_NATIVE_UNSUPPORTED');
  let k,lib,sys;
  try{k=req('koffi');lib=k.load('/usr/lib/libproc.dylib');sys=k.load('/usr/lib/libSystem.B.dylib');}
  catch{throw fault('The prebuilt macOS process adapter could not be loaded.','DARWIN_NATIVE_UNSUPPORTED');}
  const list=lib.func('int proc_listallpids(void *buffer, int length)');
  const filter=lib.func('int proc_listpids(uint32_t type, uint32_t selection, void *buffer, int length)');
  const pidinfo=lib.func('int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int length)');
  const pidpath=lib.func('int proc_pidpath(int pid, void *buffer, uint32_t length)');
  const getsid=sys.func('int getsid(int pid)');
  const sysctl=sys.func('int sysctl(const void *name, uint32_t namelen, void *old, void *oldlen, const void *value, size_t size)');
  const kqueue=sys.func('int kqueue()');
  const kevent=sys.func('int kevent64(int queue, const void *changes, int nchanges, void *events, int nevents, unsigned int flags, const void *timeout)');
  const close=sys.func('int close(int fd)');
  const fcntl=sys.func('int fcntl(int fd, int command, ...)');
  const statfs=sys.func(process.arch==='x64'?'statfs$INODE64':'statfs','int',['str','void *']);
  const aclGet=sys.func('void *acl_get_fd_np(int fd, int kind)');
  const aclFree=sys.func('int acl_free(void *acl)');
  function aclFreeOfEntries(fd){
    const acl=aclGet(fd,0x100); // ACL_TYPE_EXTENDED
    if(!acl)return k.errno()===2; // ENOENT on this already-open, verified object
    aclFree(acl);return false;
  }
  function kernel(ids,out){
    const mib=Buffer.alloc(ids.length*4), len=Buffer.alloc(8);ids.forEach((x,i)=>mib.writeInt32LE(x,i*4));len.writeBigUInt64LE(BigInt(out.length));
    if(sysctl(mib,ids.length,out,len,null,0)!==0)throw fault('Could not inspect the macOS kernel record.');
    const size=Number(len.readBigUInt64LE());if(size<=0||size>out.length)throw fault('Invalid macOS kernel record length.');return out.subarray(0,size);
  }
  const bootRaw=kernel([1,21],Buffer.alloc(16)); // CTL_KERN, KERN_BOOTTIME (timeval)
  const bootSec=bootRaw.readBigInt64LE(0), bootMicro=BigInt(bootRaw.readInt32LE(8));
  if(bootSec<=0n||bootMicro<0n||bootMicro>999999n)throw fault('Unverified macOS boot time.');
  const boot=usec(bootSec,bootMicro).toString(), argmax=kernel([1,8],Buffer.alloc(4)).readUInt32LE();
  if(argmax<4096||argmax>8*2**20)throw fault('Unverified macOS argument limit.');
  function brief(pid){
    if(!pidOK(pid))throw fault('Invalid macOS process PID.');
    const raw=Buffer.alloc(136), size=pidinfo(pid,3,0,raw,raw.length);
    if(size===0&&k.errno()===3)return null;
    if(size!==raw.length)throw fault('Could not inspect the macOS process.');
    return decodeBSDInfo(raw,pid,boot);
  }
  function active(pid,key){const now=brief(pid);return !!now&&!now.dead&&now.creationKey===key;}
  function inspect(pid){
    const first=brief(pid);if(!first||first.dead)return null;
    try{
      const path=Buffer.alloc(4096), args=Buffer.alloc(argmax), task=Buffer.alloc(96);
      if(pidpath(pid,path,path.length)<=0)throw fault('macOS executable not verified.');
      const [executable]=readCString(path,0), sessionId=getsid(pid);
      let argv;
      try{({argv}=decodeProcargs2(kernel([1,49,pid],args)));}finally{args.fill(0);} // KERN_PROCARGS2
      const rss=pidinfo(pid,4,0,task,task.length)===task.length?Number(task.readBigUInt64LE(8)):null;
      if(!isAbsolute(executable)||sessionId<=0)throw fault('macOS executable or session not verified.');
      const last=brief(pid);if(!last||last.dead||last.creationKey!==first.creationKey)return null;
      return {pid,platform:'darwin',creationKey:first.creationKey,ownerId:`uid:${last.uid}`,sessionId,parentPid:last.parentPid,executable,argv,commandLine:JSON.stringify(argv),rss};
    }catch(e){if(!active(pid,first.creationKey))return null;throw e;}
  }
  function pids(uid){
    const count=list(null,0);
    if(count<1||count>65536)throw fault('Incomplete macOS process census.');
    function scan(kind){
      for(let i=0;i<3;i++){
        const raw=Buffer.alloc((count+64*(i+1))*4), bytes=filter(kind,uid,raw,raw.length);
        if(bytes>0&&bytes<raw.length&&bytes%4===0)return Array.from({length:bytes/4},(_,i)=>raw.readInt32LE(i*4)).filter(pidOK);
      }
      throw fault('Incomplete macOS user process census.');
    }
    // Effective and real UID lists, not only PIDs in an inherited session.
    return [...new Set([...scan(4),...scan(5)])];
  }
  function watch(pid,key){
    if(!active(pid,key))return null;
    const fd=kqueue();if(fd<0)throw fault('Could not allocate macOS generation exit observer.');
    let open=true;
    const release=()=>{if(open){open=false;close(fd);}};
    try{
      if(fcntl(fd,2,'int',1)!==0)throw fault('Could not protect macOS generation observer descriptor.'); // F_SETFD / FD_CLOEXEC
      const change=Buffer.alloc(48), event=Buffer.alloc(48), zero=Buffer.alloc(16);
      change.writeBigUInt64LE(BigInt(pid),0);change.writeInt16LE(-5,8);change.writeUInt16LE(0x11,10);change.writeUInt32LE(0x80000000,12); // PROC / ADD | ONESHOT / EXIT
      if(kevent(fd,change,1,null,0,1,zero)<0)throw fault('Could not subscribe to the macOS generation exit.');
      if(!active(pid,key)){release();return null;}
      return {close:release,active(){
        if(!open)return false;
        const n=kevent(fd,null,0,event,1,1,zero); // IMMEDIATE and timespec {0,0}; no event loop wait
        if(n===0)return active(pid,key);
        if(n===1&&!(event.readUInt16LE(10)&0x4000)&&event.readInt16LE(8)===-5&&event.readBigUInt64LE(0)===BigInt(pid)&&(event.readUInt32LE(12)&0x80000000)){release();return false;}
        throw fault('Could not verify macOS generation exit.');
      }};
    }catch(error){release();if(!active(pid,key))return null;throw error;}
  }
  function filesystem(path){
    // Darwin's 64-bit statfs structure includes f_flags and f_fstypename;
    // f_type alone (the Node statfs projection) is a runtime VFS number.
    const raw=Buffer.alloc(4096);
    if(statfs(path,raw)!==0)throw fault('Could not read the macOS storage filesystem.');
    const [type]=readCString(raw,72,88);
    return {type,local:!!(raw.readUInt32LE(64)&0x1000)}; // MNT_LOCAL
  }
  return native={brief,inspect,active,pids,watch,filesystem,aclFree:aclFreeOfEntries};
}
