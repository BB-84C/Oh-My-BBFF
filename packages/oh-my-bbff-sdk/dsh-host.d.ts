import type { ToolDefinition, ToolRestriction } from '@deepseek-ai/dsh-tools'
import type { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

export function rootContext<T extends object>(ctx: T): T | undefined
export function loadAgentToolRegistry(): Promise<typeof AgentToolRegistry>
export type DshToolDescription =
  | { readonly kind: 'roots'; readonly entries: readonly ToolDefinition[]; readonly bindings: 'unavailable' }
  | { readonly kind: 'unavailable'; readonly bindings: 'unavailable' }
export function describeTools(tools: unknown, scope?: unknown): DshToolDescription
export function restrictAgent(ctx: unknown, agent: unknown, filter: ToolRestriction): {
  replace(filter: ToolRestriction): void | Promise<void>
  dispose(): void | Promise<void>
}
export function mountAgentToolSet<A extends { readonly id: string }>(ctx: unknown, options: {
  readonly AgentToolRegistry: typeof AgentToolRegistry
  readonly definitions: readonly ToolDefinition[]
  readonly allowed: (agent: A, name: string) => boolean
  readonly resolveNames?: (agent: A) => readonly string[]
  /** On disposal, refresh only tracked descendants. Omit this unless policy dependencies follow the native parent tree. */
  readonly disposeScope?: 'subtree'
}): {
  refresh(agent: A, options?: { readonly revoke?: boolean }): void
  visible(agent: A, name: string): boolean
  canRun(agent: A | undefined, name: string): boolean
  dispose(): void | Promise<void>
}
