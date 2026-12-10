/** Turn a remote @bot mention into a real task delivery on that bot's session. */
import { randomUUID } from 'node:crypto'
import { admitHostRequest } from './host-admission.js'

const REF = /<kode-ref\s+([^>]*?)\/>/g
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/
const MAX_CONTENT = 32 * 1024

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
    target = {
      nodeId, node: node || nodeId, name: attribute(body, 'name') || '伙伴',
      botId: attribute(body, 'id') || '', transport: attribute(body, 'transport') || '', session,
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

export function registerBotDispatchApi(ctx, backend) {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/dispatch',
    handler: async (req, res, peer) => {
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer?.principal?.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
      if (req.method !== 'POST') return send(res, 405, { error: 'POST required' })
      let raw = ''
      try {
        for await (const chunk of req) {
          raw += chunk
          if (Buffer.byteLength(raw) > MAX_CONTENT * 4) return send(res, 413, { error: 'Request too large' })
        }
        const input = JSON.parse(raw)
        const parsed = parseBotDispatch(input.text)
        if (!parsed) return send(res, 400, { error: 'No remote bot mention or task text' })
        const { target, content } = parsed
        // The node proxy owns transport selection (SSH link or cloud worker).
        // It validates the node and session, and forwards /input on the target.
        const result = await backend.request('POST',
          `/api/v1/nodes/${encodeURIComponent(target.nodeId)}/sessions/${encodeURIComponent(target.session)}/input`,
          { text: content }, undefined)
        return send(res, 200, { ok: true, target, content, result, idempotency_key: randomUUID() })
      } catch (error) {
        return send(res, error.status ?? 502, { error: error.message || '派发失败' })
      }
    },
  })
}
