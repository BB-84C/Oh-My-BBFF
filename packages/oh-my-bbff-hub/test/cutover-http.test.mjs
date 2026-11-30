import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import test from 'node:test';
import {makeHttpServer} from '../lib/http.mjs';

test('cutover dispatch requires authenticated direct local and fences normal mutating routes while prepared',async t=>{
  let port, frozen=false, drained=false;
  const serviceId='service-fixture';
  const seen=[];
  const server=makeHttpServer({port:()=>port,serviceId,drain:async()=>{drained=true;},auth:()=>({cookieValue:c=>c==='owner'?'owner':null,renew:()=>null}),
    published:host=>host==='test.example'?{authority:host,scheme:'https'}:null,
    devices:()=>({authenticate:async()=>({id:'phone'}),renew:()=>'',cookieValue:()=>''}),
    ctl:{view:()=>({profile:'web',status:'STOPPED'}),isBusy:()=>false,action:()=>assert.fail('cutover fence must prevent start')},
    cutover:()=>({frozen:()=>frozen,async call({method,path,body}){seen.push([method,path,await body()]);return [200,{available:true}];}})});
  server.listen(0,'127.0.0.1');await once(server,'listening');port=server.address().port;
  t.after(()=>new Promise(r=>server.close(r)));
  const origin=`http://127.0.0.1:${port}`;
  const cutover='/api/v1/cutover';
  assert.equal((await fetch(origin+cutover)).status,401);
  const paired=await new Promise((resolve,reject)=>request(origin+cutover,{headers:{Host:'test.example',Cookie:'phone'}},res=>{res.resume();resolve(res.statusCode);}).on('error',reject).end());
  assert.equal(paired,403);
  assert.equal((await fetch(origin+cutover+'/preview',{method:'POST',headers:{Origin:'https://foreign.example',Cookie:'owner'}})).status,403);
  assert.deepEqual(seen,[]);
  assert.equal((await fetch(origin+cutover,{headers:{Cookie:'owner'}})).status,200);
  const preview=await fetch(origin+cutover+'/preview',{method:'POST',headers:{Origin:origin,Cookie:'owner','Content-Type':'application/json'},body:'{"direction":"apply"}'});
  assert.equal(preview.status,200);
  assert.deepEqual(seen,[['GET',cutover,null],['POST',cutover+'/preview',{direction:'apply'}]]);
  frozen=true;
  const response=await fetch(origin+'/api/v1/instances/web/actions',{method:'POST',headers:{Origin:origin,Cookie:'owner','Content-Type':'application/json'},body:'{"action":"start"}'});
  assert.equal(response.status,409);assert.equal((await response.json()).code,'CUTOVER_IN_PROGRESS');
  assert.equal((await fetch(origin+'/api/v1/instances',{headers:{Cookie:'owner'}})).status,200);
  const drain=key=>fetch(origin+'/api/v1/hub/shutdown',{method:'POST',headers:{Origin:origin,Cookie:'owner','X-BBFF-Hub-Service':key}});
  assert.equal((await drain('wrong')).status,403);assert.equal(drained,false);
  assert.equal((await drain(serviceId)).status,202);assert.equal(drained,true);
});
