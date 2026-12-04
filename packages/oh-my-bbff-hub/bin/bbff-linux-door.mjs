#!/usr/bin/env node
import {join} from 'node:path';
import {realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {hubPaths,resolveDshHome} from '../lib/door-paths.js';
import {readLinuxDoor,runLinuxDoor} from '../lib/linux-door-control.mjs';
import {linuxManagedRefusal,linuxManagedRefusalExit} from '../lib/linux-service-exit.mjs';

async function main(){
  if(process.platform!=='linux'||process.argv.length!==3)throw linuxManagedRefusal('Invalid Linux Door invocation');
  let paths,registration;
  try{paths=hubPaths(await realpath(resolveDshHome()));registration=await readLinuxDoor(paths);}
  catch(e){if(e.code&&!['ENOENT','ENOTDIR','ELOOP','EACCES'].includes(e.code))throw e;throw linuxManagedRefusal('Invalid Linux Door registration');}
  if(!registration||fileURLToPath(import.meta.url)!==join(paths.root,'linux-door-releases',registration.digest,'bin','bbff-linux-door.mjs'))throw linuxManagedRefusal('The Linux Door release does not match its binding');
  const door=await runLinuxDoor({paths,registration,serviceId:process.argv[2]});
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>void door.close().catch(()=>{process.exitCode=1;}));
}
main().catch(e=>{console.error(e.code==='EADDRINUSE'?'Linux Door control port is busy':'Linux Door startup could not be verified');process.exitCode=e.code==='LINUX_MANAGED_INSTANCE_UNVERIFIED'?linuxManagedRefusalExit:1;});
