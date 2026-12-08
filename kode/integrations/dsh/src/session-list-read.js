import { symbols } from '@deepseek-ai/cordis'
/** Coalesce concurrent internal/owner-only full-table reads in one Host controller. No retained
 * snapshot: every later request sees the controller's latest directory. */
const inflight = new WeakMap()
export async function readSessionList(controller, signal) {
  signal?.throwIfAborted()
  // Contextual proxies are ephemeral; these callers all read the owner
  // directory from the same mounted Host service. Do not use for guests.
  const owner = controller[symbols.original] ?? controller
  let entry = inflight.get(owner)
  if (!entry) {
    const stop = new AbortController()
    entry = { stop, readers: 0 }
    const current = entry
    entry.promise = Promise.resolve().then(() => controller.list({}, stop.signal)).finally(() => {
      if (inflight.get(owner) === current) inflight.delete(owner)
    })
    inflight.set(owner, entry)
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
    if (--entry.readers === 0 && inflight.get(owner) === entry) {
      inflight.delete(owner)
      entry.stop.abort()
    }
  }
}
