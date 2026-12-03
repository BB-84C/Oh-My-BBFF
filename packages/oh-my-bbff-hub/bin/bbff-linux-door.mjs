#!/usr/bin/env node
import {join} from 'node:path';
import {realpath} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {hubPaths,resolveDshHome} from '../lib/door-paths.js';
import {readLinuxDoor,runLinuxDoor} from '../lib/linux-door-control.mjs';

async function main(){
  if(process.platform!=='linux'||process.argv.length!==3)throw Error('Invalid Linux Door invocation');
  const paths=hubPaths(await realpath(resolveDshHome())), registration=await readLinuxDoor(paths);
  if(!registration||fileURLToPath(import.meta.url)!==join(paths.root,'linux-door-releases',registration.digest,'bin','bbff-linux-door.mjs'))throw Error('The Linux Door release does not match its binding');
  const door=await runLinuxDoor({paths,registration,serviceId:process.argv[2]});
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>void door.close().catch(()=>{process.exitCode=1;}));
}
main().catch(e=>{console.error(e.code==='EADDRINUSE'?'Linux Door control port is busy':'Linux Door startup could not be verified');process.exitCode=1;});
