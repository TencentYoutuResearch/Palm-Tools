import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'
import { admitHostRequest } from './host-admission.js'

const WATCHES = '/api/v1/messaging/workbench/watches'
const BOTS = '/api/v1/messaging/workbench/bots'
const DOC_KEY = 'activity-notifications'
const MAX_BODY_BYTES = 256 * 1024
const MAX_NOTICES = 1000
const RETAIN_MS = 30 * 24 * 3600 * 1000
const VIEW_TTL_MS = 120 * 1000
const SEVERITIES = new Set(['info', 'success', 'warning', 'error'])
const INTERACTION_TITLES = {
  approval: '等待你确认操作',
  'plan-review': '计划等待你审阅',
  question: '等待你回答问题',
}
const PROCESSED_RETAIN_MS = 24 * 3600 * 1000
const MAX_PROCESSED = 50
const PROCESSED_TONES = new Set(['amber', 'blue', 'violet', 'cyan', 'rose', 'green', 'neutral'])

const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const integer = value => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0
const digest = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 24)
const clip = (value, max) => typeof value === 'string'
  ? [...value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, max).join('')
  : ''

function emptyDocument() {
  return { version: 1, revision: 0, notifications: [], acks: [] }
}

function cleanDocument(raw) {
  const value = object(raw) ? raw : {}
  return {
    version: 1,
    revision: Math.max(0, integer(value.revision)),
    notifications: Array.isArray(value.notifications) ? value.notifications.filter(object) : [],
    acks: Array.isArray(value.acks) ? value.acks.filter(object) : [],
  }
}

function normalizeSource(raw, fallback = {}) {
  if (!object(raw)) return fallback
  const source = { type: clip(raw.type, 64) || fallback.type || 'extension' }
  for (const key of ['id', 'label', 'project']) {
    const value = clip(raw[key], key === 'project' ? 160 : 120)
    if (value) source[key] = value
  }
  return source
}

function normalizeDeepLink(raw) {
  if (!object(raw)) return null
  const type = clip(raw.type ?? raw.entry, 64)
  if (!type) return null
  const link = { type }
  if (raw.entry) link.entry = clip(raw.entry, 64)
  for (const key of ['sessionId', 'targetSessionId', 'taskId', 'panel', 'url', 'batchId', 'noticeId']) {
    const value = clip(raw[key], key === 'url' ? 1200 : 240)
    if (value) link[key] = value
  }
  if (object(raw.filter)) link.filter = raw.filter
  if (Array.isArray(raw.highlightTaskKeys)) {
    link.highlightTaskKeys = raw.highlightTaskKeys
      .map(value => clip(value, 240))
      .filter(Boolean)
      .slice(0, 20)
  }
  return link
}

function normalizeSystemNotification(raw) {
  if (!object(raw)) return { eligible: false, reason: '' }
  return {
    eligible: raw.eligible === true,
    reason: clip(raw.reason, 120),
  }
}

function normalizePayload(raw) {
  if (raw == null) return {}
  if (!object(raw)) throw new Error('payload must be an object')
  if (Buffer.byteLength(JSON.stringify(raw)) > 64 * 1024) throw new Error('payload is too large')
  return raw
}

function baseNotice(raw, fields) {
  const dedupeKey = clip(raw.dedupeKey, 300)
  if (!dedupeKey) throw new Error('dedupeKey is required')
  const subjectKey = clip(raw.subjectKey, 240)
  if (!subjectKey) throw new Error('subjectKey is required')
  const title = clip(raw.title, 160)
  if (!title) throw new Error('title is required')
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Math.max(0, integer(raw.createdAt)) : Date.now()
  const expiresAt = Number.isFinite(Number(raw.expiresAt)) ? Math.max(0, integer(raw.expiresAt)) : null
  const severity = SEVERITIES.has(raw.severity) ? raw.severity : 'info'
  return {
    id: clip(raw.id, 96) || `act_${digest(dedupeKey)}`,
    kind: clip(raw.kind, 96) || 'extension',
    source: normalizeSource(raw.source),
    subjectKey,
    dedupeKey,
    title,
    body: clip(raw.body, 2000),
    severity,
    createdAt,
    readAt: null,
    retractedAt: null,
    expiresAt,
    deepLink: normalizeDeepLink(raw.deepLink),
    payload: normalizePayload(raw.payload),
    systemNotification: normalizeSystemNotification(raw.systemNotification),
    ...fields,
  }
}

function deliverNotice(doc, raw) {
  if (!object(raw) || integer(raw.schemaVersion) !== 1) throw new Error('ActivityNotice schemaVersion 1 is required')
  const dedupeKey = clip(raw.dedupeKey, 300)
  if (!dedupeKey) throw new Error('dedupeKey is required')
  const existing = doc.notifications.find(row => row.dedupeKey === dedupeKey)
  if (existing) return { changed: false, notice: existing }
  const notice = baseNotice(raw, {})
  doc.notifications.push(notice)
  return { changed: true, notice }
}

