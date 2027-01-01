const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export function clipNotificationText(text, limit) {
  let count = 0
  for (const { index } of graphemes.segment(text)) if (count++ === limit) return text.slice(0, index)
  return text
}

export const sessionNoticeSubtitle = { completed: '本轮已完成', question: '等待你回答', approval: '等待你批准', 'plan-review': '计划待审' }

// Native IDs and groups are scoped to the view, not to the Host selected in that view.
const nativeScope = (host, value) => `host:${JSON.stringify([host, value])}`
const nativeThread = (host, group) => host === 'local' ? {} : { threadIdentifier: nativeScope(host, group) }

/** Browser notifications use Electron's native notification carrier in Desktop. */
export function installSessionNotifications(ctx, transport, env = globalThis) {
  const storageKey = 'kode.session-notifications.v1', listeners = new Set(), runtimeListeners = new Set(), streams = new Map(), shown = new Map(), seen = new Set()
  const botListeners = new Set(), stateListeners = new Set(), pendingListeners = new Set(), paListeners = new Set()
  const namedListeners = new Map(['directory_changed', 'watches_changed', 'browser_agent_command', 'browser_auth_required'].map(name => [name, new Set()]))
  let preferences = { completed: true, waiting: true, silentSubsessions: true }
  try { const saved = JSON.parse(env.localStorage?.getItem(storageKey) ?? '{}'); for (const key of ['completed', 'waiting', 'silentSubsessions']) if (typeof saved?.[key] === 'boolean') preferences[key] = saved[key] } catch {}
  const systemSettings = /Mac/i.test(env.navigator?.platform ?? '') && /Electron\//.test(env.navigator?.userAgent ?? '')
  let snapshot, deliveryError = false, lastEvent = null, connection = 'connecting'
  const publish = () => { snapshot = { ...preferences, permission: env.Notification?.permission ?? 'unsupported', systemSettings, deliveryError, lastEvent, connection }; for (const fn of listeners) fn() }
  publish()
  const forget = key => {
    const entry = shown.get(key)
    if (!entry) return
    shown.delete(key)
    env.clearTimeout(entry.timer)
    return entry
  }
  const close = key => forget(key)?.notification.close()
  const onBotClick = async (host, event) => {
    const call = async body => {
      const response = await transport.fetch('/api/kode/bots', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }, host)
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? '无法打开伙伴对话。')
      return result
    }
    const target = await call({ action: 'open_for_notification', id: event.bot, notification_id: event.notification_id ?? event.id })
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
    if (event?.kind === 'notification-close') {
      if (typeof event.group !== 'string' || (Object.hasOwn(event, 'target_id') && (typeof event.target_id !== 'string' || !event.target_id.trim()))) return
      const groupOnly = event.target_id == null && env.kodeDesktop?.notify
      const removed = []
      for (const [key, entry] of shown) {
        if (entry.host !== host || entry.group !== event.group || (event.target_id != null && event.target_id !== entry.id)) continue
        if (groupOnly) removed.push([key, forget(key)])
        else close(key)
      }
      if (groupOnly) void env.kodeDesktop.notify({ close: true, group: event.group, ...nativeThread(host, event.group) })
        .catch(() => {
          // Older carriers only accept a key. Do not close a replacement shown since the request.
          for (const [key, entry] of removed) if (!shown.has(key)) entry.notification.close()
        })
      return
    }
    const botNotice = event?.kind === 'bot-notice'
    const botKey = event?.notification_id ?? event?.id
    if (botNotice) {
      if (typeof event.bot !== 'string' || typeof botKey !== 'string' || !botKey || typeof event.title !== 'string' || typeof event.body !== 'string') return
      // Embedded Kode handles its local keyed feed in the main process and desktop-only reports in the GUI.
      if (host === 'local' && env.window?.kodeHost && (event.notification_id || event.desktop_only === true)) return
    } else if (!event || typeof event.sessionId !== 'string' || typeof event.key !== 'string' || !['completed', 'question', 'approval', 'plan-review', 'resolved'].includes(event.kind)) return
    const key = `${host}:${botNotice ? botKey : event.key}`
    if (!botNotice && ['question', 'approval', 'plan-review', 'resolved'].includes(event.kind)) {
      for (const fn of pendingListeners) try { fn(host, event) } catch {}
    }
    if (event.kind === 'resolved') { close(key); return }
    // Older Hosts used the SSE cursor as JSON id; their bot notice ID is the keyed ID.
    const id = (botNotice && !event.group ? botKey : event.id) ?? (botNotice ? botKey : event.key)
    const seenKey = `${host}:${botNotice ? `bot:${event.bot}:${botKey}` : `session:${id}`}`
    const duplicate = seen.delete(seenKey)
    seen.add(seenKey); if (seen.size > 512) seen.delete(seen.values().next().value)
    if (duplicate) return
    const target = event.targetSessionId ?? (botNotice ? event.session_id : event.rootSessionId ?? event.parentSessionId ?? event.sessionId)
    lastEvent = { kind: event.kind, sessionId: target, at: Date.now() }; publish()
    if ((!env.kodeDesktop?.notify && env.Notification?.permission !== 'granted') || (!botNotice && !(event.kind === 'completed' ? preferences.completed : preferences.waiting))) return
    const title = clipNotificationText(String(event.title ?? '').trim() || '未命名会话', 80)
    const subtitle = clipNotificationText(String(event.subtitle ?? sessionNoticeSubtitle[event.kind] ?? ''), 80)
    const body = clipNotificationText(String(event.body_plain ?? (botNotice ? event.body : '')), 220)
    // The carrier knows the Host alias, which can differ from the server's node ID.
    const group = botNotice ? event.group ?? `bot:${event.bot}` : `session:${host}:${event.sessionId}`
    const isSubsessionNotice = botNotice
      ? event.source_session_id != null && event.session_id != null && String(event.source_session_id) !== String(event.session_id)
      : Boolean(
        (typeof event.parentSessionId === 'string' && event.parentSessionId && event.parentSessionId !== event.sessionId)
        || (typeof event.rootSessionId === 'string' && event.rootSessionId && event.rootSessionId !== event.sessionId)
        || (typeof event.targetSessionId === 'string' && event.targetSessionId && event.targetSessionId !== event.sessionId),
      )
    const silent = event.silent === true || (preferences.silentSubsessions && isSubsessionNotice)
    close(key)
    let notification
    if (env.kodeDesktop?.notify) {
      notification = { close() { void env.kodeDesktop.notify({ key, close: true }).catch(() => {}) } }
      const { avatar, bot_name, bot_agent_type, severity } = event
      void env.kodeDesktop.notify({ key, id: botNotice && host !== 'local' ? nativeScope(host, id) : id,
        group, ...(botNotice ? nativeThread(host, group) : {}), host, kind: event.kind,
        sessionId: botNotice ? event.session_id : event.sessionId, targetSessionId: target,
        title, subtitle, body, body_plain: body, silent, avatar, bot_name, bot_agent_type, severity })
        .then(result => { deliveryError = result?.status === 'failed'; publish() }).catch(() => { deliveryError = true; publish() })
    } else try { notification = new env.Notification(title, { body: [subtitle, body].filter(Boolean).join('\n'), tag: key, silent }) }
    catch { deliveryError = true; publish(); return }
    notification.onerror = () => { deliveryError = true; publish() }
    notification.onshow = () => { deliveryError = false; publish() }
    notification.onclick = () => {
      if (shown.get(key)?.notification !== notification) return
      env.window.focus(); close(key)
      const open = botNotice ? onBotClick(host, event) : transport.select(host, { sessionId: target })
      void open.catch(error => { ctx.logger?.warn?.('无法打开通知会话：%s', error.message) })
    }
    const entry = { notification, host, id, group }
    notification.onclose = () => {
      env.clearTimeout(entry.timer)
      if (shown.get(key) === entry) shown.delete(key)
    }
    shown.set(key, entry)
    if ((event.kind === 'completed' || ['completed', 'report'].includes(event.notification_kind)) && event.severity !== 'error') {
      entry.timer = env.setTimeout(() => close(key), 60000)
    }
    while (shown.size > 64) close(shown.keys().next().value)
  }
  // Every EventSource holds one of the six HTTP/1.1 connection slots that the
  // whole same-origin page shares with media Range requests. Keep at most the
  // local hub (directory, watches, Desktop-wide partner notices) plus the
  // currently viewed SSH/device Host, and close a Host as soon as the view
  // leaves it instead of accumulating one stream per Host ever visited.
  const wanted = () => {
    const current = transport.current
    return current === 'local' || current == null ? ['local'] : ['local', current]
  }
  const connectionOf = () => streams.get(transport.current ?? 'local')?.state ?? connection
  const emitState = host => {
    connection = connectionOf()
    publish()
    for (const fn of stateListeners) try { fn(host, streams.get(host)?.state ?? 'closed') } catch {}
  }
  const dispatch = (set, host, event) => {
    let data
    try { data = JSON.parse(event.data) } catch { return }
    if (!data || typeof data !== 'object') return
    for (const fn of set) try { fn(host, data) } catch {}
  }
  const open = host => {
    const events = new env.EventSource(transport.path('/api/kode/notifications', host))
    const entry = { events, state: 'connecting', features: new Set() }
    const live = () => streams.get(host) === entry
    events.onopen = () => { if (!live()) return; entry.state = 'connected'; emitState(host) }
    events.onerror = () => {
      if (!live()) return
      entry.features.clear()
      entry.state = events.readyState === 2 ? 'closed' : 'reconnecting'
      emitState(host)
    }
    events.onmessage = event => { if (!live()) return; try { receive(host, JSON.parse(event.data)) } catch (error) { deliveryError = true; publish(); ctx.logger?.warn?.('会话通知处理失败：%s', error.message) } }
    // Named events never reach `onmessage`, so older clients ignore them.
    events.addEventListener?.('kode_capabilities', event => {
      if (!live()) return
      let features
      try { features = JSON.parse(event.data)?.features } catch {}
      entry.features = new Set(Array.isArray(features) ? features.filter(item => typeof item === 'string') : [])
      if (entry.state !== 'connected') entry.state = 'connected'
      emitState(host)
    })
    for (const [name, set] of namedListeners) events.addEventListener?.(name, event => { if (live()) dispatch(set, host, event) })
    const dispatchPa = (fallbackEvent, event) => {
      if (!live()) return
      let data
      try { data = JSON.parse(event.data) } catch { data = {} }
      const payload = data && typeof data === 'object'
        ? (typeof data.event === 'string' && data.event ? data : { ...data, event: fallbackEvent })
        : { event: fallbackEvent }
      for (const fn of paListeners) try { fn(host, payload) } catch {}
    }
    for (const name of ['pa_event', 'pa.updated', 'pa.notification', 'pa.revision']) {
      events.addEventListener?.(name, event => dispatchPa(name === 'pa_event' ? 'pa.updated' : name, event))
    }
    streams.set(host, entry)
  }
  const connect = () => {
    if (transport.getSnapshot().switching || !env.EventSource) return
    const keep = new Set(wanted())
    for (const [host, entry] of streams) {
      if (keep.has(host) && entry.events.readyState !== 2) continue
      streams.delete(host)
      entry.events.close()
      emitState(host)
    }
    for (const host of keep) if (!streams.has(host)) open(host)
    const next = connectionOf()
    if (next !== connection) { connection = next; publish() }
  }
  const named = set => fn => { set.add(fn); return () => set.delete(fn) }
  const service = {
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) }, getSnapshot: () => snapshot,
    onRuntimesChanged: fn => { runtimeListeners.add(fn); return () => runtimeListeners.delete(fn) },
    onBotNotifications: fn => { botListeners.add(fn); return () => botListeners.delete(fn) },
    /** `fn(host, payload)` for real-time PA SSE events (`pa.updated`, `pa.notification`, `pa.revision`, `pa.*`). */
    onPaEvents: fn => { paListeners.add(fn); return () => paListeners.delete(fn) },
    /** `fn(host, event)` for pending interaction add/update/resolve events. */
    onPendingChanged: fn => { pendingListeners.add(fn); return () => pendingListeners.delete(fn) },
    /** `fn(host, { revision })`; revision 0 marks a fresh connection to that Host. */
    onDirectoryChanged: named(namedListeners.get('directory_changed')),
    /** `fn(host, { revision })` when the partner watch/run/task board changes. */
    onWatchesChanged: named(namedListeners.get('watches_changed')),
    /** `fn(host, { sessionId, clientId })`: a sidebar browser command is waiting. */
    onBrowserAgentCommand: named(namedListeners.get('browser_agent_command')),
    /** `fn(host, { sessionId, code, url, requestedUrl, loginHost, ephemeral })`: a background browser needs sign-in or captcha verification. */
    onBrowserAuthRequired: named(namedListeners.get('browser_auth_required')),
    /** `fn(host, state)` whenever a Host stream opens, drops, closes or announces its features. */
    onStreamState: fn => { stateListeners.add(fn); return () => stateListeners.delete(fn) },
    streamState: (host = 'local') => streams.get(host)?.state ?? 'closed',
    /** True only while the Host stream is open and its server announced the feature. */
    supports: (host, feature) => { const entry = streams.get(host ?? 'local'); return entry?.state === 'connected' && entry.features.has(feature) },
    update(patch) {
      for (const key of ['completed', 'waiting', 'silentSubsessions']) if (typeof patch?.[key] === 'boolean') preferences[key] = patch[key]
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
  const stopNativeClicks = env.kodeDesktop?.onNotificationClick?.(key => shown.get(key)?.notification.onclick?.())
  connect()
  const unsubscribe = transport.subscribe(connect)
  const onFocus = () => publish()
  env.window.addEventListener('focus', onFocus)
  ctx.provide('kodeNotifications', service)
  ctx.effect(() => () => { stopNativeClicks?.(); unsubscribe(); env.window.removeEventListener('focus', onFocus); for (const entry of streams.values()) entry.events.close(); streams.clear(); for (const key of shown.keys()) close(key); listeners.clear(); runtimeListeners.clear(); botListeners.clear(); paListeners.clear(); stateListeners.clear(); pendingListeners.clear(); for (const set of namedListeners.values()) set.clear() }, 'kode.notifications')
  return service
}
