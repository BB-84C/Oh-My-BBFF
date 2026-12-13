import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';

export const resumeKey='_bbff_resume', resumeAsset='/_bbff/resume.mjs';
const sites=new Set(['cross-site','same-site','same-origin','none']);
const modes=new Set(['navigate','cors','no-cors','same-origin','websocket']);
const tag=(value,allowed)=>allowed.has(value)?value:value===undefined?'absent':'other';
export function navigationFacts(req){
  const site=tag(req.headers['sec-fetch-site'],sites), mode=tag(req.headers['sec-fetch-mode'],modes);
  const destination=req.headers['sec-fetch-dest'];
  return {site,mode,resume:req.method==='GET'&&!req.headers.upgrade&&mode==='navigate'&&
    (destination===undefined||destination==='document')&&['cross-site','none'].includes(site)};
}
export function resumePage(u){
  // Only fixed Hub document paths can be reflected. Query is URL-encoded by
  // URLSearchParams, then escaped once for an HTML attribute. No external URL.
  const path=u.pathname==='/'?'/':u.pathname==='/_bbff/pair'?'/_bbff/pair':null;
  if(!path||u.search.length>4096)return null;
  const query=new URLSearchParams(u.search);query.set(resumeKey,'1');
  const href=(path+'?'+query).replaceAll('&','&amp;');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Opening Hub</title><a id="resume" href="${href}">Continue to Hub</a><script type="module" src="${resumeAsset}"></script>`;
}
export function pairingDiagnostics(paths,{now=Date.now}={}){
  let pending=Promise.resolve(), minute=-1, count=0;
  return entry=>{
    const time=now(), window=Math.floor(time/60_000);
    if(window!==minute){minute=window;count=0;}
    if(count>=30)return pending;
    ++count;
    const line=JSON.stringify({at:new Date(time).toISOString(),...entry})+'\n';
    const file=join(paths.logs,'pairing-diagnostics.jsonl');
    const write=async()=>{
      const s=await lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
      if(s&&(!s.isFile()||s.isSymbolicLink()||s.nlink!==1))return;
      const handle=await open(file,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|(constants.O_NOFOLLOW??0),0o600);
      try{
        const held=await handle.stat();
        if(!held.isFile()||held.nlink!==1||s&&(s.dev!==held.dev||s.ino!==held.ino))return;
        // Hub owns a single writer. Bound disk use, even for an unauthenticated route.
        if(held.size>=256*1024)await handle.truncate(0);
        await handle.write(line);
      }finally{await handle.close();}
    };
    // Logging is diagnostic only. A failed disk write must not block resume.
    pending=pending.then(write).catch(()=>{});return pending;
  };
}