function ingestTaskCenter(doc, raw) {
  if (!object(raw) || integer(raw.schemaVersion) !== 1) throw new Error('TaskCenterSyncNotice schemaVersion 1 is required')
  const noticeId = clip(raw.noticeId, 160)
  if (!noticeId) throw new Error('noticeId is required')
  const dedupeKey = clip(raw.dedupeKey, 300) || `task-center:${noticeId}`
  const existing = doc.notifications.find(row => row.dedupeKey === dedupeKey || row.payload?.noticeId === noticeId)
  if (existing) return { changed: false, notice: existing }
  const count = Math.max(0, integer(raw.count))
  if (!count) throw new Error('count must be positive')
  const highlights = (Array.isArray(raw.highlights) ? raw.highlights : []).filter(object).slice(0, 5).map(item => ({
    taskKey: clip(item.taskKey, 160),
    externalId: clip(item.externalId, 160),
    title: clip(item.title, 200),
    cause: clip(item.cause, 64),
    severity: clip(item.severity, 32),
  }))
  const sourceName = clip(raw.sourceName, 80) || 'Task Center'
  const project = object(raw.project) ? {
    key: clip(raw.project.key, 120),
    label: clip(raw.project.label, 120),
  } : null
  const mention = highlights.filter(item => item.cause === 'mention').length
  const title = `${sourceName} 新增 ${count} 个任务${mention ? `，其中 ${mention} 个 @你` : ''}`
  const notice = baseNotice({
    ...raw,
    id: `tc_${digest(noticeId)}`,
    kind: 'task_center_sync',
    source: { type: 'task_center', id: clip(raw.providerId, 120), label: sourceName, project: project?.label || project?.key || '' },
    subjectKey: clip(raw.subjectKey, 240) || `task-center:${clip(raw.providerId, 120)}:${project?.key || project?.label || ''}:${clip(raw.batchId, 160)}`,
    dedupeKey,
    title,
    body: project?.label ? `${project.label} · 本轮新增 ${count} 项` : `本轮新增 ${count} 项`,
    severity: highlights.some(item => item.severity === 'high' || item.cause === 'mention') ? 'warning' : 'info',
    createdAt: Number.isFinite(Number(raw.createdAt)) ? integer(raw.createdAt) : Date.now(),
    payload: {
      noticeId,
      providerId: clip(raw.providerId, 120),
      installationId: clip(raw.installationId, 160),
      sourceName,
      project,
      batchId: clip(raw.batchId, 160),
      count,
      highlights,
    },
  }, {})
  notice.payload.systemNotification = notice.systemNotification
  doc.notifications.push(notice)
  return { changed: true, notice }
}

function prune(doc, now = Date.now()) {
  const cutoff = now - RETAIN_MS
  const sorted = doc.notifications
    .filter(notice => !notice.readAt || integer(notice.createdAt) >= cutoff)
    .sort((left, right) => integer(right.createdAt) - integer(left.createdAt))
  if (sorted.length > MAX_NOTICES) {
    // Never drop unresolved unread notices while pruning older read history.
    const unread = sorted.filter(notice => !notice.readAt).slice(0, MAX_NOTICES)
    const unreadIds = new Set(unread.map(notice => notice.id))
    const room = Math.max(0, MAX_NOTICES - unread.length)
    doc.notifications = unread.concat(sorted.filter(notice => notice.readAt && !unreadIds.has(notice.id)).slice(0, room))
  } else {
    doc.notifications = sorted
  }
  doc.acks = doc.acks.slice(-MAX_NOTICES)
}

