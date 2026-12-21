/** Browser notifications use Electron's native notification carrier in Desktop. */
export function installSessionNotifications(ctx, transport, env = globalThis) {
  const storageKey = 'kode.session-notifications.v1', listeners = new Set(), runtimeListeners = new Set(), streams = new Map(), shown = new Map(), seen = new Set()
  const botListeners = new Set()
  let preferences = { completed: true, waiting: true }
  try { const saved = JSON.parse(env.localStorage?.getItem(storageKey) ?? '{}'); for (const key of ['completed', 'waiting']) if (typeof saved[key] === 'boolean') preferences[key] = saved[key] } catch {}
  const systemSettings = /Mac/i.test(env.navigator?.platform ?? '') && /Electron\//.test(env.navigator?.userAgent ?? '')
  let snapshot, deliveryError = false, lastEvent = null, connection = 'connecting'
  const publish = () => { snapshot = { ...preferences, permission: env.Notification?.permission ?? 'unsupported', systemSettings, deliveryError, lastEvent, connection }; for (const fn of listeners) fn() }
  publish()
  const close = key => { shown.get(key)?.close(); shown.delete(key) }
  const onBotClick = async (host, event) => {
    const call = async body => {
      const response = await transport.fetch('/api/kode/bots', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }, host)
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? '无法打开伙伴对话。')
      return result
    }
    const target = await call({ action: 'open_for_notification', id: event.bot, notification_id: event.notification_id })
    if (typeof target.sessionId === 'string') {
      await transport.select(host, { sessionId: target.sessionId, ...(target.resume ? { resume: true } : {}) })
    } else if (typeof target.guiSessionId !== 'string') {
      throw new Error('找不到这个伙伴的主会话。')
    }
    await call({ action: 'mark_notifications_read', id: event.bot })
  }
  const receive = (host, event) => {
    if (event?.kind === 'runtimes-changed') {
      for (const fn of runtimeListeners) try { fn(host) } catch {}
      return
    }
    if (['bot-notifications-updated', 'bot-notifications-snapshot'].includes(event?.kind)) {
      for (const fn of botListeners) try { fn(host, event) } catch {}
      return
    }
    const botNotice = event?.kind === 'bot-notice'
    if (botNotice) {
      if (typeof event.bot !== 'string' || typeof event.notification_id !== 'string' || typeof event.title !== 'string' || typeof event.body !== 'string') return
      // Only the local macOS Kode app consumes this same feed natively.
      if (host === 'local' && env.window?.kodeHost && env.document?.documentElement?.dataset?.kodePlatform === 'macos') return
    } else if (!event || typeof event.sessionId !== 'string' || typeof event.key !== 'string' || !['completed', 'question', 'approval', 'resolved'].includes(event.kind)) return
    const key = `${host}:${botNotice ? event.notification_id : event.key}`
    if (event.kind === 'resolved') { close(key); return }
    const id = botNotice ? key : `${host}:${event.id}`
    if (seen.has(id)) return
    seen.add(id); if (seen.size > 512) seen.delete(seen.values().next().value)
    const target = botNotice ? event.session_id : event.targetSessionId ?? event.rootSessionId ?? event.parentSessionId ?? event.sessionId
    lastEvent = { kind: event.kind, sessionId: target, at: Date.now() }; publish()
    if ((!env.kodeDesktop?.notify && env.Notification?.permission !== 'granted') || (!botNotice && !(event.kind === 'completed' ? preferences.completed : preferences.waiting))) return
    const label = { completed: '本轮已完成', question: '等待你回答', approval: '等待你批准' }[event.kind]
    const title = botNotice ? event.title : `${label} · Kode`
    const body = botNotice ? event.body : String(event.title ?? '未命名会话').slice(0, 160)
    let notification
    if (env.kodeDesktop?.notify) {
      notification = { close() { void env.kodeDesktop.notify({ key, close: true }).catch(() => {}) } }
      void env.kodeDesktop.notify({ key, host, kind: event.kind, sessionId: event.sessionId, title, body }).then(result => { deliveryError = result?.status === 'failed'; publish() }).catch(() => { deliveryError = true; publish() })
    } else try { notification = new env.Notification(title, { body, tag: key }) }
    catch { deliveryError = true; publish(); return }
    notification.onerror = () => { deliveryError = true; publish() }
    notification.onshow = () => { deliveryError = false; publish() }
    notification.onclick = () => {
      env.window.focus(); close(key)
      const open = botNotice ? onBotClick(host, event) : transport.select(host, { sessionId: target })
      void open.catch(error => { ctx.logger?.warn?.('无法打开通知会话：%s', error.message) })
    }
    notification.onclose = () => { if (shown.get(key) === notification) shown.delete(key) }
    shown.set(key, notification)
    // Completion banners should not retain native handles indefinitely.
    if (event.kind === 'completed') { const timer = env.setTimeout(() => close(key), 60000); notification.onclose = () => { env.clearTimeout(timer); if (shown.get(key) === notification) shown.delete(key) } }
    while (shown.size > 32) close(shown.keys().next().value)
  }
  const connect = () => {
    const host = transport.current
    if (transport.getSnapshot().switching || streams.has(host) || !env.EventSource) return
    const events = new env.EventSource(transport.path('/api/kode/notifications', host))
    events.onopen = () => { connection = 'connected'; publish() }
    events.onerror = () => { connection = 'reconnecting'; publish() }
    events.onmessage = event => { try { receive(host, JSON.parse(event.data)) } catch (error) { deliveryError = true; publish(); ctx.logger?.warn?.('会话通知处理失败：%s', error.message) } }
    streams.set(host, events)
  }
  const service = {
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) }, getSnapshot: () => snapshot,
    onRuntimesChanged: fn => { runtimeListeners.add(fn); return () => runtimeListeners.delete(fn) },
    onBotNotifications: fn => { botListeners.add(fn); return () => botListeners.delete(fn) },
    update(patch) {
      for (const key of ['completed', 'waiting']) if (typeof patch[key] === 'boolean') preferences[key] = patch[key]
      try { env.localStorage?.setItem(storageKey, JSON.stringify(preferences)) } catch {}
      for (const key of shown.keys()) close(key)
      publish()
    },
    async enable() {
      if (env.Notification?.permission === 'default') await env.Notification.requestPermission()
      publish()
      if (systemSettings) await service.openSettings()
    },
    async openSettings() {
      if (env.kodeDesktop?.openNotificationSettings) return env.kodeDesktop.openNotificationSettings()
      const response = await transport.fetch('/api/kode/notification-settings', { method: 'POST' }, 'local')
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error ?? '无法打开系统设置，请手动打开“系统设置 → 通知”。')
      }
    },
  }
  const stopNativeClicks = env.kodeDesktop?.onNotificationClick?.(key => shown.get(key)?.onclick?.())
  connect()
  const unsubscribe = transport.subscribe(connect)
  const onFocus = () => publish()
  env.window.addEventListener('focus', onFocus)
  ctx.provide('kodeNotifications', service)
  ctx.effect(() => () => { stopNativeClicks?.(); unsubscribe(); env.window.removeEventListener('focus', onFocus); for (const stream of streams.values()) stream.close(); for (const key of shown.keys()) close(key); listeners.clear(); runtimeListeners.clear(); botListeners.clear() }, 'kode.notifications')
  return service
}
