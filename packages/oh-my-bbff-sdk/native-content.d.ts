import type { DshNativeContent, DshRuntimeGeneration } from './dsh-adapter.js'
/** Node Host helper. Pass the identity resolved by pluginPackages.packageOf, not an untrusted path. */
export function readNativeContent(info: { readonly name: string; readonly version?: string; readonly dir: string } | undefined, generation: DshRuntimeGeneration | undefined): DshNativeContent | undefined
