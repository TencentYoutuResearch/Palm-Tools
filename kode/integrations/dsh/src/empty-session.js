import { symbols } from '@deepseek-ai/cordis'
import { scheduler } from 'node:timers/promises'
/** Cold list cache misses are unknown, not proof of an existing conversation. */
const setupEvents = new Set(['permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection'])
export function needsEmptySessionCheck(row) {
  return row.blank === false && !row.running && !row.projections?.values?.sessionListMetadata
    && !row.title && !row.projections?.values?.title
}
export function setupOnlySession(inspection) {
  return inspection.inheritedEventCount === 0 && Array.isArray(inspection.events)
    && inspection.events.every(event => setupEvents.has(event.type)
      // A restored empty composer can be sealed without gaining any work.
      // Inherited seed markers still represent a branch and remain visible.
      || event.type === 'session/end-seed' && event.data?.inherited !== true)
}
/** New Hosts expose retained query observations instead of controller.inspect. */
// Cordis may hand each request a new contextual proxy. The query service's
// internal read-only log observations are scoped to the mounted service, not
// the proxy object; keep the cache alive for the Host's whole lifecycle.
const inspectionOwner = (controller, query) => query?.[symbols.original] ?? query ?? controller
const inspected = new WeakMap()
export function sessionInspector(controller, query) {
  const owner = inspectionOwner(controller, query)
  if (!owner || typeof owner !== 'object') return
  const read = typeof controller?.inspect === 'function'
    ? (id, signal) => controller.inspect(id, signal)
    : typeof query?.observeSession === 'function'
      ? async (id, signal) => {
        const observation = await query.observeSession(id, { signal, projectionMode: 'none' })
        try {
          signal?.throwIfAborted()
          return { header: observation.header, inheritedEventCount: observation.inheritedEventCount, events: [...observation.events] }
        } finally { observation[Symbol.dispose]() }
      } : null
  if (!read) return
  let jobs = inspected.get(owner)
  if (!jobs) { jobs = new Map(); inspected.set(owner, jobs) }
  // Both the sidebar's blankness check and the runtime's cold projection use
  // the same detached observation. Never retain a full historical log after
  // its concurrent readers finish.
  return async (id, signal) => {
    let job = jobs.get(id)
    if (!job) {
      const stop = new AbortController()
      job = { stop, readers: 0 }
      const current = job
      job.promise = Promise.resolve().then(() => read(id, stop.signal)).finally(() => {
        if (jobs.get(id) === current) jobs.delete(id)
      })
      jobs.set(id, job)
    }
    job.readers++
    let listener
    try {
      if (!signal) return await job.promise
      // Existing observers must be disposed even when the caller disconnects.
      const aborted = new Promise((_, reject) => {
        listener = () => reject(signal.reason)
        signal.addEventListener('abort', listener, { once: true })
        if (signal.aborted) listener()
      })
      return await Promise.race([job.promise, aborted])
    } finally {
      if (listener) signal.removeEventListener('abort', listener)
      if (--job.readers === 0 && jobs.get(id) === job) { jobs.delete(id); job.stop.abort() }
    }
  }
}
const emptySessionCache = new WeakMap()
const pendingEmptyChecks = new WeakMap()

function emptyCheckStamp(row) {
  if (row.updatedAt === undefined && row.projections?.asOfSeq === undefined) return null
  return `${row.updatedAt ?? ''}:${row.projections?.asOfSeq ?? ''}:${row.formatStatus ?? ''}:${row.cwd ?? ''}`
}

export function noteEmptySessionCheck(controller, query, row, observation) {
  if (!needsEmptySessionCheck(row)) return
  const owner = inspectionOwner(controller, query), stamp = emptyCheckStamp(row)
  if (!owner || typeof owner !== 'object' || stamp === null) return
  let cache = emptySessionCache.get(owner)
  if (!cache) { cache = new Map(); emptySessionCache.set(owner, cache) }
  cache.set(row.sessionId, { stamp, blank: setupOnlySession(observation) })
}

export async function classifyEmptySessions(controller, items, query, { deferCold = false } = {}) {
  const inspect = sessionInspector(controller, query)
  if (!inspect) return items
  const cacheOwner = inspectionOwner(controller, query)
  let cache = cacheOwner && typeof cacheOwner === 'object' ? emptySessionCache.get(cacheOwner) : undefined
  if (!cache && cacheOwner && typeof cacheOwner === 'object') {
    cache = new Map()
    emptySessionCache.set(cacheOwner, cache)
  }
  // Sidebar startup may return confirmed rows before a cold log is needed.
  // Only versioned misses are deferred; they remain out of the sidebar until
  // classification, without changing archive/persistence state.
  if (deferCold && cache) {
    let state = pendingEmptyChecks.get(cacheOwner)
    if (!state) { state = { jobs: new Map(), running: false }; pendingEmptyChecks.set(cacheOwner, state) }
    const result = []
    for (const row of items) {
      if (!needsEmptySessionCheck(row)) { result.push(row); continue }
      const stamp = emptyCheckStamp(row), cached = cache.get(row.sessionId)
      if (stamp === null) { result.push(...await classifyEmptySessions(controller, [row], query)); continue }
      if (cached?.stamp === stamp && (!cached.retryAt || cached.retryAt > Date.now())) {
        result.push(cached.blank ? { ...row, blank: true } : row); continue
      }
      const key = JSON.stringify([row.sessionId, stamp])
      if (!state.jobs.has(key)) state.jobs.set(key, { id: row.sessionId, stamp })
      result.push({ ...row, blank: true, pendingClassification: true })
    }
    if (!state.running && state.jobs.size) {
      state.running = true
      void (async () => {
        try {
          while (state.jobs.size) {
            await scheduler.yield()
            const [key, job] = state.jobs.entries().next().value
            try {
              if (cache.get(job.id)?.stamp !== job.stamp) cache.set(job.id, { stamp: job.stamp, blank: setupOnlySession(await inspect(job.id)) })
            }
            catch { cache.set(job.id, { stamp: job.stamp, blank: false, retryAt: Date.now() + 60_000 }) }
            finally { state.jobs.delete(key) }
          }
        } finally { state.running = false }
      })()
    }
    return result
  }
  const result = []
  // Bound cold reads; never activate an Agent and never hide a failed read.
  for (let offset = 0; offset < items.length; offset += 4) result.push(...await Promise.all(items.slice(offset, offset + 4).map(async row => {
    if (!needsEmptySessionCheck(row)) return row
    const stamp = cache ? emptyCheckStamp(row) : null
    if (stamp !== null) {
      const cached = cache.get(row.sessionId)
      if (cached && cached.stamp === stamp && (!cached.retryAt || cached.retryAt > Date.now())) return cached.blank ? { ...row, blank: true } : row
    }
    try {
      const blank = setupOnlySession(await inspect(row.sessionId))
      if (stamp !== null) cache.set(row.sessionId, { stamp, blank })
      return blank ? { ...row, blank: true } : row
    } catch { return row }
  })))
  if (cache && cache.size > items.length * 2 + 64) {
    const active = new Set(items.map(row => row.sessionId))
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id)
  }
  return result
}
