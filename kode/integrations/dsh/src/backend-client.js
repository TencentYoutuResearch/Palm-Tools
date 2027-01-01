/** Node-side client. Backend admin credentials never enter a browser bundle. */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

// fetch has its own response-header deadline, even with a longer AbortSignal.
// The CLI installer responds only after its download and verification finish.
function fetchUpdate(url, { method, headers, body, signal }) {
  const request = new URL(url).protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, signal }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.once('error', reject)
      res.once('end', () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, text: () => Buffer.concat(chunks).toString('utf8') }))
    })
    req.once('error', reject)
    req.end(body)
  })
}

// Axum's unmatched-route response is an empty 404. Node and session
// handlers return a JSON error or a plain-text explanation.
async function nodeRequestError(response) {
  const text = (await response.text()).trim()
  let body
  try { body = JSON.parse(text) } catch {}
  const code = body?.code ?? body?.error
  const endpointMissing = response.status === 404 && (
    !text || ['route_not_found', 'endpoint_not_found', 'endpoint_unsupported'].includes(code)
  )
  const message = body?.detail || body?.message || body?.error || text
  return Object.assign(new Error(message || `Kode backend returned HTTP ${response.status}`), {
    status: response.status,
    endpointMissing,
    code: body?.code ?? (body?.detail ? body.error : undefined),
  })
}

