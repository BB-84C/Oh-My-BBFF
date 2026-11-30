#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {serveHub,createOpenUrl,readSettings} from '../lib/hub.mjs';
import {redactLog} from '../lib/launch.mjs';
import {resolveDshHome} from '../lib/hub-paths.js';
import {controlService} from '../lib/service.mjs';
import {readFile} from 'node:fs/promises';
import {tailscalePlan} from '../lib/remote/transports.mjs';
const help=`Usage: oh-my-bbff-hub <serve|open|status>\n\n  serve [--port N] [--dsh-entry PATH] [--dsh-node PATH] [--remote-config PATH]\n        [--heap-mib N] [--memory-alert-mib N] [--trusted-host AUTHORITY]\n  open    Print a fresh one-time onboarding link (expires in 60 seconds)\n  status  Print persisted configuration, not process liveness\n\nDSH_HOME selects the installation; the default Hub address is 127.0.0.1:3079.\n`;
const qty=(value,label)=>{if(!/^\d+$/.test(value)||Number(value)>Number.MAX_SAFE_INTEGER)throw Error(`Invalid ${label}`);return Number(value);};
export async function main(argv=process.argv.slice(2)){
  const [command,...args]=argv;
  if(command===undefined||command==='--help'||['--help','-h'].some(x=>args.includes(x))){console.log(help);return;}
  if(command==='open'&&args.length===0){console.log(await createOpenUrl());return;}
  if(command==='status'&&args.length===0){const s=await readSettings();console.log(JSON.stringify({hubPort:s.hubPort,revision:s.revision,profile:'web',desired:s.instances.web.desired}));return;}
  if(command==='service-home'&&args.length===0){console.log(JSON.stringify(resolveDshHome()));return;}
  if(command==='service-control'&&args.length===3){console.log(JSON.stringify(await controlService(args[0],args[1],qty(args[2],'port'))));return;}
  if(command==='tailscale-plan'&&args.length===4){const [hostname,hubHttpsPort,hubPort,webPort]=args;console.log(JSON.stringify(tailscalePlan({hostname,hubHttpsPort:qty(hubHttpsPort,'hub HTTPS port'),hubPort:qty(hubPort,'hub port'),webPort:qty(webPort,'web port')}),null,2));return;}
  if(command!=='serve')throw Error('Unknown command; use --help');
  const {values}=parseArgs({args,options:{port:{type:'string'},'dsh-entry':{type:'string'},'dsh-node':{type:'string'},'heap-mib':{type:'string'},'memory-alert-mib':{type:'string'},'trusted-host':{type:'string',multiple:true},'public-port':{type:'string'},'remote-config':{type:'string'},'service-id':{type:'string'}}});
  const opt=(k)=>values[k]===undefined?undefined:qty(values[k],k);
  const remote=values['remote-config']?JSON.parse(await readFile(values['remote-config'],'utf8')):{};
  const hub=await serveHub({relay:remote.relay,tailscale:remote.tailscale,port:opt('port'),publicPort:values['public-port']==='auto'?'auto':opt('public-port'),entry:values['dsh-entry'],dshNode:values['dsh-node'],heapMiB:opt('heap-mib'),memoryLimit:(opt('memory-alert-mib')??0)*1048576,authorities:values['trusted-host'],serviceId:values['service-id'],onError:e=>console.error(redactLog(e.message))});
  process.once('SIGINT',()=>void hub.close());process.once('SIGTERM',()=>void hub.close());
  if(!values['service-id'])console.log('Oh-My-BBFF Hub: '+await hub.launchUrl());
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(e=>{console.error(redactLog(e.message));process.exitCode=1;});
