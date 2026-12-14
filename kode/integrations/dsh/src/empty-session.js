import { symbols } from '@deepseek-ai/cordis'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { scheduler } from 'node:timers/promises'
import { constants, createZstdDecompress } from 'node:zlib'
const MAX_AUTOMATIC_LOG_BYTES = 10 * 1024 * 1024
export const COLD_INSPECTION_RETRY_MS = 60_000
const decodedLimitExceeded = new Error('Decoded session log exceeds the automatic inspection budget')

async function exceedsAutomaticLogBudget(snapshot, signal) {
  if (snapshot?.sizeBytes > MAX_AUTOMATIC_LOG_BYTES) return true
  const location = snapshot?.location
  if (location?.kind !== 'jsonl' || !location.path.endsWith('.zstd')) return false
  try {
    // JSONL stat reports on-disk bytes. Count decoded bytes without retaining
    // them, including a recoverable partial last frame as DSH's reader does.
    await pipeline(
      createReadStream(location.path, { highWaterMark: 16 * 1024 }),
      createZstdDecompress({ finishFlush: constants.ZSTD_e_flush }),
      async chunks => {
        let bytes = 0
        for await (const chunk of chunks) {
          bytes += chunk.length
          if (bytes > MAX_AUTOMATIC_LOG_BYTES) throw decodedLimitExceeded
        }
      },
      { signal },
    )
    return false
  } catch (error) {
    signal.throwIfAborted()
    if (error === decodedLimitExceeded) return true
    throw error
  }
}
/** Cold list cache misses are unknown, not proof of an existing conversation. */
const setupEvents = new Set(['permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection'])
export function sessionTitle(value) {
  const title = typeof value === 'string' ? value.trim() : ''
  return title && title !== '未命名会话' ? title : undefined
}
export function lastSessionTitle(events) {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type !== 'session/title') continue
    const title = sessionTitle(event.data?.title ?? event.data)
    if (title) return title
  }
  return null
}
export function needsEmptySessionCheck(row) {
  return row.blank === false && !row.running && !row.projections?.values?.sessionListMetadata
    && !sessionTitle(row.title) && !sessionTitle(row.projections?.values?.title)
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
// Only durable, complete observations may seed a checkpoint. A prepared query
// can include synthetic recovery events, and an attached session owns its writes.
function repairProjection(cache, repaired, id, observation) {
  if (typeof cache?.coldSnapshot !== 'function' || !observation || observation.source === 'live') return
  const { header, inheritedEventCount, events, persistedEventCount } = observation
  if (header?.id !== id || !Array.isArray(events) || !Number.isInteger(inheritedEventCount)
    || inheritedEventCount < 0 || inheritedEventCount > events.length
    || (persistedEventCount !== undefined && persistedEventCount !== events.length) || repaired.has(id)) return
  repaired.add(id)
  // Yield before folding the log. Keep only the id after this task, never the
  // retained query lease; a failed cache write must not hide the conversation.
  void scheduler.yield().then(() => {
    if (cache.cachedSnapshot?.(header, ['title']) != null) return
    return cache.coldSnapshot(header, inheritedEventCount, events)
  }).catch(() => repaired.delete(id))
}
export function sessionInspector(controller, query, persistence, projectionCache) {
  const owner = inspectionOwner(controller, query)
  if (!owner || typeof owner !== 'object') return
  const read = typeof controller?.inspect === 'function'
    ? async (id, signal) => {
      const observation = await controller.inspect(id, signal)
      signal.throwIfAborted()
      repairProjection(projectionCache, state.repaired, id, observation)
      return observation
    }
    : typeof query?.observeSession === 'function'
      ? async (id, signal) => {
        const observation = await query.observeSession(id, { signal, projectionMode: 'none' })
        try {
          signal?.throwIfAborted()
          repairProjection(projectionCache, state.repaired, id, observation)
          return { header: observation.header, inheritedEventCount: observation.inheritedEventCount, events: observation.events }
        } finally { observation[Symbol.dispose]() }
      } : null
  if (!read) return
  let state = inspected.get(owner)
  if (!state) {
    state = { automatic: new Map(), requested: new Map(), repaired: new Set(), tail: Promise.resolve() }
    inspected.set(owner, state)
  }
  // The sidebar and runtime share one automatic read at a time. A large
  // artifact stays out of both the prepared observation and persistence LRUs.
  return async (id, signal, { priority = false } = {}) => {
    signal?.throwIfAborted()
    const jobs = priority ? state.requested : state.automatic
    let job = jobs.get(id)
    if (!job) {
      const stop = new AbortController()
      job = { stop, readers: 0 }
      const current = job
      const task = priority ? Promise.resolve().then(() => read(id, stop.signal)) : state.tail.then(async () => {
        stop.signal.throwIfAborted()
        const snapshot = await persistence?.stat?.(id, { signal: stop.signal })
        stop.signal.throwIfAborted()
        if (await exceedsAutomaticLogBudget(snapshot, stop.signal)) return null
        stop.signal.throwIfAborted()
        return read(id, stop.signal)
      })
      if (!priority) state.tail = task.then(() => {}, () => {})
      job.promise = task.finally(() => {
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

export function noteEmptySessionCheck(controller, query, row, observation, title = lastSessionTitle(observation.events)) {
  if (!needsEmptySessionCheck(row) && !title) return
  const owner = inspectionOwner(controller, query), stamp = emptyCheckStamp(row)
  if (!owner || typeof owner !== 'object' || stamp === null) return
  let cache = emptySessionCache.get(owner)
  if (!cache) { cache = new Map(); emptySessionCache.set(owner, cache) }
  cache.set(row.sessionId, { stamp, blank: setupOnlySession(observation), title })
}

export async function classifyEmptySessions(controller, items, query, { deferCold = false, persistence, projectionCache } = {}) {
  const inspect = sessionInspector(controller, query, persistence, projectionCache)
  if (!inspect) return items
  const cacheOwner = inspectionOwner(controller, query)
  let cache = cacheOwner && typeof cacheOwner === 'object' ? emptySessionCache.get(cacheOwner) : undefined
  if (!cache && cacheOwner && typeof cacheOwner === 'object') {
    cache = new Map()
    emptySessionCache.set(cacheOwner, cache)
  }
  const cachedCheck = (id, stamp) => {
    const cached = cache?.get(id)
    if (cached?.stamp === stamp && (!cached.retryAt || cached.retryAt > Date.now())) return cached
  }
  const check = async (id, stamp) => {
    let observation
    try { observation = await inspect(id) } catch { /* Keep unreadable sessions visible. */ }
    const result = observation
      ? { stamp, blank: setupOnlySession(observation), title: lastSessionTitle(observation.events) }
      : { stamp, blank: false, retryAt: Date.now() + COLD_INSPECTION_RETRY_MS }
    if (stamp !== null) cache.set(id, result)
    return result
  }
  const classified = (row, result) => result?.blank ? { ...row, blank: true }
    : result?.title && !row.running && !sessionTitle(row.title) ? { ...row, title: result.title } : row
  // Sidebar startup may return confirmed rows before a cold log is needed.
  // Only versioned misses are deferred; they remain out of the sidebar until
  // classification, without changing archive/persistence state.
  let state
  if (deferCold && cache) {
    state = pendingEmptyChecks.get(cacheOwner)
    if (!state) { state = { jobs: new Map(), running: false }; pendingEmptyChecks.set(cacheOwner, state) }
  }
  const result = []
  for (const row of items) {
    const stamp = emptyCheckStamp(row)
    const cached = cachedCheck(row.sessionId, stamp)
    if (!needsEmptySessionCheck(row)) {
      result.push(cached?.title ? classified(row, cached) : row)
    } else if (cached || !state || stamp === null) {
      result.push(classified(row, cached ?? await check(row.sessionId, stamp)))
    } else {
      const key = JSON.stringify([row.sessionId, stamp])
      if (!state.jobs.has(key)) state.jobs.set(key, { id: row.sessionId, stamp })
      result.push({ ...row, blank: true, pendingClassification: true })
    }
  }
  if (state) {
    if (!state.running && state.jobs.size) {
      state.running = true
      void (async () => {
        try {
          while (state.jobs.size) {
            await scheduler.yield()
            const [key, job] = state.jobs.entries().next().value
            try {
              if (!cachedCheck(job.id, job.stamp)) await check(job.id, job.stamp)
            }
            finally { state.jobs.delete(key) }
          }
        } finally { state.running = false }
      })()
    }
    return result
  }
  if (cache && cache.size > items.length * 2 + 64) {
    const active = new Set(items.map(row => row.sessionId))
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id)
  }
  return result
}
