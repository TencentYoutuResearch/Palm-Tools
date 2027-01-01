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
const BOTS = '/api/v1/messaging/workbench/bots'
const WORKSPACES = '/api/v1/messaging/workbench/workspaces'
const RUNTIME_SESSIONS = '/api/v1/messaging/runtime/sessions?runtime=dsh'
const RESOLVED_RETAIN_MS = 24 * 3600 * 1000
const MAX_RECENT_RESOLVED = 50
const PARTNER_AUTH_ROUTE_TIMEOUT_MS = 750

/** Internal marker attached only by `resolvePartnerBrowserAuthRoute` so external/spoofed
 * `partnerRoute: true` fields are never trusted without Host re-verification. */
export const VERIFIED_PARTNER_AUTH_ROUTE = Symbol('kode.verifiedPartnerAuthRoute')

function boundedAuthLookup(read, ms = PARTNER_AUTH_ROUTE_TIMEOUT_MS) {
  return new Promise(resolve => {
    let settled = false
    const done = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => done(null), ms)
    timer.unref?.()
    Promise.resolve().then(read).then(done, () => done(null))
  })
}

function sanitizeAuthEventBase(data) {
  const { sessionId, code, url, requestedUrl, loginHost, ephemeral } = data
  return { sessionId, code, url, requestedUrl, loginHost, ephemeral }
}

function botMainSessionId(bot) {
  const main = bot?.main_session
  if (main && typeof main.session_id === 'string' && main.session_id.trim() && (!main.runtime || main.runtime === 'dsh')) {
    return main.session_id.trim()
  }
  if (typeof bot?.main_session_id === 'string' && bot.main_session_id.trim()) return bot.main_session_id.trim()
  return null
}

function sessionObjectOf(ctx, sessionId) {
  return ctx?.agents?.get?.(sessionId)?.session ?? ctx?.get?.('sessions')?.get?.(sessionId) ?? ctx?.sessions?.get?.(sessionId)
}

function collectLiveSessionState(ctx, runtimeSessions) {
  const liveIds = new Set()
  const exitedIds = new Set()
  const dshIdByAlias = new Map()
  const registerLive = id => {
    if (typeof id === 'string' && id.trim()) liveIds.add(id.trim())
  }
  const agents = ctx?.agents
  if (agents && typeof agents.list === 'function') {
    for (const agent of agents.list()) {
      if (agent?.id) registerLive(String(agent.id))
    }
  }
  const sessions = ctx?.get?.('sessions') ?? ctx?.sessions
  if (sessions && typeof sessions.list === 'function') {
    for (const row of sessions.list()) {
      const id = typeof row === 'string' ? row : row?.id
      if (id) registerLive(String(id))
    }
  }
  const bindings = ctx?.get?.('kodeAgents')?.bindings
  if (bindings && typeof bindings.entries === 'function') {
    for (const [sid, binding] of bindings.entries()) {
      const threadId = typeof binding?.threadId === 'string' ? binding.threadId.trim() : ''
      if (threadId && sid) dshIdByAlias.set(threadId, String(sid))
    }
  }
  if (Array.isArray(runtimeSessions)) {
    for (const row of runtimeSessions) {
      if (!row || typeof row !== 'object') continue
      const isDsh = !row.runtime || row.runtime === 'dsh'
      const dshId = isDsh && typeof row.runtime_session_id === 'string' && row.runtime_session_id.trim()
        ? row.runtime_session_id.trim()
        : (isDsh && typeof row.session_uuid === 'string' && row.session_uuid.trim() ? row.session_uuid.trim() : '')
      if (!dshId) continue
      if (row.status === 'exited') {
        exitedIds.add(dshId)
      } else {
        liveIds.add(dshId)
        if (typeof row.session_uuid === 'string' && row.session_uuid.trim()) {
          dshIdByAlias.set(row.session_uuid.trim(), dshId)
        }
      }
    }
  }
  return { liveIds, exitedIds, dshIdByAlias }
}

