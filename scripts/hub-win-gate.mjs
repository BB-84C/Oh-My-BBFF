import {createServer} from 'node:http';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {lstat,mkdir,readFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {withHubRun} from './hub-run.mjs';
const [commit,label='main',...flags]=process.argv.slice(2);
if(process.platform!=='win32'||! /^[0-9a-f]{40}$/.test(commit)||! /^[a-z0-9-]{1,18}$/.test(label)||flags.some((x,i)=>x!=='--keep-payload'||i!==0))throw Error('Windows only: node scripts/hub-win-gate.mjs COMMIT LABEL [--keep-payload]');
const root=import.meta.dirname, artifacts=await realpath(fileURLToPath(new URL('../../.dsh/artifacts/',import.meta.url)));
const pin=(...parts)=>join(artifacts,...parts), store=pin('release','cleanroom','registry','storage');
const pins={
  DSH_HUB_BOOTSTRAP_WIDGETS_ARCHIVE:pin('widgets-issue-3','pack-b6268d2','oh-my-bbff-widgets-1.0.17.tgz'),
  DSH_HUB_BOOTSTRAP_WIDGETS_SHA256:'30d310c97c4cd2cc3f6c292dd1836eb639cda1d582fe06124ebe89dff7d95205',
  DSH_HUB_BOOTSTRAP_MEMORY_ARCHIVE:process.env.BBFF_GATE_MEMORY_FIXTURE,
  DSH_HUB_BOOTSTRAP_MEMORY_SHA256:'551839f14ff189b3664202ff0c62e507790c35c55a1218cd5dc3464dd67ba117',
};
const sha=b=>createHash('sha256').update(b).digest('hex');
if(!pins.DSH_HUB_BOOTSTRAP_MEMORY_ARCHIVE)throw Error('Set BBFF_GATE_MEMORY_FIXTURE to the pinned Memory test archive.');
for(const key of ['MEMORY','WIDGETS'])if(sha(await readFile(pins[`DSH_HUB_BOOTSTRAP_${key}_ARCHIVE`]))!==pins[`DSH_HUB_BOOTSTRAP_${key}_SHA256`])throw Error('Fixture pin hash mismatch');
const packageRx=/^(?:@(?:deepseek-ai|koromix)\/)?[a-z0-9][a-z0-9_.-]*$/;
const published=new Map(), rows=JSON.parse(await readFile(pin('release','FINAL-RELEASE-MATRIX.json'),'utf8'));
for(const row of rows.filter(x=>x.publish)){
  const archive=await readFile(row.archive);if(sha(archive)!==row.sha256)throw Error(`Release hash mismatch: ${row.name}`);
  const manifest=JSON.parse(execFileSync('tar.exe',['-xOf',row.archive,'package/package.json'],{windowsHide:true,encoding:'utf8',timeout:4000}));
  if(manifest.name!==row.name||manifest.version!==row.version)throw Error('Manifest identity mismatch');
  published.set(row.name,{archive,manifest,version:row.version,filename:`${row.name}-${row.version}.tgz`});
}
if(published.get('oh-my-bbff')?.version!=='1.1.0')throw Error('No exact published umbrella pin');
const area=pin('hub-gate-hygiene'), cacheRoot=pin('_shared-cache'), cache=join(cacheRoot,'hub-gate');
for(const p of [area,cacheRoot,cache]){
  await mkdir(p).catch(e=>{if(e.code!=='EEXIST')throw e;});const st=await lstat(p);
  if(!st.isDirectory()||st.isSymbolicLink()||await realpath(p)!==p)throw Error('Unsafe artifact/cache directory');
}
await withHubRun({area,commit,label,keepPayload:flags.includes('--keep-payload'),reproduce:`node scripts/hub-win-gate.mjs ${commit} ${label}`},async({payload,evidence,certifyClosed})=>{
  const server=createServer(async(req,res)=>{
    try{
      const pathname=decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname).slice(1);
      if(pathname==='-/ping'){res.setHeader('Content-Type','application/json');return res.end('{}');}
      const [name,archive]=pathname.split('/-/');
      if(!packageRx.test(name)||archive&&!/^[a-z0-9][a-z0-9_.-]+\.tgz$/.test(archive))throw Error('not-found');
      const item=published.get(name), url=filename=>`http://127.0.0.1:${server.address().port}/${name}/-/${filename}`;
      if(archive){const tar=item?.filename===archive?item.archive:await readFile(join(store,name,archive));res.setHeader('Content-Type','application/octet-stream');return res.end(tar);}
      const meta=await readFile(join(store,name,'package.json'),'utf8').then(JSON.parse).catch(e=>{if(e.code!=='ENOENT'||!item)throw e;return {versions:{},'dist-tags':{}};});
      const versions=Object.fromEntries(Object.entries(meta.versions).map(([v,info])=>{
        const file=new URL(info.dist.tarball).pathname.split('/').pop();if(!/^[a-z0-9][a-z0-9_.-]+\.tgz$/.test(file))throw Error('Invalid stored package filename');
        return [v,{...info,dist:{...info.dist,tarball:url(file)}}];
      }));
      if(item)versions[item.version]={...item.manifest,dist:{tarball:url(item.filename),integrity:'sha512-'+createHash('sha512').update(item.archive).digest('base64'),shasum:createHash('sha1').update(item.archive).digest('hex')}};
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({name,versions,'dist-tags':item?{...meta['dist-tags'],latest:item.version}:meta['dist-tags']}));
    }catch{res.writeHead(404).end('{"error":"fixture package not found"}');}
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const port=server.address().port;
    const main=execFileSync('git.exe',['rev-parse','refs/heads/main'],{cwd:root,windowsHide:true,encoding:'utf8',timeout:5000}).trim();
    const resume=['hub-resume','hub-resume-2','hub-role-notices','profile-recovery'].includes(label);
    const forward=commit===main||resume||['door-wait-final','door-wait-final2'].includes(label);
    const child=spawn('pwsh.exe',['-NoProfile','-NonInteractive','-File',join(root,'hub-win-gate.ps1'),'-Commit',commit,'-Payload',payload,'-Evidence',evidence,'-SharedCache',cache,
      ...(forward||['door-wait-release','door-wait-count'].includes(label)?['-AllowWindowsDoorWait']:[]),...(forward?['-AllowDarwinRelease']:[]),...(resume?['-HubResumeCandidate']:[])],
      {windowsHide:true,stdio:'inherit',env:{...process.env,...pins,DSH_HUB_BOOTSTRAP_TEST_REGISTRY:`http://127.0.0.1:${port}/`}});
    const [code,signal]=await once(child,'close');
    const exists=p=>lstat(join(payload,p)).then(s=>s.isFile()&&!s.isSymbolicLink(),e=>{if(e.code==='ENOENT')return false;throw e;});
    if(!signal&&(!await exists('native-started')||await exists('native-closed')))certifyClosed();
    if(code!==0)throw Error(`Windows gate exited ${code??signal??'unknown'}`);
  }finally{await new Promise((yes,no)=>server.close(e=>e?no(e):yes()));console.log('Owned loopback registry closed');}
});
