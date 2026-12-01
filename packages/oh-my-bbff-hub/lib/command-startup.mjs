/** Command application for the dedicated, storage-free DSH profile. */
import {main} from '../bin/oh-my-bbff-hub.mjs';
import {redactLog} from './launch.mjs';
const commandServices=['storage.backend.json','storageDomain','sessionPersistence','webServer','schedule'];
export const name='bbff-hub-command';
export const inject=['cmdlineArgs','appExit','appReady','profileContext'];
export function apply(ctx){
  if(ctx.profileContext.name!=='bbff-hub')throw Error('Install the Hub command only in the bbff-hub profile');
  const argv=[...ctx.cmdlineArgs.get()];
  return ctx.appReady.onReady(()=>{
    void (async()=>{
      let code=0;
      try{
        if(commandServices.some(key=>ctx.get(key)))throw Error('Hub command profile must not mount native storage, sessions, Web or Schedule');
        if(argv[0]==='setup'&&ctx.profileContext.startedBundles?.some(x=>!['@deepseek-ai/dsh-base','oh-my-bbff-hub'].includes(x)))throw Error('Hub setup requires the dedicated storage-free command composition');
        await main(argv,{carrier:true,adminCredentials:ctx.get("credentials")});
      }catch(e){console.error('dsh bbff-hub: '+redactLog(String(e?.message??'Command failed')));code=1;}
      ctx.appExit(code);
    })();
  });
}
