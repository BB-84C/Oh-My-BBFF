/** Retained fail-closed boundary; lives as long as an Agent retains this preset revision. */
import { DREAM_TOOL_NAMES } from '../dream-tools.js'
import { describeTools } from '../dsh-host.js'
export const name = 'bbff-dreaming-boundary'
export const inject = ['tools']
export function apply(ctx) {
  const allowed = new Set(DREAM_TOOL_NAMES)
  // The Host owns the private registry and the exact Agent mask. A retained
  // preset whose Host contribution vanished must not start a model request.
  ctx.on('agent/pre-step', ({ agent }, next) => {
    const visible = describeTools(agent.ctx.tools, agent)
    if (visible.kind !== 'roots' || visible.entries.length !== allowed.size || visible.entries.some(tool => !allowed.has(tool.name))) return { kind: 'reject' }
    return next()
  })
  ctx.tools.guard(exec => allowed.has(exec.name) ? undefined : 'Dreaming Resident is confined to its seven private dream_* tools.')
}
