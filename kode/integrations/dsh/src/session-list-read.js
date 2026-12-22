import { symbols } from '@deepseek-ai/cordis'
import { recordPerfEvent } from './startup-trace.js'
/** Coalesce concurrent internal/owner-only full-table reads in one Host controller,
 *  and share a strict owner+revision-fenced read-only snapshot across startup and
 *  periodic consumers without repeatedly scanning the full session table. */
const states = new WeakMap()

export function controllerOwner(controller) {
  return controller?.[symbols.original] ?? controller
}

function controllerState(controller) {
  const owner = controllerOwner(controller)
  let state = states.get(owner)
  if (!state) {
    state = {
      owner,
      revision: 0,
      inflight: null,
      cached: null,
      stats: {
        scans: 0,
        cacheHits: 0,
        coalescedHits: 0,
        staleDiscarded: 0,
        lastSource: null,
        lastScanMs: 0,
        lastQueueWaitMs: 0,
        bySource: Object.create(null),
      },
    }
    states.set(owner, state)
  }
  return state
}

export function sessionListRevision(controller) {
  if (!controller) return 0
  return states.get(controllerOwner(controller))?.revision ?? 0
}

export function sessionListStats(controller) {
  if (!controller) return null
  const state = states.get(controllerOwner(controller))
  if (!state) return null
  return {
    revision: state.revision,
    hasCached: Boolean(state.cached && state.cached.revision === state.revision),
    hasInflight: Boolean(state.inflight),
    ...state.stats,
    bySource: { ...state.stats.bySource },
  }
}

export function getCachedSessionList(controller, { maxAgeMs = Infinity } = {}) {
  if (!controller) return null
  const state = states.get(controllerOwner(controller))
  if (!state?.cached) return null
  if (state.cached.revision !== state.revision) return null
  if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && (Date.now() - state.cached.at) >= maxAgeMs) return null
  return { ...state.cached }
}

export function invalidateSessionList(controller) {
  if (!controller) return 0
  const state = controllerState(controller)
  state.revision++
  state.cached = null
  // Strict revision fencing: detach any pre-invalidation in-flight scan so new
  // callers start a fresh scan at the new revision and the old promise cannot
  // populate the cache or clobber newer in-flight work when it resolves.
  state.inflight = null
  return state.revision
}

/** Let background cold backfill yield while a foreground session list scan is active. */
export async function waitForForegroundListIdle(controller, signal) {
  if (!controller) return
  const state = states.get(controllerOwner(controller))
  const inflight = state?.inflight
  if (!inflight) return
  signal?.throwIfAborted()
  let listener
  try {
    const settle = inflight.promise.then(() => {}, () => {})
    if (!signal) {
      await settle
      return
    }
    const aborted = new Promise((_, reject) => {
      listener = () => reject(signal.reason)
      signal.addEventListener('abort', listener, { once: true })
      if (signal.aborted) listener()
    })
    await Promise.race([settle, aborted])
  } finally {
    if (listener) signal.removeEventListener('abort', listener)
  }
}

