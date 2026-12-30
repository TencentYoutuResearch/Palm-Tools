import { admitHostRequest } from './host-admission.js'
import QRCode from 'qrcode'
import { sessionNamingPolicy } from './session-create.js'

/** Host-owner UI proxy. Browser clients never receive backend credentials. */
export function registerIntegrationApi(ctx, backend) {
  const send = (res, status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
  const owner = (req, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    return !('rejection' in admitted) && admitted.peer.principal.kind === 'owner'
  }
  const failed = (res, error) => {
    if (error.status === 404) return send(res, 503, { code: 'KODE_SERVICE_UPDATE_REQUIRED', error: '所选主机的 Kode 服务版本较旧，需要更新并重启。' })
    return send(res, 400, { error: error.message })
  }
  // The backend owns the lifecycle state machine; this route only relays the read-only
  // view and an allowlisted preview/apply request. `purge` is never inferred.
  const disposeSessionLifecycle = ctx.webServer.register({ kind: 'exact', path: '/api/kode/session-lifecycle', handler: async (req, res, peer) => {
    if (!owner(req, peer)) return send(res, 403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') {
        if (new URL(req.url, 'http://localhost').searchParams.get('view') === 'tree') {
          try { return send(res, 200, await backend.call('/api/v1/messaging/session-lifecycle/tree')) } catch (error) {
            if (error.status !== 404) throw error
          }
        }
        return send(res, 200, await backend.call('/api/v1/messaging/session-lifecycle'))
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
      let body = ''
      for await (const chunk of req) { body += chunk; if (body.length > 8192) return send(res, 413, { error: 'Request too large' }) }
      const input = JSON.parse(body || '{}')
      if (!input || typeof input !== 'object' || Array.isArray(input)) return send(res, 400, { error: 'Invalid lifecycle request' })
      const payload = { apply: input.apply === true, purge: input.purge === true }
      if (typeof input.node === 'string' && input.node.trim()) payload.node = input.node.trim()
      return send(res, 200, await backend.call('/api/v1/messaging/session-lifecycle', payload))
    } catch (error) {
      return failed(res, error)
    }
  } })
  const disposeIntegrations = ctx.webServer.register({ kind: 'exact', path: '/api/kode/integrations', handler: async (req, res, peer) => {
    if (!owner(req, peer)) return send(res, 403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') {
        // The built-in naming rule lives in this Host; show it so the settings page can display and edit it.
        const { prompt: defaultPrompt, maxWords } = sessionNamingPolicy()
        const { kode_version: kodeVersion, default_delegation_trigger_prompt: triggerDefault, ...settings } = await backend.call('/api/v1/messaging/integrations')
        return send(res, 200, { settings, kodeVersion, cloud: await backend.call('/api/v1/messaging/cloud/status'),
          sessionNaming: { defaultPrompt, maxWords },
          ...(typeof triggerDefault === 'string' ? { delegationTrigger: { defaultPrompt: triggerDefault } } : {}),
        })
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
      let body = ''
      for await (const chunk of req) { body += chunk; if (body.length > 8192) return send(res, 413, { error: 'Request too large' }) }
      const input = JSON.parse(body)
      if (input.action === 'pair') {
        const pairing = await backend.call('/api/v1/messaging/cloud/pair', { server_url: input.server_url })
        // Encode the existing one-time invite locally; never send its secret to a QR service.
        try {
          pairing.qr_data_url = await QRCode.toDataURL(pairing.uri, { errorCorrectionLevel: 'M', margin: 4, scale: 6 })
        } catch {
          // The invite is already valid. Keep manual pairing available if rendering fails.
          pairing.qr_error = '二维码生成失败，请使用下方配对链接，或重新生成。'
        }
        return send(res, 200, { pairing })
      }
      if (input.action !== 'configure') return send(res, 400, { error: 'Unknown integration action' })
      return send(res, 200, { settings: await backend.call('/api/v1/messaging/integrations', input.settings) })
    } catch (error) {
      return failed(res, error)
    }
  } })
  return () => { disposeIntegrations?.(); disposeSessionLifecycle?.() }
}

export const memoryTools = [
  { name: 'memory_context', description: 'Load a compact set of reviewed rules for this session or task, excluded from recall counts.', parameters: { query: { type: 'string' }, current_path: { type: 'string' }, scope: { type: 'string' }, limit: { type: 'integer' } } },
  { name: 'memory_feedback', description: 'Record whether a fact helped or needs owner review. This does not modify the fact.', parameters: { id: { type: 'string', required: true }, useful: { type: 'boolean', required: true } } },
  { name: 'memory_search', description: 'Search reviewed memory. Omit scope to include this project, bot and shared scopes.', parameters: { query: { type: 'string', required: true }, scope: { type: 'string' }, current_path: { type: 'string' }, top_k: { type: 'integer' }, compact: { type: 'boolean', description: 'Return concise summaries with path and review warnings.' }, preload: { type: 'boolean', description: 'Host-only candidate lookup without usage tracking.' } } },
  { name: 'memory_read', description: 'Read a reviewed Kode memory fact and its backlinks.', parameters: { id: { type: 'string', required: true }, from_id: { type: 'string' } } },
  { name: 'memory_list_recent', description: 'Read recently reviewed Kode memories on this Host.', parameters: { scope: { type: 'string' }, since_hours: { type: 'integer' }, limit: { type: 'integer' } } },
  { name: 'memory_propose', description: 'Propose a reusable fact to Kode memory. Resolve references and skip one-off requests. Never include credentials.', parameters: { scope: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } }, applies_to: { type: 'array', items: { type: 'string' } }, ttl_days: { type: 'integer' }, subsystem: { type: 'string' }, quote: { type: 'string', description: 'Verbatim user excerpt only for explicit lasting directives or corrections. Do not translate.' }, rule: { type: 'string', required: true }, why: { type: 'string', required: true }, how: { type: 'string' }, title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, kind: { type: 'string', enum: ['gotcha', 'invariant', 'recipe', 'dead_end', 'preference'] }, supersedes: { type: 'string' }, related: { type: 'array', items: { type: 'string' } }, contradicts: { type: 'array', items: { type: 'string' } }, rationale: { type: 'string' }, confidence: { type: 'number' }, force: { type: 'boolean' } } },
  { name: 'memory_budget_status', description: 'Read this conversation’s remaining memory proposal budget.', parameters: {} },
]
