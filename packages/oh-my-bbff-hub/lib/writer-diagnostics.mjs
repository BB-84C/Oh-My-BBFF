import {nodeScript,servingDsh} from './native-inventory.mjs';

/** Expose only a whitelisted invocation summary, never the raw argv or paths. */
export function writerHint(row){
  let profile=null;
  if(row.commandLine&&servingDsh(row)){
    const {args,entry}=nodeScript(row.commandLine), cli=args.slice(/[\\/]dsh\.exe$/i.test(row.executable??'')?1:entry+1);
    let candidate='web';
    for(let i=0;i<cli.length;i++){
      const arg=cli[i];
      if(arg==='--')break;
      if(arg==='--profile'){candidate=cli[i+1];break;}
      if(arg.startsWith('--profile=')){candidate=arg.slice(10);break;}
      if(arg==='--trusted-host'||arg.startsWith('--trusted-host=')){while(cli[i+1]&&!cli[i+1].startsWith('-'))i++;continue;}
      if(['--host','--port','--patch','--from-default-profile','--public-url','--tls-cert','--tls-key'].includes(arg)){i++;continue;}
      if(!arg.startsWith('-')){candidate=arg;break;}
    }
    if(typeof candidate==='string'&&/^[a-zA-Z0-9][\w.-]{0,63}$/.test(candidate))profile=candidate;
  }
  let started=null;
  try{
    if(/^\d{1,20}$/.test(row.creationKey??'')){
      const ms=Number((BigInt(row.creationKey)-621355968000000000n)/10000n);
      if(ms>=0&&ms<=8640000000000000)started=new Date(ms).toISOString();
    }
  }catch{}
  return {pid:row.pid,profile,started};
}
export function competingWritersMessage(rows,pids=[]){
  const items=[...new Map([...pids.map(pid=>writerHint({pid})),...rows.map(writerHint)].filter(r=>Number.isInteger(r.pid)&&r.pid>0).map(r=>[r.pid,r])).values()];
  const shown=items.slice(0,6).map(r=>`PID ${r.pid} (${r.profile?`dsh --profile ${r.profile}`:'DSH profile unavailable'}, ${r.started?`started ${r.started}`:'start time unavailable'})`);
  if(items.length>shown.length)shown.push(`${items.length-shown.length} more`);
  return `Possible competing DSH writer${items.length===1?'':'s'}${shown.length?`: ${shown.join('; ')}`:''}. Stop the competing process, then press Start.`;
}
