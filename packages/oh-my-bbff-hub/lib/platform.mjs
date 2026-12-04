import {windowsAdapter,sameIdentity as sameWindowsIdentity} from './windows.mjs';
import {linuxAdapter} from './linux-platform.mjs';
import {sameLinuxIdentity} from './linux-process.mjs';
import {darwinAdapter} from './darwin-platform.mjs';
import {sameDarwinIdentity} from './darwin-native.mjs';

export const sameIdentity=(a,b)=>a?.platform==='darwin'||b?.platform==='darwin'?sameDarwinIdentity(a,b):a?.platform==='linux'||b?.platform==='linux'?a?.platform===b?.platform&&sameLinuxIdentity(a,b):sameWindowsIdentity(a,b);
export function platformAdapter(platform=process.platform){
  return platform==='linux'?linuxAdapter():platform==='darwin'?darwinAdapter():windowsAdapter(platform);
}
