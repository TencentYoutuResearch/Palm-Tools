/** Device-local interface preferences shared by settings and the token island. */
export function installInterfacePreferences(ctx, env = globalThis) {
  const key = 'kode.interface.v1', endpoint = '/api/kode/interface-preferences', listeners = new Set(), periods = ['today', 'month', 'all', 'follow']
  const read = () => {
    try { const value = JSON.parse(env.localStorage?.getItem(key) ?? '{}'); return { tokenIsland: value?.tokenIsland !== false, tokenPeriod: periods.includes(value?.tokenPeriod) ? value.tokenPeriod : 'today' } }
    catch { return { tokenIsland: true, tokenPeriod: 'today' } }
  }
  const valid = value => value && typeof value.tokenIsland === 'boolean' && periods.includes(value.tokenPeriod)
  let snapshot = read()
  const publish = next => {
    if (snapshot.tokenIsland === next.tokenIsland && snapshot.tokenPeriod === next.tokenPeriod) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  const notify = next => { try { env.window?.kodeHost?.request?.('interface-preferences-changed', next) } catch { /* the host may not expose the bridge */ } }
  const persist = next => { try { env.localStorage?.setItem(key, JSON.stringify(next)) } catch { /* remote-only environments stay in memory */ } }
  // The shared workbench `session-index` is the source of truth across DSH and
  // kode.app; localStorage only supplies the zero-latency first paint.
  const pull = async () => {
    if (typeof env.fetch !== 'function') return
    try {
      const response = await env.fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' })
      if (!response?.ok) return
      const remote = await response.json()
      if (!valid(remote)) return
      const next = { tokenIsland: remote.tokenIsland, tokenPeriod: remote.tokenPeriod }
      persist(next)
      publish(next)
      notify(next)
    } catch { /* offline and pure unit-test environments keep the local snapshot */ }
  }
  const service = {
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    getSnapshot: () => snapshot,
    update(patch) {
      if (('tokenIsland' in patch && typeof patch.tokenIsland !== 'boolean') || ('tokenPeriod' in patch && !periods.includes(patch.tokenPeriod))) throw new Error('无效的刘海显示设置。')
      const next = { ...snapshot, ...patch }
      env.localStorage?.setItem(key, JSON.stringify(next))
      publish(next)
      // Notify the kode.app host synchronously so the native island reacts with
      // 0ms latency, then persist to the shared workbench in the background.
      notify(next)
      env.fetch?.(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(next) })?.catch(() => {})
    },
  }
  const changed = event => { if (event.key === key || event.key === null) publish(read()) }
  const refreshed = () => { void pull() }
  env.window?.addEventListener('storage', changed)
  const remote = typeof env.fetch === 'function'
  if (remote) {
    void pull()
    env.window?.addEventListener('focus', refreshed)
  }
  ctx.effect(() => () => {
    env.window?.removeEventListener('storage', changed)
    if (remote) env.window?.removeEventListener('focus', refreshed)
  }, 'kode.interface-preferences')
  ctx.provide('kodeInterface', service)
  return service
}
