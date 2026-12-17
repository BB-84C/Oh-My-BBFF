/** Retained fail-closed boundary; lives as long as an Agent retains this preset revision. */
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { DREAM_TOOL_NAMES } from '../dream-tools.js'
import { describeTools } from '../dsh-host.js'
export const name = 'bbff-dreaming-boundary'
export const inject = ['tools']
const allowed = new Set(DREAM_TOOL_NAMES)

class ResidentToolRoot extends NativeToolRegistry {
  get(name, scope) { return allowed.has(name) ? super.get(name, scope) : undefined }
  getAll(scope) { return super.getAll(scope).filter(tool => allowed.has(tool.name)) }
}

export function apply(ctx) {
  // Agent-local contributions bypass the inherited mask. Select a native root
  // for this preset so lookups and model declarations share the same boundary.
  ctx.tools.setRoot(new ResidentToolRoot())
  // A retained preset whose Host contribution vanished must not start a model request.
  ctx.on('agent/pre-step', ({ agent }, next) => {
    const visible = describeTools(agent.ctx.tools, agent)
    if (visible.kind !== 'roots' || visible.entries.length !== allowed.size || visible.entries.some(tool => !allowed.has(tool.name))) return { kind: 'reject' }
    return next()
  })
  ctx.tools.guard(exec => allowed.has(exec.name) ? undefined : 'Dreaming Resident is confined to its seven private dream_* tools.')
}
