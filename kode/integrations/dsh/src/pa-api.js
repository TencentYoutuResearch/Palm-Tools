import { admitHostRequest } from './host-admission.js'

const PREFIX = '/api/kode/pa'
const MAX_BODY_BYTES = 256 * 1024

function segment(raw) {
  let value
  try { value = decodeURIComponent(raw) } catch { return null }
  if (!value || value === '.' || value === '..' || /[/\\?#]/.test(value)) return null
  return encodeURIComponent(value)
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk)
    chunks.push(Buffer.from(chunk))
    if (bytes > limit) throw Object.assign(new Error('Request too large'), { status: 413 })
  }
  const body = Buffer.concat(chunks).toString('utf8')
  if (!body.trim()) return {}
  try {
    return JSON.parse(body)
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { status: 400 })
  }
}

export function resolvePaBackendRoute(method, pathname, searchParams) {
  if (!pathname.startsWith(PREFIX + '/')) return null
  const tail = pathname.slice(PREFIX.length + 1)
  if (method === 'POST' && (tail === 'attachments' || /^incognito\/\d+\/attachments(?:\/preview)?$/.test(tail))) {
    return { method, path: tail === 'attachments' ? '/api/v1/attachments' : '/api/v1/pa/' + tail, hasBody: true, chunk: true }
  }
  if (method === 'POST' && ['incognito', 'reconcile'].includes(tail)) {
    return { method, path: '/api/v1/pa/' + tail, hasBody: false }
  }
  if (tail === 'decisions' && ['GET', 'POST'].includes(method)) {
    return { method, path: '/api/v1/pa/decisions', hasBody: method === 'POST' }
  }
  const incognito = /^incognito\/(\d+)(\/messages)?$/.exec(tail)
  if (incognito && method === (incognito[2] ? 'POST' : 'DELETE')) {
    return { method, path: '/api/v1/pa/' + tail, hasBody: method === 'POST' }
  }
  const queue = /^sessions\/(\d+)\/queue\/([^/]+)(\/steer)?$/.exec(tail)
  if (queue && segment(queue[2]) && (queue[3] ? method === 'POST' : ['PATCH', 'DELETE'].includes(method))) {
    return { method, path: '/api/v1/sessions/' + queue[1] + '/queue/' + segment(queue[2]) + (queue[3] || ''), hasBody: method === 'PATCH' }
  }
  if (['GET', 'PUT'].includes(method) && (tail === 'config' || tail === 'git' || /^files\/(AGENT|SOP)\.md$/.test(tail))) {
    return { method, path: '/api/v1/pa/' + tail, hasBody: method === 'PUT' }
  }
  // The retired PA memory index stays readable for migration hints, but is no longer writable.
  if (method === 'GET' && tail === 'files/MEMORY.md') {
    return { method, path: '/api/v1/pa/files/MEMORY.md', hasBody: false }
  }
  if (method === 'POST' && tail === 'git/sync') {
    return { method, path: '/api/v1/pa/git/sync', hasBody: true }
  }
  if (method === 'GET' && /^reflections(?:\/\d{4}-\d{2}-\d{2})?$/.test(tail)) {
    const date = tail.split('/')[1]
    if (date) {
      const parsed = new Date(date)
      if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) return null
    }
    return { method, path: '/api/v1/pa/' + tail, hasBody: false }
  }
  if (method === 'POST' && tail === 'reflections/run') {
    return { method, path: '/api/v1/pa/reflections/run', hasBody: true }
  }
  const parts = tail.split('/').filter(Boolean)
  if (!parts.length) return null

  if (method === 'GET' && parts.length === 1 && parts[0] === 'state') {
    return { method: 'GET', path: '/api/v1/pa/state', hasBody: false }
  }
  if (method === 'PUT' && parts.length === 1 && parts[0] === 'runtime') {
    return { method: 'PUT', path: '/api/v1/pa/runtime', hasBody: true }
  }
  if (method === 'POST' && parts.length === 2 && parts[0] === 'threads' && parts[1] === 'rotate') {
    return { method: 'POST', path: '/api/v1/pa/threads/rotate', hasBody: true }
  }
  if (method === 'POST' && parts.length === 1 && parts[0] === 'messages') {
    return { method: 'POST', path: '/api/v1/pa/messages', hasBody: true }
  }
  if (method === 'GET' && parts.length === 2 && parts[0] === 'messages') {
    const id = segment(parts[1])
    return id ? { method: 'GET', path: `/api/v1/pa/messages/${id}`, hasBody: false } : null
  }
  if (method === 'GET' && parts.length === 1 && parts[0] === 'proposals') {
    const status = searchParams?.get('status')
    if (status && status !== 'pending' && status !== 'all') return null
    const query = status ? `?status=${encodeURIComponent(status)}` : ''
    return { method: 'GET', path: `/api/v1/pa/proposals${query}`, hasBody: false }
  }
  if (method === 'POST' && parts.length === 3 && parts[0] === 'proposals' && parts[2] === 'review') {
    const id = segment(parts[1])
    return id ? { method: 'POST', path: `/api/v1/pa/proposals/${id}/review`, hasBody: true } : null
  }
  if ((method === 'GET' || method === 'PUT') && parts.length === 1 && parts[0] === 'profile') {
    return { method, path: '/api/v1/pa/profile', hasBody: method === 'PUT' }
  }
  if (method === 'DELETE' && parts.length === 2 && parts[0] === 'profile' && parts[1] === 'episodes') {
    return { method: 'DELETE', path: '/api/v1/pa/profile/episodes', hasBody: false }
  }
  if (method === 'DELETE' && parts.length === 3 && parts[0] === 'profile' && parts[1] === 'episodes') {
    const id = segment(parts[2])
    return id ? { method: 'DELETE', path: `/api/v1/pa/profile/episodes/${id}`, hasBody: false } : null
  }
  if (method === 'GET' && parts.length === 1 && parts[0] === 'revisions') {
    return { method: 'GET', path: '/api/v1/pa/revisions', hasBody: false }
  }
  if (method === 'POST' && parts.length === 3 && parts[0] === 'revisions' && parts[2] === 'revert') {
    const id = segment(parts[1])
    return id ? { method: 'POST', path: `/api/v1/pa/revisions/${id}/revert`, hasBody: false } : null
  }
  return null
}

