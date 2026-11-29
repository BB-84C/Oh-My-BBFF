import { defineTool } from '@deepseek-ai/dsh-tools'
import copy from '../locale/en.json' with { type: 'json' }
import { createDecisionGate, createDecisionStore, DecisionError, decisionReminder, deliverAnswer } from './decision-store.js'

export const DECISION_ROUTE = '/oh-my-bbff-team/decisions'
const COMMAND = 'bbff-decision-submit'
const SOURCE = 'bbff-decision-answer'
const codeOf = error => error instanceof DecisionError ? error.code : 'unavailable'
const s = { type: 'string' }, i = { type: 'integer' }, b = { type: 'boolean' }
const req = schema => ({ ...schema, required: true })
const list = items => ({ type: 'array', items })
const obj = properties => ({ type: 'object', additionalProperties: false, properties })
const option = obj({ id: req(s), label: req(s), description: s, recommended: b })
const question = obj({ title: req(s), referenceMarkdown: req(s), kind: req({ type: 'string', enum: ['single', 'multi'] }), allowCustom: req(b), options: req(list(option)) })
const item = obj({ ...question.properties, id: req(s), createdAt: req(s) })

export function setupDecisionInbox(ctx, { directory, isLead, get }) {
  const store = createDecisionStore(directory)
  const eligible = createDecisionGate(isLead)
  const when = context => { try { return eligible(context?.agent) } catch { return false } }
  const attached = new Map()
  const activeBatches = new Set()
  let stopping = false
  const warn = error => { ctx.logger?.warn?.('BBFF decision inbox: %s', codeOf(error)) }
  function tool(verb, parameters, fields, execute) {
    return defineTool({
      name: 'bbff_team_decision_' + verb, description: copy.ui['decision.tool.' + verb], parameters,
      output: { schema: obj({ ok: req(b), code: req(s), ...fields }), render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => verb === 'query',
      async execute(args, { agent }) {
        if (!eligible(agent)) return { ok: false, code: 'unavailable' }
        try { return { ok: true, code: 'ok', ...execute(String(agent.id), args) } }
        catch (error) { warn(error); return { ok: false, code: codeOf(error) } }
      },
    })
  }
  const tools = [
    tool('post', { question: req(question) }, { id: s, pendingCount: i }, (id, args) => ({ id: store.post(id, args.question).id, pendingCount: store.count(id) })),
    tool('query', { limit: i, cursor: s }, { items: list(item), pendingCount: i, nextCursor: s }, (id, args) => store.query(id, args)),
    tool('clear', { ids: req(list(s)) }, { cleared: list(s), unchanged: list(s), pendingCount: i }, (id, args) => store.clear(id, args.ids)),
  ]
  for (const definition of tools) ctx.effect(() => ctx.tools.register(definition, { when }), 'team:decision-tool:' + definition.name)

  function mark(agent, batchId, status) {
    try { store.mark(String(agent.id), batchId, status) } catch (error) { warn(error) }
  }
  function checkDelivery(agent, batch) {
    const { session, inbox } = agent
    if ([...inbox.nextStep, ...inbox.nextTurn].some(message => message.id === batch.messageId)) return 'queued'
    // Rare recovery only, from the batch's known insertion watermark, never a whole-session snapshot.
    // If we saw an insertion but no admission, a crash or policy could have removed the message.
    // Don't guess and wake on explicit cancel: reconstruct removal against the causal queue below.
    const queues = { 'next-turn': [], 'next-step': [] }
    let cancelled = false
    for (let seq = batch.afterSeq; seq < session.seq; seq++) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && event.data.id === batch.messageId) return 'admitted'
      if (event?.type === 'agent/inbox/spliced') {
        const { target, start, removedCount = 0, inserted, outcome } = event.data
        const queue = queues[target]
        if (outcome === 'canceled' && removedCount > 0 && queue.some(row => row.id === batch.messageId && row.index >= start && row.index < start + removedCount)) cancelled = true
        const shift = inserted.length - removedCount
        queues[target] = queue.filter(row => row.index < start || row.index >= start + removedCount).map(row => row.index < start ? row : { ...row, index: row.index + shift })
        inserted.forEach((msg, index) => { if (msg.id === batch.messageId) queues[target].push({ id: msg.id, index: start + index }) })
      }
    }
    return cancelled ? 'discarded' : null
  }
  async function dispatch(agent, batch, recover) {
    if (stopping || !eligible(agent)) return 'saved'
    if (batch.delivery === 'admitted' || batch.delivery === 'discarded') return batch.delivery
    const id = String(agent.id), deliveryKey = id + ':' + batch.batchId
    if (activeBatches.has(deliveryKey)) return 'saved'
    activeBatches.add(deliveryKey)
    try {
      const observed = recover ? checkDelivery(agent, batch) : null
      if (observed) {
        store.mark(id, batch.batchId, observed)
        return observed
      }
      const message = { id: batch.messageId, role: 'user', source: { kind: SOURCE, form: 'notice', batchId: batch.batchId }, content: [
        { type: 'text', text: copy.ui['decision.answerSource'] + '\n' + JSON.stringify(batch.answers) },
      ] }
      deliverAnswer(agent, message)
      // Enqueue is synchronous. Set queued before it can be admitted in the running loop.
      store.mark(id, batch.batchId, 'queued')
      await get('sessions')?.flush?.(agent.session)
      return 'queued'
    } finally { activeBatches.delete(deliveryKey) }
  }
  // `agent/created` also fires before the first turn. Ignore other scopes; the inner
  // text guard ensures an inherited layer can never expose a root's count to descendants.
  function sync(agent) {
    if (stopping || !agent || !eligible(agent)) return detach(agent)
    if (attached.has(agent)) return
    const bound = agent.ctx
    const systemPrompt = bound.get('systemPrompt')
    if (!systemPrompt) return
    const dispose = systemPrompt.context({ name: 'bbff-team.decision-count', order: 90, interpolate: false, required: true, text: assembly => {
      if (assembly.scope !== agent || !eligible(agent)) return ''
      try { return decisionReminder(store.count(String(agent.id))) } catch { return '' }
    } })
    attached.set(agent, [dispose, bound.on('agent/inbox/discarded', ({ message }) => {
      if (message.source?.kind === SOURCE) mark(agent, message.source.batchId, 'discarded')
    })])
    try {
      for (const batch of store.batches(String(agent.id))) dispatch(agent, batch, true).catch(warn)
    } catch (error) { warn(error) }
  }
  function detach(agent) {
    const disposers = attached.get(agent)
    if (!disposers) return
    attached.delete(agent)
    for (const dispose of disposers.reverse()) dispose()
    store.release(String(agent.id))
  }
  ctx.on('agent/created', ({ agent }) => { try { sync(agent) } catch (error) { warn(error) } })
  ctx.on('agent/disposed', ({ agent }) => { detach(agent) })
  ctx.on('session/event', (session, event) => {
    const agent = get('agents')?.get?.(session.id)
    if (!agent) return
    if (event.type === 'team/mode') {
      queueMicrotask(() => { try { sync(agent) } catch (error) { warn(error) } })
    } else if (event.type === 'user/message' && event.data.source?.kind === SOURCE && attached.has(agent)) {
      mark(agent, event.data.source.batchId, 'admitted')
    }
  })
  ctx.effect(() => () => { stopping = true; for (const agent of attached.keys()) detach(agent) }, 'team:decision-inbox')
  for (const agent of get('agents')?.list?.() || []) { try { sync(agent) } catch (error) { warn(error) } }

  ctx.inject(['commands'], scope => {
    scope.effect(() => scope.commands.register({ name: COMMAND, description: copy.ui['decision.command'], recordInput: false,
      async handler({ agent, rawInput }) {
        if (!eligible(agent)) return { kind: 'error', text: 'unavailable' }
        try {
          if (rawInput.length > 230_000) return { kind: 'error', text: 'invalid' }
          let payload
          try { payload = JSON.parse(rawInput) } catch { return { kind: 'error', text: 'invalid' } }
          const afterSeq = agent.session.seq
          const batch = store.submit(String(agent.id), payload, afterSeq)
          const result = await dispatch(agent, batch, batch.afterSeq !== afterSeq || batch.delivery !== 'saved')
          return result === 'queued' || result === 'admitted' ? { kind: 'success' } : { kind: 'error', text: 'unavailable' }
        } catch (error) { warn(error); return { kind: 'error', text: codeOf(error) } }
      },
    }), 'team:decision-submit')
  })
  ctx.inject(['connection', 'webServer'], scope => {
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: DECISION_ROUTE, handler(request, response) {
      const json = (status, body, extra = {}) => {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra })
        response.end(JSON.stringify(body))
      }
      // A named route outside /api does not inherit Connection's auth. Use the
      // same admission and owner check as its shared exact Fetch routes.
      const admission = scope.connection.admit(request)
      if ('rejection' in admission) return json(admission.rejection, { error: 'unauthorized' })
      if (admission.peer.principal.kind !== 'owner') return json(403, { error: 'forbidden' })
      if (request.method !== 'GET') return json(405, { error: 'method' }, { allow: 'GET' })
      const sessionId = new URL(request.url, 'http://localhost').searchParams.get('sessionId')
      if (!sessionId) return json(400, { error: 'invalid' })
      const agent = get('agents')?.get?.(sessionId)
      // A root not yet attached is not a definitive non-team result: retain the
      // previous view rather than resetting it during a session transition.
      if (!agent) return json(503, { error: 'unavailable' })
      if (!eligible(agent)) return json(200, { available: false })
      try { return json(200, { available: true, ...store.view(String(agent.id)) }) }
      catch (error) { warn(error); return json(503, { error: codeOf(error) }) }
    } }), 'team:decision-view')
  })
  return { tools, sync }
}
