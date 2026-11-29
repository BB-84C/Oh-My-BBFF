import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import copy from '../locale/en.json' with { type: 'json' }

const MAX_ITEMS = 500
const MAX_BATCH = 50
const ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i
export class DecisionError extends Error {
  constructor(code) { super(code); this.code = code }
}
const fail = code => { throw new DecisionError(code) }
const valid = (condition, code = 'invalid') => { if (!condition) fail(code) }
const token = value => { valid(typeof value === 'string' && ID.test(value)); return value }
const text = (value, max, empty = false) => {
  valid(typeof value === 'string' && value.length <= max && (empty || value.trim().length > 0))
  return value.trim()
}
const list = (value, max, min = 0) => {
  valid(Array.isArray(value) && value.length >= min && value.length <= max)
  return value
}
function normalizeQuestion(raw) {
  valid(raw && ['single', 'multi'].includes(raw.kind) && typeof raw.allowCustom === 'boolean')
  const options = list(raw.options, 12, raw.allowCustom ? 0 : 1).map(o => {
    valid(o && (o.recommended === undefined || typeof o.recommended === 'boolean'))
    return { id: token(o.id), label: text(o.label, 300), ...(o.description === undefined ? {} : { description: text(o.description, 1000, true) }), recommended: o.recommended === true }
  })
  valid(new Set(options.map(o => o.id)).size === options.length)
  return { title: text(raw.title, 300), referenceMarkdown: text(raw.referenceMarkdown, 8000), kind: raw.kind, allowCustom: raw.allowCustom, options }
}
function normalizeBatch(raw) {
  valid(raw && typeof raw === 'object')
  const answers = list(raw.answers, MAX_BATCH, 1).map(row => {
    valid(row && typeof row === 'object')
    const id = token(row.id), optionIds = list(row.optionIds, 12).map(token).sort()
    const custom = row.custom === undefined ? '' : text(row.custom, 4000, true)
    valid(new Set(optionIds).size === optionIds.length && (optionIds.length || custom))
    return { id, optionIds, ...(custom ? { custom } : {}) }
  }).sort((a, b) => a.id.localeCompare(b.id))
  valid(new Set(answers.map(answer => answer.id)).size === answers.length)
  return { batchId: token(raw.batchId), answers }
}
function atomicWrite(dir, file, data) {
  mkdirSync(dir, { recursive: true })
  const scratch = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(scratch, 'wx', 0o600)
  try {
    try { writeFileSync(fd, JSON.stringify(data)); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(scratch, file)
  } catch (error) {
    try { unlinkSync(scratch) } catch { /* missing or held; never remove the authoritative file */ }
    throw error
  }
}
const stamp = () => new Date().toISOString()
const summary = data => data.items.filter(row => row.status === 'pending')
const keyOf = row => row.createdAt + '/' + row.id

/** Only the live root Agent's writer may call mutators. The host binds the root ID. */
export function createDecisionStore(directory) {
  const cache = new Map()
  const file = id => join(directory, createHash('sha256').update(id).digest('hex') + '.json')
  function load(id) {
    token(id)
    if (cache.has(id)) return cache.get(id)
    let data
    try { data = JSON.parse(readFileSync(file(id), 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      data = { version: 1, rootSessionId: id, items: [], batches: [] }
    }
    valid(data?.version === 1 && data.rootSessionId === id && Array.isArray(data.items) && Array.isArray(data.batches), 'unavailable')
    const state = { data, pendingCount: summary(data).length }
    cache.set(id, state)
    return state
  }
  function save(id, data) {
    atomicWrite(directory, file(id), data)
    cache.set(id, { data, pendingCount: summary(data).length })
  }
  function post(id, raw) {
    const q = normalizeQuestion(raw), { data } = load(id)
    valid(data.items.length < MAX_ITEMS, 'full')
    const item = { ...q, id: randomUUID(), rootSessionId: id, askerSessionId: id, createdAt: stamp(), status: 'pending' }
    save(id, { ...data, items: [...data.items, item] })
    return structuredClone(item)
  }
  function clear(id, ids) {
    const selected = new Set(list(ids, MAX_BATCH, 1).map(token)), { data } = load(id)
    const cleared = [], clearedAt = stamp()
    const items = data.items.map(item => {
      if (item.status !== 'pending' || !selected.delete(item.id)) return item
      cleared.push(item.id)
      return { ...item, status: 'cleared', clearedAt }
    })
    if (cleared.length) save(id, { ...data, items })
    return { cleared, unchanged: [...selected], pendingCount: load(id).pendingCount }
  }
  function submit(id, raw, afterSeq) {
    const { batchId, answers } = normalizeBatch(raw), { data } = load(id)
    const signature = createHash('sha256').update(JSON.stringify(answers)).digest('hex')
    const prior = data.batches.find(batch => batch.batchId === batchId)
    if (prior) {
      valid(prior.signature === signature, 'conflict')
      return structuredClone(prior)
    }
    const byId = new Map(data.items.map(item => [item.id, item]))
    const answeredAt = stamp()
    const selections = new Map()
    const answersForLead = answers.map(answer => {
      const item = byId.get(answer.id)
      valid(item?.status === 'pending', 'conflict')
      const labels = answer.optionIds.map(id => item.options.find(option => option.id === id)?.label)
      valid(labels.every(Boolean) && (!answer.custom || item.allowCustom) && (item.kind !== 'single' || labels.length + Number(!!answer.custom) === 1))
      selections.set(item.id, { optionIds: answer.optionIds, ...(answer.custom ? { custom: answer.custom } : {}) })
      return { id: item.id, title: item.title, selected: labels, ...(answer.custom ? { custom: answer.custom } : {}) }
    })
    const batch = { batchId, signature, answers: answersForLead, messageId: randomUUID(), afterSeq, answeredAt, delivery: 'saved' }
    const items = data.items.map(item => selections.has(item.id) ? { ...item, status: 'answered', answer: selections.get(item.id), answeredAt, batchId } : item)
    save(id, { ...data, items, batches: [...data.batches, batch] })
    return structuredClone(batch)
  }
  function mark(id, batchId, delivery) {
    const { data } = load(id)
    const previous = data.batches.find(row => row.batchId === batchId)
    if (previous && previous.delivery !== delivery) {
      save(id, { ...data, batches: data.batches.map(row => row === previous ? { ...row, delivery } : row) })
    }
  }
  return {
    post, clear, submit, mark,
    release: id => cache.delete(id),
    count: id => load(id).pendingCount,
    batches: id => structuredClone(load(id).data.batches.filter(row => row.delivery === 'saved' || row.delivery === 'queued')),
    view(id) {
      const { data } = load(id)
      const statuses = new Map(data.batches.map(batch => [batch.batchId, batch.delivery]))
      return structuredClone({ pending: summary(data), answered: data.items.filter(item => item.status === 'answered').map(item => ({ ...item, delivery: statuses.get(item.batchId) })).reverse() })
    },
    query(id, { limit = 10, cursor } = {}) {
      valid(Number.isSafeInteger(limit) && limit > 0 && limit <= 20)
      valid(cursor === undefined || (typeof cursor === 'string' && /^\d{4}-[\dT:.Z-]+\/[a-z0-9-]+$/i.test(cursor) && cursor.length <= 80))
      const { data, pendingCount } = load(id)
      const rows = summary(data).filter(row => cursor === undefined || keyOf(row) > cursor).sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
      const items = rows.slice(0, limit).map(({ id, title, referenceMarkdown, kind, allowCustom, options, createdAt }) => ({ id, title, referenceMarkdown, kind, allowCustom, options, createdAt }))
      return structuredClone({ items, pendingCount, ...(rows.length > items.length ? { nextCursor: keyOf(items.at(-1)) } : {}) })
    },
  }
}
export function createDecisionGate(predicate) {
  return agent => { try { return !!agent && predicate(agent) === true } catch { return false } }
}
export function decisionReminder(count) { return count > 0 ? copy.ui['decision.reminder'].replace('{count}', String(count)) : '' }
export function deliverAnswer(agent, message) {
  if (agent.status === 'running') agent.inject(message)
  else agent.followup(message)
}
