import assert from 'node:assert/strict';
import {createLaunchOps,matchesSpec} from '../lib/launch.mjs';
import {waitProcessExit} from '../lib/native-handle.mjs';

/** Capture the child while the real launcher still owns its spawn, not by
 * rediscovering it from state/argv after closing Hub. Stock argv has no home. */
export function nativeFixtureActors(platform){
  const held=new Map();
  const owns=row=>{const h=held.get(row.pid);return !!h?.active()&&h.metadata().creationKey===row.creationKey;};
  function launchOps(options){
    let starting;
    const handles={...platform.handles,open(pid,proof){
      const h=platform.handles.open(pid,proof);
      if(!starting||!h)return h;
      let exact;
      try{
        const id=h.metadata();
        assert.ok(id.parentPid===process.pid&&matchesSpec(id,starting),'capture must belong to this fixture spawn');
        exact=platform.handles.open(pid,{filetime:h.filetime,signal:true});
        assert.ok(exact?.active(),'fixture must retain exactly the spawned birth');
        held.get(pid)?.close();held.set(pid,exact);return h;
      }catch(e){exact?.close();h.close();throw e;}
    }};
    const ops=createLaunchOps({...options,adapter:{...options.adapter,handles}});
    return {...ops,async spawn(spec){starting=spec;try{return await ops.spawn(spec);}finally{starting=null;}}};
  }
  async function dispose(){
    const problems=[];
    for(const [pid,h] of held)try{
      if(h.active())h.terminate();
      assert.ok(await waitProcessExit(h,5000),`fixture child ${pid} did not exit`);
    }catch(e){problems.push(e);}finally{try{h.close();}catch(e){problems.push(e);}}
    held.clear();if(problems.length)throw new AggregateError(problems,'Fixture process teardown failed');
  }
  return {launchOps,dispose,owns,count:()=>held.size};
}
