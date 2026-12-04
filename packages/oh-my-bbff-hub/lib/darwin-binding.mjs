import {createHash} from 'node:crypto';
import {posix} from 'node:path';
const uuid='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
export const darwinLabelPattern=new RegExp(`^com\\.oh-my-bbff\\.(?:(?:hub|door)\\.[a-f0-9]{16}|dsh\\.[a-f0-9]{16}\\.${uuid})$`);
const generationId=new RegExp(`^${uuid}$`);
const hash=value=>createHash('sha256').update(value).digest('hex');
export function darwinLabel(role,home,generation){
  if(!['hub','door','dsh'].includes(role)||!posix.isAbsolute(home)||(role==='dsh'?!generationId.test(generation??''):generation!==undefined))throw Error('Invalid macOS service binding');
  return `com.oh-my-bbff.${role}.${hash(home).slice(0,16)}${generation?'.'+generation:''}`;
}
export const darwinServiceId=(role,home)=>hash(`darwin\0${role}\0${home}`).slice(0,32);