const DEFAULT_INITIAL_PUBLISH_WAIT_MS = 1200

function findRuntimeSessionId(ids, cursor) {
  if (!cursor || !(ids instanceof Map)) return null
  for (const [runtimeId, publicId] of ids.entries()) {
    if (String(publicId) === cursor && runtimeId) return String(runtimeId)
  }
  return null
}

/** Host-owner proxy for local/synced PA endpoints (`/api/v1/pa/*`). */
export function registerPaApi(ctx, backend, { initialPublishWaitMs = DEFAULT_INITIAL_PUBLISH_WAIT_MS } = {}) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res, peer) => {
      const send = (status, value) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(value))
      }
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') {
        return send(403, { code: 'KODE_PA_OWNER_REQUIRED', error: 'Host owner required' })
      }
      const url = new URL(req.url || PREFIX, 'http://localhost')
      const route = resolvePaBackendRoute(req.method || 'GET', url.pathname, url.searchParams)
      if (!route) return send(404, { error: 'Unknown PA route' })
      try {
        const body = route.hasBody ? await readJsonBody(req, route.chunk ? 3 * 1024 * 1024 : MAX_BODY_BYTES) : undefined
        const result = await backend.request(route.method, route.path, body)
        if (route.method === 'POST' && route.path === '/api/v1/pa/incognito' && result?.incognito_session_id) {
          const matchedIncognitoRuntimeId = findRuntimeSessionId(ctx.get?.('kodeRuntimeBridge')?.ids, String(result.incognito_session_id).trim())
          if (matchedIncognitoRuntimeId) result.incognito_runtime_session_id = matchedIncognitoRuntimeId
        }
        if (route.method === 'GET' && route.path === '/api/v1/pa/state' && result?.pa_state?.active_session_cursor) {
          const cursor = String(result.pa_state.active_session_cursor).trim()
          let bridge = ctx.get?.('kodeRuntimeBridge')
          let matchedRuntimeId = findRuntimeSessionId(bridge?.ids, cursor)
          if (!matchedRuntimeId && cursor && bridge && bridge.initialPublishDone !== true && typeof bridge.ensureInitialPublish === 'function') {
            let timer = 0
            const waitOutcome = await Promise.race([
              Promise.resolve().then(() => bridge.ensureInitialPublish()).then(ready => (ready === false ? 'not_ready' : 'done'), () => 'failed'),
              new Promise(resolve => {
                timer = setTimeout(() => resolve('timeout'), Math.max(0, initialPublishWaitMs))
                timer?.unref?.()
              }),
            ])
            if (timer) clearTimeout(timer)
            bridge = ctx.get?.('kodeRuntimeBridge') ?? bridge
            matchedRuntimeId = findRuntimeSessionId(bridge?.ids, cursor)
            if (!matchedRuntimeId && (waitOutcome !== 'done' || bridge?.initialPublishDone === false)) {
              result.pa_state.active_runtime_ids_pending = true
            }
          } else if (!matchedRuntimeId && cursor && bridge && bridge.initialPublishDone === false) {
            result.pa_state.active_runtime_ids_pending = true
          } else if (!matchedRuntimeId && cursor && !bridge && typeof ctx.get === 'function' && String(result.pa_state.backend_key ?? '').startsWith('dsh:')) {
            result.pa_state.active_runtime_ids_pending = true
          }
          if (matchedRuntimeId) {
            result.pa_state.active_runtime_session_id = matchedRuntimeId
            delete result.pa_state.active_runtime_ids_pending
          }
        }
        const status = route.path === '/api/v1/pa/messages' && result?.status === 'queued_offline' ? 202 : 200
        return send(status, result)
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : 502
        return send(status, { error: error?.message || 'PA request failed' })
      }
    },
  })
}
