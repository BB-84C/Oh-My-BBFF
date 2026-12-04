#!/usr/bin/env node
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {hubPaths,resolveDshHome} from '../lib/door-paths.js';
import {darwinLabel} from '../lib/darwin-binding.mjs';
import {readDarwinDoor,runDarwinDoor} from '../lib/darwin-door-control.mjs';
import {darwinInvalidRegistration,darwinRefusalExit,darwinRefusalText,darwinRefused,macRefusal,resetDarwinRefusal} from '../lib/darwin-service-exit.mjs';
let paths,label;
async function main(){
  if(process.platform!=='darwin')throw macRefusal();
  paths=hubPaths(await realpath(resolveDshHome()));label=darwinLabel('door',paths.home);
  if(process.env.BBFF_LAUNCHD_LABEL===label)await resetDarwinRefusal(paths,'door');
  if(process.argv.length!==3)throw macRefusal();
  let r;try{r=await readDarwinDoor(paths);}catch(error){if(!darwinInvalidRegistration(error))throw error;throw macRefusal();}
  if(!r||fileURLToPath(import.meta.url)!==join(paths.root,'darwin-door-releases',r.digest,'bin','bbff-darwin-door.mjs')||process.env.BBFF_LAUNCHD_LABEL!==label)throw macRefusal();
  const door=await runDarwinDoor({paths,registration:r,serviceId:process.argv[2]});
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>void door.close().catch(()=>{process.exitCode=1;}));
}
main().catch(async e=>{
  console.error(darwinRefused(e)?darwinRefusalText(e):e.code==='EADDRINUSE'?'macOS Door control port is busy':'macOS Door startup could not be verified');
  process.exitCode=paths?await darwinRefusalExit(paths,'door',label,e):darwinRefused(e)?77:1;
});
