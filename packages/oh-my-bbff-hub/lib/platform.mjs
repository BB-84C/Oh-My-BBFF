import {windowsAdapter} from './windows.mjs';

export {sameIdentity} from './windows.mjs';

// The Windows backend preserves its legacy unsupported behavior on other OSes
// until they have their own implementation. No platform selection in the Door.
export function platformAdapter(platform=process.platform){
  return windowsAdapter(platform);
}