function positiveTime(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0
  const number = Number(value)
  if (Number.isFinite(number) && number > 0) return Math.trunc(number)
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

function attentionItem(task, bot) {
  const payload = object(task.payload) ? task.payload : {}
  const kind = task.kind === 'plan' ? 'plan' : task.kind === 'outbound' ? 'outbound' : 'task'
  const actions = payload.workspace_access || task.kind === 'plan'
    ? ['task_approve', 'task_reject']
    : task.kind === 'outbound'
      ? ['outbox_send', 'task_reject']
      : ['task_done', 'task_continue']
  return {
    kind,
    blocking: false,
    entityKey: `task:${task.id}`,
    subjectKey: `task:${task.id}`,
    title: task.title || '未命名任务',
    summary: payload.decision_summary || task.reason || task.detail || '',
    bot: { id: bot.id, name: bot.name || bot.id, avatar: bot.avatar, agent_type: bot.agent_type },
    createdAt: positiveTime(task.created ?? task.updated),
    updatedAt: positiveTime(task.updated ?? task.created),
    source: {
      type: 'partner_task',
      taskId: task.id,
      taskKind: task.kind,
      sessionUuid: task.session_uuid ?? null,
    },
    actions,
    task,
  }
}

function sessionInteractionItem(raw, now) {
  const data = object(raw?.data) ? raw.data : raw
  if (!object(data)) return null
  const interactionKind = ['approval', 'plan-review', 'question'].includes(data.kind) ? data.kind : null
  if (!interactionKind) return null
  const sessionId = clip(data.sessionId ?? data.session_id, 160)
  if (!sessionId) return null
  const targetSessionId = clip(data.targetSessionId ?? data.target_session_id, 160) || sessionId
  const requestKey = clip(data.key ?? data.id, 160) || digest(`${sessionId}:${interactionKind}`)
  const created = positiveTime(data.createdAt ?? data.updatedAt)
  return {
    kind: 'session_interaction',
    blocking: true,
    attentionType: 'session_interaction',
    entityKey: `session:${sessionId}:${interactionKind}:${requestKey}`,
    subjectKey: `session:${sessionId}:${interactionKind}:${requestKey}`,
    title: clip(data.title, 160) || INTERACTION_TITLES[interactionKind],
    summary: clip(data.activitySummary ?? data.summary, 240) || clip(data.subtitle, 240) || INTERACTION_TITLES[interactionKind],
    createdAt: created || positiveTime(data.updatedAt),
    updatedAt: positiveTime(data.updatedAt ?? data.createdAt) || created,
    source: {
      type: 'session_interaction',
      sessionId,
      targetSessionId,
      interactionKind,
      requestKey,
    },
    actions: ['open_session'],
  }
}

function processedResult(value, label = '', tone = '') {
  const tones = { approved: 'green', rejected: 'rose', answered: 'blue', sent: 'cyan', ignored: 'neutral', expired: 'amber', completed: 'green' }
  const key = clip(value, 64).toLowerCase() || 'completed'
  const finalTone = PROCESSED_TONES.has(tone) ? tone : (tones[key] || 'neutral')
  return { value: key, label: clip(label, 80), tone: finalTone }
}

function processedTaskResult(task, outcome) {
  const mapped = {
    approved: 'approved', rejected: 'rejected', answered: 'answered', sent: 'sent',
    ignored: 'ignored', expired: 'expired', completed: 'completed', done: 'completed',
    canceled: 'ignored', cancelled: 'ignored',
  }
  const outcomeValue = clip(outcome?.status, 64).toLowerCase()
  if (mapped[outcomeValue]) return mapped[outcomeValue]
  const reason = String(outcome?.summary ?? task.reason ?? '')
  const workspace = object(task.payload?.workspace_access)
  if (task.status === 'done') {
    if (task.kind === 'outbound') return 'sent'
    if ((task.kind === 'plan' || workspace) && /批准|同意|approved/i.test(reason)) return 'approved'
    return 'completed'
  }
  if (task.status === 'cancelled' || task.closed) {
    if (task.kind === 'plan' || workspace || /拒绝|不同意|没有同意|未获批准|reject|deny/i.test(reason)) return 'rejected'
    return 'ignored'
  }
  return 'completed'
}

function processedTaskItem(task, bot) {
  if (!task || !(task.closed || task.status === 'done' || task.status === 'cancelled')) return null
  const resolvedAt = positiveTime(task.closed_at ?? task.closedAt)
    || positiveTime(task.closed)
    || positiveTime(task.updated ?? task.updated_at ?? task.created ?? task.created_at)
  if (!resolvedAt) return null
  const payload = object(task.payload) ? task.payload : {}
  const outcome = object(payload.origin?.outcome)
    ? payload.origin.outcome
    : object(task.outcome) ? task.outcome : null
  const value = processedTaskResult(task, outcome)
  const summary = clip(outcome?.summary, 500) || clip(task.reason, 500) || clip(payload.decision_summary ?? task.detail, 500)
  return {
    entityKey: `task:${task.id}`,
    kind: task.kind === 'plan' ? 'plan' : task.kind === 'outbound' ? 'outbound' : 'task',
    title: clip(task.title, 300) || '未命名任务',
    summary,
    result: processedResult(value),
    resolvedAt,
    sessionId: clip(task.session_uuid, 240),
    source: { type: 'partner_task', taskId: task.id, taskKind: task.kind, sessionUuid: task.session_uuid ?? null },
    ...(bot ? { bot: { id: bot.id, name: bot.name || bot.id, avatar: bot.avatar, agent_type: bot.agent_type } } : {}),
  }
}

function processedSessionItem(entry) {
  if (!object(entry)) return null
  const resolvedAt = positiveTime(entry.resolvedAt)
  if (!resolvedAt) return null
  const interactionKind = ['approval', 'plan-review', 'question'].includes(entry.interactionKind) ? entry.interactionKind : ''
  const value = clip(entry.result?.value, 64) || 'completed'
  const tone = clip(entry.result?.tone, 32)
  return {
    entityKey: clip(entry.entityKey, 240) || `session-resolved:${digest(`${entry.key ?? ''}:${resolvedAt}`)}`,
    kind: 'session_interaction',
    interactionKind,
    title: clip(entry.title, 160) || INTERACTION_TITLES[interactionKind] || '会话待处理',
    summary: clip(entry.summary, 500),
    result: processedResult(value, '', tone),
    resolvedAt,
    sessionId: clip(entry.targetSessionId ?? entry.sessionId, 240),
    source: {
      type: 'session_interaction',
      sessionId: clip(entry.sessionId, 160),
      targetSessionId: clip(entry.targetSessionId, 160),
      interactionKind,
      requestKey: clip(entry.requestKey ?? entry.key, 160),
    },
  }
}

function processedPluginItem(item) {
  if (!object(item) || !item.entityKey) return null
  const resolvedAt = positiveTime(item.resolvedAt)
  if (!resolvedAt) return null
  const result = object(item.result) ? item.result : {}
  return {
    entityKey: clip(item.entityKey, 240),
    providerId: item.providerId,
    kind: 'plugin',
    title: clip(item.title, 300) || '插件活动',
    summary: clip(item.summary, 500),
    result: processedResult(result.value, result.label, result.tone),
    resolvedAt,
    sessionId: clip(item.sessionId, 240),
    source: { type: 'plugin', providerId: item.providerId, label: clip(item.source?.label ?? item.providerId, 120) },
    supersedes: Array.isArray(item.supersedes) ? item.supersedes.map(value => clip(value, 240)).filter(Boolean).slice(0, 32) : [],
  }
}

const FORBIDDEN_PROCESSED_ACTIONS = new Set([
  'undo', 'rollback', 'restore', 'reopen', 'unapprove', 'unsend', 'unignore',
])

function pageNumber(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function queryParam(req, name) {
  try { return new URL(String(req?.url ?? ''), 'http://kode.local').searchParams.get(name) }
  catch { return null }
}

export function registerActivityApi(ctx, backend, {
  getPending = null,
  getProcessed = null,
  activityRegistry = null,
  storageDir = null,
  onChange = null,
} = {}) {
  // `doc.notifications` is stored in the `activity-notifications` BackendDocument
  // (with local fallback `dsh-activity-notifications.json` when the backend does
  // not support workbench documents).
  // Boundary with unified `/api/v1/activity`:
  // - In unified mode, kode-bridge reads the SAME `activity-notifications` document
  //   and projects unread, unretracted, unexpired notices as `kind: 'notice'` pending
  //   items (counted in `action_count`) and recently read ones into `completed.items`,
  //   while retracted notices (`retractedAt != null`) are excluded from both.
  // - In legacy fallback mode (`legacySnapshot`), DSH reads `doc.notifications`
  //   directly and surfaces only unread, unretracted, unexpired, non-folded notices
  //   so `notifications` stays strictly consistent with `summary.unreadNoticeCount`.
  // - Per-bot `bot_notifications` (managed via `bots-api.js`) is a separate store
  //   outside `/api/kode/activity` and `/api/v1/activity`.
  const document = new BackendDocument(backend, DOC_KEY, storageDir
    ? { fallbackFile: join(storageDir, 'dsh-activity-notifications.json'), migrateFallback: true }
    : {})
  let writes = Promise.resolve()
  let memoRevision = 0
  let memoSignature = ''
  const viewing = new Map()
  const observedTimes = new Map()
  const lifetime = new AbortController()

  const observeTime = (entityKey, createdAt, updatedAt, now, preferContainerTimes) => {
    const previous = observedTimes.get(entityKey)
    const created = preferContainerTimes
      ? (positiveTime(createdAt) || previous?.createdAt || now)
      : (previous?.createdAt || positiveTime(createdAt) || now)
    const updated = preferContainerTimes
      ? (positiveTime(updatedAt) || positiveTime(createdAt) || previous?.updatedAt || now)
      : (previous?.updatedAt || positiveTime(updatedAt) || positiveTime(createdAt) || now)
    observedTimes.set(entityKey, { createdAt: created, updatedAt: updated, seenAt: now })
    return { createdAt: created, updatedAt: updated }
  }

  const staleObservedKeys = new Set()
  const pruneObserved = now => {
    for (const [key, value] of observedTimes) {
      if (now - value.seenAt > PROCESSED_RETAIN_MS) staleObservedKeys.add(key)
    }
    for (const key of staleObservedKeys) observedTimes.delete(key)
    staleObservedKeys.clear()
    while (observedTimes.size > 1024) {
      const oldest = observedTimes.keys().next().value
      observedTimes.delete(oldest)
    }
  }

  const isViewing = sessionId => {
    const id = clip(sessionId, 160)
    if (!id) return false
    const now = Date.now()
    for (const [clientId, entry] of viewing) {
      if (now - entry.at > VIEW_TTL_MS) { viewing.delete(clientId); continue }
      if (entry.sessionId && entry.sessionId === id) return true
    }
    return false
  }

  const readDocument = async () => {
    const current = await document.read().catch(error => {
      if (error?.status === 404 || /unknown workbench document/i.test(String(error?.message ?? ''))) return null
      throw error
    })
    return cleanDocument(current)
  }

  const mutate = recipe => {
    const run = writes.then(async () => {
      for (let attempt = 0; ; attempt += 1) {
        const current = await readDocument()
        const draft = structuredClone(current)
        const outcome = recipe(draft) ?? {}
        if (!outcome.changed) return { ...outcome, doc: current }
        draft.revision = Math.max(1, integer(current.revision) + 1)
        prune(draft)
        try {
          await document.write(draft)
        } catch (error) {
          if (attempt < 3 && isDocumentConflictError(error)) continue
          throw error
        }
        try { onChange?.() } catch {}
        return { ...outcome, doc: draft }
      }
    })
    writes = run.catch(() => {})
    return run
  }

  const readUnifiedNoticeCounts = async now => {
    try {
      const rawDoc = await document.read()
      const doc = cleanDocument(rawDoc)
      const liveDocNotices = doc.notifications.filter(
        notice => !notice.retractedAt && !(notice.expiresAt && integer(notice.expiresAt) <= now),
      )
      return {
        unreadNoticeCount: liveDocNotices.filter(notice => !notice.readAt).length,
        readNoticeCount: liveDocNotices.filter(notice => Boolean(notice.readAt)).length,
      }
    } catch (error) {
      ctx?.logger?.debug?.('activity unified snapshot document read fallback: %s', error?.message ?? String(error))
      return null
    }
  }

  const snapshot = async (opts = {}) => {
    if (!backend.request) return legacySnapshot(opts)
    const cursor = Math.max(0, Number(opts.processedOffset) || 0)
    const limit = Math.min(50, Math.max(1, Number(opts.processedLimit) || 20))
    let pending, completed
    try {
      ;[pending, completed] = await Promise.all([
        backend.request('GET', '/api/v1/activity?limit=100'),
        backend.request('GET', '/api/v1/activity?status=completed&limit=' + limit + '&cursor=' + cursor),
      ])
    } catch (error) {
      if ([404, 405, 501].includes(error.status)) return legacySnapshot(opts)
      throw error
    }
    if (!Array.isArray(pending?.items) || !Array.isArray(completed?.items)) return legacySnapshot(opts)
    const now = Date.now()
    const [plugins, history, docNoticeCounts] = await Promise.all([
      activityRegistry?.list({ now, signal: lifetime.signal }),
      activityRegistry?.listProcessed({ now, signal: lifetime.signal }),
      readUnifiedNoticeCounts(now),
    ])
    const adapt = row => ({ ...row, entityKey: row.entity_key, summary: row.excerpt,
      updatedAt: row.updated_at, blocking: row.kind === 'blocking', sessionId: row.kind === 'blocking' ? row.data?.session_uuid || row.id : row.data?.session_uuid || row.data?.session_id })
    const overlay = [...(plugins?.items || [])]
    // DSH-native approvals can precede the next runtime publication.
    for (const entry of await Promise.resolve(getPending?.() ?? []).catch(() => [])) {
      const local = sessionInteractionItem(entry, now)
      if (!local || pending.items.some(r => r.kind === 'blocking' && String(r.data?.session_uuid || r.id) === local.source.sessionId)) continue
      overlay.push({ ...local, entity_key: local.entityKey, kind: 'blocking', id: local.source.sessionId,
        sessionId: local.source.targetSessionId, excerpt: local.summary, updated_at: local.updatedAt, data: local.source, actions: [] })
    }
    const hidden = new Set(overlay.flatMap(item => [item.entityKey, ...(item.supersedes || [])]))
    const attentionItems = [...pending.items.filter(r => !hidden.has(r.entity_key)).map(adapt), ...overlay]
    const count = pending.summary.action_count + attentionItems.length - pending.items.length
    // Unified `/api/v1/activity` projects unread `activity-notifications` rows into
    // `pending.items` (`kind === 'notice', completed === false`) and recently read ones
    // (24h window, paginated) into `completed.items`. Read global unread/read counts
    // directly from `activity-notifications` (with safe fallback to page counts) so
    // read notices older than 24h or pushed off page 1 never disable bulk clear.
    const notifications = pending.items
      .filter(r => r.kind === 'notice' && !r.completed)
      .map(r => ({ ...r.data, unread: true }))
    const pageUnreadCount = notifications.length
    const pageReadCount = completed.items.filter(r => r.kind === 'notice').length
    const unreadNoticeCount = docNoticeCounts ? Math.max(docNoticeCounts.unreadNoticeCount, pageUnreadCount) : pageUnreadCount
    const readNoticeCount = docNoticeCounts ? docNoticeCounts.readNoticeCount : pageReadCount
    return { unified: true, revision: ++memoRevision, attentionItems, notifications,
      summary: { ...pending.summary, actionCount: count, badgeCount: count, blockingCount: pending.summary.blocking_count + overlay.filter(r => r.blocking).length,
        unreadNoticeCount, readNoticeCount },
      processedItems: [...completed.items.map(adapt), ...(cursor ? [] : history?.items || [])],
      processedHasMore: Boolean(completed.cursor), providerErrors: [...(plugins?.errors || []), ...(history?.errors || [])] }
  }

  const legacySnapshot = async ({ processedOffset = 0, processedLimit = 20 } = {}) => {
    const watchData = await backend.call(WATCHES)
    const roster = await backend.call(BOTS).catch(() => null)
    const doc = await readDocument()
    const now = Date.now()
    const bots = new Map((roster?.bots ?? []).map(bot => [bot.id, bot]))
    const botFor = id => bots.get(id) ?? { id, name: id }
    const tasks = Array.isArray(watchData.tasks) ? watchData.tasks : []
    const [pendingResult, processedResult, pluginResult, pluginProcessedResult] = await Promise.all([
      Promise.resolve(typeof getPending === 'function' ? getPending() : []).catch(() => []),
      Promise.resolve(typeof getProcessed === 'function' ? getProcessed() : []).catch(() => []),
      activityRegistry
        ? Promise.resolve(activityRegistry.list({ now, signal: lifetime.signal })).catch(error => ({
            items: [],
            errors: [{ providerId: 'registry', operation: 'list', message: String(error?.message ?? error) }],
          }))
        : Promise.resolve({ items: [], errors: [] }),
      activityRegistry
        ? Promise.resolve(activityRegistry.listProcessed({ now, signal: lifetime.signal })).catch(error => ({
            items: [],
            errors: [{ providerId: 'registry', operation: 'listProcessed', message: String(error?.message ?? error) }],
          }))
        : Promise.resolve({ items: [], errors: [] }),
    ])
    const pending = Array.isArray(pendingResult) ? pendingResult : []
    const sessionProcessed = Array.isArray(processedResult) ? processedResult : []
    const pluginItems = Array.isArray(pluginResult?.items) ? pluginResult.items : []
    const pluginProcessedItems = Array.isArray(pluginProcessedResult?.items) ? pluginProcessedResult.items : []
    const pluginErrors = [
      ...(Array.isArray(pluginResult?.errors) ? pluginResult.errors : []),
      ...(Array.isArray(pluginProcessedResult?.errors) ? pluginProcessedResult.errors : []),
    ]

    const attention = []
    for (const task of tasks) {
      if (task.status !== 'needs_user') continue
      attention.push(attentionItem(task, botFor(task.bot)))
    }
    const seen = new Set(attention.map(item => item.entityKey))
    for (const entry of pending) {
      const item = sessionInteractionItem(entry, now)
      if (!item || seen.has(item.entityKey)) continue
      const stable = observeTime(item.entityKey, item.createdAt, item.updatedAt, now, false)
      item.createdAt = stable.createdAt
      item.updatedAt = stable.updatedAt
      seen.add(item.entityKey)
      attention.push(item)
    }
    for (const item of pluginItems) {
      if (!item?.entityKey || seen.has(item.entityKey)) continue
      const stable = observeTime(item.entityKey, item.createdAt, item.updatedAt, now, true)
      item.createdAt = stable.createdAt
      item.updatedAt = stable.updatedAt
      seen.add(item.entityKey)
      attention.push(item)
    }
    const supersededPending = new Set(pluginItems.flatMap(item =>
      Array.isArray(item?.supersedes) ? item.supersedes.map(value => clip(value, 240)).filter(Boolean) : []))
    const visibleAttention = attention.filter(item =>
      item.kind === 'plugin' || !supersededPending.has(item.entityKey))
    visibleAttention.sort((left, right) =>
      Number(Boolean(right.blocking)) - Number(Boolean(left.blocking))
      || (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
      || String(left.entityKey).localeCompare(String(right.entityKey)))

    const processed = []
    const processedSuperseded = new Set(pluginProcessedItems.flatMap(item =>
      Array.isArray(item?.supersedes) ? item.supersedes.map(value => clip(value, 240)).filter(Boolean) : []))
    for (const task of tasks) {
      if (processedSuperseded.has(`task:${task.id}`)) continue
      const item = processedTaskItem(task, task.bot ? botFor(task.bot) : null)
      if (item) processed.push(item)
    }
    for (const entry of sessionProcessed) {
      const item = processedSessionItem(entry)
      if (item && !processedSuperseded.has(item.entityKey)) processed.push(item)
    }
    for (const raw of pluginProcessedItems) {
      const item = processedPluginItem(raw)
      if (item && !processedSuperseded.has(item.entityKey)) processed.push(item)
    }
    const processedByKey = new Map()
    for (const item of processed) {
      if (!processedByKey.has(item.entityKey)) processedByKey.set(item.entityKey, item)
    }
    const processedCutoff = now - PROCESSED_RETAIN_MS
    const processedAll = [...processedByKey.values()]
      .filter(item => item.resolvedAt >= processedCutoff)
      .sort((left, right) => right.resolvedAt - left.resolvedAt || String(left.entityKey).localeCompare(String(right.entityKey)))
      .slice(0, MAX_PROCESSED)
    const safeOffset = pageNumber(processedOffset, 0, 0, MAX_PROCESSED)
    const safeLimit = pageNumber(processedLimit, 20, 1, MAX_PROCESSED)
    const processedPage = processedAll.slice(safeOffset, safeOffset + safeLimit)
    pruneObserved(now)

    const activeSubjects = new Set(visibleAttention.map(item => item.subjectKey))
    for (const item of visibleAttention) {
      if (item.source?.type === 'session_interaction') {
        if (item.source.sessionId) activeSubjects.add(`session:${item.source.sessionId}`)
        if (item.source.targetSessionId) activeSubjects.add(`session:${item.source.targetSessionId}`)
      }
      if (item.source?.sessionUuid) activeSubjects.add(`session:${item.source.sessionUuid}`)
    }
    const liveNotices = doc.notifications
      .filter(notice => !notice.retractedAt && !(notice.expiresAt && integer(notice.expiresAt) <= now))
    // Only return unread, unretracted, unexpired notices in `notifications` so the
    // returned list is always consistent with `summary.unreadNoticeCount`. Read rows
    // stay in `doc.notifications` for dedupe / idempotent ack and are tracked via
    // `summary.readNoticeCount` so `clear_all` can still retract read history.
    const activeNotices = liveNotices
      .filter(notice => !notice.readAt && !activeSubjects.has(notice.subjectKey))
      .sort((left, right) => integer(right.createdAt) - integer(left.createdAt))
      .map(notice => ({ ...notice, unread: true }))
    const readNoticeCount = liveNotices.filter(notice => Boolean(notice.readAt)).length
    const unreadNotices = activeNotices.length
    const watchRevision = integer(watchData.revision)
    const signature = JSON.stringify({
      watches: watchRevision,
      document: integer(doc.revision),
      attention: digest(JSON.stringify(visibleAttention)),
      processed: digest(JSON.stringify(processedAll)),
      notices: activeNotices.map(notice => [notice.id, notice.readAt, notice.retractedAt, notice.title, notice.body]),
      readNoticeCount,
      pluginErrors: pluginErrors.map(error => [error.providerId, error.operation, error.message]),
    })
    if (signature !== memoSignature) {
      memoRevision = Math.max(memoRevision + 1, watchRevision, integer(doc.revision))
      memoSignature = signature
    }
    return {
      revision: memoRevision || Math.max(watchRevision, integer(doc.revision)),
      summary: {
        badgeCount: visibleAttention.length,
        actionCount: visibleAttention.length,
        unreadNoticeCount: unreadNotices,
        readNoticeCount,
        blockingCount: visibleAttention.filter(item => item.blocking === true).length,
        pluginErrorCount: pluginErrors.length,
      },
      attentionItems: visibleAttention,
      processedItems: processedPage,
      processedTotal: processedAll.length,
      processedHasMore: safeOffset + processedPage.length < processedAll.length,
      processedOffset: safeOffset,
      processedLimit: safeLimit,
      providerErrors: pluginErrors,
      notifications: activeNotices,
    }
  }

  const send = (res, status, value) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(value))
  }

  const dispose = ctx.webServer.register({ kind: 'exact', path: '/api/kode/activity', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') {
        return send(res, 200, await snapshot({
          processedOffset: queryParam(req, 'processed_offset') ?? 0,
          processedLimit: queryParam(req, 'processed_limit') ?? 20,
        }))
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > MAX_BODY_BYTES) return send(res, 413, { error: 'Request too large' })
      }
      let input
      try { input = JSON.parse(body || '{}') } catch { return send(res, 400, { error: 'Invalid JSON payload' }) }
      if (!object(input)) return send(res, 400, { error: 'Invalid JSON payload' })
      if (input.action === 'activity_act') {
        return send(res, 200, await backend.request('POST', '/api/v1/activity/act', input.body))
      }
      if (input.action === 'viewing') {
        const clientId = clip(input.clientId, 120) || 'default'
        const sessionId = clip(input.sessionId, 160)
        if (sessionId) viewing.set(clientId, { sessionId, at: Date.now() })
        else viewing.delete(clientId)
        return send(res, 200, { ok: true })
      }
      if (input.action === 'processed_page') {
        return send(res, 200, await snapshot({
          processedOffset: input.offset ?? 0,
          processedLimit: input.limit ?? 20,
        }))
      }
      if (input.action === 'plugin_action') {
        const providerId = clip(input.providerId, 64)
        const itemId = clip(input.itemId, 240)
        const actionId = clip(input.actionId, 80)
        if (!providerId || !itemId || !actionId) return send(res, 400, { error: 'providerId, itemId and actionId are required' })
        if (FORBIDDEN_PROCESSED_ACTIONS.has(actionId.toLowerCase())
          || /^(undo|rollback|restore|reopen|unapprove|unsend)/i.test(actionId)) {
          return send(res, 400, { error: '已处理记录不支持撤销操作' })
        }
        if (!activityRegistry) return send(res, 400, { code: 'provider_not_found', error: '活动插件服务不可用' })
        const result = await activityRegistry.act({
          providerId, itemId, actionId,
          payload: object(input.payload) ? input.payload : {},
          requestId: clip(input.requestId, 160),
          signal: lifetime.signal,
        })
        const next = await snapshot()
        return send(res, 200, {
          ...next,
          ok: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(result.message ? { message: result.message } : {}),
          ...(result.accepted === true ? { accepted: true } : {}),
        })
      }
      if (input.action === 'deliver') {
        const outcome = await mutate(draft => deliverNotice(draft, input.notice ?? input))
        return send(res, 200, { ...await snapshot(), noticeId: outcome.notice?.id ?? '' })
      }
      if (input.action === 'ingest_task_center') {
        const outcome = await mutate(draft => ingestTaskCenter(draft, input.notice ?? input))
        return send(res, 200, { ...await snapshot(), noticeId: outcome.notice?.id ?? '' })
      }
      if (input.action === 'read') {
        const id = clip(input.id, 160)
        if (!id) return send(res, 400, { error: 'id is required' })
        const outcome = await mutate(draft => {
          const notice = draft.notifications.find(row => row.id === id)
          if (!notice) throw Object.assign(new Error('通知不存在'), { status: 404 })
          if (notice.readAt) return { changed: false }
          notice.readAt = Date.now()
          return { changed: true }
        })
        return send(res, 200, await snapshot())
      }
      if (input.action === 'read_all') {
        const outcome = await mutate(draft => {
          let changed = false
          let readCount = 0
          const now = Date.now()
          for (const notice of draft.notifications) {
            if (notice.readAt || notice.retractedAt || (notice.expiresAt && integer(notice.expiresAt) <= now)) continue
            notice.readAt = now
            changed = true
            readCount += 1
          }
          return { changed, readCount }
        })
        return send(res, 200, { ...await snapshot(), readCount: outcome.readCount ?? 0 })
      }
      if (input.action === 'clear_all' || input.action === 'retract_all') {
        const outcome = await mutate(draft => {
          let changed = false
          let clearedCount = 0
          const now = Date.now()
          for (const notice of draft.notifications) {
            if (notice.retractedAt || (notice.expiresAt && integer(notice.expiresAt) <= now)) continue
            notice.retractedAt = now
            if (!notice.readAt) notice.readAt = now
            changed = true
            clearedCount += 1
          }
          return { changed, clearedCount }
        })
        return send(res, 200, { ...await snapshot(), clearedCount: outcome.clearedCount ?? 0 })
      }
      if (input.action === 'retract') {
        const id = clip(input.id, 160), dedupeKey = clip(input.dedupeKey, 300)
        if (!id && !dedupeKey) return send(res, 400, { error: 'id or dedupeKey is required' })
        await mutate(draft => {
          const notice = draft.notifications.find(row => (id && row.id === id) || (dedupeKey && row.dedupeKey === dedupeKey))
          if (!notice) throw Object.assign(new Error('通知不存在'), { status: 404 })
          if (notice.retractedAt) return { changed: false }
          const now = Date.now()
          notice.retractedAt = now
          if (!notice.readAt) notice.readAt = now
          return { changed: true }
        })
        return send(res, 200, await snapshot())
      }
      if (input.action === 'ack_task_center') {
        const noticeId = clip(input.noticeId, 160)
        const ackId = clip(input.ackId, 160)
        if (!noticeId || !ackId) return send(res, 400, { error: 'noticeId and ackId are required' })
        await mutate(draft => {
          const notice = draft.notifications.find(row => row.id === noticeId || row.payload?.noticeId === noticeId)
          if (!notice) throw Object.assign(new Error('Task Center 同步通知不存在'), { status: 404 })
          if (draft.acks.some(row => row.noticeId === noticeId && row.ackId === ackId)) return { changed: false }
          draft.acks.push({
            noticeId,
            ackId,
            batchId: clip(input.batchId, 160),
            viewedTaskKeys: Array.isArray(input.viewedTaskKeys) ? input.viewedTaskKeys.map(value => clip(value, 160)).filter(Boolean).slice(0, 100) : [],
            viewedAt: integer(input.viewedAt) || Date.now(),
          })
          if (!notice.readAt) notice.readAt = Date.now()
          return { changed: true }
        })
        return send(res, 200, await snapshot())
      }
      return send(res, 400, { error: 'Unknown activity action' })
    } catch (error) {
      if (error?.status === 404 && /unknown workbench|not found/i.test(String(error?.message ?? ''))) {
        return send(res, 503, { code: 'KODE_SERVICE_UPDATE_REQUIRED', error: 'Kode 服务版本较旧，需要更新并重启以支持活动提醒。' })
      }
      return send(res, error?.status && error.status >= 400 && error.status < 500 ? error.status : 400, { error: error?.message ?? String(error) })
    }
  } })
  // Host-side session completion delivery shares the same ledger and dedupe rules.
  const stopRoute = dispose
  const stop = () => {
    lifetime.abort(new Error('Activity API disposed'))
    stopRoute()
  }
  stop.deliver = async notice => {
    const outcome = await mutate(draft => deliverNotice(draft, notice))
    return { changed: outcome.changed, noticeId: outcome.notice?.id ?? '' }
  }
  stop.isViewing = isViewing
  stop.snapshot = snapshot
  return stop
}
