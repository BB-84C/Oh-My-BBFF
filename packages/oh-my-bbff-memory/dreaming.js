/** Private P3 worker. Intentionally does not load the interactive host or ordinary tools. */
import { createHash, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { DEFAULT_DATA } from './lib/defaults.js'
import { PACKAGE_NAME } from './lib/identity.js'
import { loadSettings, settingsPaths } from './lib/settings.js'
import { updateSharedSettings } from './lib/shared-settings.js'
import { createRootResolver } from './lib/root-session.js'
import { createMemorySessionBudget } from './lib/session-budget.js'
import { createSessionReadCache } from './lib/session-reads.js'
import { dreamingPaths, lastRunView, WAKE_BUDGET_EXCEEDED } from './lib/dreaming/state.js'
import { createResidentRuntime } from './lib/resident-runtime.js'
import { ResidentWriterHeldError } from './lib/dreaming/resident.js'
import { CommissioningError, createWorkerCommissioning } from './lib/dreaming/commissioning.js'
import { createOwnerControl, MANAGE_VERSION } from './lib/dreaming/owner-control.js'
import { registerOwnedRoute } from './lib/owned-route.js'

export const name = PACKAGE_NAME + '-worker'
export const inject = ['webServer', 'tools', 'sessionPersistence', 'agents']
export const CONTROL_PATH = '/' + PACKAGE_NAME + '/dreaming/control'
const hash = text => createHash('sha256').update(text).digest()
const loopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)
function takeControlToken() {
  // The token is consumed once per process; re-applying without a restart returns 403 by design.
  const token = process.env.BBFF_DREAMING_CONTROL_TOKEN
  delete process.env.BBFF_DREAMING_CONTROL_TOKEN
  return token ? hash('Bearer ' + token) : null
}

