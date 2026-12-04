'use strict';
const {openSync,closeSync,fstatSync,readFileSync,writeFileSync,lstatSync,realpathSync,constants}=require('node:fs');
const {isAbsolute,dirname,basename}=require('node:path');

// This is an early birth notification, not authorization. The Hub binds it
// to an independently inspected kernel birth and the exact launch spec.
const slot=process.env.BBFF_DARWIN_SPAWN_SLOT;
if(slot!==undefined){
  delete process.env.BBFF_DARWIN_SPAWN_SLOT; // do not pass the slot to workers/forks
  const generation=process.env.BBFF_HUB_GENERATION, label=process.env.BBFF_LAUNCHD_LABEL;
  if(process.platform==='darwin'&&process.ppid===1&&typeof generation==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generation)&&
     typeof label==='string'&&new RegExp('^com\\.oh-my-bbff\\.dsh\\.[a-f0-9]{16}\\.'+generation+'$').test(label)&&
     isAbsolute(slot)&&basename(slot)==='slot.json'&&basename(dirname(slot))===`.darwin-launch-${generation}`){
    let fd;
    try{
      const dir=dirname(slot), st=lstatSync(dir);
      if(st.isDirectory()&&!st.isSymbolicLink()&&st.uid===process.getuid()&&(st.mode&0o077)===0&&realpathSync.native(dir)===dir){
        fd=openSync(slot,constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW|constants.O_WRONLY,0o600);
        writeFileSync(fd,JSON.stringify({pid:process.pid,ppid:1,generation,label})+'\n');
      }
    }catch{/* keep the original DSH start behavior */}
    finally{if(fd!==undefined)try{closeSync(fd);}catch{}}
  }
}
const file=process.env.BBFF_SHUTDOWN_ENDPOINT;
if(typeof file==='string'&&isAbsolute(file)&&/\.shutdown\.json$/.test(file)){
  let fd;
  try{
    const privateKey=suffix=>{
      fd=openSync(file.replace(/\.shutdown\.json$/,suffix),constants.O_RDONLY|constants.O_NOFOLLOW);
      try{
        const st=fstatSync(fd);if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)!==0||st.nlink!==1||st.size!==43)throw Error('Invalid generation key');
        const key=readFileSync(fd,'ascii');if(!/^[A-Za-z0-9_-]{43}$/.test(key))throw Error('Invalid generation key');return key;
      }finally{closeSync(fd);fd=undefined;}
    };
    if(process.env.BBFF_DREAMING_CONTROL_FILE==='1')process.env.BBFF_DREAMING_CONTROL_TOKEN=privateKey('.control-key');
    delete process.env.BBFF_DREAMING_CONTROL_FILE;
    process.env.BBFF_SHUTDOWN_SECRET=privateKey('.shutdown-key');
    require('./dsh-shutdown.cjs');
  }catch{throw Error('The Linux generation shutdown key could not be verified.');}
  finally{if(fd!==undefined)closeSync(fd);delete process.env.BBFF_SHUTDOWN_SECRET;delete process.env.BBFF_SHUTDOWN_ENDPOINT;}
}
