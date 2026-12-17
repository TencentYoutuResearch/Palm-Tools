import { symbols } from '@deepseek-ai/cordis'
/** Coalesce concurrent internal/owner-only full-table reads in one Host controller,
 *  and optionally share a revision-guarded read-only snapshot across startup and
 *  periodic consumers without repeatedly scanning the full session table. */
const states = new WeakMap()

function controllerOwner(controller) {
  return controller?.[symbols.original] ?? controller
}

function controllerState(controller) {
  const owner = controllerOwner(controller)
  let state = states.get(owner)
  if (!state) {
    state = { revision: 0, inflight: null, cached: null }
    states.set(owner, state)
  }
  return state
}

export function sessionListRevision(controller) {
  if (!controller) return 0
  return states.get(controllerOwner(controller))?.revision ?? 0
}

export function invalidateSessionList(controller) {
  if (!controller) return 0
  const state = controllerState(controller)
  state.revision++
  state.cached = null
  return state.revision
}

export async function readSessionList(controller, signal, options = {}) {
  signal?.throwIfAborted()
  // Contextual proxies are ephemeral; these callers all read the owner
  // directory from the same mounted Host service. Do not use for guests.
  const state = controllerState(controller)
  const maxAgeMs = Number.isFinite(options?.maxAgeMs) && options.maxAgeMs > 0 ? options.maxAgeMs : 0
  if (
    maxAgeMs > 0
    && state.cached
    && state.cached.revision === state.revision
    && (Date.now() - state.cached.at) < maxAgeMs
  ) {
    return state.cached.directory
  }
  let entry = state.inflight
  if (!entry) {
    const stop = new AbortController()
    const readRevision = state.revision
    entry = { stop, readers: 0 }
    const current = entry
    entry.promise = Promise.resolve().then(() => controller.list({}, stop.signal)).then(directory => {
      if (state.revision === readRevision) {
        state.cached = { revision: readRevision, directory, at: Date.now() }
      }
      return directory
    }).finally(() => {
      if (state.inflight === current) state.inflight = null
    })
    state.inflight = entry
  }
  entry.readers++
  let listener
  try {
    if (!signal) return await entry.promise
    const aborted = new Promise((_, reject) => {
      listener = () => reject(signal.reason)
      signal.addEventListener('abort', listener, { once: true })
      if (signal.aborted) listener()
    })
    return await Promise.race([entry.promise, aborted])
  } finally {
    if (listener) signal.removeEventListener('abort', listener)
    if (--entry.readers === 0 && state.inflight === entry) {
      state.inflight = null
      entry.stop.abort()
    }
  }
}