export function apply(ctx, config = {}) {
  const get = key => ctx.get(key), home = process.env.DSH_HOME || join(homedir(), DEFAULT_DATA.storage.homeDefaultDirectory), paths = dreamingPaths({ home }), { file } = settingsPaths({ home })
  if (get('sessionController') || get('sessionPersistence')?.memoryProfileRole !== 'dreaming') throw new Error('Dreaming requires the private worker profile and guarded Session persistence, without the native Session controller.')
  const expected = takeControlToken()
  const settings = () => loadSettings({ file, legacy: config })
  const warn = text => ctx.logger?.warn?.(name + ': ' + text)
  const root = createRootResolver({ getPersistence: () => get('sessionPersistence'), metadataOnly: true })
  const sessionBudget = createMemorySessionBudget({ home, getSettings: settings })
  const sessionReads = createSessionReadCache(ctx, { getSettings: settings, sessionBudget })
  let closed = false
  const resident = createResidentRuntime({ ctx, paths, settings, resolveRoot: root.resolve, sessionReads, sessionBudget, get, warn, worker: true, isArmed: () => commissioning.armed(), archivePolicy: config.dreamingArchivePolicy })
  const commissioning = createWorkerCommissioning({ paths, id: config.commissioningId, resume: config.commissioningResume, readState: () => resident.kernel.readState().state, getSchedule: () => get('schedule'), verifyRoute: resident.verifyCommissioningRoute, isClosed: () => closed })
  const manage = createOwnerControl({ resident, settings, file, legacy: config, get, isArmed: commissioning.armed, isClosed: () => closed })
  const canControl = req => {
    const headers = req.headers, port = req.socket?.localPort
    return expected && loopback(req.socket?.remoteAddress) && Number.isInteger(port) && headers?.host === `127.0.0.1:${port}` &&
      !Object.hasOwn(headers, 'origin') && !Object.keys(headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-') || key.startsWith('tailscale-')) &&
      typeof headers.authorization === 'string' && timingSafeEqual(expected, hash(headers.authorization))
  }
  // The private worker has no browser authorization service. Only this exact
  // route reaches its own loopback/generation-bearer check without that service.
  const web = get('webServer'), release = registerOwnedRoute(ctx, web, { kind:'exact', path:CONTROL_PATH, auth:'anonymous', async handler(req, res) {
    function respond(code, value) { res.statusCode=code;res.setHeader('content-type','application/json; charset=utf-8');res.setHeader('cache-control','no-store');res.end(JSON.stringify(value)) }
    if (closed) return respond(503, { ok:false, code:'unavailable' })
    if (!canControl(req)) return respond(403, { ok:false, code:'control-denied' })
    try {
      if (req.method === 'GET') {
        const schedule = await resident.scheduleView(), state = resident.kernel.readState().state, value = settings()
        const heldAt = resident.writerHeldAt(), commission = commissioning.view(), exhaustedAt = state.wakeBudget?.exhaustedAt, failure = state.execution?.lastError
        const health = state.stateUnavailable ? { code:'state-unavailable' } : heldAt !== null ? { code:'writer-held', at:heldAt } : commission.recoveryRequired ? { code:'commissioning-recovery-required' } : !commission.armed ? { code:'commissioning-required' } : failure?.scope === 'archive-policy-unavailable' ? { code:failure.scope, at:failure.at } : Number.isFinite(exhaustedAt) ? { code:WAKE_BUDGET_EXCEEDED, at:exhaustedAt } : { code:schedule.error ? 'schedule-unavailable' : null }
        return respond(200, { ok:true, enabled:value.dreamEnabled, autoWake:value.dreamAutoWake, residentSessionId:state.residentSessionId, schedule:{ available:schedule.available, taskId:schedule.taskId, status:schedule.status ?? null, nextDueAt:schedule.nextDueAt }, review:{ status:await resident.residentStatus(), lastWakeAt:state.lastWakeAt, lastCommitAt:state.lastCommitAt, checkpointSessions:Object.keys(state.checkpoint.sessions).length }, ...(state.stateUnavailable ? {} : { lastRun:lastRunView(state.lastRun) }), manageVersion:MANAGE_VERSION, commissioning:commission, health })
      }
      if (req.method !== 'POST') return respond(405, { ok:false, code:'method-not-allowed' })
      const chunks=[];let total=0
      for await (const chunk of req) { const bytes=Buffer.from(chunk);total+=bytes.length;if (total > settings().httpBodyMaxBytes) return respond(413,{ok:false,code:'body-limit'});chunks.push(bytes) }
      let body
      try { body=JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return respond(400,{ok:false,code:'invalid-json'}) }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return respond(400,{ok:false,code:'invalid-request'})
      if (body.action === 'manage') return respond(...await manage(body))
      if (body.confirm !== true) return respond(400, { ok:false, code:'confirmation-required' })
      if (body.action === 'arm') {
        const keys = ['action','confirm','commissioningId','residentSessionId','taskId']
        if (Object.keys(body).some(key => !keys.includes(key)) || keys.slice(2).some(key => typeof body[key] !== 'string' || !body[key])) return respond(400,{ok:false,code:'invalid-request'})
        const commission = await commissioning.arm(body)
        return respond(200,{ok:true,commissioning:commission})
      }
      if (!commissioning.armed()) return respond(409,{ok:false,code:'commissioning-required'})
      if (body.action === 'wake') {
        if (Object.keys(body).some(key => !['action','confirm'].includes(key))) return respond(400,{ok:false,code:'invalid-request'})
        try {
          const result = await resident.wake()
          return respond(result.ran ? 202 : 409, {ok:result.ran,code:result.reason})
        } catch (error) {
          if (error instanceof ResidentWriterHeldError) return respond(409, {ok:false,code:'writer-held'})
          throw error
        }
      }
      if (body.action === 'configure') {
        // Backwards compatibility for Hub pause/resume only. Model and cadence require manage v1.
        if (typeof body.settings?.dreamAutoWake !== 'boolean' || Object.keys(body.settings).length !== 1) return respond(400,{ok:false,code:'invalid-worker-settings'})
        try { await updateSharedSettings(file,body.settings,config) }
        catch (error) { if (error?.code === 'memory-settings-invalid') return respond(400,{ok:false,code:'invalid-worker-settings'});throw error }
        try { await resident.configure({ updateActivation: true }) } catch { return respond(503,{ok:false,code:'saved-reconfigure-pending'}) }
        return respond(200,{ok:true})
      }
      if (body.action === 'candidate-review') {
        if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > settings().candidatePageSize || !['reviewed','rejected'].includes(body.status) || typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > settings().stageReasonMaxChars) return respond(400,{ok:false,code:'invalid-candidate-decision'})
        if (body.ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) return respond(400,{ok:false,code:'invalid-candidate-decision'})
        try { return respond(200, {ok:true,result:await resident.kernel.decideCandidate({ids:body.ids,status:body.status,reason:body.reason,actor:'owner'})}) }
        catch (error) { if (error?.code === 'memory-candidate-unknown') return respond(400,{ok:false,code:'invalid-candidate-decision'});throw error }
      }
      return respond(400,{ok:false,code:'unknown-action'})
    } catch (error) {
      if (error instanceof ResidentWriterHeldError) return respond(409,{ok:false,code:'writer-held'})
      if (error instanceof CommissioningError) return respond(409,{ok:false,code:error.code})
      return respond(503,{ok:false,code:'worker-operation-failed'})
    }
  } })
  async function dispose() {
    if (closed) return;closed=true
    try { release?.() } finally { try { await resident.dispose() } finally { sessionReads.dispose() } }
  }
  if (ctx.effect) ctx.effect(() => dispose,'memory:dreaming-worker-lifecycle')
  resident.start()
  return dispose
}
