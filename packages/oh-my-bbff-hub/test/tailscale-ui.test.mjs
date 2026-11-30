import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tailscaleControl} from '../lib/remote/tailscale.mjs';
import {tailscalePlan} from '../lib/remote/transports.mjs';
const plan=tailscalePlan({hostname:'hub.example.invalid',hubHttpsPort:8443,hubPort:46501,webPort:46502});
test('Tailscale UI verifies live mappings, snapshots before change, and preserves unrelated rules',async()=>{
  const base=new URL('../../../../.dsh/artifacts/next-gen-hub/pairing/',import.meta.url);await mkdir(base,{recursive:true});
  const dir=await mkdtemp(new URL('tail-',base));
  const unrelated={Handlers:{'/':{Proxy:'http://127.0.0.1:46200'}}};
  const state={TCP:{'10000':{HTTPS:true}},Web:{'hub.example.invalid:10000':unrelated}};
  let writes=0;
  const run=async args=>{
    if(args.join(' ')==='serve status --json')return JSON.stringify(state);
    if(args.join(' ')==='status --json')return JSON.stringify({BackendState:'Running',Self:{DNSName:'hub.example.invalid.'}});
    writes++;assert.ok((await readdir(dir)).length>=1,'snapshot must exist before CLI mutation');
    const port=args.find(x=>x.startsWith('--https=')).split('=')[1], key='hub.example.invalid:'+port;
    if(args.at(-1)==='off'){delete state.TCP[port];delete state.Web[key];}
    else{
      assert.deepEqual(args,port==='8443'?plan.hub.args:plan.web.args);
      state.TCP[port]={HTTPS:true};state.Web[key]={Handlers:{'/':{Proxy:args.at(-1)}}};
    }
    return '';
  };
  const ctl=tailscaleControl(plan,{snapshotDir:dir,run});
  const initial=await ctl.status();assert.equal(initial.state,'off');
  const applied=await ctl.change({action:'apply',revision:initial.revision});assert.equal(applied.state,'on');
  await assert.rejects(ctl.change({action:'remove',revision:initial.revision}),{code:'STALE_REMOTE_PLAN'});assert.equal(writes,2);
  const [snapshot]=await readdir(dir);assert.deepEqual(JSON.parse(await readFile(join(dir,snapshot),'utf8')),{TCP:{'10000':{HTTPS:true}},Web:{'hub.example.invalid:10000':unrelated}});
  state.Web['hub.example.invalid:443'].Handlers['/other']={Proxy:'http://127.0.0.1:46300'};
  const other=tailscaleControl(plan,{snapshotDir:dir,run});const conflict=await other.status();assert.equal(conflict.state,'conflict');
  await assert.rejects(other.change({action:'remove',revision:conflict.revision}),{code:'REMOTE_CONFLICT'});assert.equal(writes,2);
  delete state.Web['hub.example.invalid:443'].Handlers['/other'];
  assert.equal((await ctl.change({action:'remove',revision:applied.revision})).state,'off');
  assert.equal(writes,4);assert.deepEqual(state.Web,{'hub.example.invalid:10000':unrelated});
});
