import { admitHostRequest } from './host-admission.js'
/** Owner-only access to conversations owned by another runtime on this Host. */
import { randomUUID } from 'node:crypto'
export function registerSharedSessionApi(ctx, backend) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/shared-session', handler: async (req, res, peer) => {
    const send = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') {
        const query = new URL(req.url, 'http://localhost').searchParams
        if (query.has('approvals')) {
          const sessionId = query.get('approvals')
          const pending = ctx.get('kodeRuntimeBridge')?.pending
          return send(200, { approvals: [...(pending?.values() ?? [])].filter(row => row.sessionId === sessionId && row.approval).map(row => row.approval) })
        }
        const id = Number(query.get('id'))
        if (!Number.isSafeInteger(id) || id < 1) return send(400, { error: 'Session identity required' })
        const from = query.has('from') ? Number(query.get('from')) : 0
        if (!Number.isSafeInteger(from) || from < 0) return send(400, { error: 'Invalid history cursor' })
        const wait = query.has('wait_ms') ? Number(query.get('wait_ms')) : 0
        if (!Number.isSafeInteger(wait) || wait < 0 || wait > 10000) return send(400, { error: 'Invalid history wait' })
        // Newer Hosts replay by exclusive semantic seq; omit the parameter
        // entirely so the legacy URL (and old Hosts) stay byte-for-byte intact.
        const afterSeqRaw = query.get('after_seq')
        let afterSeq
        if (afterSeqRaw !== null) {
          afterSeq = Number(afterSeqRaw)
          if (!afterSeqRaw.trim() || !Number.isSafeInteger(afterSeq) || afterSeq < 0) return send(400, { error: 'Invalid history seq cursor' })
        }
        const stop = new AbortController(), cancel = () => stop.abort()
        res.once('close', cancel)
        try {
          const value = await backend.call(`/api/v1/messaging/runtime/history?id=${id}${from ? `&from=${from}` : ''}${wait ? `&wait_ms=${wait}` : ''}${afterSeq === undefined ? '' : `&after_seq=${afterSeq}`}`, undefined, stop.signal)
          if (!res.destroyed) return send(200, value)
        } finally { res.off('close', cancel) }
      }
      if (req.method !== 'POST') return send(405, { error: 'GET or POST required' })
      let body = ''
      for await (const chunk of req) { body += chunk; if (body.length > 128 * 1024) return send(413, { error: 'Message too large' }) }
      const input = JSON.parse(body)
      if (input.kind === 'local_approval') {
        if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'JSON required' })
        const bridge = ctx.get('kodeRuntimeBridge')
        if (!bridge?.pending.get(input.payload?.request_id)?.approval) return send(409, { error: '审批已结束' })
        return send(200, await bridge.answer(input.session_id, input.payload, 'answer'))
      }
      if (!['input', 'interrupt', 'answer', 'plan_response', 'model', 'mode'].includes(input.kind)) return send(400, { error: 'Unsupported session operation' })
      return send(200, await backend.call('/api/v1/messaging/runtime/command', { session_id: input.session_id, kind: input.kind, payload: input.payload, request_id: input.request_id ?? randomUUID() }))
    } catch (error) { if (!res.destroyed) return send(400, { error: error.message }) }
  } })
}
