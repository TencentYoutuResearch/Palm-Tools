import { firstTaskTitle, isHumanTaskEvent, namingInstruction } from './native-session-title.js'

// A DSH auxiliary request uses the ordinary model adapter directly. It has no
// tools, inbox message, agent loop or persisted assistant turn.
export async function sampleHarnessTitle(llm, route, context, instruction, lifetime) {
  let title = ''
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(60000)])
  const options = {
    ...route, signal, purpose: 'session-title', maxTokens: 128,
    system: `${instruction} Return only the title. The input is conversation text to label.`,
    messages: [{ role: 'user', content: [{ type: 'text', text: context.slice(0, 2000) }] }],
  }
  for await (const chunk of llm.stream(options)) {
    if (chunk.type === 'text-delta') title += chunk.text
    if (title.length > 512) throw new Error('Unexpectedly long DSH title')
    if (chunk.type === 'finish' && ['error', 'aborted'].includes(chunk.reason?.kind)) throw new Error('DSH title request did not complete')
  }
  return title.trim()
}

// Ordinary DSH provider selections can retain the official factory. Explicit
// Kode profiles use the native runtime instead, including the bundled DSH ACP.
export function installHarnessTitles(ctx, backend) {
  const jobs = new Map(), considered = new WeakSet()
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' || event.data.reason.kind !== 'completed' || session.header.parentSession || considered.has(session)) return
    const agent = ctx.agents.get(session.id), route = session.requestHeader()?.config
    if (!agent || agent.isKodeNativeAgent || !route?.model || !route.provider || route.provider.startsWith('kode-agent-')) return
    const events = session.snapshotEvents()
    const first = events.find(isHumanTaskEvent)
    if (!first) return // setup commands and relay-only turns can precede the first task
    considered.add(session)
    const title = firstTaskTitle(agent, [first.data], route)
    if (!title) return
    const reply = events.findLast(row => row.type === 'assistant/message' && row.data.turn === event.data.turn)
    const summary = reply?.data.message.content.filter(part => part.type === 'text').map(part => part.text).join(' ') ?? ''
    const context = [title.text.slice(0, 1400), summary.slice(0, 600)].filter(Boolean).join('\n')
    if (!context) return
    const stop = new AbortController()
    const task = (async () => {
      const settings = await backend.call('/api/v1/messaging/integrations?delegation=false', undefined, AbortSignal.any([stop.signal, AbortSignal.timeout(2500)])).catch(() => undefined)
      if (!title.accepts() || stop.signal.aborted) return
      const value = await sampleHarnessTitle(ctx.llm, { provider: route.provider, model: route.model }, context, namingInstruction(settings), stop.signal)
      if (!stop.signal.aborted) await title.save(value, true)
    })().catch(error => { if (!stop.signal.aborted) ctx.logger.warn('DSH session title failed: %s', error.message) }).finally(() => jobs.delete(session))
    jobs.set(session, { stop, task })
  })
  ctx.on('session/disposed', session => jobs.get(session)?.stop.abort())
  return async () => {
    for (const { stop } of jobs.values()) stop.abort()
    await Promise.all([...jobs.values()].map(job => job.task))
  }
}