export async function readSessionListSnapshot(controller, signal, options = {}) {
  signal?.throwIfAborted()
  // Contextual proxies are ephemeral; these callers all read the owner
  // directory from the same mounted Host service. Do not use for guests.
  const state = controllerState(controller)
  const source = typeof options?.source === 'string' && options.source ? options.source : 'unknown'
  const force = options?.force === true
  const maxAgeMs = !force && Number.isFinite(options?.maxAgeMs) && options.maxAgeMs > 0 ? options.maxAgeMs : 0
  state.stats.lastSource = source
  state.stats.bySource[source] = (state.stats.bySource[source] ?? 0) + 1
  if (
    maxAgeMs > 0
    && state.cached
    && state.cached.owner === state.owner
    && state.cached.revision === state.revision
    && (Date.now() - state.cached.at) < maxAgeMs
  ) {
    state.stats.cacheHits++
    state.stats.lastQueueWaitMs = 0
    recordPerfEvent('session-list', { source, cached: true, revision: state.revision, count: state.cached.directory?.items?.length ?? 0, queue_wait_ms: 0 })
    return {
      owner: state.owner,
      revision: state.cached.revision,
      directory: state.cached.directory,
      cached: true,
      stale: false,
      at: state.cached.at,
      queueWaitMs: 0,
    }
  }
  const joinedAt = performance.now()
  let entry = !force && state.inflight && state.inflight.revision === state.revision ? state.inflight : null
  const coalesced = Boolean(entry)
  if (coalesced) {
    state.stats.coalescedHits++
  } else {
    const stop = new AbortController()
    const readRevision = state.revision
    const scanStartedAt = performance.now()
    state.stats.scans++
    entry = { stop, readers: 0, revision: readRevision, startedAt: scanStartedAt, source }
    const current = entry
    entry.promise = Promise.resolve()
      .then(() => (state.rawList ? state.rawList(stop.signal).then(items => ({ items })) : controller.list({}, stop.signal)))
      .then(directory => {
      const scanMs = performance.now() - scanStartedAt
      const at = Date.now()
      state.stats.lastScanMs = Math.round(scanMs)
      const stale = state.revision !== readRevision
      if (!stale) {
        state.cached = { owner: state.owner, revision: readRevision, directory, at, source }
      } else {
        state.stats.staleDiscarded++
      }
      recordPerfEvent('session-list', {
        source,
        cached: false,
        coalesced: false,
        stale,
        revision: readRevision,
        ms: Math.round(scanMs),
        count: directory?.items?.length ?? 0,
      })
      return { owner: state.owner, revision: readRevision, directory, cached: false, stale, at }
    }).finally(() => {
      if (state.inflight === current) state.inflight = null
    })
    state.inflight = entry
  }
  entry.readers++
  let listener
  try {
    let result
    if (!signal) {
      result = await entry.promise
    } else {
      const aborted = new Promise((_, reject) => {
        listener = () => reject(signal.reason)
        signal.addEventListener('abort', listener, { once: true })
        if (signal.aborted) listener()
      })
      result = await Promise.race([entry.promise, aborted])
    }
    const queueWaitMs = coalesced ? Math.max(0, performance.now() - joinedAt) : 0
    if (coalesced) {
      state.stats.lastQueueWaitMs = Math.round(queueWaitMs)
      recordPerfEvent('session-list', {
        source,
        cached: false,
        coalesced: true,
        stale: state.revision !== result.revision,
        revision: result.revision,
        queue_wait_ms: Math.round(queueWaitMs),
        count: result.directory?.items?.length ?? 0,
      })
    }
    return { ...result, stale: state.revision !== result.revision, queueWaitMs }
  } finally {
    if (listener) signal.removeEventListener('abort', listener)
    if (--entry.readers === 0) {
      if (state.inflight === entry) state.inflight = null
      entry.stop.abort()
    }
  }
}

export async function readSessionList(controller, signal, options = {}) {
  const snapshot = await readSessionListSnapshot(controller, signal, options)
  return snapshot.directory
}

/**
 * Route upstream `SessionController`'s internal `listState.list()` through the
 * shared revision-fenced snapshot cache so `POST /api/session/list` reuses the
 * startup directory scan instead of running a duplicate full-disk traversal,
 * while preserving `SessionController.list()`'s per-caller `remoteAccess` filter.
 */
export function installSessionListCache(controller, { maxAgeMs = 5000 } = {}) {
  const owner = controllerOwner(controller)
  const listState = owner?.listState
  if (!listState || typeof listState.list !== 'function') return () => {}
  const state = controllerState(controller)
  if (state.rawList) return () => {}
  const original = listState.list
  const bound = original.bind(listState)
  const hadOwn = Object.prototype.hasOwnProperty.call(listState, 'list')
  state.rawList = bound
  const wrapped = async function cachedSessionList(signal) {
    const snapshot = await readSessionListSnapshot(controller, signal, { maxAgeMs, source: 'rpc:session-list' })
    return snapshot.directory?.items ?? []
  }
  listState.list = wrapped
  return () => {
    if (state.rawList === bound) state.rawList = null
    if (listState.list !== wrapped) return
    if (hadOwn) listState.list = original
    else delete listState.list
  }
}
