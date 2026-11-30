import { join } from 'node:path'
import { createReportImport } from '../lib/report-import.js'
import { DatabaseSync } from 'node:sqlite'
import { createBindingStore } from '../lib/bindings.js'
import { createSessionModes } from '../lib/session-modes.js'
import { createConfigStore } from '../lib/config-store.js'
import { createReportCheckpoints } from '../lib/report-checkpoints.js'
import { createLedger } from '../lib/ledger.js'
import { createTeamOps } from '../lib/team-ops.js'

const [home, tag, limitText] = process.argv.slice(2)
const dir = join(home, 'oh-my-bbff-team')
const ledgerFile = join(dir, 'ledger.sqlite')
const settings = { getLimit: () => Number(limitText), isProtected: id => id === tag }
const bindings = createBindingStore(join(dir, 'bindings.json'), settings)
const modes = createSessionModes(join(dir, 'session-modes.json'), settings)
const reports = createReportCheckpoints(join(dir, 'report-checkpoints.json'))
let releaseValidation, releaseHeader, holdValidation = false, sql, peerLedger
const config = createConfigStore({ get: key => key === 'llm' ? { async resolveCallConfig() {
  if (!holdValidation) return
  holdValidation = false
  await new Promise(resolve => { releaseValidation = resolve; process.send({ event: 'validating' }) })
} } : undefined }, { home })
const meta = { source: 'settings-ui', reason: 'multi-process fixture' }
const lead = { id: 'lead-' + tag, session: { header: { id: 'lead-' + tag, createdAt: 1700000000000 } } }
const ledger = createLedger()
const ops = createTeamOps({ get: key => key === 'agentTeams' ? { isEnabled: () => true } : undefined }, {
  bindings, getCatalog: () => ({}), pendingFile: join(dir, 'compaction-pending.json'), tree: { ledger, membersOf: () => [{ id: tag, name: tag, role: 'teammate', status: 'inactive' }] },
})
const reportHeader = { id: tag, createdAt: 1700000000000 }
const actions = {
  write: async () => {
    await bindings.set(tag, { role: 'fixer', kind: 'oneshot', ownerId: lead.id, createdAt: tag === 'B' ? 1 : 2 })
    await modes.set(lead.id, 'off')
    await reports.record(reportHeader, 5, 'Report ' + tag, 100)
    await ops.scheduleCompact(lead, tag)
    return true
  },
  view: () => ({ bindings: bindings.all().map(row => row.sessionId).sort(), retention: bindings.diagnostics(), modes: ['lead-A','lead-B'].map(id => modes.get(id)), reports: reports.allRows().map(({ id }) => id).sort() }),
  stage: change => config.stage(change, meta),
  commit: id => config.commit(id),
  holdCommit: id => { holdValidation = true; return config.commit(id) },
  release: () => { releaseValidation?.(); return true },
  update: async change => config.commit((await config.stage(change, meta)).id),
  config: () => { const value = config.read(); return { settings: value.settings, roles: value.roles, history: value.history.map(row => row.id) } },
  sqliteHold: version => {
    sql = new DatabaseSync(ledgerFile)
    sql.exec('PRAGMA journal_mode = WAL; CREATE TABLE holder (value TEXT); INSERT INTO holder VALUES (\'peer retained\'); PRAGMA user_version = ' + version)
    return true
  },
  sqliteLock: () => { sql = new DatabaseSync(ledgerFile); sql.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE'); return true },
  sqliteUnlock: () => { sql.exec('ROLLBACK'); return true },
  sqlitePeer: () => {
    peerLedger ??= createLedger({ file: ledgerFile }); peerLedger.note(tag, { name: tag })
    return { flushed: peerLedger.flush(), diagnostics: peerLedger.diagnostics(), row: peerLedger.agent(tag) }
  },
  importReports: async () => {
    const importer = createReportImport({ file: join(dir, 'report-import.json'), reports, getLimit: () => 100, logger: { info() {} },
      headerFor: async id => {
        if (id === 'B') await new Promise(resolve => { releaseHeader = resolve; process.send({ event: 'import-header' }) })
        return { id, createdAt: 1700000000000 }
      },
    })
    await importer.flight
    return importer.diagnostics()
  },
  releaseHeader: () => { releaseHeader(); return true },
  fixReport: id => reports.applyTimeBackfill('test-time-fix', [{ id, expected: reports.getById(id), timestamp: '2025-01-02T00:00:00.000Z', source: { timeSource:'fixture' } }]),
  report: id => reports.getById(id),
  sqliteRead: () => sql.prepare('SELECT value FROM holder').get().value,
  close: async () => { sql?.close(); peerLedger?.close(); await ops.dispose(); ledger.close(); return true },
}
process.on('message', async ({ id, op, value }) => {
  try { process.send({ id, value: await actions[op](value) }, () => { if (op === 'close') process.disconnect() }) }
  catch (error) { process.send({ id, error: String(error?.message || error) }) }
})
process.send({ event: 'ready', pid: process.pid })
