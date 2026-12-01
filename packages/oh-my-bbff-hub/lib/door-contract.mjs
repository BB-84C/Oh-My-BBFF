// Shared pure transport rules. Only Node built-ins; no Hub state or writers.
import {createHash} from 'node:crypto';
const hash=s=>createHash('sha256').update(s).digest('hex');
export const isPort = n=>Number.isInteger(n)&&n>0&&n<65536;
export const browserCookieAge=400*86400;
export const isLocalDevice=d=>d?.id==='local-owner'||d?.kind==='local-sign-in';
export function directLoopback(req,port){
  return req.socket.remoteAddress==='127.0.0.1'&&req.headers.host===`127.0.0.1:${port}`&&
    !Object.keys(req.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-')||k.startsWith('tailscale-'));
}
// Never re-enable an expired legacy local grant. New local grants omit expiry.
export const currentDeviceSession=(session,t)=>session.id!=='local-owner'||session.expiresAt===undefined||session.expiresAt>t;
export function deviceCookies(home){
  const cookieName=`bbff-device-${hash(home).slice(0,18)}`;
  const cookieValue=header=>{
    const found=String(header??'').split(';').map(x=>x.trim()).filter(x=>x.startsWith(cookieName+'='));
    const sid=found[0]?.slice(cookieName.length+1);return found.length===1&&/^(?:l\.)?[A-Za-z0-9_-]{43}$/.test(sid??'')?sid:null;
  };
  const cookie=(sid,secure=false)=>`${cookieName}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${browserCookieAge}${secure?'; Secure':''}`;
  return {cookieName,cookieValue,cookie,renew(header,secure){const sid=cookieValue(header);return sid?cookie(sid,secure):null;}};
}
