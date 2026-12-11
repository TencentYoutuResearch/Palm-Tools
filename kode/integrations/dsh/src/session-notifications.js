import { admitHostRequest } from './host-admission.js'
/** Live owner-only attention events. Never replay historical turns as new notifications. */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { EventSourceParserStream } from 'eventsource-parser/stream'

async function followBotNotifications(backend, receive, signal, logger) {
  const path = '/api/v1/messaging/extensions/ui/stream'
  let retry = 1000
  while (!signal.aborted) {
    try {
      const body = await backend.stream(path, signal)
      for await (const frame of body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 256 * 1024 }))) {
        if (!['notify', 'bot-notifications-updated', 'bot-notifications-snapshot', 'stream.missed'].includes(frame.event)) continue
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
export function registerSessionNotifications(ctx, { waitMs = 250, backend = null } = {}) {
  const streams = new Set(), pending = new Map(), recent = [], timers = new Set(), finished = new WeakMap()
  const stop = new AbortController(), seenBotNotices = new Set()
  let unreadByBot = null
  let sequence = 0, closed = false
  const boot = randomUUID()
  const root = agent => agent && ctx.agents.get(agent.id) === agent && (!ctx.agents.roots || ctx.agents.roots().some(row => row.id === agent.id))
  const send = (res, data, id) => res.write(`${id ? `id: ${id}\n` : ''}data: ${JSON.stringify(data)}\n\n`)
  const broadcast = (data, id) => {
    for (const res of streams) {
      try { if (!send(res, data, id)) res.end() } catch { streams.delete(res); res.end() }
    }
  }
  const publish = data => {
    if (closed) return
    const item = { ...data, id: `${boot}:${++sequence}` }
    recent.push(item); if (recent.length > 128) recent.shift()
    broadcast(item, item.id)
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
    if (event !== 'notify' || typeof data.notification_id !== 'string' || typeof data.title !== 'string' || typeof data.body !== 'string') return
    if (seenBotNotices.has(data.notification_id)) return
    seenBotNotices.add(data.notification_id)
    if (seenBotNotices.size > 512) seenBotNotices.delete(seenBotNotices.values().next().value)
    publish({ kind: 'bot-notice', key: data.notification_id, bot: data.bot, session_id: data.session_id ?? null,
      notification_id: data.notification_id, title: data.title, body: data.body })
  }
  if (backend) void followBotNotifications(backend, receiveBotNotification, stop.signal, ctx.logger)
  const title = agent => String(ctx.get?.('sessionTitle')?.get(agent.session)?.title ?? agent.session.header.title ?? '未命名会话').slice(0, 160)
  const disposers = [
    ctx.on('session/event', (session, event) => {
      if (!['turn/start', 'turn/end'].includes(event.type)) return
      const agent = ctx.agents.get(session.id)
      if (!root(agent)) return
      if (event.type === 'turn/end' && event.data.reason?.kind === 'completed') finished.set(agent, event)
      else finished.delete(agent)
    }),
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      const event = finished.get(agent); finished.delete(agent)
      if (event && root(agent) && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length) publish({ kind: 'completed', sessionId: agent.id, title: title(agent), key: `${agent.id}:${event.seq}` })
    }),
    ctx.on('kode/runtimes-changed', () => {
      if (!closed) broadcast({ kind: 'runtimes-changed' })
    }),
  ]
  for (const [event, kind] of [['user-questions/request', 'question'], ['approval/request', 'approval']]) {
    disposers.push(ctx.on(event, async (request, next) => {
      if (!root(request.agent) || request.signal?.aborted) return next()
      const agent = request.agent, key = randomUUID()
      let emitted = false
      const finish = () => {
        clearTimeout(timer); timers.delete(timer); request.signal?.removeEventListener('abort', finish)
        if (emitted) { emitted = false; pending.delete(key); publish({ kind: 'resolved', sessionId: agent.id, key }) }
      }
      const timer = setTimeout(() => {
        timers.delete(timer)
        if (closed || request.signal?.aborted || !root(agent)) return
        emitted = true
        const data = { kind, sessionId: agent.id, title: title(agent), key }
        pending.set(key, publish(data))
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
    const last = recent.findIndex(item => item.id === req.headers['last-event-id'])
    const replay = last >= 0 ? recent.slice(last + 1) : [...pending.values()]
    for (const item of replay) send(res, item, item.id)
    if (unreadByBot) send(res, { kind: 'bot-notifications-snapshot', unread_by_bot: Object.fromEntries(unreadByBot) })
    res.write(': connected\n\n')
    const heartbeat = setInterval(() => { if (!res.write(': keep-alive\n\n')) res.end() }, 15000)
    res.on('close', () => { clearInterval(heartbeat); streams.delete(res) })
  } })
  return () => {
    closed = true; stop.abort(); route(); for (const dispose of disposers) dispose()
    for (const timer of timers) clearTimeout(timer)
    for (const res of streams) res.end()
    pending.clear(); recent.length = 0
  }
}