function selectLiveBotTarget(ctx, entry, { sourceSessionId, archived, liveIds, exitedIds, dshIdByAlias, preferredIds = [] }) {
  const isLive = id => liveIds.has(id) || Boolean(sessionObjectOf(ctx, id))
  const usable = id => Boolean(id && id !== sourceSessionId && !archived.has(id) && !exitedIds.has(id))
  const resolveAlias = raw => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id) return null
    return dshIdByAlias.get(id) ?? id
  }

  // 1. Prefer verified live ancestor IDs (e.g. rootSessionId / parentSessionId) that matched this bot.
  for (const preferred of preferredIds) {
    const resolved = resolveAlias(preferred)
    if (usable(resolved) && isLive(resolved)) return resolved
  }

  // 2. Otherwise prefer any live, non-archived candidate among mainId and main_aliases.
  const orderedCandidates = []
  const seen = new Set()
  const addCandidate = raw => {
    const resolved = resolveAlias(raw)
    if (!resolved || seen.has(resolved)) return
    seen.add(resolved)
    orderedCandidates.push(resolved)
  }
  for (const preferred of preferredIds) addCandidate(preferred)
  if (entry.mainId) addCandidate(entry.mainId)
  for (const alias of entry.aliasList) addCandidate(alias)

  for (const candidate of orderedCandidates) {
    if (usable(candidate) && isLive(candidate)) return candidate
  }

  // 3. Cold-session fallback: only if mainId (or preferred) is neither archived nor known exited.
  for (const preferred of preferredIds) {
    const resolved = resolveAlias(preferred)
    if (usable(resolved)) return resolved
  }
  if (entry.mainId && usable(entry.mainId)) return entry.mainId
  return null
}

function botRuntimeRecordOf(session) {
  const events = session?.snapshotEvents?.()
  if (!Array.isArray(events)) return null
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'plugin:kode/bot-runtime' && events[i]?.data && typeof events[i].data === 'object') {
      return events[i].data
    }
  }
  return null
}

function threadIdOf(ctx, sessionId) {
  const bindings = ctx?.get?.('kodeAgents')?.bindings
  const threadId = bindings?.get?.(sessionId)?.threadId
  return typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null
}

function authSourceTitle(ctx, sourceSessionId, links) {
  const session = sessionObjectOf(ctx, sourceSessionId)
  const projected = ctx?.get?.('sessionProjections')?.stateOf?.(session, 'title')
  const fromTitleService = ctx?.get?.('sessionTitle')?.get?.(session)?.title
  const fromHeader = session?.header?.title
  const fromLink = Array.isArray(links) ? links.find(link => String(link?.child ?? '') === sourceSessionId)?.title : undefined
  const raw = [projected, fromTitleService, fromHeader, fromLink].find(value => typeof value === 'string' && value.trim())
  return clipNotificationText(String(raw ?? '').trim() || '未命名会话', 80)
}

/**
 * Fail-closed partner parent-child route resolver for background browser auth challenges.
 * Never routes `ephemeral !== false` events or ordinary non-partner child sessions.
 */
