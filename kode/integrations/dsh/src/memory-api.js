import { admitHostRequest } from './host-admission.js'

const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/
const DIGEST_PATH = '/api/v1/messaging/memory/auto-digest'
const AUDIT_PATH = '/api/v1/messaging/memory/auto-committed'
const EXPERIENCES_PATH = '/api/v1/messaging/memory/experiences'
const GIT_PATH = '/api/v1/messaging/memory/git'
const MAX_BODY_BYTES = 32 * 1024

/** Host-owner proxy for reviewing pending Kode memory proposals and browsing approved facts. */
export function registerMemoryApi(ctx, backend, { localBackend = false } = {}) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/memory', handler: async (req, res, peer) => {
    const send = (status, value) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(value))
    }
    // `code` names each refusal so the Client can show it in the interface language
    // whatever language the Host runs in; `error` stays as the plain-text fallback.
    const fail = (status, code, error) => send(status, { code, error })
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') {
      return fail(403, 'KODE_MEMORY_OWNER_REQUIRED', 'Host owner required')
    }
    let gitRequest = false
    try {
      if (req.method === 'GET') {
        const url = new URL(req.url || '/api/kode/memory', 'http://localhost')
        const view = url.searchParams.get('view') || 'pending'
        if (view === 'auto-digest') return send(200, await backend.call(DIGEST_PATH))
        if (view === 'git') {
          gitRequest = true
          return send(200, await backend.call(GIT_PATH))
        }
        // The silent audit trail of automatic admission, for the daily summary.
        if (view === 'auto-committed') {
          const qs = new URLSearchParams()
          const hours = url.searchParams.get('hours')
          const scope = url.searchParams.get('scope')
          if (hours && /^\d+$/.test(hours)) qs.set('hours', hours)
          if (scope && scope.trim()) qs.set('scope', scope.trim())
          const suffix = qs.toString() ? `?${qs.toString()}` : ''
          return send(200, await backend.call(`${AUDIT_PATH}${suffix}`))
        }
        if (view === 'experiences') {
          const scope = url.searchParams.get('scope')
          const suffix = scope && scope.trim() ? `?scope=${encodeURIComponent(scope.trim())}` : ''
          return send(200, await backend.call(`${EXPERIENCES_PATH}${suffix}`))
        }
        if (view === 'facts') {
          const qs = new URLSearchParams()
          const q = url.searchParams.get('q')
          const scope = url.searchParams.get('scope')
          const limit = url.searchParams.get('limit')
          if (q && q.trim()) qs.set('q', q.trim())
          if (scope && scope.trim()) qs.set('scope', scope.trim())
          if (limit && /^\d+$/.test(limit)) qs.set('limit', limit)
          // Older hosts ignore this opt-in and return their normal list without edges.
          if (url.searchParams.get('graph') === '1') qs.set('graph', '1')
          const suffix = qs.toString() ? `?${qs.toString()}` : ''
          return send(200, await backend.call(`/api/v1/messaging/memory/facts${suffix}`))
        }
        if (view !== 'pending') return fail(400, 'KODE_MEMORY_UNKNOWN_VIEW', 'Unknown memory view')
        return send(200, await backend.call('/api/v1/messaging/memory/pending'))
      }
      if (req.method !== 'POST') return fail(405, 'KODE_MEMORY_METHOD', 'GET or POST required')
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > MAX_BODY_BYTES) return fail(413, 'KODE_MEMORY_TOO_LARGE', 'Request too large')
      }
      let input
      try { input = JSON.parse(body || '{}') } catch { return fail(400, 'KODE_MEMORY_BAD_JSON', 'Invalid JSON payload') }
      if (!input || typeof input !== 'object') return fail(400, 'KODE_MEMORY_BAD_JSON', 'Invalid JSON payload')
      if (input.action === 'locale') {
        if (!localBackend) return send(403, { error: 'Local Kode backend required' })
        const { locale } = input
        if ((locale !== null && typeof locale !== 'string')
          || Object.keys(input).some(k => k !== 'action' && k !== 'locale')) {
          return send(400, { error: 'Invalid Kode locale' })
        }
        return send(200, await backend.call('/api/v1/messaging/memory/locale', { locale }))
      }
      if (input.action === 'auto-digest') {
        const config = input.config
        const fields = ['enabled', 'on_child_report', 'backends', 'bot_overrides', 'max_daily_proposals', 'idle_minutes', 'content_language', 'effective_content_locale', 'kode_locale']
        if (!config || Object.keys(input).some(k => !['action', 'config'].includes(k))
          || Object.keys(config).some(k => !fields.includes(k)) || typeof config.enabled !== 'boolean'
          || ('on_child_report' in config && typeof config.on_child_report !== 'boolean')
          || ('content_language' in config && config.content_language !== null && typeof config.content_language !== 'string')
          || ('backends' in config && (!Array.isArray(config.backends) || !config.backends.every(b => typeof b === 'string')))
          || !config.bot_overrides || typeof config.bot_overrides !== 'object' || Array.isArray(config.bot_overrides)
          || !Object.entries(config.bot_overrides).every(([id, v]) => VALID_ID.test(id) && (typeof v === 'boolean'
            || Array.isArray(v) && v.every(b => typeof b === 'string')))
          || !Number.isInteger(config.max_daily_proposals) || config.max_daily_proposals < 1 || config.max_daily_proposals > 50
          || !Number.isInteger(config.idle_minutes) || config.idle_minutes < 1 || config.idle_minutes > 1440) {
          return send(400, { error: 'Invalid auto digest configuration' })
        }
        const { effective_content_locale, kode_locale, ...settings } = config
        return send(200, await backend.call(DIGEST_PATH, settings))
      }
      if (input.action === 'git-configure') {
        const { remote, branch, auto_sync, auto_push, sync_pending, backup_pa } = input
        if (typeof remote !== 'string' || (branch !== undefined && typeof branch !== 'string') || [auto_sync, auto_push, sync_pending].some(value => typeof value !== 'boolean')
          || (backup_pa !== undefined && typeof backup_pa !== 'boolean')) {
          return send(400, { error: 'Invalid Git sync configuration' })
        }
        gitRequest = true
        return send(200, await backend.call(GIT_PATH, { remote, ...(branch === undefined ? {} : { branch }), auto_sync, auto_push, sync_pending,
          ...(backup_pa === undefined ? {} : { backup_pa }) }))
      }
      if (input.action === 'git-sync') {
        if (typeof input.pull_only !== 'boolean') return send(400, { error: 'Invalid Git sync mode' })
        gitRequest = true
        return send(200, await backend.call(`${GIT_PATH}/sync`, { pull_only: input.pull_only }))
      }
      if (input.action === 'review') {
        if (typeof input.id !== 'string' || !VALID_ID.test(input.id)) {
          return fail(400, 'KODE_MEMORY_INVALID_ID', 'Invalid memory ID')
        }
        if (!input.verdict || typeof input.verdict !== 'object') {
          return fail(400, 'KODE_MEMORY_MISSING_VERDICT', 'Missing review verdict')
        }
        return send(
          200,
          await backend.call(
            `/api/v1/messaging/memory/pending/${encodeURIComponent(input.id)}/review`,
            { verdict: input.verdict },
          ),
        )
      }
      if (input.action === 'verify') {
        if (typeof input.id !== 'string' || !VALID_ID.test(input.id)) {
          return fail(400, 'KODE_MEMORY_INVALID_ID', 'Invalid memory ID')
        }
        return send(200, await backend.call(`/api/v1/messaging/memory/facts/${encodeURIComponent(input.id)}/verify`, {}))
      }
      if (input.action === 'revert') {
        if (typeof input.id !== 'string' || !VALID_ID.test(input.id)) {
          return fail(400, 'KODE_MEMORY_INVALID_ID', 'Invalid memory ID')
        }
        const reason = typeof input.reason === 'string' ? input.reason : ''
        return send(200, await backend.call(`/api/v1/messaging/memory/facts/${encodeURIComponent(input.id)}/revert`, { reason }))
      }
      if (input.action === 'parity') {
        if (typeof input.index !== 'string' || !input.index || Object.keys(input).some(k => !['action', 'index', 'scope'].includes(k))) {
          return fail(400, 'KODE_MEMORY_INVALID_INDEX', 'Invalid memory index')
        }
        const scope = typeof input.scope === 'string' ? input.scope : undefined
        return send(200, await backend.call('/api/v1/messaging/memory/parity', { index: input.index, ...(scope === undefined ? {} : { scope }) }))
      }
      if (input.action === 'deprecate') {
        if (typeof input.id !== 'string' || !VALID_ID.test(input.id)) {
          return fail(400, 'KODE_MEMORY_INVALID_ID', 'Invalid memory ID')
        }
        const reason = typeof input.reason === 'string' ? input.reason : ''
        return send(
          200,
          await backend.call(
            `/api/v1/messaging/memory/facts/${encodeURIComponent(input.id)}/deprecate`,
            { reason },
          ),
        )
      }
      return fail(400, 'KODE_MEMORY_UNKNOWN_ACTION', 'Unknown memory action')
    } catch (error) {
      if (error.status === 404) {
        return send(503, {
          code: 'KODE_SERVICE_UPDATE_REQUIRED',
          error: gitRequest ? '所选主机的 Kode 服务需要更新以支持共享记忆 Git 同步。' : '所选主机的 Kode 服务版本较旧，需要更新并重启以支持共享记忆审批。',
        })
      }
      // Backend failures arrive wrapped ("kode backend (400): inactive fact"); pass the
      // backend's own status and message through so known ones can be named in the UI language.
      const backend = /^kode backend \((\d+)\): (.+)$/.exec(error.message ?? '')
      return send(400, { code: 'KODE_MEMORY_BACKEND', error: error.message, status: backend ? Number(backend[1]) : error.status, detail: backend?.[2] })
    }
  } })
}
