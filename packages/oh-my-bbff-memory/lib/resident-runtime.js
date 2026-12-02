import { createSessionSource } from './dreaming/sessions.js'
import { createDreamingKernel } from './dreaming/kernel.js'
import { createDreamingResident } from './dreaming/resident.js'
import { adoptNativeSchedule } from './dreaming/adoption.js'
import { registerDreamingExposure } from './dreaming/exposure.js'
import { createArchiveReader } from './dreaming/archive-policy.js'

export function createResidentRuntime({ ctx, paths, settings, resolveRoot, sessionReads, sessionBudget, get, warn, worker = false, isArmed, archivePolicy }) {
  const source = createSessionSource({ getPersistence: () => get('sessionPersistence'), getQuery: () => get('sessionQuery'), getAgents: () => get('agents'), getRoot: resolveRoot, getSettings: settings, readCache: sessionReads, sessionBudget, logger: ctx.logger })
  const readArchives = createArchiveReader({ home: paths.home, archivePolicy, worker, get })
  const kernel = createDreamingKernel({ paths, getSettings: settings, source, logger: ctx.logger, readArchives, holdsReviewLease: () => resident.lease.isHolder() })
  const resident = createDreamingResident({ ctx, kernel, getSettings: settings, logger: ctx.logger, worker, isArmed })
  let scheduleFiber
  return {
    ...resident, kernel,
    registerExposure: () => registerDreamingExposure(ctx, resident),
    start() {
      scheduleFiber = adoptNativeSchedule({ ctx, resident, warn })
      void resident.start().catch(error => warn('Native Resident schedule setup failed: ' + String(error.message || error)))
    },
    async dispose() {
      try { await scheduleFiber?.dispose?.() } catch { warn('Native schedule adoption disposal failed; the Resident teardown still runs.') }
      await resident.dispose()
    },
  }
}
