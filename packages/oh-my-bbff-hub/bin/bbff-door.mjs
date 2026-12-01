#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {realpath} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {hubPaths,resolveDshHome} from '../lib/door-paths.js';
import {controlDoor,doorRegistrationPath,readDoorRegistration,runDoor} from '../lib/door-control.mjs';
import {verifyDoorFiles} from '../lib/door-files.mjs';

async function main([command,...args]){
  if(command==='service-home'&&!args.length){console.log(JSON.stringify(resolveDshHome()));return;}
  const paths=hubPaths(await realpath(resolveDshHome()));
  if(command==='service-control'&&args.length===3){console.log(JSON.stringify(await controlDoor(args[0],args[1],Number(args[2]),{paths})));return;}
  if(command!=='serve')throw Error('Internal door command');
  const {values}=parseArgs({args,options:{port:{type:'string'},'service-id':{type:'string'},'dsh-entry':{type:'string'},'managed-config':{type:'string'}}});
  const registration=await readDoorRegistration(paths);
  if(!registration||Number(values.port)!==registration.port||values['managed-config']!==doorRegistrationPath(paths)||values['dsh-entry']!==registration.dshEntry||await realpath(process.execPath)!==registration.exe)throw Error('Door task registration does not match');
  const {entry}=await verifyDoorFiles(paths,registration.digest,registration.directoryLayout??'full');
  if(await realpath(process.argv[1])!==entry)throw Error('Door task must use the pinned file set');
  const onError=()=>console.error('Hub door: listener or diagnostic update failed');
  const door=await runDoor({paths,registration,serviceId:values['service-id'],onError});
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>void door.close().catch(onError));
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main(process.argv.slice(2)).catch(e=>{console.error('Hub door: '+e.message);process.exitCode=1;});