export async function resolvePartnerBrowserAuthRoute(ctx, data, { readLinks, readRoster, readArchived, readRuntimeSessions, timeoutMs = PARTNER_AUTH_ROUTE_TIMEOUT_MS } = {}) {
  if (!data || typeof data !== 'object' || data.ephemeral !== false) return null
  const sourceSessionId = typeof data.sessionId === 'string' && data.sessionId.trim() ? data.sessionId.trim() : ''
  if (!sourceSessionId || typeof readRoster !== 'function') return null

  const linksPromise = typeof readLinks === 'function'
    ? boundedAuthLookup(() => readLinks(), timeoutMs).then(value => Array.isArray(value) ? value : [])
    : Promise.resolve([])
  const rosterPromise = boundedAuthLookup(() => readRoster(), timeoutMs)
  const archivedPromise = typeof readArchived === 'function'
    ? boundedAuthLookup(() => readArchived(), timeoutMs)
    : Promise.resolve([])
  const runtimePromise = typeof readRuntimeSessions === 'function'
    ? boundedAuthLookup(() => readRuntimeSessions(), timeoutMs)
    : Promise.resolve([])
  const [links, roster, archivedIds, runtimeSessions] = await Promise.all([linksPromise, rosterPromise, archivedPromise, runtimePromise])
  if (!roster || !Array.isArray(roster.bots) || !roster.bots.length) return null
  // Fail-closed: if archive projection or runtime session status was requested and failed/timed out, never cross-route.
  if (typeof readArchived === 'function' && !Array.isArray(archivedIds)) return null
  if (typeof readRuntimeSessions === 'function' && !Array.isArray(runtimeSessions)) return null

  const archived = new Set((archivedIds ?? []).map(String))
  const { liveIds, exitedIds, dshIdByAlias } = collectLiveSessionState(ctx, runtimeSessions)
  const safeReadLinks = async () => links
  const baseRoute = await resolveSessionRoute(ctx, sourceSessionId, safeReadLinks).catch(() => ({
    sourceSessionId, parentSessionId: null, rootSessionId: sourceSessionId, targetSessionId: sourceSessionId,
  }))
  const sourceSession = sessionObjectOf(ctx, sourceSessionId)
  const runtimeRecord = botRuntimeRecordOf(sourceSession)

  let parentSessionId = baseRoute.parentSessionId ?? null
  let rootSessionId = baseRoute.rootSessionId ?? sourceSessionId
  if (!parentSessionId && runtimeRecord?.child === true && typeof runtimeRecord.parent === 'string' && runtimeRecord.parent.trim() && runtimeRecord.parent.trim() !== sourceSessionId) {
    parentSessionId = runtimeRecord.parent.trim()
    const parentRoute = await resolveSessionRoute(ctx, parentSessionId, safeReadLinks).catch(() => ({ rootSessionId: parentSessionId }))
    rootSessionId = parentRoute.rootSessionId ?? parentSessionId
  }

  const botAliases = new Map()
  for (const bot of roster.bots) {
    const mainId = botMainSessionId(bot)
    const rawAliases = Array.isArray(roster.main_aliases?.[bot.id]) ? roster.main_aliases[bot.id] : []
    const aliasList = [
      ...rawAliases,
      ...(mainId ? [threadIdOf(ctx, mainId)] : []),
    ].filter(Boolean).map(String)
    const aliases = new Set([mainId, ...aliasList].filter(Boolean).map(String))
    botAliases.set(bot.id, { bot, mainId, aliasList, aliases })
  }

  const sourceKeys = [sourceSessionId, threadIdOf(ctx, sourceSessionId)].filter(Boolean).map(String)
  // If the triggering session is itself a partner main session, keep normal self-session handling.
  for (const { aliases } of botAliases.values()) {
    if (sourceKeys.some(key => aliases.has(key))) return null
  }

  let matchedBot = null
  let targetSessionId = null

  // Path 1: verified parent-child chain via resolveSessionRoute() / bot-runtime parent.
  if (rootSessionId && rootSessionId !== sourceSessionId) {
    const rootKeys = [rootSessionId, threadIdOf(ctx, rootSessionId)].filter(Boolean).map(String)
    const parentKeys = parentSessionId && parentSessionId !== sourceSessionId
      ? [parentSessionId, threadIdOf(ctx, parentSessionId)].filter(Boolean).map(String)
      : []
    for (const entry of botAliases.values()) {
      const rootMatched = rootKeys.some(key => entry.aliases.has(key))
      const parentMatched = !rootMatched && parentKeys.some(key => entry.aliases.has(key))
      if (!rootMatched && !parentMatched) continue
      const preferredIds = rootMatched
        ? [rootSessionId, ...(parentSessionId && parentSessionId !== rootSessionId ? [parentSessionId] : [])]
        : [parentSessionId]
      const candidate = selectLiveBotTarget(ctx, entry, {
        sourceSessionId, archived, liveIds, exitedIds, dshIdByAlias, preferredIds,
      })
      if (candidate) {
        matchedBot = entry.bot
        targetSessionId = candidate
        break
      }
    }
  }

  // Path 2: partner main fallback for child sessions explicitly adopted or tagged via bot-runtime.
  if (!matchedBot) {
    const adoptedMap = { ...(roster.adopted ?? {}), ...(roster.adopted_aliases ?? {}) }
    const adoptedBotId = sourceKeys.map(key => adoptedMap[key]).find(id => typeof id === 'string' && botAliases.has(id))
    const runtimeBotId = runtimeRecord?.child === true && typeof runtimeRecord.botId === 'string' && botAliases.has(runtimeRecord.botId)
      ? runtimeRecord.botId
      : null
    const listedBotId = roster.bots.find(bot => Array.isArray(bot.sessions) && bot.sessions.some(row => String(row?.id ?? '') === sourceSessionId))?.id ?? null
    const candidateBotId = adoptedBotId ?? runtimeBotId ?? listedBotId
    if (candidateBotId) {
      const entry = botAliases.get(candidateBotId)
      const candidate = entry
        ? selectLiveBotTarget(ctx, entry, { sourceSessionId, archived, liveIds, exitedIds, dshIdByAlias })
        : null
      if (candidate) {
        matchedBot = entry.bot
        targetSessionId = candidate
      }
    }
  }

  if (!matchedBot || !targetSessionId || targetSessionId === sourceSessionId) return null

  const resolved = {
    sourceSessionId,
    sourceTitle: authSourceTitle(ctx, sourceSessionId, links),
    parentSessionId: parentSessionId ?? targetSessionId,
    rootSessionId: targetSessionId,
    targetSessionId,
    botId: matchedBot.id,
    ...(typeof matchedBot.name === 'string' && matchedBot.name.trim() ? { botName: clipNotificationText(matchedBot.name.trim(), 80) } : {}),
    partnerRoute: true,
  }
  Object.defineProperty(resolved, VERIFIED_PARTNER_AUTH_ROUTE, { value: true, enumerable: false })
  return resolved
}

