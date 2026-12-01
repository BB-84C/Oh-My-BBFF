/** Command application for the dedicated, storage-free DSH profile. */
import {main} from '../bin/oh-my-bbff-hub.mjs';
import {redactLog} from './launch.mjs';
import {realpath} from 'node:fs/promises';
import {resolveDshHome} from './hub-paths.js';
import {dshInvocation} from './managed.mjs';
import {windowsAdapter} from './windows.mjs';
import {commandServices,publishCommandProof} from './command-proof.mjs';
export const name='bbff-hub-command';
export const inject=['cmdlineArgs','appExit','appReady','profileContext'];
export function apply(ctx){
  if(ctx.profileContext.name!=='bbff-hub')throw Error('Install the Hub command only in the bbff-hub profile');
  const argv=[...ctx.cmdlineArgs.get()];
  return ctx.appReady.onReady(()=>{
    void (async()=>{
      let code=0, release;
      try{
        const getService=key=>ctx.get(key);
        if(commandServices.some(getService))throw Error('Hub command profile must not mount native storage, sessions, Web or Schedule');
        if(process.platform==='win32')try{
          const home=await realpath(resolveDshHome()), native=await dshInvocation(), id=await windowsAdapter().inspect(process.pid);
          release=await publishCommandProof({home,native,id,bundles:ctx.profileContext.startedBundles,getService});
        }catch{/* An unverified process is not exempt from census. */}
        await main(argv,{carrier:true});
      }catch(e){console.error('dsh bbff-hub: '+redactLog(String(e?.message??'Command failed')));code=1;}
      finally{await release?.();}
      ctx.appExit(code);
    })();
  });
}
