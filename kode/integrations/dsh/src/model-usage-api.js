import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { admitHostRequest } from './host-admission.js'
import { collectDeviceUsage } from './model-usage-devices.js'

const USAGE_FRESH_MS = 30_000
const USAGE_STALE_MS = 5 * 60_000
const QUOTA_FRESH_MS = 30_000
const QUOTA_STALE_MS = 5 * 60_000
const DISK_STALE_MS = 24 * 60 * 60_000
const MAX_DISK_USAGE_ENTRIES = 8

function createDiskStore(cacheFile) {
  if (!cacheFile) return null
  let saving = Promise.resolve()
  return {
    async read() {
      try { return JSON.parse(await readFile(cacheFile, 'utf8')) } catch { return null }
    },
    write(payload) {
      saving = saving.then(async () => {
        await mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 })
        const tmp = `${cacheFile}.${process.pid}.tmp`
        await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 })
        await rename(tmp, cacheFile)
      }).catch(() => {})
      return saving
    },
  }
}

/** Owner-only access to CLI history on this host or across connected devices.
 * Keep credentials server-side and coalesce scans from multiple open chat views. */
export function registerModelUsageApi(ctx, backend, { freshMs = USAGE_FRESH_MS, staleMs = USAGE_STALE_MS, cacheFile, diskStaleMs = DISK_STALE_MS } = {}) {
  const cache = new Map()
  const disk = createDiskStore(cacheFile)
  const diskEntries = new Map()
  const persistDisk = (key, value) => {
    if (!disk) return
    diskEntries.delete(key)
    diskEntries.set(key, { savedAt: Date.now(), value })
    while (diskEntries.size > MAX_DISK_USAGE_ENTRIES) diskEntries.delete(diskEntries.keys().next().value)
    void disk.write({ version: 1, entries: Object.fromEntries(diskEntries) })
  }
  const loaded = disk ? disk.read().then(data => {
    if (data?.version !== 1 || !data.entries || typeof data.entries !== 'object') return
    const now = Date.now()
    for (const [key, row] of Object.entries(data.entries)) {
      if (!row || !Number.isFinite(row.savedAt) || now - row.savedAt >= diskStaleMs || !row.value) continue
      diskEntries.set(key, row)
      if (!cache.has(key)) {
        cache.set(key, { hasValue: true, value: row.value, freshUntil: 0, staleUntil: row.savedAt + diskStaleMs, refreshing: null, promise: null })
      }
    }
  }) : null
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
    if (loaded) await loaded
    const devices = url.searchParams.get('scope') === 'devices'
    const key = `${devices}:${period}:${offset}:${since ?? ''}:${requestedEnd ?? ''}`
    const scan = (targetUntil) => {
      const query = new URLSearchParams({ period, timezone_offset_minutes: offset, until_ms: targetUntil })
      if (since !== undefined) query.set('since_ms', since)
      const localRead = backend.call(`/api/v1/messaging/model-usage?${query}`).then(snapshot => {
        if (requestedEnd !== null && snapshot.until_ms !== targetUntil) throw Object.assign(new Error('Usage range unsupported'), { code: 'usage-range-unsupported' })
        return { ...snapshot, until_ms: targetUntil }
      })
      return devices ? collectDeviceUsage(backend, ctx.get?.('kodeProjectHosts'), query, requestedEnd !== null, localRead) : localRead
    }
    try {
      const now = Date.now()
      let entry = cache.get(key)
      if (entry && entry.hasValue && now < entry.staleUntil) {
        if (now >= entry.freshUntil && !entry.refreshing) {
          entry.refreshing = scan(until).then(value => {
            entry.value = value
            entry.freshUntil = Date.now() + freshMs
            entry.staleUntil = Date.now() + staleMs
            if (requestedEnd === null) persistDisk(key, value)
          }, () => {}).finally(() => { entry.refreshing = null })
        }
        return send(200, entry.value)
      }
      if (!entry || (!entry.promise && now >= entry.staleUntil)) {
        if (cache.size >= 24) cache.delete(cache.keys().next().value)
        entry = { hasValue: false, value: undefined, freshUntil: 0, staleUntil: 0, refreshing: null, promise: null }
        cache.set(key, entry)
        entry.promise = scan(until).then(value => {
          entry.hasValue = true
          entry.value = value
          entry.freshUntil = Date.now() + freshMs
          entry.staleUntil = Date.now() + staleMs
          entry.promise = null
          if (requestedEnd === null) persistDisk(key, value)
          return value
        }, error => {
          if (cache.get(key) === entry) cache.delete(key)
          throw error
        })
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

export function registerModelQuotaApi(ctx, backend, { freshMs = QUOTA_FRESH_MS, staleMs = QUOTA_STALE_MS, warm = false, warmDelayMs = 2500, cacheFile, diskStaleMs = DISK_STALE_MS } = {}) {
  let cached = null, disposed = false
  const disk = createDiskStore(cacheFile)
  const loaded = disk ? disk.read().then(data => {
    if (disposed || cached || data?.version !== 1 || !Number.isFinite(data.savedAt) || Date.now() - data.savedAt >= diskStaleMs || !data.value) return
    cached = { hasValue: true, value: data.value, freshUntil: 0, staleUntil: data.savedAt + diskStaleMs, promise: null }
  }) : null
  const startFetch = force => {
    const prior = cached
    const entry = {
      hasValue: prior?.hasValue ?? false,
      value: prior?.value,
      freshUntil: prior?.freshUntil ?? 0,
      staleUntil: prior?.staleUntil ?? 0,
      promise: null,
    }
    cached = entry
    entry.promise = backend.call('/api/v1/messaging/model-quota?force=' + force).then(value => {
      if (cached === entry) {
        entry.hasValue = true
        entry.value = value
        entry.freshUntil = Date.now() + freshMs
        entry.staleUntil = Date.now() + staleMs
        entry.promise = null
      }
      if (disk) void disk.write({ version: 1, savedAt: Date.now(), value })
      return value
    }, error => {
      if (cached === entry) {
        if (entry.hasValue) entry.promise = null
        else cached = null
      }
      throw error
    })
    entry.promise.catch(() => {})
    return entry
  }
  const warmTimer = warm ? setTimeout(() => {
    void Promise.resolve(loaded).then(() => {
      if (!disposed && !cached?.promise && (!cached?.hasValue || Date.now() >= cached.freshUntil)) startFetch('0')
    })
  }, warmDelayMs) : null
  warmTimer?.unref?.()
  const disposeRoute = ctx.webServer.register({ kind: 'exact', path: '/api/kode/model-quota', handler: async (req, res, peer) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return send(405, { error: 'GET required' })
    const params = new URL(req.url, 'http://localhost').searchParams
    const force = params.get('force') === '1' ? '1' : '0'
    try {
      if (loaded) await loaded
      let snapshot
      const now = Date.now()
      if (force === '0' && cached?.hasValue && now < cached.staleUntil) {
        snapshot = cached.value
        if (now >= cached.freshUntil && !cached.promise) startFetch('0')
      } else if (force === '0' && cached?.promise) {
        snapshot = await cached.promise
      } else {
        snapshot = await startFetch(force).promise
      }
      const avatars = resolveLocalQuotaAvatars(ctx)
      return send(200, Object.keys(avatars).length ? { ...snapshot, avatars } : snapshot)
    }
    catch { return send(503, { error: 'Subscription quota unavailable' }) }
  } })
  return () => { disposed = true; clearTimeout(warmTimer); disposeRoute?.() }
}