export function createPartnerBrowserAuthResolver(ctx, backend) {
  let treeRead
  let rosterRead
  let archivedRead
  let runtimeRead
  const readLinks = () => {
    if (!backend?.call) return []
    return treeRead ??= readSessionTree(ctx, backend, undefined, { source: 'notifications:browser-auth-tree' })
      .catch(error => { ctx?.logger?.debug?.('Kode browser auth session tree unavailable: %s', error.message); return [] })
      .finally(() => { treeRead = undefined })
  }
  const readRoster = () => {
    if (!backend?.call) return null
    return rosterRead ??= backend.call(BOTS)
      .catch(error => { ctx?.logger?.debug?.('Kode browser auth roster unavailable: %s', error.message); return null })
      .finally(() => { rosterRead = undefined })
  }
  const readArchived = () => {
    if (!backend?.call) return null
    return archivedRead ??= backend.call(WORKSPACES, { action: 'archive-projection' })
      .then(value => Array.isArray(value?.archived_session_ids) ? value.archived_session_ids : null)
      .catch(error => { ctx?.logger?.debug?.('Kode browser auth archive projection unavailable: %s', error.message); return null })
      .finally(() => { archivedRead = undefined })
  }
  const readRuntimeSessions = () => {
    if (!backend?.call) return null
    return runtimeRead ??= backend.call(RUNTIME_SESSIONS)
      .then(value => Array.isArray(value?.sessions) ? value.sessions : null)
      .catch(error => { ctx?.logger?.debug?.('Kode browser auth runtime sessions unavailable: %s', error.message); return null })
      .finally(() => { runtimeRead = undefined })
  }
  return data => resolvePartnerBrowserAuthRoute(ctx, data, { readLinks, readRoster, readArchived, readRuntimeSessions })
}

