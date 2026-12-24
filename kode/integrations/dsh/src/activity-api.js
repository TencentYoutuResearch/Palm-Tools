import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { BackendDocument } from './backend-state.js'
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

function attentionItem(task, bot, now) {
  const payload = object(task.payload) ? task.payload : {}
  const isWeCom = Boolean(payload.wecom_chat) || payload.channel === 'wecom'
  const kind = task.kind === 'plan' ? 'plan' : task.kind === 'outbound' ? 'outbound' : 'task'
  return {
    kind,
    attentionType: payload.wecom_chat ? 'wecom_reply_draft' : isWeCom && task.kind === 'outbound' ? 'wecom_outbound_draft' : undefined,
    entityKey: `task:${task.id}`,
    subjectKey: `task:${task.id}`,
    title: task.title || '未命名任务',
    summary: payload.decision_summary || task.reason || task.detail || '',
    bot: { id: bot.id, name: bot.name || bot.id, avatar: bot.avatar, agent_type: bot.agent_type },
    createdAt: integer(task.created ?? task.updated) || now,
    updatedAt: integer(task.updated ?? task.created) || now,
    source: {
      type: 'partner_task',
      taskId: task.id,
      taskKind: task.kind,
      sessionUuid: task.session_uuid ?? null,
      channel: isWeCom ? 'wecom' : undefined,
    },
    actions: payload.wecom_chat
      ? ['wecom_draft_edit', 'wecom_draft_send', 'wecom_draft_ignore']
      : task.kind === 'outbound' ? ['outbox_send', 'task_reject'] : ['task_approve', 'task_reject'],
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
  return {
    kind: 'session_interaction',
    entityKey: `session:${sessionId}:${interactionKind}:${requestKey}`,
    subjectKey: `session:${sessionId}:${interactionKind}:${requestKey}`,
    title: clip(data.title, 160) || INTERACTION_TITLES[interactionKind],
    summary: clip(data.subtitle, 240) || INTERACTION_TITLES[interactionKind],
    createdAt: integer(data.createdAt) || now,
    updatedAt: integer(data.updatedAt ?? data.createdAt) || now,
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

function watchRunItem(run, watch, bot, now) {
  return {
    kind: 'watch_run',
    entityKey: `run:${run.id}`,
    subjectKey: `run:${run.id}`,
    title: watch?.spec?.name || '关注运行',
    summary: run.summary || run.trigger || '',
    bot: { id: bot.id, name: bot.name || bot.id, avatar: bot.avatar, agent_type: bot.agent_type },
    createdAt: integer(run.started ?? run.started_at) || now,
    updatedAt: integer(run.finished ?? run.finished_at ?? run.started ?? run.started_at) || now,
    source: {
      type: 'watch_run',
      runId: run.id,
      watchId: run.watch_id,
      sessionUuid: run.session_uuid ?? null,
    },
    actions: ['open_session'],
    run,
    watch,
  }
}

export function registerActivityApi(ctx, backend, { getPending = null, storageDir = null, onChange = null } = {}) {
  const document = new BackendDocument(backend, DOC_KEY, storageDir
    ? { fallbackFile: join(storageDir, 'dsh-activity-notifications.json'), migrateFallback: true }
    : {})
  let writes = Promise.resolve()
  let memoRevision = 0
  let memoSignature = ''
  const viewing = new Map()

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
      const current = await readDocument()
      const draft = structuredClone(current)
      const outcome = recipe(draft) ?? {}
      if (!outcome.changed) return { ...outcome, doc: current }
      draft.revision = Math.max(1, integer(current.revision) + 1)
      prune(draft)
      await document.write(draft)
      try { onChange?.() } catch {}
      return { ...outcome, doc: draft }
    })
    writes = run.catch(() => {})
    return run
  }

  const snapshot = async () => {
    const watchData = await backend.call(WATCHES)
    const roster = await backend.call(BOTS).catch(() => null)
    const doc = await readDocument()
    const now = Date.now()
    const bots = new Map((roster?.bots ?? []).map(bot => [bot.id, bot]))
    const botFor = id => bots.get(id) ?? { id, name: id }
    const watches = new Map((watchData.watches ?? []).map(watch => [watch.id, watch]))
    const tasks = Array.isArray(watchData.tasks) ? watchData.tasks : []
    const runs = Array.isArray(watchData.runs) ? watchData.runs : []

    const attention = []
    const coveredSessions = new Set()
    for (const task of tasks) {
      if (task.status !== 'needs_user') continue
      if (task.session_uuid && task.status !== 'cancelled') coveredSessions.add(task.session_uuid)
      attention.push(attentionItem(task, botFor(task.bot), now))
    }
    const seen = new Set(attention.map(item => item.entityKey))
    for (const run of runs) {
      if (run.status !== 'needs_user') continue
      if (run.session_uuid && coveredSessions.has(run.session_uuid)) continue
      const item = watchRunItem(run, watches.get(run.watch_id), botFor(run.bot), now)
      if (seen.has(item.entityKey)) continue
      seen.add(item.entityKey)
      attention.push(item)
    }
    const pending = typeof getPending === 'function' ? (getPending() ?? []) : []
    for (const entry of pending) {
      const item = sessionInteractionItem(entry, now)
      if (!item || seen.has(item.entityKey)) continue
      seen.add(item.entityKey)
      attention.push(item)
    }
    attention.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || String(left.entityKey).localeCompare(String(right.entityKey)))

    const activeSubjects = new Set(attention.map(item => item.subjectKey))
    for (const item of attention) {
      if (item.source?.type === 'session_interaction') {
        if (item.source.sessionId) activeSubjects.add(`session:${item.source.sessionId}`)
        if (item.source.targetSessionId) activeSubjects.add(`session:${item.source.targetSessionId}`)
      }
      if (item.source?.sessionUuid) activeSubjects.add(`session:${item.source.sessionUuid}`)
    }
    const activeNotices = doc.notifications
      .filter(notice => !notice.retractedAt && !(notice.expiresAt && integer(notice.expiresAt) <= now))
      .filter(notice => notice.readAt || !activeSubjects.has(notice.subjectKey))
      .sort((left, right) => integer(right.createdAt) - integer(left.createdAt))
      .map(notice => ({ ...notice, unread: !notice.readAt }))
    const unreadNotices = activeNotices.filter(notice => notice.unread).length
    const watchRevision = integer(watchData.revision)
    const signature = JSON.stringify({
      watches: watchRevision,
      attention: attention.map(item => [item.entityKey, item.updatedAt]),
      notices: activeNotices.map(notice => [notice.id, notice.readAt, notice.retractedAt]),
      pending: pending.length,
    })
    if (signature !== memoSignature) {
      memoRevision = Math.max(memoRevision + 1, watchRevision, integer(doc.revision))
      memoSignature = signature
    }
    return {
      revision: memoRevision || Math.max(watchRevision, integer(doc.revision)),
      summary: {
        badgeCount: attention.length + unreadNotices,
        actionCount: attention.length,
        unreadNoticeCount: unreadNotices,
      },
      attentionItems: attention,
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
      if (req.method === 'GET') return send(res, 200, await snapshot())
      if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > MAX_BODY_BYTES) return send(res, 413, { error: 'Request too large' })
      }
      let input
      try { input = JSON.parse(body || '{}') } catch { return send(res, 400, { error: 'Invalid JSON payload' }) }
      if (!object(input)) return send(res, 400, { error: 'Invalid JSON payload' })
      if (input.action === 'viewing') {
        const clientId = clip(input.clientId, 120) || 'default'
        const sessionId = clip(input.sessionId, 160)
        if (sessionId) viewing.set(clientId, { sessionId, at: Date.now() })
        else viewing.delete(clientId)
        return send(res, 200, { ok: true })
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
        await mutate(draft => {
          let changed = false
          const now = Date.now()
          for (const notice of draft.notifications) {
            if (!notice.readAt && !notice.retractedAt) { notice.readAt = now; changed = true }
          }
          return { changed }
        })
        return send(res, 200, await snapshot())
      }
      if (input.action === 'retract') {
        const id = clip(input.id, 160), dedupeKey = clip(input.dedupeKey, 300)
        if (!id && !dedupeKey) return send(res, 400, { error: 'id or dedupeKey is required' })
        await mutate(draft => {
          const notice = draft.notifications.find(row => (id && row.id === id) || (dedupeKey && row.dedupeKey === dedupeKey))
          if (!notice) throw Object.assign(new Error('通知不存在'), { status: 404 })
          if (notice.retractedAt) return { changed: false }
          notice.retractedAt = Date.now()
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
  dispose.deliver = async notice => {
    const outcome = await mutate(draft => deliverNotice(draft, notice))
    return { changed: outcome.changed, noticeId: outcome.notice?.id ?? '' }
  }
  dispose.isViewing = isViewing
  return dispose
}
