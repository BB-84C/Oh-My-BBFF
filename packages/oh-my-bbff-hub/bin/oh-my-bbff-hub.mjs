#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {serveHub,readSettings} from '../lib/hub.mjs';
import {redactLog} from '../lib/launch.mjs';
import {resolveDshHome,hubPaths} from '../lib/hub-paths.js';
import {approvedBootstrapRecycleExit,committedBootstrapReload} from '../lib/profile-setup.mjs';
import {controlService,recordServiceError} from '../lib/service.mjs';
import {readFile} from 'node:fs/promises';

import {managedCommand,readManagement,managementPath,nativeService} from '../lib/managed.mjs';
import {readRuntimeBinding,runtimePairFile} from '../lib/runtime-rebind.mjs';
import {approvedRecycleExit,cutoverJournal,pendingRecycleApproval,successorEnvironment} from '../lib/cutover.mjs';
import {realpath} from 'node:fs/promises';
import {platformAdapter,sameIdentity} from '../lib/platform.mjs';
import {linuxManagedRefusal,linuxManagedRefusalExit} from '../lib/linux-platform.mjs';
import {darwinLabel} from '../lib/darwin-binding.mjs';
import {darwinLaunchctlSpawns} from '../lib/darwin-launchd.mjs';
import {darwinInvalidRegistration,darwinRefusalExit,darwinRefusalText,darwinRefused,macRefusal,resetDarwinRefusal} from '../lib/darwin-service-exit.mjs';
const commands=['setup','uninstall','status','pair'];
const help='Usage: dsh bbff-hub <setup [--profile NAME|--rollback-door|--runtime-node PATH --runtime-entry PATH]|uninstall|status|pair NAME>\nStop competing DSH processes before initial setup. The managed profile defaults to web.';
const qty=(value,label)=>{if(!/^\d+$/.test(value)||Number(value)>Number.MAX_SAFE_INTEGER)throw Error(`Invalid ${label}`);return Number(value);};
export function setupOutput(result){
  const headline=result.upgrade?`Hub ${result.upgrade.hubVersion} is running${result.upgrade.dshPid?` and retained DSH PID ${result.upgrade.dshPid}`:''}. Browser connections may have briefly disconnected while the gate reloaded.`:result.alreadyInstalled?'Hub is already installed.':result.bootstrapFirstRun?'Hub is running. Existing Web was kept stopped and unchanged. Open the Hub page and choose Keep Web.':result.startNotSent?'Hub is running; DSH Start was not sent. Use the Hub page to start DSH.':result.starting?`Hub is running; DSH profile ${result.profile} is still starting or verification is pending. Check the Hub page or run dsh bbff-hub status.`:`Hub is ready and managing DSH profile ${result.profile}.`;
  const door=result.doorRoutingPending?'\nDSH is ready, but the Door is not routing to it yet. Check the Hub page or run dsh bbff-hub status.':'';
  return `${headline}${door}${result.warning?`\n${result.warning}`:''}\nOpen the complete one-time sign-in link (expires in 60 seconds):\n${result.url}`;
}
export async function main(argv=process.argv.slice(2),{carrier=false,adminCredentials}={}){
  const [command,...args]=argv;
  if(command===undefined||command==='--help'||['--help','-h'].some(x=>args.includes(x))){console.log(help);return;}
  if(carrier){
    if(!commands.includes(command))throw Error('Unknown command; use dsh bbff-hub --help');
    let parsed={};
    if(command==='setup')parsed=parseArgs({args,options:{profile:{type:'string'},'rollback-door':{type:'boolean'},'runtime-node':{type:'string'},'runtime-entry':{type:'string'}}}).values;
    else if(command==='pair'&&args.length===1)parsed={name:args[0]};
    else if(command==='pair'||args.length)throw Error('Invalid command arguments');
    const output=await managedCommand(command,parsed,{adminCredentials,adminCarrier:true});
    if(output.doorRemoved)console.log('Verified door task removed and instance ports released. Install the pinned older Hub bundle, then run setup.');
    else if(command==='setup'&&output.ok!==true)console.log(setupOutput(output));
    else console.log(JSON.stringify(output,null,2));
    return;
  }
  if(command==='status'&&args.length===0){const s=await readSettings();console.log(JSON.stringify({hubPort:s.hubPort,revision:s.revision,profile:s.profile??'web',desired:s.instances[s.profile??'web'].desired}));return;}
  if(command==='service-home'&&args.length===0){console.log(JSON.stringify(resolveDshHome()));return;}
  if(command==='service-control'&&args.length===3){console.log(JSON.stringify(await controlService(args[0],args[1],qty(args[2],'port'))));return;}
  if(command!=='serve')throw Error('Unknown command; use --help');
  const {values}=parseArgs({args,options:{port:{type:'string'},'dsh-entry':{type:'string'},'dsh-node':{type:'string'},'heap-mib':{type:'string'},'memory-alert-mib':{type:'string'},'trusted-host':{type:'string',multiple:true},'public-port':{type:'string'},'remote-config':{type:'string'},'managed-config':{type:'string'},'service-id':{type:'string'}}});
  const opt=(k)=>values[k]===undefined?undefined:qty(values[k],k);
  const remote=values['remote-config']?JSON.parse(await readFile(values['remote-config'],'utf8')):{};
  const home=await realpath(resolveDshHome()), adapter=platformAdapter(), mac=adapter.platform==='darwin';
  if(mac&&process.env.BBFF_LAUNCHD_LABEL===darwinLabel('hub',home))await resetDarwinRefusal(hubPaths(home),'hub');
  let registration;
  if(values['managed-config'])try{
    if(await realpath(values['managed-config'])!==await realpath(managementPath(home)))throw mac?macRefusal():Error('Unexpected Hub registration path');
    registration=await readManagement(home);
    if(!registration||registration.config.hubPort!==opt('port')||registration.entry!==values['dsh-entry']||!values['service-id'])throw mac?macRefusal():Error('Hub task configuration changed');
  }catch(error){if(process.platform==='linux')throw linuxManagedRefusal();if(mac&&darwinInvalidRegistration(error))throw macRefusal();throw error;}
  if(values['service-id']&&!registration){if(process.platform==='linux')throw linuxManagedRefusal();if(mac)throw macRefusal();}
  const cfg=registration?.config, serviceId=values['service-id'];
  const managedIdentity=registration&&adapter.platform==='linux'?await (await import('../lib/linux-service.mjs')).verifyLinuxHubInstance(registration,adapter,{port:cfg.hubPort,serviceId}):registration&&mac?await (await import('../lib/darwin-service.mjs')).verifyDarwinHubInstance(registration,adapter,{port:cfg.hubPort,serviceId}):null;
  const successor=adapter.platform==='linux'||mac?undefined:process.env[successorEnvironment];
  delete process.env[successorEnvironment]; // do not pass the wrapper hint to DSH or probes
  const pendingApproval=async expected=>pendingRecycleApproval(await cutoverJournal(home).read(),expected);
  const bootstrapApproval=expected=>committedBootstrapReload(hubPaths(home),expected);
  if(successor){
    const proof=successor===serviceId?pendingApproval:successor===`bootstrap:${serviceId}`?bootstrapApproval:null;
    // No last-exit hint can revive an unregistered, disabled or already
    // consumed operation. This reads the exact Scheduler task; it never enables it.
    if(!registration||!proof||!await proof())return;
    const task=await nativeService(registration)('status');
    if(!task.installed||task.enabled!==true||task.serviceId!==serviceId||task.runtime?.running!==false||task.runtime.listenerMissing||!await proof())return;
  }
  const approvedRecycle=registration?async expected=>{
    if(!process.exitCode&&await pendingApproval(expected))process.exitCode=approvedRecycleExit;
  }:undefined;
  const approvedBootstrapRecycle=registration?async expected=>{
    if(!process.exitCode&&await bootstrapApproval(expected))process.exitCode=approvedBootstrapRecycleExit;
  }:undefined;
  const runtimeFile=registration?runtimePairFile(hubPaths(home)):null;
  const binding=runtimeFile?await readRuntimeBinding(runtimeFile):null;
  const pending=binding?.pending, runtime=pending?.pair??binding?.active;
  const startup=registration?(pending?await cutoverJournal(home).read():await (await import('../lib/cutover-native.mjs')).runCutoverWorker({home,port:cfg.hubPort,registration,serviceId,managedIdentity,runtime})):null;
  const overlays=startup?.phase==='applied'?startup.exact.input.overlayFiles:cfg?.overlayFiles;
  const nativeStatus=mac&&managedIdentity?()=>({pid:managedIdentity.pid,creationKey:managedIdentity.creationKey,launchctlSpawns:darwinLaunchctlSpawns()}):undefined;
  const hub=await serveHub({home,registration,nativeStatus,runtimeRebind:pending?{...pending,file:runtimeFile}:null,approvedRecycle,approvedBootstrapRecycle,cutoverBoot:startup,profile:cfg?.profile,factoryFresh:registration?.factoryFresh,publicPort:cfg?.instancePort??(values['public-port']==='auto'?'auto':opt('public-port')),relay:remote.relay,connections:cfg?.connections??remote.connections,legacyExposure:cfg?.legacyExposure??remote.tailscale,port:opt('port'),entry:runtime?.entry??registration?.entry??values['dsh-entry'],dshNode:runtime?.exe??registration?.exe??values['dsh-node'],heapMiB:cfg?.heapMiB??opt('heap-mib'),overlayFiles:overlays,peer:registration?(id=>sameIdentity(id,registration.carrier)):undefined,memoryLimit:(opt('memory-alert-mib')??0)*1048576,authorities:values['trusted-host'],serviceId:values['service-id'],onError:e=>console.error(redactLog(e.message))});
  process.once('SIGINT',()=>void hub.close());process.once('SIGTERM',()=>void hub.close());
  if(!values['service-id'])console.log('Oh-My-BBFF Hub: '+await hub.launchUrl());
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(async e=>{
  const managedRefusal=e.code==='LINUX_MANAGED_INSTANCE_UNVERIFIED';
  if(darwinRefused(e)&&process.platform==='darwin'){
    const home=await realpath(resolveDshHome()).catch(()=>null);
    process.exitCode=home?await darwinRefusalExit(hubPaths(home),'hub',darwinLabel('hub',home),e):77;
    console.error(darwinRefusalText(e));return;
  }
  if(!managedRefusal&&process.argv[2]==='serve'&&process.argv.includes('--service-id')){
    try{await recordServiceError(resolveDshHome(),e);}catch{}
  }
  console.error(redactLog(e.message));process.exitCode=managedRefusal?linuxManagedRefusalExit:1;
});
