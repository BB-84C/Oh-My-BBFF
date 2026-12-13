import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {isAbsolute,join} from 'node:path';
import {promisify} from 'node:util';

const exec=promisify(execFile);
export const PUBLIC_FIRST=3081, PUBLIC_LAST=3112;
const port=n=>Number.isInteger(n)&&n>=1&&n<=65535;
const failure=(code,message)=>Object.assign(Error(message),{code,status:409});
const unverified=()=>failure('PUBLIC_PORT_POLICY_UNVERIFIED','Hub could not verify the Windows TCP port policy. Use an explicit listening port or restart Hub after checking the port exclusions.');
export const inPortRanges=(value,ranges)=>ranges.some(([first,last])=>value>=first&&value<=last);
const range=(first,last)=>{
  if(!port(first)||!port(last)||last<first)throw unverified();
  return [first,last];
};

// netsh labels are localized. The two scalar values and numeric table are
// stable; reject ambiguous/truncated output, including a missing table.
export function parseWindowsPublicPortPolicy(dynamic,excluded){
  const values=[...dynamic.matchAll(/^\s*[^:\r\n]+:\s*(\d+)\s*$/gm)].map(m=>Number(m[1]));
  if(values.length!==2||values[1]<1)throw unverified();
  const lines=excluded.split(/\r?\n/), head=lines.findIndex(s=>/^\s*-{3,}\s+-{3,}\s*$/.test(s));
  if(head<0)throw unverified();
  const blocked=[];
  for(const line of lines.slice(head+1)){
    if(!line.trim())continue;
    if(/^\s*\*/.test(line))break;
    const m=/^\s*(\d+)\s+(\d+)\s*\*?\s*$/.exec(line);
    if(!m)throw unverified();
    blocked.push(range(Number(m[1]),Number(m[2])));
  }
  return {dynamic:[range(values[0],values[0]+values[1]-1)],excluded:blocked};
}

export async function readPublicPortPolicy(platform=process.platform,{run=exec,systemRoot=process.env.SystemRoot}={}){
  if(platform==='win32'){
    if(!systemRoot||!isAbsolute(systemRoot))throw unverified();
    const bin=join(systemRoot,'System32','netsh.exe'), opts={windowsHide:true,timeout:2500,maxBuffer:128*1024,encoding:'utf8'};
    try{
      const [a,b]=await Promise.all([run(bin,['interface','ipv4','show','dynamicport','tcp'],opts),run(bin,['interface','ipv4','show','excludedportrange','protocol=tcp'],opts)]);
      return parseWindowsPublicPortPolicy(a.stdout,b.stdout);
    }catch{throw unverified();}
  }
  // POSIX's bind is authoritative. Read the local ephemeral range where
  // available so a review has the same optional diagnostic on those hosts.
  try{
    const opts={timeout:1500,maxBuffer:4096,encoding:'utf8'};
    const text=platform==='linux'?await readFile('/proc/sys/net/ipv4/ip_local_port_range','utf8'):
      platform==='darwin'?(await run('/usr/sbin/sysctl',['-n','net.inet.ip.portrange.first','net.inet.ip.portrange.last','net.inet.ip.portrange.hifirst','net.inet.ip.portrange.hilast'],opts)).stdout:'';
    const values=text.trim().split(/\s+/).map(Number), dynamic=[];
    for(let i=0;i+1<values.length;i+=2)dynamic.push(range(values[i],values[i+1]));
    return {dynamic,excluded:[]};
  }catch{return {dynamic:[],excluded:[]};}
}

// Started once during Hub initialization, never by a status or review
// request. A failed snapshot does not stop listeners already assigned.
export function startPublicPortPolicy(read=readPublicPortPolicy){
  const pending=Promise.resolve().then(()=>read());pending.catch(()=>{});
  return ()=>pending;
}

export async function probePublicPort(port,host='127.0.0.1'){
  const socket=createServer();
  try{const bound=once(socket,'listening');socket.listen({host,port,exclusive:true});await bound;return true;}
  catch(e){if(['EADDRINUSE','EACCES','EADDRNOTAVAIL'].includes(e.code))return false;throw e;}
  finally{if(socket.listening)await new Promise((resolve,reject)=>socket.close(e=>e?reject(e):resolve()));}
}

export async function choosePublicPort({policy,excluded=[],tryBind}){
  const {dynamic,excluded:blocked}=await policy();
  const used=new Set(excluded);
  for(let p=PUBLIC_FIRST;p<=PUBLIC_LAST;p++){
    if(used.has(p)||inPortRanges(p,blocked))continue;
    if(await tryBind(p))return {port:p,dynamic:inPortRanges(p,dynamic)};
  }
  throw failure('PUBLIC_PORT_BAND_FULL',`No free Hub listening port in ${PUBLIC_FIRST}–${PUBLIC_LAST}. Free a port in that band or assign an explicit listening port in Connections.`);
}
