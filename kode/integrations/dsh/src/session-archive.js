/** Archive through the execution Host's workspace registry, with its normal
 * admission checks. Read cold sessions without starting their Agent. */
import { symbols } from '@deepseek-ai/cordis'
import { deliveryInputId } from './delivery-tracker.js'
import { sessionInspector } from './empty-session.js'

const lifecycle = event => ['turn/start', 'turn/end'].includes(event.type)
const completed = event => event?.type === 'turn/end' && event.data?.reason?.kind === 'completed'
const archiving = new WeakMap()
const queued = agent => agent?.inbox?.hasPending || agent?.inbox?.nextTurn?.length || agent?.inbox?.nextStep?.length
const busy = agent => agent && (agent.status !== 'idle' || agent.maintenance || queued(agent))
const get = (ctx, key) => ctx.get?.(key) ?? ctx[key]

// An input may have been staged already when the Host restarted. Neither a
// cold session nor an empty in-memory inbox is evidence that the log is clear.
function loggedQueue(events) {
  const counts = { 'next-turn': 0, 'next-step': 0 }
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced' || !Object.hasOwn(counts, event.data?.target)) continue
    counts[event.data.target] += event.data.inserted.length - (event.data.removedCount ?? 0)
  }
  return Object.values(counts).some(count => count !== 0)
}

export async function archiveDshSession(ctx, id, { automatic = false, assignment_id: assignmentId, reply_at: replyAt } = {}, signal) {
  const registry = get(ctx, 'workspaceRegistry')
  if (!registry?.archiveSession || !id) throw new Error('Workspace archive is not available on this Host')
  if (registry.archivedSessionIds?.includes(id)) return { archived: true }
  const skipped = reason => ({ archived: false, skipped: reason })
  if (automatic && registry.pinnedSessionIds?.includes(id)) return skipped('pinned')
  const agents = get(ctx, 'agents'), initial = agents?.get(id)
  if (busy(initial)) {
    if (automatic) return skipped('busy')
    throw new Error('The target session has active work or queued input')
  }
  const inspect = sessionInspector(get(ctx, 'sessionController'), get(ctx, 'sessionQuery'), get(ctx, 'sessionPersistence'))
  const observed = initial?.session.snapshotEvents?.() ?? await inspect?.(id, signal, { priority: !automatic })
  if (automatic && observed === null) return skipped('pending')
  const before = Array.isArray(observed) ? observed : observed?.events
  if (!Array.isArray(before)) throw new Error('Cannot verify the target session history')
  if (loggedQueue(before)) {
    if (automatic) return skipped('pending')
    throw new Error('The target session has queued input')
  }
  if (automatic) {
    const end = before.findLast(lifecycle)
    const assigned = typeof assignmentId === 'string' && before.find(event => event.type === 'user/message' &&
      event.data?.id === deliveryInputId(assignmentId) && event.data.source?.kind === 'agent-message')
    if (!completed(end) || !assigned || assigned.seq >= end.seq || !Number.isFinite(replyAt) || end.time < replyAt ||
        before.some(event => event.type === 'user/message' && event.seq > assigned.seq && event.data?.source?.kind !== 'runtime-context')) {
      return skipped('pending')
    }
  }

  // Run again inside the registry's serialized write, after its other
  // activity providers, so changes while an archive is queued can block it.
  const fence = () => {
    if (signal?.aborted) return true
    const live = agents?.get(id)
    if (live !== initial || busy(live) || automatic && registry.pinnedSessionIds?.includes(id)) return true
    if (live?.session.snapshotEvents?.(before.at(-1)?.seq + 1 || 0)?.length) return true
    const questions = get(ctx, 'userQuestions')
    return Boolean(live && questions?.continued?.(live)?.length ||
      get(ctx, 'kodeAgents')?.adapter?.hasContinuation?.(id))
  }
  const owner = registry[symbols.original] ?? registry
  let operations = archiving.get(owner)
  if (!operations) archiving.set(owner, operations = new Set())
  if (operations.has(id) || fence()) {
    if (automatic) return skipped('busy')
    throw new Error('The target session has active work')
  }
  operations.add(id)
  const dispose = ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const activity = await next()
    return sessionId === id && fence() ? [...activity, { kind: 'turn' }] : activity
  }, { prepend: true, global: true })
  try {
    await registry.archiveSession(id)
    return { archived: true }
  } catch (error) {
    if (automatic && (error.activity?.length || error.name === 'WorkspaceActiveSessionError')) return skipped('busy')
    throw error
  } finally {
    dispose()
    operations.delete(id)
  }
}

