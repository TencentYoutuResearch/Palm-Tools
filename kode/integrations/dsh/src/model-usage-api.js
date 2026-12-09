import { admitHostRequest } from './host-admission.js'
import { collectDeviceUsage } from './model-usage-devices.js'

/** Owner-only access to CLI history on this host or across connected devices.
 * Keep credentials server-side and coalesce scans from multiple open chat views. */
export function registerModelUsageApi(ctx, backend) {
  const cache = new Map()
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/model-usage', handler: async (req, res, peer) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return send(405, { error: 'GET required' })
    const url = new URL(req.url, 'http://localhost'), period = url.searchParams.get('period') ?? 'today'
    const offsetText = url.searchParams.get('timezone_offset_minutes') ?? '0', offset = Number(offsetText)
    if (!['today', 'month', 'all'].includes(period) || !/^-?\d{1,4}$/.test(offsetText) || !Number.isInteger(offset) || Math.abs(offset) > 1439) return send(400, { error: 'Invalid usage period or timezone' })
    // Use the viewer's calendar boundary for remote Hosts in other timezones.
    const local = new Date(Date.now() + offset * 60000)
    const requestedStart = url.searchParams.get('since_ms')
    if (requestedStart !== null && (!/^\d{1,16}$/.test(requestedStart) || !Number.isSafeInteger(Number(requestedStart)) || Number(requestedStart) > Date.now())) return send(400, { error: 'Invalid usage start time' })
    const requestedEnd = url.searchParams.get('until_ms')
    if (requestedEnd !== null && (!/^\d{1,16}$/.test(requestedEnd) || !Number.isSafeInteger(Number(requestedEnd)) || Number(requestedEnd) > Date.now())) return send(400, { error: 'Invalid usage end time' })
    const until = requestedEnd === null ? Date.now() : Number(requestedEnd)
    let since
    if (requestedStart !== null) since = Number(requestedStart)
    else if (period !== 'all') since = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), period === 'month' ? 1 : local.getUTCDate()) - offset * 60000
    if (since !== undefined && since > until) return send(400, { error: 'Usage start must not exceed end time' })
    const devices = url.searchParams.get('scope') === 'devices'
    const key = `${devices}:${period}:${offset}:${since ?? ''}:${requestedEnd ?? ''}`
    try {
      let entry = cache.get(key)
      if (!entry || entry.expires < Date.now()) {
        if (cache.size >= 24) cache.delete(cache.keys().next().value)
        entry = { expires: Infinity }
        const query = new URLSearchParams({ period, timezone_offset_minutes: offset, until_ms: until })
        if (since !== undefined) query.set('since_ms', since)
        const local = backend.call(`/api/v1/messaging/model-usage?${query}`).then(snapshot => {
          if (requestedEnd !== null && snapshot.until_ms !== until) throw Object.assign(new Error('Usage range unsupported'), { code: 'usage-range-unsupported' })
          return { ...snapshot, until_ms: until }
        })
        entry.promise = devices ? collectDeviceUsage(backend, ctx.get?.('kodeProjectHosts'), query, requestedEnd !== null, local) : local
        cache.set(key, entry)
        entry.promise.then(() => { entry.expires = Date.now() + 15000 }, () => { if (cache.get(key) === entry) cache.delete(key) })
      }
      return send(200, await entry.promise)
    } catch (error) {
      if (error.code === 'usage-range-unsupported') return send(503, { error: '当前主机的 Kode 服务尚不支持结束时间，请更新并重启该服务。' })
      return send(error.status === 404 ? 503 : 502, { error: error.status === 404 ? '当前主机需要更新 Kode 服务以提供 token 统计。' : '读取 token 统计失败，请稍后重试。' })
    }
  } })
}


function resolveLocalQuotaAvatars(ctx) {
  try {
    let service = typeof ctx?.get === 'function' ? ctx.get('kodeAgents') : null
    if (!service) service = ctx?.kodeAgents ?? null
    const profiles = service?.appearance?.profilesView?.() ?? service?.profiles?.list?.() ?? []
    const avatars = {}
    for (const profile of profiles) {
      if (!profile?.avatar?.url) continue
      const id = String(profile.id ?? '').toLowerCase()
      const exe = String(profile.executable ?? '').split(/[\\/]/).pop()?.replace(/\.(cmd|exe|sh|zsh|bash)$/i, '').toLowerCase() ?? ''
      const key = (id === 'tcodex' || exe === 'tcodex') ? 'tcodex'
        : (id === 'tclaude' || exe === 'tclaude') ? 'tclaude'
          : (profile.type === 'agy' || profile.type === 'antigravity' || id === 'agy' || id === 'antigravity') ? 'antigravity'
            : (profile.type || id)
      if (!key) continue
      if (!avatars[key] || (profile.avatar.id && !avatars[key].id)) {
        avatars[key] = { id: profile.avatar.id ?? null, url: profile.avatar.url, name: profile.name || null }
      }
    }
    return avatars
  } catch {
    return {}
  }
}

export function registerModelQuotaApi(ctx, backend) {
  let cached = null
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/model-quota', handler: async (req, res, peer) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return send(405, { error: 'GET required' })
    const params = new URL(req.url, 'http://localhost').searchParams
    const force = params.get('force') === '1' ? '1' : '0'
    try {
      let snapshot
      if (force === '0' && cached && cached.expires > Date.now()) {
        snapshot = await cached.promise
      } else {
        const entry = { expires: Infinity, promise: backend.call('/api/v1/messaging/model-quota?force=' + force) }
        cached = entry
        entry.promise.then(
          () => { if (cached === entry) entry.expires = Date.now() + 10000 },
          () => { if (cached === entry) cached = null },
        )
        snapshot = await entry.promise
      }
      const avatars = resolveLocalQuotaAvatars(ctx)
      return send(200, Object.keys(avatars).length ? { ...snapshot, avatars } : snapshot)
    }
    catch { return send(503, { error: 'Subscription quota unavailable' }) }
  } })
}