export class BackendClient {
  constructor(url, token, { fetch: fetcher = globalThis.fetch } = {}) {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') throw new Error('backend URL must be an HTTP(S) origin')
    this.url = parsed.origin
    this.token = token
    this.fetch = fetcher
  }
  async call(path, body, signal) {
    return this.request(body === undefined ? 'GET' : 'POST', path, body, signal)
  }
  async request(method, path, body, signal) {
    const localPreview = method === 'GET' && /^\/api\/v1\/sessions\/\d+(?:\/fs-(?:stat|list)\?[^#]*)?$/.test(path)
    const attachmentUpload = method === 'POST' && path === '/api/v1/attachments'
    const activity = method === 'GET' && path.split('?')[0] === '/api/v1/activity' || method === 'POST' && path === '/api/v1/activity/act'
    if (!activity && !attachmentUpload && !localPreview && !path.startsWith('/api/v1/messaging/') && !path.startsWith('/api/v1/pa/') && path !== '/api/v1/nodes' && !path.startsWith('/api/v1/nodes/') && path !== '/api/v1/hosts' && !path.startsWith('/api/v1/hosts/')) throw new Error('unsupported backend path')
    const timeoutMs = path.startsWith('/api/v1/hosts/') && path.endsWith('/exec') ? 900000
      : path.startsWith('/api/v1/hosts/') && path.endsWith('/upload') ? 600000
      : path === '/api/v1/messaging/workbench/bot-tasks' && body?.action === 'approve' ? 330000
      : path === '/api/v1/messaging/workbench/bot-tasks' && body?.action === 'upsert' ? 30000
      // Creating a session (optionally with a fresh git worktree + agent startup) can
      // legitimately exceed 15 s; aborting too early causes duplicate 0-turn retries.
      : path === '/api/v1/messaging/session-tools/call' && body?.name === 'kode_sessions_create' ? (body?.arguments?.worktree ? 90000 : 75000)
      : path === '/api/v1/messaging/session-tools/call' && body?.name === 'bot_task_update' ? 30000
      : path === '/api/v1/messaging/messages' && body?.managed_assignment === true ? 30000
      : path === '/api/v1/messaging/memory/git/sync' ? 180000
      : path === '/api/v1/messaging/workbench/agent-hub' ? 600000
      : ['/api/v1/messaging/workbench/documents/agents', '/api/v1/messaging/workbench/documents/workspaces', '/api/v1/messaging/workbench/agent-bindings'].includes(path) ? 45_000
      : /^\/api\/v1\/messaging\/workbench\/handoff(?:\/(?:history|skill|retry))?$/.test(path) ? 75000
      : path === '/api/v1/messaging/workbench/agent-versions' ? (body?.update_profile ? 3660000 : 45000)
      : path.startsWith('/api/v1/messaging/events?') ? 35000
      : path.startsWith('/api/v1/messaging/workbench/watches?after=') ? 40000
      // Dispatch receipts long-poll the local store for up to 20 s.
      : /^\/api\/v1\/messaging\/messages\/[^/?]+\/progress\?/.test(path) ? 40000
      : body !== undefined && ['/api/v1/messaging/session-cleanup', '/api/v1/messaging/session-archive'].includes(path) ? 40000
      // A full ledger scan can outlive the usual timeout. Keep its single-flight
      // request alive rather than repeatedly starting scans on the Rust server.
      : body === undefined && path.split('?')[0] === '/api/v1/messaging/worktrees' ? 180000
      : path === '/api/v1/messaging/worktrees/create' ? 60000
      : path.startsWith('/api/v1/messaging/worktrees') ? 45000
      // The first runtime publication carries the whole directory in one batch.
      : path === '/api/v1/messaging/runtime/publish' ? 60000
      // Cold CLI quota probes (codex app-server, agy, OAuth endpoints) take ~8-12s and queue behind each other.
      : path.startsWith('/api/v1/messaging/model-quota') ? 30000
      : path === '/api/v1/pa/reflections/run' ? 60000
      : path === '/api/v1/pa/threads/rotate' ? 45000
      : path === '/api/v1/pa/git' || path === '/api/v1/pa/git/sync' ? 30000
      : path === '/api/v1/pa/revisions' || /^\/api\/v1\/pa\/revisions\/[^/?#]+\/revert$/.test(path) ? 30000
      // Node history reads only a bounded tail window (see
      // remote-device-conversation.js), so they stay inside the shared budget.
      : 15000
    const fetcher = body?.update_profile && path === '/api/v1/messaging/workbench/agent-versions' && this.fetch === globalThis.fetch
      ? fetchUpdate : this.fetch
    const response = await fetcher(`${this.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    })
    const workspaceRead = method === 'GET' && path.split('?')[0] === '/api/v1/messaging/workbench/documents/workspaces'
    const revision = workspaceRead && /^.*\?if_none_match_rev=(\d+)$/.exec(path)?.[1]
    if (revision && response.status === 304) return null
    if (!response.ok && (path === '/api/v1/nodes' || path.startsWith('/api/v1/nodes/'))) {
      throw await nodeRequestError(response)
    }
    const text = await response.text()
    // Legacy servers still return 200. Keep one wire image per client so
    // identical polls allocate no parsed object graph or mutable shared DTO.
    if (revision && response.ok && this.workspaceWire?.revision === revision && this.workspaceWire.text === text) return null
    if (response.status === 404) {
      let detail
      try { detail = JSON.parse(text)?.error } catch { /* An unmatched route has no JSON error. */ }
      const message = typeof detail === 'string' && detail
        ? `kode backend (404): ${detail}`
        : `Kode backend is missing ${path} (HTTP 404); update the shared Kode backend and reconnect`
      throw Object.assign(new Error(message), { status: 404 })
    }
    let result
    try { result = text ? JSON.parse(text) : undefined } catch {
      throw Object.assign(new Error(`Kode backend returned invalid JSON (HTTP ${response.status}, ${path})`), { status: response.status })
    }
    if (result === undefined) throw new Error(`Kode backend returned an empty response (HTTP ${response.status}, ${path})`)
    if (!response.ok && path === '/api/v1/pa/messages' && result?.detail === 'pa_attachments_offline') {
      throw Object.assign(new Error(result.detail), { status: response.status })
    }
    if (!response.ok) throw Object.assign(new Error(`kode backend (${response.status}): ${result.error ?? 'request failed'}`), { status: response.status })
    if (workspaceRead && result?.revision) this.workspaceWire = { revision: String(result.revision), text }
    return result
  }
  media(path, method, range, signal, ifNoneMatch) {
    if (!/^\/api\/v1\/(?:nodes\/[^/?#]+\/)?sessions\/[^/?#]+\/(?:media|fs-download|fs-archive)\?/.test(path)) throw new Error('unsupported backend path')
    return this.fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(range ? { range } : {}),
        ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
      },
      signal, redirect: 'error',
    })
  }
  async asset(path, signal) {
    if (!path.startsWith('/api/v1/messaging/')) throw new Error('unsupported backend path')
    const response = await this.fetch(`${this.url}${path}`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      redirect: 'error',
    })
    if (!response.ok) throw Object.assign(new Error(`Kode backend asset unavailable (HTTP ${response.status})`), { status: response.status })
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].toLowerCase()
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(contentType)) throw new Error('Kode backend returned a non-image asset')
    if (Number(response.headers.get('content-length')) > 4 * 1024 * 1024) throw new Error('Kode backend asset is too large')
    const body = Buffer.from(await response.arrayBuffer())
    if (body.length > 4 * 1024 * 1024) throw new Error('Kode backend asset is too large')
    return { contentType, body }
  }
  /**
   * Opens an authorized live event stream (SSE). The caller owns the
   * returned body and cancels it through `signal`; there is no timeout, since
   * an idle stream carries only keep-alive comments.
   */
  async stream(path, signal) {
    if (!['/api/v1/messaging/extensions/ui/stream', '/api/v1/messaging/workbench/directory-events'].includes(path) && !/^\/api\/v1\/nodes\/[^/?#]+\/sessions\/[^/?#]+\/stream$/.test(path)) throw new Error('unsupported backend path')
    const response = await this.fetch(`${this.url}${path}`, {
      headers: { authorization: `Bearer ${this.token}`, accept: 'text/event-stream' },
      signal, redirect: 'error',
    })
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].toLowerCase()
    if (!response.ok) throw await nodeRequestError(response)
    if (contentType !== 'text/event-stream' || !response.body) {
      await response.body?.cancel().catch(() => {})
      throw Object.assign(new Error(`Kode backend stream unavailable (HTTP ${response.status})`), { status: 502 })
    }
    return response.body
  }
    forSession(token) { return new BackendClient(this.url, token, { fetch: this.fetch }) }
}
