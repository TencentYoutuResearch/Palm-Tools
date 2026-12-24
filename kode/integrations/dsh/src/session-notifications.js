import { admitHostRequest } from './host-admission.js'
/** Live owner-only attention events. Never replay historical turns as new notifications. */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import { readSessionTree, resolveSessionRoute } from './messaging-api.js'
import { clipNotificationText, sessionNoticeSubtitle } from '../packages/transport/notifications.js'

const BOARD = '/api/v1/messaging/workbench/watches'

async function followBotNotifications(backend, receive, signal, logger) {
  const path = '/api/v1/messaging/extensions/ui/stream'
  let retry = 1000
  while (!signal.aborted) {
    try {
      const body = await backend.stream(path, signal)
      for await (const frame of body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 256 * 1024 }))) {
        if (!['notify', 'notification-close', 'bot-notifications-updated', 'bot-notifications-snapshot', 'stream.missed'].includes(frame.event)) continue
        try { receive(JSON.parse(frame.data), frame.event) } catch (error) {
          logger?.debug?.('Kode notification frame ignored: %s', error.message)
        }
        retry = 1000
      }
    } catch (error) {
      if (!signal.aborted) logger?.debug?.('Kode notification feed unavailable: %s', error.message)
    }
    await delay(retry, undefined, { signal, ref: false }).catch(() => {})
    retry = Math.min(retry * 2, 30_000)
  }
}

