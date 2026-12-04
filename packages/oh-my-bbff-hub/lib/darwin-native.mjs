import {createRequire} from 'node:module';
import {isAbsolute} from 'node:path';

const req=createRequire(import.meta.url), decode=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const uuid='[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', bootPattern=new RegExp(`^${uuid}$`);
export const darwinBirthPattern=new RegExp(`^darwin:${uuid}:[1-9]\\d{0,19}$`);
const birth=(boot,id)=>`darwin:${boot}:${id}`;
const pidOK=pid=>Number.isInteger(pid)&&pid>0&&pid<=0x7fffffff;
const fault=(code,message,details={})=>Object.assign(Error(message),{code,...details});
export const darwinNativeUnsupported=e=>e?.nativeUnsupported===true;
export const sameDarwinIdentity=(a,b)=>!!a&&!!b&&a.platform==='darwin'&&b.platform==='darwin'&&darwinBirthPattern.test(a.creationKey)&&a.pid===b.pid&&a.creationKey===b.creationKey&&a.ownerId===b.ownerId&&a.sessionId===b.sessionId&&a.executable===b.executable&&a.commandLine===b.commandLine;
// Ancestry must connect PID *and* unique ID on each edge, not just compare ages.
export function darwinParentMatches(parent,child){
  return parent?.pid===child?.parentPid&&darwinBirthPattern.test(parent?.creationKey)&&child.parentCreationKey===parent.creationKey;
}
function readCString(buffer,offset,limit=buffer.length){
  const end=buffer.indexOf(0,offset);
  if(end<offset||end>=limit)throw Error('Invalid macOS process string.');
  return [decode.decode(buffer.subarray(offset,end)),end+1];
}
// KERN_PROCARGS2: argc, exec path, NUL padding, argc argv strings, then env.
// Do not decode any byte beyond the counted arguments.
export function decodeProcargs2(raw){
  if(!Buffer.isBuffer(raw)||raw.length<8)throw Error('Invalid macOS argv frame.');
  const argc=raw.readInt32LE(0);
  if(argc<1||argc>32768)throw Error('Invalid macOS argument count.');
  let [exe,at]=readCString(raw,4);
  if(!isAbsolute(exe))throw Error('macOS process has no absolute executable.');
  while(at<raw.length&&raw[at]===0)at++;
  const argv=[];
  for(let i=0;i<argc;i++){const [x,end]=readCString(raw,at);argv.push(x);at=end;}
  return {exe,argv};
}

const comm=(raw,at)=>raw.subarray(at,at+16).toString('utf8').split('\0',1)[0];
export function decodeBSDInfo(raw,pid){
  if(raw.length!==136||raw.readUInt32LE(12)!==pid)throw Error('Invalid macOS full process record.');
  return {pid,parentPid:raw.readUInt32LE(16),uid:raw.readUInt32LE(20),ruid:raw.readUInt32LE(28),comm:comm(raw,48),dead:raw.readUInt32LE(4)===5||!!(raw.readUInt32LE(0)&4)};
}
export function decodeShortBSDInfo(raw,pid){
  if(raw.length!==64||raw.readUInt32LE(0)!==pid)throw Error('Invalid macOS short process record.');
  return {pid,parentPid:raw.readUInt32LE(4),uid:raw.readUInt32LE(36),ruid:raw.readUInt32LE(44),comm:comm(raw,16),dead:raw.readUInt32LE(12)===5||!!(raw.readUInt32LE(32)&4)};
}
export function decodeUniqueInfo(raw,boot){
  if(raw.length!==56||!bootPattern.test(boot))throw Error('Invalid macOS unique process record.');
  const id=raw.readBigUInt64LE(16), parent=raw.readBigUInt64LE(24);
  if(!id)throw Error('Invalid macOS unique process ID.');
  return {creationKey:birth(boot,id),parentCreationKey:parent?birth(boot,parent):null};
}

