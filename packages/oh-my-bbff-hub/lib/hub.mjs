import {once} from 'node:events';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {hubPaths,resolveDshHome,HUB_PORT} from './hub-paths.js';
import {isPort,openState,validateState} from './state.mjs';
import {windowsAdapter} from './windows.mjs';
import {createLaunchOps} from './launch.mjs';
import {makeSupervisor} from './supervisor.mjs';
import {openAuth} from './auth.mjs';
import {makeHttpServer} from './http.mjs';

export async function readSettings(home=resolveDshHome()){
  const paths=hubPaths(home);
  const item=await lstat(paths.state);
  if(!item.isFile()||item.isSymbolicLink())throw Error('Invalid Hub state file');
  return validateState(JSON.parse(await readFile(paths.state,'utf8')));
}
export async function createOpenUrl(home=resolveDshHome()){
  const settings=await readSettings(home), authority=`127.0.0.1:${settings.hubPort}`;
  const auth=await openAuth(hubPaths(home),authority,{initialize:false});
  return `http://${authority}/?token=${await auth.mint()}`;
}
export async function serveHub({home=resolveDshHome(),port=HUB_PORT,adapter=windowsAdapter(),onError=()=>{},...options}={}){
  if(!isPort(port)||[3080,3081].includes(port))throw Error('Invalid Hub port');
  let paths,store,auth,supervisor;
  const api=makeHttpServer({port:()=>port,auth:()=>auth,revision:()=>store?.snapshot().revision??null,onError,
    ctl:{view:()=>supervisor.view(),logs:n=>supervisor.logs(n),isBusy:()=>supervisor?.isActionPending()??true,action:n=>supervisor.action(n)}});
  api.listen({port,host:'127.0.0.1',exclusive:true});
  await once(api,'listening'); // singleton acquired before any directory write
  let timer;
  let closing;
  const close=()=>closing??=(async()=>{clearInterval(timer);const drain=supervisor?.close();api.closeIdleConnections();await new Promise(resolve=>api.close(resolve));await drain;})();
  try{
    const requested=hubPaths(home);
    let actualHome;
    try{actualHome=await realpath(requested.home);}catch(e){if(e.code!=='ENOENT')throw e;actualHome=requested.home;}
    paths=hubPaths(actualHome);
    store=await openState(paths,port,{preparePrivate:p=>adapter.privateDirectory?.(p)});
    auth=await openAuth(paths,`127.0.0.1:${port}`);
    const ops=createLaunchOps({paths,hubPort:port,adapter,...options});
    supervisor=makeSupervisor({store,ops,memoryLimit:options.memoryLimit});
    const tick=()=>supervisor.tick().catch(onError);
    timer=setInterval(tick,5000);timer.unref();void tick();
    return {port,paths,supervisor,close,launchUrl:async()=>`http://127.0.0.1:${port}/?token=${await auth.mint()}`};
  }catch(e){await close();throw e;}
}
