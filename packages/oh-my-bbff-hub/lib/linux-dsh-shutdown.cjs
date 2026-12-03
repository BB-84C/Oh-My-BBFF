'use strict';
const {openSync,closeSync,fstatSync,readFileSync,constants}=require('node:fs');
const {isAbsolute}=require('node:path');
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