let native;
export function darwinNative({report}={}){
  if(!report&&native)return native;
  const publish=(code,ok,errno,returnedSize,expectedSize)=>report?.({code,ok,errno,returnedSize,expectedSize});
  const rejected=(code,errno=null,returnedSize=null,expectedSize=null,nativeUnsupported=false)=>fault(code,`macOS native check failed (${code}).`,{errno,returnedSize,expectedSize,nativeUnsupported});
  const load=(code,fn)=>{try{const result=fn();publish(code,true,null,null,null);return result;}catch{publish(code,false,null,null,null);throw rejected(code,null,null,null,true);}};
  if(process.platform!=='darwin'||!['arm64','x64'].includes(process.arch))throw rejected('DARWIN_NATIVE_UNSUPPORTED',null,null,null,true);
  const k=load('DARWIN_KOFFI',()=>req('koffi')), lib=load('DARWIN_LIBPROC',()=>k.load('/usr/lib/libproc.dylib')), sys=load('DARWIN_LIBSYSTEM',()=>k.load('/usr/lib/libSystem.B.dylib'));
  const symbol=(code,fn)=>{let f;return (...args)=>{f??=load(code+'_SYMBOL',fn);return f(...args);};};
  const list=symbol('DARWIN_LIST_PIDS',()=>lib.func('int proc_listallpids(void *buffer, int length)'));
  const pidinfo=symbol('DARWIN_PIDINFO',()=>lib.func('int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int length)'));
  const pidpath=symbol('DARWIN_PIDPATH',()=>lib.func('int proc_pidpath(int pid, void *buffer, uint32_t length)'));
  const getsid=symbol('DARWIN_GETSID',()=>sys.func('int getsid(int pid)'));
  const sysctl=symbol('DARWIN_SYSCTL',()=>sys.func('int sysctl(const void *name, uint32_t namelen, void *old, void *oldlen, const void *value, size_t size)'));
  const sysctlbyname=symbol('DARWIN_BOOT_UUID',()=>sys.func('int sysctlbyname(const char *name, void *old, void *oldlen, const void *value, size_t size)'));
  const kqueue=symbol('DARWIN_KQUEUE',()=>sys.func('int kqueue()'));
  const kevent=symbol('DARWIN_KEVENT64',()=>sys.func('int kevent64(int queue, const void *changes, int nchanges, void *events, int nevents, unsigned int flags, const void *timeout)'));
  const close=symbol('DARWIN_CLOSE',()=>sys.func('int close(int fd)'));
  const fcntl=symbol('DARWIN_FCNTL',()=>sys.func('int fcntl(int fd, int command, ...)'));
  const statfs=symbol('DARWIN_STATFS',()=>sys.func(process.arch==='x64'?'statfs$INODE64':'statfs','int',['str','void *']));
  const aclGet=symbol('DARWIN_ACL_GET',()=>sys.func('void *acl_get_fd_np(int fd, int kind)'));
  const aclFree=symbol('DARWIN_ACL_FREE',()=>sys.func('int acl_free(void *acl)'));
  // errno is meaningful only after a failing return; do not report stale errno
  // on success. BSD ENOTSUP=45, ENOSYS=78, EOPNOTSUPP=102.
  const unsupported=errno=>[45,78,102].includes(errno);
  function check(code,ok,errno=null,size=null,expected=null,abi=false){
    publish(code,ok,errno,size,expected);
    if(!ok)throw rejected(code,errno,size,expected,abi||unsupported(errno));
  }
  function zeroCall(code,n){check(code,n===0,n===0?null:k.errno());}
  function aclFreeOfEntries(fd){
    const acl=aclGet(fd,0x100); // ACL_TYPE_EXTENDED
    const errno=acl?null:k.errno();
    check('DARWIN_ACL_GET',!!acl||errno===2,errno); // ENOENT: no extended ACL
    if(!acl)return true;
    zeroCall('DARWIN_ACL_FREE',aclFree(acl));return false;
  }
  function kernel(code,call,out,expected=null){
    const len=Buffer.alloc(8);len.writeBigUInt64LE(BigInt(out.length));
    const n=call(out,len), errno=n===0?null:k.errno(), size=Number(len.readBigUInt64LE());
    check(code,n===0&&size>0&&size<=out.length&&(expected===null||size===expected),errno,size,expected,n===0);
    return out.subarray(0,size);
  }
  function mibRecord(code,ids,out,expected){
    const mib=Buffer.alloc(ids.length*4);ids.forEach((x,i)=>mib.writeInt32LE(x,i*4));
    return kernel(code,(b,len)=>sysctl(mib,ids.length,b,len,null,0),out,expected);
  }
  function bootIdentity(){
    const code='DARWIN_BOOT_UUID', bytes=kernel(code,(b,len)=>sysctlbyname('kern.bootsessionuuid',b,len,null,0),Buffer.alloc(64),37);
    const value=bytes.subarray(0,36).toString('ascii').toLowerCase();
    check('DARWIN_BOOT_UUID_FORMAT',bytes[36]===0&&bootPattern.test(value),null,bytes.length,37,true);
    return value;
  }
  let boot,argmax;
  function record(pid,flavor,length,code,parse){
    if(!pidOK(pid))throw rejected('DARWIN_INVALID_PID');
    const b=Buffer.alloc(length), size=pidinfo(pid,flavor,0,b,b.length), errno=size<=0?k.errno():null;
    if(size<=0&&errno===3){publish(code,false,errno,size,length);return null;} // ESRCH, ordinary churn
    check(code,size===length,errno,size,length,size>0||pid===process.pid&&errno===22);
    try{return parse(b);}catch{throw rejected(code+'_FORMAT',null,size,length,true);}
  }
  const short=pid=>record(pid,13,64,'DARWIN_SHORT_BSDINFO',b=>decodeShortBSDInfo(b,pid));
  const full=pid=>record(pid,3,136,'DARWIN_FULL_BSDINFO',b=>decodeBSDInfo(b,pid));
  const unique=pid=>{boot??=bootIdentity();return record(pid,17,56,'DARWIN_UNIQUEINFO',b=>decodeUniqueInfo(b,boot));};
  function brief(pid){
    const before=unique(pid);if(!before)return null;
    const info=full(pid);if(!info)return null;
    const after=unique(pid);return after?.creationKey===before.creationKey&&after.parentCreationKey===before.parentCreationKey?{...info,...after}:null;
  }
  function active(pid,key){if(!darwinBirthPattern.test(key??''))return false;const now=brief(pid);return !!now&&!now.dead&&now.creationKey===key;}
  function argvRecord(pid){
    if(argmax===undefined){
      const n=mibRecord('DARWIN_ARGMAX',[1,8],Buffer.alloc(4),4).readUInt32LE();
      check('DARWIN_ARGMAX_RANGE',n>=4096&&n<=8*2**20,null,4,4,true);argmax=n;
    }
    const args=Buffer.alloc(argmax);
    try{
      const bytes=mibRecord('DARWIN_PROCARGS2',[1,49,pid],args);
      try{return decodeProcargs2(bytes);}catch{throw rejected('DARWIN_PROCARGS2_FORMAT',null,bytes.length,null,pid===process.pid);}
    }finally{args.fill(0);}
  }
  function inspect(pid){
    const first=brief(pid);if(!first||first.dead)return null;
    try{
      const path=Buffer.alloc(4096), size=pidpath(pid,path,path.length);
      check('DARWIN_PIDPATH',size>0&&size<=path.length,size<=0?k.errno():null,size);
      let executable;try{[executable]=readCString(path,0);}catch{throw rejected('DARWIN_PIDPATH_FORMAT',null,size);}
      check('DARWIN_PIDPATH_FORMAT',isAbsolute(executable),null,size);
      const sessionId=getsid(pid);check('DARWIN_GETSID',sessionId>0,sessionId<=0?k.errno():null);
      const {argv}=argvRecord(pid);
      let rss=null;
      try{rss=record(pid,4,96,'DARWIN_TASKINFO',b=>Number(b.readBigUInt64LE(8)));}catch(e){if(report)throw e;}
      const last=brief(pid);if(!last||last.dead||last.creationKey!==first.creationKey||last.uid!==first.uid)return null;
      return {...last,platform:'darwin',ownerId:`uid:${last.uid}`,sessionId,executable,argv,commandLine:JSON.stringify(argv),rss};
    }catch(e){if(!darwinNativeUnsupported(e)&&!active(pid,first.creationKey))return null;throw e;}
  }
  function pids(){
    const count=list(null,0);
    check('DARWIN_LIST_PIDS_COUNT',count>0&&count<=65536,count<=0?k.errno():null,count);
    for(let i=0;i<3;i++){
      const max=count+64*(i+1), raw=Buffer.alloc(max*4), n=list(raw,raw.length), errno=n<=0?k.errno():null;
      if(n<=0||n>max)check('DARWIN_LIST_PIDS',false,errno,n*4,raw.length,n>max);
      if(n<max){publish('DARWIN_LIST_PIDS',true,null,n*4,raw.length);return [...new Set(Array.from({length:n},(_,j)=>raw.readInt32LE(j*4)).filter(pidOK))];}
    }
    throw rejected('DARWIN_LIST_PIDS_TRUNCATED');
  }
  function watch(pid,key){
    if(!active(pid,key))return null;
    const fd=kqueue();check('DARWIN_KQUEUE',fd>=0,fd<0?k.errno():null);
    let open=true, exitObserved=false;
    const release=()=>{if(open){open=false;zeroCall('DARWIN_CLOSE',close(fd));}};
    try{
      zeroCall('DARWIN_FCNTL_CLOEXEC',fcntl(fd,2,'int',1)); // F_SETFD / FD_CLOEXEC
      const change=Buffer.alloc(48), event=Buffer.alloc(48), zero=Buffer.alloc(16);
      change.writeBigUInt64LE(BigInt(pid),0);change.writeInt16LE(-5,8);change.writeUInt16LE(0x11,10);change.writeUInt32LE(0x80000000,12); // PROC / ADD | ONESHOT / EXIT
      const added=kevent(fd,change,1,null,0,1,zero);
      check('DARWIN_KEVENT64_ADD',added===0,added<0?k.errno():null,added,0);
      if(!active(pid,key)){release();return null;}
      return {close:release,get exitObserved(){return exitObserved;},active(){
        if(!open)return false;
        const n=kevent(fd,null,0,event,1,1,zero); // IMMEDIATE, never block the event loop
        const kernelError=n===1&&(event.readUInt16LE(10)&0x4000);
        const matches=n===1&&!kernelError&&event.readInt16LE(8)===-5&&event.readBigUInt64LE(0)===BigInt(pid)&&(event.readUInt32LE(12)&0x80000000);
        check('DARWIN_KEVENT64_POLL',n===0||!!matches,n<0?k.errno():kernelError?Number(event.readBigInt64LE(16)):null,n===1?event.length:n,n===0?0:event.length);
        if(n===0)return active(pid,key);
        exitObserved=true;release();return false;
      }};
    }catch(error){release();if(!darwinNativeUnsupported(error)&&!active(pid,key))return null;throw error;}
  }
  function filesystem(path){
    const raw=Buffer.alloc(4096), n=statfs(path,raw);
    check('DARWIN_STATFS',n===0,n===0?null:k.errno(),null,raw.length);
    let type;try{[type]=readCString(raw,72,88);}catch{throw rejected('DARWIN_STATFS_FORMAT',null,null,raw.length,true);}
    check('DARWIN_STATFS_FORMAT',!!type,null,null,raw.length,true);
    return {type,local:!!(raw.readUInt32LE(64)&0x1000)}; // MNT_LOCAL
  }
  const api={short,full,unique,brief,inspect,active,argvRecord,bootIdentity,pids,watch,filesystem,aclFree:aclFreeOfEntries};
  return report?api:(native=api);
}