/** This endpoint always operates on the local Desktop Host, independent of the viewed SSH Host. */
export function registerNotificationSettings(ctx, { platform = process.platform, open = promisify(execFile) } = {}) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/notification-settings', async handler(req, res, peer) {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (req.method !== 'POST') return send(405, { error: 'POST required' })
    if (platform !== 'darwin') return send(400, { error: '请在当前设备的系统设置中管理通知权限。' })
    try {
      await open('/usr/bin/open', ['x-apple.systempreferences:com.apple.Notifications-Settings.extension'], { timeout: 5000 })
      return send(200, { opened: true })
    } catch { return send(503, { error: '无法打开系统设置，请手动打开“系统设置 → 通知”。' }) }
  } })
}
export function registerSessionNotifications(ctx, { waitMs = 250, backend = null, browserAgent = null, boardWatch = false, boardThrottleMs = 250, deliverActivity = null, isActivityViewing = null } = {}) {
  const streams = new Set(), pending = new Map(), recent = [], timers = new Set(), finished = new WeakMap()
  const stop = new AbortController(), seenBotNotices = new Set()
  let unreadByBot = null
  let sequence = 0, closed = false
  const boot = randomUUID()
  const registered = agent => agent && ctx.agents.get(agent.id) === agent
  let treeRead
  const readLinks = () => {
    if (!backend?.call) return []
    // Share in-flight reads across notices and read fresh links on the next event.
    return treeRead ??= readSessionTree(ctx, backend, undefined, { source: 'notifications:session-tree' })
      .catch(error => { ctx.logger?.debug?.('Kode notification session tree unavailable: %s', error.message); return [] })
      .finally(() => { treeRead = undefined })
  }
  // Keep the legacy sessionId on the triggering session. Clicks use targetSessionId.
  const sessionFields = async agent => ({ sessionId: agent.id, ...await resolveSessionRoute(ctx, agent.id, readLinks) })
  const send = (res, data, id) => res.write(`${id ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`)
  // Named events reach only clients that subscribe to them; older clients'
  // `onmessage` handlers never see them.
  const sendNamed = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  const broadcastNamed = (event, data) => {
    for (const res of streams) {
      try { if (!sendNamed(res, event, data)) res.end() } catch { streams.delete(res); res.end() }
    }
  }
  const broadcast = (data, id) => {
    for (const res of streams) {
      try { if (!send(res, data, id)) res.end() } catch { streams.delete(res); res.end() }
    }
  }
  const publish = data => {
    if (closed) return
    const item = { data, cursor: `${boot}:${++sequence}` }
    recent.push(item); if (recent.length > 128) recent.shift()
    broadcast(data, item.cursor)
    return item
  }
  const receiveBotNotification = (data, event) => {
    if (closed) return
    const snapshot = event === 'stream.missed' ? data?.snapshot?.notification_unread : data?.unread_by_bot
    if (snapshot && typeof snapshot === 'object') {
      unreadByBot = new Map(Object.entries(snapshot))
      broadcast({ kind: 'bot-notifications-snapshot', unread_by_bot: snapshot })
      return
    }
    if (data?.extension !== 'kode' || typeof data.bot !== 'string') return
    if (event === 'bot-notifications-updated' && Number.isSafeInteger(data.notification_unread)) {
      if (data.notification_unread === 0) unreadByBot?.delete(data.bot)
      else unreadByBot?.set(data.bot, data.notification_unread)
      broadcast({ kind: event, bot: data.bot, notification_unread: data.notification_unread })
    }
    const group = `bot:${data.bot}`
    if (event === 'notification-close') {
      if (data.group === group && (!Object.hasOwn(data, 'target_id') || typeof data.target_id === 'string' && data.target_id.trim())) {
        publish({ kind: event, group, ...(Object.hasOwn(data, 'target_id') ? { target_id: data.target_id } : {}) })
      }
      return
    }
    if (event !== 'notify' || typeof data.title !== 'string' || typeof data.body !== 'string') return
    const noticeKind = data.notification_kind ?? (data.id?.startsWith?.('digest-') || data.notification_id?.startsWith?.('digest-') ? 'digest'
      : data.desktop_only ? 'report' : undefined)
    const stableKey = data.turn_id ?? data.key ?? data.seq
    const id = data.id ?? data.notification_id ?? (stableKey == null ? null
      : noticeKind === 'digest' ? `digest-${data.bot}-${stableKey}` : noticeKind === 'report' ? `report:${data.bot}:${stableKey}` : null)
    if (typeof id !== 'string' || !id) return
    const seenKey = `${data.bot}:${data.notification_id ?? id}`
    const seen = seenBotNotices.delete(seenKey)
    seenBotNotices.add(seenKey)
    if (seenBotNotices.size > 512) seenBotNotices.delete(seenBotNotices.values().next().value)
    if (seen) return
    const { bot, bot_name, avatar, bot_agent_type, severity, subtitle, notification_id, source_session_id, desktop_only } = data
    const body_plain = clipNotificationText(typeof data.body_plain === 'string' ? data.body_plain : data.body, 220)
    publish({ kind: 'bot-notice', id, key: id, group, bot, bot_name, avatar, bot_agent_type, severity, subtitle,
      session_id: data.session_id ?? null, source_session_id, notification_id, notification_kind: noticeKind,
      desktop_only, title: data.title, body: data.body, body_plain, silent: data.silent === true })
  }
  if (backend) void followBotNotifications(backend, receiveBotNotification, stop.signal, ctx.logger)
  // One Node-side long poll on the bridge board replaces a 40 s blocking
  // browser `fetch` per window: it runs only while a notification stream is
  // open and fans `watches_changed` out over the stream the page already holds.
  const boardEnabled = Boolean(boardWatch && backend?.call)
  let boardRevision, boardLoop, boardTimer, boardEmitted = 0, boardSent
  const emitBoard = () => {
    if (closed || boardRevision === undefined || boardRevision === boardSent || boardTimer) return
    const wait = boardEmitted + boardThrottleMs - Date.now()
    if (wait > 0) {
      boardTimer = setTimeout(() => { boardTimer = undefined; emitBoard() }, wait)
      boardTimer.unref?.()
      return
    }
    boardEmitted = Date.now(); boardSent = boardRevision
    broadcastNamed('watches_changed', { revision: boardRevision })
  }
  const followBoard = () => {
    if (!boardEnabled || boardLoop || closed) return
    const lifetime = new AbortController()
    const signal = AbortSignal.any([stop.signal, lifetime.signal])
    boardLoop = lifetime
    void (async () => {
      let retry = 1000
      while (!signal.aborted && streams.size) {
        try {
          const path = boardRevision === undefined ? BOARD : `${BOARD}?after=${boardRevision}`
          const value = await backend.call(path, undefined, signal)
          if (!Number.isSafeInteger(value?.revision)) throw new Error('board revision unavailable')
          retry = 1000
          if (value.revision !== boardRevision) { boardRevision = value.revision; emitBoard() }
        } catch (error) {
          if (signal.aborted) break
          ctx.logger?.debug?.('Kode board feed unavailable: %s', error.message)
          await delay(retry, undefined, { signal, ref: false }).catch(() => {})
          retry = Math.min(retry * 2, 30_000)
        }
      }
    })().finally(() => { if (boardLoop === lifetime) boardLoop = undefined })
  }
  const features = ['directory_changed', ...(browserAgent?.onWake ? ['browser_agent_command'] : []), ...(boardEnabled ? ['watches_changed'] : [])]
  const stopWake = browserAgent?.onWake?.(({ sessionId, clientId }) => {
    // A wake-up signal only: the command itself stays in the broker until the
    // owning renderer polls for it with its own client ID.
    if (!closed) broadcastNamed('browser_agent_command', { sessionId, clientId })
  })
  const notice = (kind, fields, agent, key) => ({ kind, ...fields, key, id: key,
    title: clipNotificationText(String(ctx.get?.('sessionTitle')?.get(agent.session)?.title ?? agent.session.header.title ?? '').trim() || '未命名会话', 80),
    subtitle: sessionNoticeSubtitle[kind], silent: false })
  const disposers = [
    ctx.on('session/event', (session, event) => {
      if (!['turn/start', 'turn/end'].includes(event.type)) return
      const agent = ctx.agents.get(session.id)
      if (!registered(agent)) return
      if (event.type === 'turn/end' && event.data.reason?.kind === 'completed') finished.set(agent, event)
      else finished.delete(agent)
    }),
    ctx.on('agent/status', async ({ agent, status }) => {
      if (status !== 'idle') return
      const event = finished.get(agent); finished.delete(agent)
      if (!event || !registered(agent) || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return
      const fields = await sessionFields(agent)
      if (!registered(agent)) return
      const published = notice('completed', fields, agent, `${agent.id}:${event.seq}`)
      publish(published)
      const target = fields.targetSessionId ?? fields.rootSessionId ?? fields.sessionId ?? agent.id
      const viewed = Boolean(isActivityViewing?.(agent.id) || isActivityViewing?.(target))
      if (deliverActivity && !viewed) {
        void deliverActivity({
          schemaVersion: 1,
          kind: 'session_completed',
          source: { type: 'session', id: target, label: '会话' },
          subjectKey: `session:${target}`,
          dedupeKey: `session-completed:${agent.id}:${event.seq}`,
          title: published.title,
          body: '本轮已完成',
          severity: 'info',
          createdAt: Date.now(),
          deepLink: {
            type: 'session',
            entry: 'session',
            sessionId: fields.sessionId ?? agent.id,
            targetSessionId: target,
          },
          systemNotification: { eligible: true, reason: 'session-completed' },
        }).catch(error => ctx.logger?.debug?.('Kode activity completion notice unavailable: %s', error.message))
      }
    }),
    ctx.on('kode/runtimes-changed', () => {
      if (!closed) broadcast({ kind: 'runtimes-changed' })
    }),
    // Mirrors `/api/kode/runtimes` (kept for older clients and SSH portals) so a
    // window needs only this one stream for directory invalidations.
    ctx.on('kode/directory-changed', revision => {
      if (!closed && Number.isSafeInteger(revision)) broadcastNamed('directory_changed', { revision })
    }),
  ]
  for (const [event, kind] of [['user-questions/request', 'question'], ['approval/request', 'approval'], ['plan-review/request', 'plan-review']]) {
    disposers.push(ctx.on(event, async (request, next) => {
      if (!registered(request.agent) || request.signal?.aborted) return next()
      const agent = request.agent, key = randomUUID()
      let settled = false, fields
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer); timers.delete(timer); request.signal?.removeEventListener('abort', finish)
        if (fields) { pending.delete(key); publish({ kind: 'resolved', ...fields, key, id: key }) }
      }
      const timer = setTimeout(async () => {
        timers.delete(timer)
        if (closed || settled || !registered(agent)) return
        const route = await sessionFields(agent)
        if (closed || settled || !registered(agent)) return
        fields = route
        pending.set(key, publish(notice(kind, fields, agent, key)))
      }, waitMs)
      timers.add(timer); request.signal?.addEventListener('abort', finish, { once: true })
      try { return await next() } finally { finish() }
    }, { prepend: true }))
  }
  const route = ctx.webServer.register({ kind: 'exact', path: '/api/kode/notifications', handler(req, res, peer) {
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') { res.writeHead(403); res.end(); return }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    res.flushHeaders?.()
    streams.add(res)
    sendNamed(res, 'kode_capabilities', { features })
    sendNamed(res, 'directory_changed', { revision: 0 })
    if (boardRevision !== undefined) sendNamed(res, 'watches_changed', { revision: boardRevision })
    followBoard()
    const last = recent.findIndex(item => item.cursor === req.headers['last-event-id'])
    const replay = last >= 0 ? recent.slice(last + 1) : [...pending.values()]
    for (const item of replay) send(res, item.data, item.cursor)
    if (unreadByBot) send(res, { kind: 'bot-notifications-snapshot', unread_by_bot: Object.fromEntries(unreadByBot) })
    res.write(': connected\n\n')
    const heartbeat = setInterval(() => { if (!res.write(': keep-alive\n\n')) res.end() }, 15000)
    res.on('close', () => {
      clearInterval(heartbeat); streams.delete(res)
      if (!streams.size) { boardLoop?.abort(); boardLoop = undefined }
    })
  } })
  const dispose = () => {
    closed = true; stop.abort(); route(); stopWake?.(); boardLoop?.abort(); clearTimeout(boardTimer); for (const dispose of disposers) dispose()
    for (const timer of timers) clearTimeout(timer)
    for (const res of streams) res.end()
    pending.clear(); recent.length = 0
  }
  // Activity Center reads the same pending interaction set the session rail shows.
  dispose.activityPending = () => [...pending.values()].map(item => item.data)
  // Activity ledger mutations share the existing board-change SSE to refresh open windows.
  dispose.activityChanged = () => { if (!closed) broadcastNamed('watches_changed', { revision: boardRevision ?? Date.now() }) }
  return dispose
}
