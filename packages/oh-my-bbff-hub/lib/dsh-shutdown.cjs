'use strict';
// The existing Hub preload loads this only for a generation it started.
const {createServer}=require('node:http');
const {writeFileSync}=require('node:fs');
const {isAbsolute}=require('node:path');
const {timingSafeEqual}=require('node:crypto');
const file=process.env.BBFF_SHUTDOWN_ENDPOINT, secret=process.env.BBFF_SHUTDOWN_SECRET;
delete process.env.BBFF_SHUTDOWN_ENDPOINT;delete process.env.BBFF_SHUTDOWN_SECRET;
if(file&&isAbsolute(file)&&/^[A-Za-z0-9_-]{43}$/.test(secret??'')){
  const wanted=Buffer.from('Bearer '+secret,'ascii');let accepted=false;
  const server=createServer({maxHeaderSize:2048,requestTimeout:2000,headersTimeout:2000},(req,res)=>{
    const auth=Buffer.from(typeof req.headers.authorization==='string'?req.headers.authorization:'','utf8');
    res.setHeader('Connection','close');res.setHeader('Cache-Control','no-store');
    if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==`127.0.0.1:${server.address()?.port}`||auth.length!==wanted.length||!timingSafeEqual(auth,wanted)){res.writeHead(403).end();return;}
    if(req.method!=='POST'||req.url!=='/shutdown'||accepted||req.headers['transfer-encoding']!==undefined||Number(req.headers['content-length']??'0')!==0){res.writeHead(404).end();return;}
    if(process.listenerCount('SIGTERM')===0){res.writeHead(409).end();return;}
    accepted=true;
    res.writeHead(202);res.end(()=>{server.close();process.emit('SIGTERM');});
  });
  server.on('error',()=>{}); // no private endpoint or secret in diagnostic output
  server.listen({host:'127.0.0.1',port:0,exclusive:true},()=>{
    try{writeFileSync(file,JSON.stringify({pid:process.pid,port:server.address().port})+'\n',{flag:'wx',mode:0o600});server.unref();}
    catch{server.close();}
  });
}