function requestActivitySummary(kind, request) {
  if (!request || typeof request !== 'object') return ''
  if (kind === 'approval') {
    return clipNotificationText(String(request.reason ?? request.displayReason ?? request.toolName ?? '').trim(), 220)
  }
  const first = Array.isArray(request.questions) ? request.questions[0] : null
  const value = first && typeof first === 'object' ? (first.question ?? first.detail ?? '') : ''
  return clipNotificationText(String(value ?? '').trim(), 220)
}

function requestInteractionKind(event, request, defaultKind) {
  if (event !== 'user-questions/request') return defaultKind
  if (request?.intent?.kind === 'plan-review') return 'plan-review'
  if (Array.isArray(request?.questions) && request.questions.some(question => question?.intent?.kind === 'plan-review')) {
    return 'plan-review'
  }
  return defaultKind
}

function interactionResolution(kind, request, result, error, aborted) {
  if (aborted || error) return 'ignored'
  if (kind === 'approval') {
    const value = typeof result === 'string' ? result : ''
    if (['allowed-once', 'allowed-always', 'approved', 'allow'].includes(value)) return 'approved'
    if (['rejected', 'reject', 'denied'].includes(value)) return 'rejected'
    if (['cancelled', 'unavailable'].includes(value)) return 'ignored'
    if (result && typeof result === 'object') return result.approved === false ? 'rejected' : 'approved'
    return value ? 'approved' : 'ignored'
  }
  if (kind === 'plan-review') {
    const approvedFromValue = typeof result === 'string'
      ? (/approve|allow|接受|批准/i.test(result) ? true : /reject|deny|不同意|拒绝|修改/i.test(result) ? false : undefined)
      : result && typeof result === 'object' && typeof result.approved === 'boolean'
        ? result.approved
        : undefined
    if (approvedFromValue === true) return 'approved'
    if (approvedFromValue === false) return 'rejected'
    const answers = Array.isArray(result?.answers) ? result.answers : []
    if (!answers.length) return 'ignored'
    const selected = answers.flatMap(answer => [
      ...(Array.isArray(answer?.selected) ? answer.selected : []),
      ...(typeof answer?.custom === 'string' && answer.custom.trim() ? [answer.custom] : []),
    ]).map(String)
    const intent = request?.intent?.kind === 'plan-review'
      ? request.intent
      : (Array.isArray(request?.questions)
          ? request.questions.find(question => question?.intent?.kind === 'plan-review')?.intent
          : null)
    const approve = String(intent?.approve ?? '').trim()
    if (approve && selected.some(value => value === approve)) return 'approved'
    if (selected.some(value => /不同意|拒绝|修改|reject|deny|modify/i.test(value))) return 'rejected'
    return selected.length ? 'approved' : 'ignored'
  }
  const answers = Array.isArray(result?.answers) ? result.answers : []
  const answered = answers.some(answer =>
    (Array.isArray(answer?.selected) && answer.selected.length > 0)
    || (typeof answer?.custom === 'string' && answer.custom.trim()))
  if (answered) return 'answered'
  if (typeof result === 'string' && result.trim()) return 'answered'
  return 'ignored'
}

