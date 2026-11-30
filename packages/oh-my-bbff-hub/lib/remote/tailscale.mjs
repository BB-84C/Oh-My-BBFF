import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {writeFileAtomic} from '../atomic.mjs';

const exec=promisify(execFile);
const cli=async args=>(await exec('tailscale',args,{windowsHide:true,timeout:7000,maxBuffer:2**20})).stdout;
const error=(code)=>Object.assign(Error(code),{code});
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const canonical=x=>Array.isArray(x)?x.map(canonical):object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const fingerprint=x=>createHash('sha256').update(JSON.stringify(canonical(x))).digest('hex');
const exact=(a,b)=>fingerprint(a)===fingerprint(b);
export function tailscaleControl(plan,{snapshotDir,run=cli,now=Date.now}={}){
  const rows=Object.entries(plan??{}).map(([role,row])=>{
    const url=`https://${row.authority}`, parsed=new URL(url), port=parsed.port||'443';
    return {role,url,authority:parsed.hostname+':'+port,port,target:row.args.at(-1),args:row.args};
  });
  const hostname=rows[0]?new URL(rows[0].url).hostname:null;
  const sample=(raw)=>{
    let collision=false;
    const mappings=rows.map(({role,url,target,authority,port})=>{
      const tcp=raw.TCP?.[port], web=Object.entries(raw.Web??{}).filter(([name])=>name.endsWith(':'+port));
      const funnel=Object.entries(raw.AllowFunnel??{}).some(([name,value])=>name.endsWith(':'+port)&&value);
      const applied=!funnel&&exact(tcp??null,{HTTPS:true})&&web.length===1&&web[0][0]===authority&&exact(web[0][1],{Handlers:{'/':{Proxy:target}}});
      if(!applied&&(tcp!==undefined||web.length||funnel))collision=true;
      return {role,url,target,applied};
    });
    const total=mappings.filter(m=>m.applied).length;
    return {configured:true,hostname,mappings,checkedAt:now(),revision:fingerprint(raw),state:collision?'conflict':total===rows.length?'on':total?'partial':'off',lastError:collision?'A configured port already has another Serve rule. Nothing was changed.':null,canApply:!collision&&total!==rows.length,canRemove:!collision&&total>0};
  };
  const offline=()=>({configured:!!plan,hostname,mappings:rows.map(({role,url,target})=>({role,url,target,applied:false})),checkedAt:now(),revision:null,state:plan?'unavailable':'off',lastError:plan?'Tailscale Serve status is unavailable. Check that Tailscale is running and signed in.':null,canApply:false,canRemove:false});
  async function read(){
    const text=await run(['serve','status','--json']);
    const raw=text.trim()?JSON.parse(text):{};
    if(!object(raw)||Object.keys(raw).some(k=>!['TCP','Web','AllowFunnel','Foreground','Services','ETag'].includes(k))||['TCP','Web','AllowFunnel'].some(k=>raw[k]!==undefined&&!object(raw[k])))throw error('REMOTE_UNAVAILABLE');
    // Foreground or tagged-service configurations can own other rules on the
    // same daemon. Avoid editing that shape until it can be attested safely.
    if(['Foreground','Services'].some(k=>raw[k]&&Object.keys(raw[k]).length))throw error('REMOTE_CONFLICT');
    return raw;
  }
  let cached,inflight,changing=false;
  return {
    async status(){
      if(!plan)return offline();
      if(cached&&now()-cached.checkedAt<10_000)return cached;
      inflight??=read().then(sample).catch(e=>e.code==='REMOTE_CONFLICT'?{...offline(),state:'conflict',lastError:'Another Tailscale Serve configuration is active.'}:offline()).finally(()=>{inflight=null;});
      return cached=await inflight;
    },
    async change({action,revision}={}){
      if(!['apply','remove'].includes(action)||typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision))throw error('BAD_REQUEST');
      if(!plan||!snapshotDir)throw error('REMOTE_UNAVAILABLE');
      if(changing)throw error('STALE_REMOTE_PLAN');
      changing=true;
      try{
        let raw;try{raw=await read();}catch(e){throw error(e.code==='REMOTE_CONFLICT'?e.code:'REMOTE_UNAVAILABLE');}
        const before=sample(raw);if(before.revision!==revision)throw error('STALE_REMOTE_PLAN');
        if(before.state==='conflict')throw error('REMOTE_CONFLICT');
        let backend;try{backend=JSON.parse(await run(['status','--json']));}catch{throw error('REMOTE_UNAVAILABLE');}
        if(backend?.BackendState!=='Running')throw error('REMOTE_UNAVAILABLE');
        if(backend.Self?.DNSName?.replace(/\.$/,'')!==hostname)throw error('REMOTE_CONFLICT');
        const enable=action==='apply', affected=rows.filter((_,i)=>before.mappings[i].applied!==enable);
        if(!affected.length)return before;
        // A complete privately stored plan preimage is required before any write.
        await writeFileAtomic(join(snapshotDir,`tailscale-before-${now()}-${randomUUID()}.json`),JSON.stringify(raw,null,2)+'\n');
        for(const row of affected){
          if(fingerprint(await read())!==fingerprint(raw))throw error('STALE_REMOTE_PLAN');
          await run(enable?row.args:['serve','--bg',`--https=${row.port}`,'off']);
          const expected=structuredClone(raw);
          if(enable){(expected.TCP??={})[row.port]={HTTPS:true};(expected.Web??={})[row.authority]={Handlers:{'/':{Proxy:row.target}}};}
          else{delete expected.TCP[row.port];delete expected.Web[row.authority];if(!Object.keys(expected.TCP).length)delete expected.TCP;if(!Object.keys(expected.Web).length)delete expected.Web;}
          raw=await read();
          // Optional empty sections and the backend's ETag can change on write.
          const routes=x=>({TCP:x.TCP??{},Web:x.Web??{},AllowFunnel:x.AllowFunnel??{}});
          if(!exact(routes(raw),routes(expected)))throw error('REMOTE_CHANGE_FAILED');
        }
        return cached=sample(raw);
      }catch(e){cached=undefined;throw e.code?.startsWith('REMOTE_')||['STALE_REMOTE_PLAN','BAD_REQUEST'].includes(e.code)?e:error('REMOTE_CHANGE_FAILED');}
      finally{changing=false;}
    }
  };
}
