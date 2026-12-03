import type { DshNativeContent } from './dsh-adapter.js'
/** Node Host helper. Pass the identity resolved by pluginPackages.packageOf, not an untrusted path. */
export function readNativeContent(info: { readonly name: string; readonly version?: string; readonly dir: string } | undefined): DshNativeContent | undefined