/** Use the Host's actual turn boundary. No extra model call or synthetic
 * message, and a result that is still in the inbox is not a read result. */
export function installSessionCleanup(ctx, backend, entryFor) {
  const stop = new AbortController(), finished = new WeakMap(), jobs = new Map()
  const sweep = async (agent, end) => {
    const entry = entryFor(agent.id)
    if (!entry || entry.agent !== agent || typeof agent.session?.snapshotEvents !== 'function') return
    const stillIdle = () => !stop.signal.aborted && entryFor(agent.id) === entry &&
      !busy(agent) && finished.get(agent) === end
    if (!stillIdle()) return
    const signal = AbortSignal.any([stop.signal, entry.stop.signal])
    const { enabled, candidates } = await entry.client.call('/api/v1/messaging/session-cleanup', undefined, signal)
    if (!enabled || !candidates?.length || !stillIdle()) return
    const needed = new Set(candidates.map(row => deliveryInputId(row.reply_id)))
    const inputs = new Set()
    for (const event of agent.session.snapshotEvents()) {
      if (event.seq >= end.seq) break
      if (event.type !== 'user/message' || event.data?.source?.kind !== 'agent-message' || !needed.has(event.data.id)) continue
      const text = event.data.content?.find(part => part.type === 'text')?.text
      if (typeof text === 'string' && !text.includes('\n[Message preview. Read the remainder with kode_sessions_message_read')) inputs.add(event.data.id)
    }
    // Wait/read can deliver an entire result without an input event. The
    // recorded sequence prevents a read after this turn from authorizing it.
    for (const candidate of candidates) {
      if (!stillIdle()) return
      if (!inputs.has(deliveryInputId(candidate.reply_id)) && !(entry.cleanupReads.get(candidate.reply_id) < end.seq)) continue
      try {
        const result = await backend.call('/api/v1/messaging/session-cleanup', {
          parent: String(agent.id), target: candidate.address, reply_id: candidate.reply_id,
        }, signal)
        if (result.archived || result.skipped === 'pinned') entry.cleanupReads.delete(candidate.reply_id)
      } catch (error) {
        if (!signal.aborted) ctx.logger?.debug?.('Kode session cleanup skipped: %s', error.message)
      }
    }
  }
  const dispose = [
    ctx.on('session/event', (session, event) => {
      if (!lifecycle(event)) return
      const agent = entryFor(session.id)?.agent
      if (!agent || agent.session !== session) return
      if (completed(event)) finished.set(agent, event)
      else finished.delete(agent)
    }, { global: true }),
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle' || busy(agent)) return
      const end = finished.get(agent)
      if (!end) return
      const previous = jobs.get(agent)
      if (previous?.end === end) return
      const task = Promise.resolve(previous?.task).then(() => sweep(agent, end))
        .catch(error => { if (!stop.signal.aborted) ctx.logger?.debug?.('Kode session cleanup unavailable: %s', error.message) })
        .finally(() => { if (jobs.get(agent)?.end === end) jobs.delete(agent) })
      jobs.set(agent, { end, task })
    }, { global: true }),
  ]
  return async () => {
    stop.abort()
    for (const off of dispose) off()
    await Promise.allSettled([...jobs.values()].map(row => row.task))
  }
}
