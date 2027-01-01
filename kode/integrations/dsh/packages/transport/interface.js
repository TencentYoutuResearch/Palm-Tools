/** Device-local interface preferences shared by settings and the token island. */
export function installInterfacePreferences(ctx, env = globalThis, options = {}) {
  const key = 'kode.interface.v1', endpoint = '/api/kode/interface-preferences', listeners = new Set()
  const retryDelays = Array.isArray(options?.retryDelays) ? options.retryDelays : [250, 500, 1000, 2000, 4000]
  const periods = ['today', 'month', 'all', 'follow']
  const metrics = ['tokens', 'tokens_cost', 'cost', 'none']
  const quotaModes = ['auto', 'custom']
  const backgroundModes = ['off', 'still', 'motion']
  const readingMasks = ['airy', 'balanced', 'comfort']
  const validIds = value => Array.isArray(value) && value.every(id => typeof id === 'string')
  const canonicalId = id => {
    const key = String(id ?? '').trim().toLowerCase()
    return key === 'agy' ? 'antigravity' : key
  }
  const normalizeIds = list => [...new Set(list.map(canonicalId).filter(Boolean))]
  const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const validQuotaRings = value => isPlain(value) && Object.entries(value).length <= 24 && Object.entries(value).every(([backend, spec]) => {
    if (typeof backend !== 'string' || !backend.trim() || backend.length > 48 || !isPlain(spec)) return false
    if (Object.keys(spec).some(k => k !== 'outer' && k !== 'inner')) return false
    if (typeof spec.outer !== 'string' || !spec.outer.trim() || spec.outer.length > 80) return false
    return spec.inner === undefined || spec.inner === null || (typeof spec.inner === 'string' && spec.inner.trim().length > 0 && spec.inner.length <= 80)
  })
  const normalizeQuotaRings = value => {
    const out = {}
    for (const [rawKey, spec] of Object.entries(value)) {
      const k = canonicalId(rawKey)
      if (!k) continue
      const inner = typeof spec.inner === 'string' && spec.inner.trim() && spec.inner.trim() !== 'none' ? spec.inner.trim() : null
      out[k] = { outer: spec.outer.trim(), inner }
    }
    return out
  }
  const sameQuotaRings = (a, b) => {
    if (a === b) return true
    if (!a || !b) return false
    const ka = Object.keys(a), kb = Object.keys(b)
    return ka.length === kb.length && ka.every(k => b[k] && a[k].outer === b[k].outer && (a[k].inner ?? null) === (b[k].inner ?? null))
  }
  const fieldValidators = {
    tokenIsland: value => typeof value === 'boolean',
    tokenPeriod: value => periods.includes(value),
    tokenMetric: value => metrics.includes(value),
    quotaMode: value => quotaModes.includes(value),
    autoIncludeNew: value => typeof value === 'boolean',
    excluded: validIds,
    included: validIds,
    quotaRings: validQuotaRings,
    avatarBackground: value => backgroundModes.includes(value),
    readingMask: value => readingMasks.includes(value),
  }
  const normalize = value => {
    const result = {
      tokenIsland: value?.tokenIsland !== false,
      tokenPeriod: periods.includes(value?.tokenPeriod) ? value.tokenPeriod : 'today',
    }
    if (metrics.includes(value?.tokenMetric)) result.tokenMetric = value.tokenMetric
    if (quotaModes.includes(value?.quotaMode)) result.quotaMode = value.quotaMode
    if (typeof value?.autoIncludeNew === 'boolean') result.autoIncludeNew = value.autoIncludeNew
    if (validIds(value?.excluded)) result.excluded = normalizeIds(value.excluded)
    if (validIds(value?.included)) result.included = normalizeIds(value.included)
    if (validQuotaRings(value?.quotaRings)) result.quotaRings = normalizeQuotaRings(value.quotaRings)
    if (backgroundModes.includes(value?.avatarBackground)) result.avatarBackground = value.avatarBackground
    if (readingMasks.includes(value?.readingMask)) result.readingMask = value.readingMask
    return result
  }
  const sameArray = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]))
  const sameSnapshot = (a, b) => a.tokenIsland === b.tokenIsland && a.tokenPeriod === b.tokenPeriod
    && a.tokenMetric === b.tokenMetric && a.quotaMode === b.quotaMode && a.autoIncludeNew === b.autoIncludeNew
    && sameArray(a.excluded, b.excluded) && sameArray(a.included, b.included)
    && sameQuotaRings(a.quotaRings, b.quotaRings)
    && a.avatarBackground === b.avatarBackground
    && a.readingMask === b.readingMask
  const read = () => {
    try { return normalize(JSON.parse(env.localStorage?.getItem(key) ?? '{}')) }
    catch { return { tokenIsland: true, tokenPeriod: 'today' } }
  }
  const valid = value => value && typeof value.tokenIsland === 'boolean' && periods.includes(value.tokenPeriod)
  let snapshot = read()
  const publish = next => {
    if (sameSnapshot(snapshot, next)) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  const notify = next => { try { env.window?.kodeHost?.request?.('interface-preferences-changed', next) } catch { /* the host may not expose the bridge */ } }
  const persist = next => { try { env.localStorage?.setItem(key, JSON.stringify(next)) } catch { /* remote-only environments stay in memory */ } }
  // The shared workbench `session-index` is the source of truth across DSH and
  // kode.app; localStorage only supplies the zero-latency first paint.
  let disposed = false, retryTimer, retryAttempt = 0, pullInFlight = false, pullQueued = false, writeSeq = 0
  const clearRetry = () => {
    if (retryTimer !== undefined) { clearTimeout(retryTimer); retryTimer = undefined }
  }
  const scheduleRetry = () => {
    if (disposed || retryTimer !== undefined || retryAttempt >= retryDelays.length) return
    const delay = retryDelays[retryAttempt++]
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (!disposed) void pull()
    }, delay)
    if (typeof retryTimer?.unref === 'function') retryTimer.unref()
  }
  const pull = async ({ resetRetry = false } = {}) => {
    if (disposed || typeof env.fetch !== 'function') return false
    if (resetRetry) {
      clearRetry()
      retryAttempt = 0
    }
    if (pullInFlight) {
      pullQueued = true
      return false
    }
    pullInFlight = true
    const seq = writeSeq
    let shouldRetry = false
    try {
      const response = await env.fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' })
      if (!response?.ok) {
        shouldRetry = response?.status !== 401 && response?.status !== 403
        return false
      }
      const remote = await response.json()
      if (!valid(remote)) return false
      clearRetry()
      retryAttempt = 0
      if (disposed || seq !== writeSeq) return true
      const next = normalize(remote)
      persist(next)
      publish(next)
      notify(next)
      return true
    } catch {
      // Offline, cold-start 404/503, and pure unit-test environments keep the local snapshot and retry transiently.
      shouldRetry = true
      return false
    } finally {
      pullInFlight = false
      if (disposed) {
        clearRetry()
      } else if (pullQueued) {
        pullQueued = false
        void pull()
      } else if (shouldRetry && seq === writeSeq) {
        scheduleRetry()
      }
    }
  }
  const service = {
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    getSnapshot: () => snapshot,
    refresh: () => pull({ resetRetry: true }),
    update(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.entries(patch).some(([field, value]) => !Object.hasOwn(fieldValidators, field) || !fieldValidators[field](value))) {
        throw new Error('无效的刘海显示设置。')
      }
      const next = normalize({ ...snapshot, ...patch })
      env.localStorage?.setItem(key, JSON.stringify(next))
      writeSeq += 1
      clearRetry()
      retryAttempt = 0
      publish(next)
      // Notify the kode.app host synchronously so the native island reacts with
      // 0ms latency, then persist to the shared workbench in the background.
      notify(next)
      env.fetch?.(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(next) })?.catch(() => {})
    },
  }
  const changed = event => { if (event.key === key || event.key === null) publish(read()) }
  const refreshed = () => { void pull({ resetRetry: true }) }
  env.window?.addEventListener('storage', changed)
  const remote = typeof env.fetch === 'function'
  if (remote) {
    void pull()
    env.window?.addEventListener('focus', refreshed)
  }
  ctx.effect(() => () => {
    disposed = true
    clearRetry()
    env.window?.removeEventListener('storage', changed)
    if (remote) env.window?.removeEventListener('focus', refreshed)
  }, 'kode.interface-preferences')
  ctx.provide('kodeInterface', service)
  return service
}
