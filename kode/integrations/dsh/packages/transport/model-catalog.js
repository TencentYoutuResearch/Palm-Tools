/** The stock DSH client asks for the same catalog from several slots or bursts
 * identical reads after batch command registration. Share only concurrent,
 * identical read RPCs on the same Host; keep each caller's RPC identity and
 * cancellation independent. */
export function createModelCatalogReader() {
  const pending = new Map()
  const catalogMethod = {
    '/api/models/catalog': 'models/catalog',
    '/api/session/modelCatalog': 'session/modelCatalog',
    '/api/commands/list': 'commands/list',
    '/api/skills/list': 'skills/list',
  }
  return async function read(input, init, host, send) {
    const pathname = init?.method === 'POST' && typeof init.body === 'string' ? new URL(input, 'http://localhost/').pathname : ''
    const expectedMethod = catalogMethod[pathname]
    if (!expectedMethod) return send(input, init)
    let envelope
    try { envelope = JSON.parse(init.body) } catch { return send(input, init) }
    if (envelope?.type !== 'client-request' || envelope.method !== expectedMethod
      || typeof envelope.rpcId !== 'string') return send(input, init)
    init.signal?.throwIfAborted()
    const { rpcId, ...request } = envelope
    const key = JSON.stringify([host, input, request, [...new Headers(init.headers).entries()], init.credentials])
    let entry = pending.get(key)
    if (!entry) {
      const stop = new AbortController()
      entry = { stop, readers: 0 }
      const own = entry
      entry.promise = Promise.resolve().then(async () => {
        const response = await send(input, { ...init, signal: stop.signal })
        let payload
        try { payload = await response.clone().json() } catch { /* non-RPC responses retain their original behavior */ }
        return { response, payload: payload?.type === 'server-response' && payload.rpcId === rpcId ? payload : undefined, rpcId }
      }).finally(() => { if (pending.get(key) === own) pending.delete(key) })
      pending.set(key, entry)
    }
    entry.readers++
    let listener
    try {
      const aborted = init.signal && new Promise((_, reject) => {
        listener = () => reject(init.signal.reason)
        init.signal.addEventListener('abort', listener, { once: true })
        if (init.signal.aborted) listener()
      })
      const { response, payload, rpcId: original } = await (aborted ? Promise.race([entry.promise, aborted]) : entry.promise)
      if (original === rpcId) return response.clone()
      if (!payload) return send(input, init)
      return new Response(JSON.stringify({ ...payload, rpcId }), { status: response.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
    } finally {
      if (listener) init.signal.removeEventListener('abort', listener)
      if (--entry.readers === 0 && pending.get(key) === entry) {
        pending.delete(key)
        entry.stop.abort()
      }
    }
  }
}
