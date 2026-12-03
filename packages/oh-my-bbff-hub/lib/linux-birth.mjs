import {readFileSync} from 'node:fs';
const dead=new Set(['Z','X','x']);
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const birthRx=/^linux:([0-9a-f-]{36}):(\d{1,20})$/;
export function parseProcStat(text){
  const at=text.lastIndexOf(')'), prefix=/^(\d+) \(/.exec(text), fields=text.slice(at+1).trim().split(/\s+/);
  if(!prefix||at<3||fields.length<20||!/^\d+$/.test(fields[1])||!/^\d+$/.test(fields[3])||!/^\d{1,20}$/.test(fields[19]))throw Error('Invalid Linux process stat');
  return {pid:+prefix[1],state:fields[0],parentPid:+fields[1],sessionId:+fields[3],start:fields[19]};
}
export function bootIdentity(){
  const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  if(!uuid.test(boot))throw Error('Invalid Linux boot identity');return boot;
}
export function liveProcess(pid,key,boot=bootIdentity()){
  if(!Number.isSafeInteger(pid)||pid<1)return false;
  const wanted=birthRx.exec(key??'');if(!wanted||wanted[1]!==boot)return false;
  try{const stat=parseProcStat(readFileSync(`/proc/${pid}/stat`,'utf8'));return !dead.has(stat.state)&&stat.pid===pid&&stat.start===wanted[2];}
  catch{return false;}
}
export function linuxBirthOrder(a,b){
  const x=birthRx.exec(a??''),y=birthRx.exec(b??'');return x&&y&&x[1]===y[1]?BigInt(x[2])<=BigInt(y[2]):false;
}
