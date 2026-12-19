/**
 * Turn a remote @bot mention into a session message with a reply path.
 *
 * The task travels as a Kode session message (`/api/v1/messaging/messages`),
 * so the bridge picks the route — direct, SSH, or the cloud relay's
 * `peer.link.v1` channel — and the remote answers with
 * `kode_sessions_send(in_reply_to=…)` straight back into the requesting
 * conversation. Receipts are read from the local store; nothing polls the
 * remote transcript. Nodes without a messaging route (an older Kode) receive
 * the task as plain session input and the caller is told no report can return.
 */
import { randomUUID } from 'node:crypto'
import { admitHostRequest } from './host-admission.js'

const REF = /<kode-ref\s+([^>]*?)\/>/g
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const MAX_CONTENT = 32 * 1024
const PROGRESS_WAIT_SECONDS = 20
const PROGRESS_STATES = new Set(['queued', 'delivered', 'working', 'replied', 'failed', 'cancelled'])
export const LEGACY_PEER_NOTICE = '对方 Kode 版本过旧，无法自动回报'

function attribute(body, name) {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(body)
  return match ? match[1] : ''
}

/** A `<kode-ref kind="bot" ...>` chip naming a bot on another node. */
export function parseBotDispatch(text) {
  if (typeof text !== 'string' || !text.includes('<kode-ref')) return null
  let target = null, first = -1, last = 0
  for (const match of text.matchAll(REF)) {
    const body = match[1] ?? ''
    if (attribute(body, 'kind') !== 'bot') continue
    const nodeId = attribute(body, 'node_id')
    const node = attribute(body, 'node')
    if (!nodeId || node === 'local' || !NODE_ID.test(nodeId)) continue
    const session = attribute(body, 'session')
    if (!SESSION_ID.test(session)) continue
    const messagingSession = attribute(body, 'msession')
    target = {
      nodeId, node: node || nodeId, name: attribute(body, 'name') || '伙伴',
      botId: attribute(body, 'id') || '', transport: attribute(body, 'transport') || '', session,
      messagingSession: SESSION_ID.test(messagingSession) ? messagingSession : '',
    }
    if (first < 0) first = match.index
    last = match.index + match[0].length
    break
  }
  if (!target) return null
  const content = (text.slice(0, first) + text.slice(last)).trim()
  if (!content) return null
  return { target, content: content.slice(0, MAX_CONTENT) }
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/**
 * The messaging address of a remote bot session, or null when the node has no
 * messaging route. A chip minted before the remote published
 * `messaging_session_id` is resolved from the node's current session list.
 */
async function messagingTarget(backend, target) {
  const value = await backend.call('/api/v1/nodes')
  const nodes = Array.isArray(value?.nodes) ? value.nodes : []
  const node = nodes.find(row => row?.node_id === target.nodeId || row?.messaging_node_id === target.nodeId)
  const nodeId = typeof node?.messaging_node_id === 'string' ? node.messaging_node_id : ''
  if (!node || node.is_local || !NODE_ID.test(nodeId)) return null
  let sessionId = target.messagingSession
  if (!sessionId) {
    const listed = await backend.call(`/api/v1/nodes/${encodeURIComponent(target.nodeId)}/sessions`).catch(() => null)
    const rows = Array.isArray(listed?.sessions) ? listed.sessions : Array.isArray(listed) ? listed : []
    const row = rows.find(item => String(item?.id ?? '') === target.session)
    sessionId = typeof row?.messaging_session_id === 'string' ? row.messaging_session_id : ''
  }
  return SESSION_ID.test(sessionId) ? { node_id: nodeId, session_id: sessionId } : null
}

async function readBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (Buffer.byteLength(raw) > MAX_CONTENT * 4) throw Object.assign(new Error('Request too large'), { status: 413 })
  }
  return JSON.parse(raw)
}

async function dispatch(backend, input) {
  const parsed = parseBotDispatch(input.text)
  if (!parsed) return [400, { error: 'No remote bot mention or task text' }]
  const { target, content } = parsed
  const sourceSession = typeof input.source_session === 'string' && SESSION_ID.test(input.source_session) ? input.source_session : ''
  if (!sourceSession) return [400, { error: 'Missing requesting session' }]
  const title = `派发给 ${target.node} / ${target.name}`
  const address = await messagingTarget(backend, target)
  if (address) {
    const message = await backend.call('/api/v1/messaging/messages', {
      source: sourceSession, target: address, title, content,
      idempotency_key: `dispatch.${randomUUID()}`, interrupt: true,
    })
    return [200, { ok: true, target, content, transport: 'messaging', message_id: message?.id ?? null,
      state: message?.status === 'received' ? 'delivered' : 'queued', reply_contract: true }]
  }
  // No messaging route: deliver the task, and say plainly that it cannot report back.
  const result = await backend.request('POST',
    `/api/v1/nodes/${encodeURIComponent(target.nodeId)}/sessions/${encodeURIComponent(target.session)}/input`,
    { text: `[Kode message title: ${JSON.stringify(title)}]\n${content}` }, undefined)
  return [200, { ok: true, target, content, transport: 'input', result, reply_contract: false,
    degraded: true, notice: LEGACY_PEER_NOTICE }]
}

/** Waits on the local store for the next receipt step of a dispatched message. */
async function progress(backend, url) {
  const id = url.searchParams.get('id') ?? ''
  if (!MESSAGE_ID.test(id)) return [400, { error: 'Invalid message id' }]
  const seen = url.searchParams.get('seen') ?? ''
  const query = new URLSearchParams({ wait: String(PROGRESS_WAIT_SECONDS) })
  if (PROGRESS_STATES.has(seen)) query.set('seen', seen)
  const value = await backend.call(`/api/v1/messaging/messages/${encodeURIComponent(id)}/progress?${query}`)
  return [200, value]
}

export function registerBotDispatchApi(ctx, backend, sessionClient) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: '/api/kode/dispatch',
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
      const url = new URL(req.url ?? '/api/kode/dispatch', 'http://localhost')
      try {
        if (url.pathname === '/api/kode/dispatch/cancellation') {
          if (req.method !== 'POST') return send(res, 405, { error: 'POST required' })
          const { source_session, message_id, request } = await readBody(req)
          if (typeof source_session !== 'string' || !SESSION_ID.test(source_session)
            || typeof message_id !== 'string' || !MESSAGE_ID.test(message_id) || typeof request !== 'boolean') {
            return send(res, 400, { error: 'Invalid cancellation' })
          }
          const client = sessionClient(source_session)
          if (!client) return send(res, 403, { error: 'Sender unavailable' })
          // Same sender-bound bridge operation as kode_sessions_cancel_input.
          const path = `/api/v1/messaging/messages/${encodeURIComponent(message_id)}/cancellation`
          const value = await client.call(path, request ? {} : undefined)
          return send(res, 200, { state: (request ? value : value.cancellation)?.state ?? null })
        }
        if (url.pathname === '/api/kode/dispatch/progress') {
          if (req.method !== 'GET') return send(res, 405, { error: 'GET required' })
          return send(res, ...await progress(backend, url))
        }
        if (url.pathname !== '/api/kode/dispatch') return send(res, 404, { error: 'Not found' })
        if (req.method !== 'POST') return send(res, 405, { error: 'POST required' })
        return send(res, ...await dispatch(backend, await readBody(req)))
      } catch (error) {
        return send(res, error.status ?? 502, { error: error.message || '派发失败' })
      }
    },
  })
}