async function followBotNotifications(backend, receive, signal, logger) {
  const path = '/api/v1/messaging/extensions/ui/stream'
  let retry = 1000
  while (!signal.aborted) {
    try {
      const body = await backend.stream(path, signal)
      for await (const frame of body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 256 * 1024 }))) {
        const isPaEvent = typeof frame.event === 'string' && frame.event.startsWith('pa.')
        if (!isPaEvent && !['notify', 'notification-close', 'bot-notifications-updated', 'bot-notifications-snapshot', 'stream.missed'].includes(frame.event)) continue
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
export function registerSessionNotifications(ctx, { waitMs = 250, backend = null, browserAgent = null, boardWatch = false, boardThrottleMs = 250, deliverActivity = null, isActivityViewing = null, onPendingChange = null } = {}) {
  const streams = new Set(), pending = new Map(), recent = [], timers = new Set(), finished = new WeakMap()
  const recentResolved = []
  const stop = new AbortController(), seenBotNotices = new Set()
  let unreadByBot = null
  let sequence = 0, closed = false
  const boot = randomUUID()
  const registered = agent => agent && ctx.agents.get(agent.id) === agent
  let treeRead, rosterRead, archivedRead, runtimeRead
  const readLinks = () => {
    if (!backend?.call) return []
    // Share in-flight reads across notices and read fresh links on the next event.
    return treeRead ??= readSessionTree(ctx, backend, undefined, { source: 'notifications:session-tree' })
      .catch(error => { ctx.logger?.debug?.('Kode notification session tree unavailable: %s', error.message); return [] })
      .finally(() => { treeRead = undefined })
  }
  const readRoster = () => {
    if (!backend?.call) return null
    return rosterRead ??= backend.call(BOTS)
      .catch(error => { ctx.logger?.debug?.('Kode notification roster unavailable: %s', error.message); return null })
      .finally(() => { rosterRead = undefined })
  }
  const readArchived = () => {
    if (!backend?.call) return null
    return archivedRead ??= backend.call(WORKSPACES, { action: 'archive-projection' })
      .then(value => Array.isArray(value?.archived_session_ids) ? value.archived_session_ids : null)
      .catch(error => { ctx.logger?.debug?.('Kode notification archive projection unavailable: %s', error.message); return null })
      .finally(() => { archivedRead = undefined })
  }
  const readRuntimeSessions = () => {
    if (!backend?.call) return null
    return runtimeRead ??= backend.call(RUNTIME_SESSIONS)
      .then(value => Array.isArray(value?.sessions) ? value.sessions : null)
      .catch(error => { ctx.logger?.debug?.('Kode notification runtime sessions unavailable: %s', error.message); return null })
      .finally(() => { runtimeRead = undefined })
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
    if (typeof event === 'string' && event.startsWith('pa.')) {
      const payload = data && typeof data === 'object' ? { ...data, event } : { event }
      broadcastNamed('pa_event', payload)
      return
    }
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
  const features = ['directory_changed', ...(browserAgent?.onWake ? ['browser_agent_command'] : []), ...(browserAgent?.onAuthRequired ? ['browser_auth_required'] : []), ...(boardEnabled ? ['watches_changed'] : [])]
  const stopWake = browserAgent?.onWake?.(({ sessionId, clientId, scope }) => {
    // A wake-up signal only: the command itself stays in the broker until the
    // owning renderer polls for it with its own client ID.
    if (!closed) broadcastNamed('browser_agent_command', { sessionId, clientId, ...(scope ? { scope } : {}) })
  })
  const stopAuthRequired = browserAgent?.onAuthRequired?.(data => {
    if (closed || !data || typeof data !== 'object') return
    const base = sanitizeAuthEventBase(data)
    // Fail-closed: never route ephemeral/untrusted auth events to any partner main browser.
    if (data.ephemeral !== false) {
      broadcastNamed('browser_auth_required', base)
      return
    }
    // Only trust pre-resolved partner routing carrying our unforgeable internal marker.
    if (
      data[VERIFIED_PARTNER_AUTH_ROUTE] === true
      && data.partnerRoute === true
      && typeof data.targetSessionId === 'string'
      && data.targetSessionId
      && data.targetSessionId !== data.sessionId
    ) {
      broadcastNamed('browser_auth_required', data)
      return
    }
    if (!backend?.call) {
      broadcastNamed('browser_auth_required', base)
      return
    }
    void resolvePartnerBrowserAuthRoute(ctx, base, { readLinks, readRoster, readArchived, readRuntimeSessions })
      .then(route => {
        if (closed) return
        broadcastNamed('browser_auth_required', route ? { ...base, ...route } : base)
      })
      .catch(() => {
        if (!closed) broadcastNamed('browser_auth_required', base)
      })
  })
  const notice = (kind, fields, agent, key, startedAt = Date.now(), activitySummary = '') => ({
    kind, ...fields, key, id: key,
    title: clipNotificationText(String(ctx.get?.('sessionTitle')?.get(agent.session)?.title ?? agent.session.header.title ?? '').trim() || '未命名会话', 80),
    subtitle: sessionNoticeSubtitle[kind], createdAt: startedAt, updatedAt: startedAt,
    ...(activitySummary ? { activitySummary } : {}), silent: false,
  })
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
  for (const [event, defaultKind] of [['user-questions/request', 'question'], ['approval/request', 'approval'], ['plan-review/request', 'plan-review']]) {
    disposers.push(ctx.on(event, async (request, next) => {
      if (!registered(request.agent) || request.signal?.aborted) return next()
      const agent = request.agent, key = randomUUID()
      const kind = requestInteractionKind(event, request, defaultKind)
      const startedAt = Date.now()
      const activitySummary = requestActivitySummary(kind, request)
      let settled = false, fields, pendingNotice
      const finish = (result, error, aborted = false) => {
        if (settled) return
        settled = true
        clearTimeout(timer); timers.delete(timer); request.signal?.removeEventListener('abort', onAbort)
        if (!pendingNotice) return
        if (closed) { pending.delete(key); return }
        pending.delete(key)
        publish({ kind: 'resolved', ...fields, key, id: key })
        const resolvedAt = Date.now()
        const value = interactionResolution(kind, request, result, error, aborted)
        const tones = { approved: 'green', rejected: 'rose', answered: 'blue', ignored: 'neutral' }
        recentResolved.push({
          entityKey: `session-resolved:${key}:${resolvedAt}`,
          key,
          kind: 'session_interaction',
          interactionKind: kind,
          title: pendingNotice.title,
          summary: pendingNotice.activitySummary || pendingNotice.subtitle || '',
          result: { value, label: '', tone: tones[value] || 'neutral' },
          resolvedAt,
          sessionId: fields?.sessionId || '',
          targetSessionId: fields?.targetSessionId || '',
          requestKey: key,
        })
        if (recentResolved.length > MAX_RECENT_RESOLVED) recentResolved.splice(0, recentResolved.length - MAX_RECENT_RESOLVED)
        try { onPendingChange?.() } catch {}
      }
      const onAbort = () => finish(undefined, request.signal?.reason, true)
      const timer = setTimeout(async () => {
        timers.delete(timer)
        if (closed || settled || !registered(agent) || request.signal?.aborted) return
        const route = await sessionFields(agent)
        if (closed || settled || !registered(agent) || request.signal?.aborted) return
        fields = route
        pendingNotice = notice(kind, fields, agent, key, startedAt, activitySummary)
        pending.set(key, publish(pendingNotice))
        try { onPendingChange?.() } catch {}
      }, waitMs)
      timers.add(timer)
      request.signal?.addEventListener('abort', onAbort, { once: true })
      if (request.signal?.aborted) onAbort()
      let result, failure
      try {
        result = await next()
        return result
      } catch (error) {
        failure = error
        throw error
      } finally {
        finish(result, failure)
      }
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
    closed = true; stop.abort(); route(); stopWake?.(); stopAuthRequired?.(); boardLoop?.abort(); clearTimeout(boardTimer); for (const dispose of disposers) dispose()
    for (const timer of timers) clearTimeout(timer)
    for (const res of streams) res.end()
    pending.clear(); recent.length = 0; recentResolved.length = 0
  }
  // Activity Center reads the same pending interaction set the session rail shows.
  dispose.activityPending = () => [...pending.values()].map(item => item.data)
  // Read-only recent resolutions for the Processed view; never a pending source of truth.
  dispose.activityProcessed = () => {
    const cutoff = Date.now() - RESOLVED_RETAIN_MS
    while (recentResolved.length && (recentResolved.length > MAX_RECENT_RESOLVED || recentResolved[0].resolvedAt < cutoff)) recentResolved.shift()
    return recentResolved.map(row => ({ ...row, result: { ...row.result } }))
  }
  // Activity ledger mutations share the existing board-change SSE to refresh open windows.
  dispose.activityChanged = () => { if (!closed) broadcastNamed('watches_changed', { revision: boardRevision ?? Date.now() }) }
  return dispose
}
