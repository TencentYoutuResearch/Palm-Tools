import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerActivityApi } from '../src/activity-api.js'
import { createActivityRegistry } from '../src/activity-registry.js'

const WATCHES = '/api/v1/messaging/workbench/watches'
const BOTS = '/api/v1/messaging/workbench/bots'

function harness({
  tasks = [],
  runs = [],
  watches = [],
  bots = [],
  pending = [],
  processed = [],
  activityRegistry = null,
  revision = 7,
  owner = true,
  bridgeRequest,
  documentCall = null,
  logger = null,
} = {}) {
  let handler
  let pendingRows = pending
  let processedRows = processed
  const calls = []
  const ctx = {
    ...(logger ? { logger } : {}),
    connection: { admit: () => owner ? { peer: { principal: { kind: 'owner' } } } : { rejection: 403 } },
    webServer: { register: route => { handler = route.handler; return () => { handler = null } } },
  }
  const backend = {
    request: bridgeRequest,
    call: async (path, body) => {
      calls.push(path)
      if (path === WATCHES) return { revision, watches, tasks, runs }
      if (path === BOTS) return { bots }
      if (String(path).includes('/documents/')) {
        if (documentCall) return documentCall(path, body)
        throw Object.assign(new Error('unknown workbench document'), { status: 404 })
      }
      throw new Error(`unexpected backend path: ${path}`)
    },
  }
  const request = async (method, body, url = '/api/kode/activity') => {
    const req = {
      method,
      url,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield JSON.stringify(body) },
    }
    const res = {
      headers: {},
      setHeader(key, value) { this.headers[key] = value },
      end(text) { this.statusCode ??= 200; this.body = text ? JSON.parse(text) : null },
    }
    await handler(req, res)
    return res
  }
  const register = async storageDir => {
    const dispose = registerActivityApi(ctx, backend, {
      getPending: () => pendingRows,
      getProcessed: () => processedRows,
      activityRegistry,
      storageDir,
    })
    return { dispose }
  }
  return {
    register, request, calls,
    setPending(next) { pendingRows = next },
    setProcessed(next) { processedRows = next },
    get handler() { return handler },
  }
}

const task = (id, overrides = {}) => ({
  id, bot: 'kit', kind: 'task', status: 'needs_user', title: id, detail: '', reason: '',
  payload: {}, session_uuid: null, created: 100, updated: 200, ...overrides,
})
const bot = { id: 'kit', name: 'Kit', avatar: null, agent_type: 'codex' }

test('v2 snapshot aggregates needs_user tasks and blocking interactions, excludes watch runs, and keeps pending timestamps stable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({
    tasks: [
      task('plan-1', {
        kind: 'plan',
        title: '发布计划',
        payload: { decision_summary: '问题：进度？\n回复：已完成' },
        session_uuid: 'session-covered',
        updated: 300,
      }),
      task('task-1', { title: '普通任务', updated: 250 }),
      task('task-done', { title: '已完成', status: 'done', updated: 400 }),
    ],
    runs: [
      { id: 'run-covered', watch_id: 'w1', bot: 'kit', status: 'needs_user', summary: 'covered', session_uuid: 'session-covered', started: 100, finished: 200 },
      { id: 'run-open', watch_id: 'w1', bot: 'kit', status: 'needs_user', summary: '需要处理', session_uuid: 'session-open', started: 180, finished: 230 },
    ],
    watches: [{ id: 'w1', bot: 'kit', enabled: true, spec: { name: '晨间巡检' } }],
    bots: [bot],
    pending: [
      { kind: 'approval', key: 'approval-1', title: '审批操作', subtitle: '等待确认', sessionId: 'sess-1', targetSessionId: 'root-1' },
      { kind: 'plan-review', key: 'plan-1', title: '计划审阅', sessionId: 'sess-2' },
      { kind: 'question', key: 'q-1', title: '待回答', sessionId: 'sess-3' },
    ],
  })
  const { dispose } = await h.register(dir)
  t.after(dispose)

  const first = await h.request('GET')
  assert.equal(first.statusCode, 200)
  assert.equal(first.body.summary.actionCount, 5, 'two tasks + three session interactions; watch runs are excluded')
  assert.equal(first.body.summary.badgeCount, 5)
  assert.equal(first.body.summary.blockingCount, 3)
  assert.equal(first.body.summary.unreadNoticeCount, 0)
  assert.equal(first.body.attentionItems.length, 5)
  assert.equal(first.body.attentionItems.some(item => item.entityKey === 'task:task-done'), false)
  assert.equal(first.body.attentionItems.some(item => item.source?.type === 'watch_run'), false)
  assert.equal(first.body.attentionItems.some(item => /wecom/i.test(JSON.stringify(item))), false)
  assert.equal(first.body.attentionItems.slice(0, 3).every(item => item.blocking === true), true)
  assert.equal(first.body.attentionItems.filter(item => item.kind === 'session_interaction').length, 3)
  assert.ok(first.body.revision > 0)
  assert.equal(first.body.attentionItems.filter(item => item.bot).every(item => item.bot.name === 'Kit'), true)

  await new Promise(resolve => setTimeout(resolve, 5))
  const second = await h.request('GET')
  const pendingTimes = body => Object.fromEntries(body.attentionItems
    .filter(item => item.blocking)
    .map(item => [item.entityKey, [item.createdAt, item.updatedAt]]))
  assert.deepEqual(pendingTimes(second.body), pendingTimes(first.body), 'pending timestamps never jitter between snapshots')
})

test('plugin ActivityItems supersede built-in tasks only while their provider succeeds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const now = Date.now()
  const registry = createActivityRegistry({
    logger: { warn() {} },
  })
  t.after(() => registry.dispose())
  registry.registerProvider({
    id: 'demo',
    label: 'Demo',
    contractVersion: 1,
    async list() {
      return [{
        id: 'item-1',
        title: '插件自定义活动项',
        updatedAt: now - 100,
        supersedes: ['task:plugin-task'],
        actions: [{ id: 'send', label: '发送', style: 'primary', scope: 'both' }],
        card: { blocks: [{ type: 'text', text: '插件摘要' }] },
      }]
    },
    async listProcessed() {
      return [{
        id: 'done-1',
        title: '已发送任务',
        summary: 'API 已接受',
        resolvedAt: now - 200,
        supersedes: ['task:task-done'],
        result: { value: 'sent', label: '已发送', tone: 'cyan' },
      }]
    },
  })
  registry.registerProvider({
    id: 'broken',
    contractVersion: 1,
    async list() { throw new Error('plugin unavailable') },
  })
  const h = harness({
    tasks: [
      task('plugin-task', { updated: now - 1000 }),
      task('broken-task', { updated: now - 900 }),
      task('task-done', {
        title: '已完成任务',
        status: 'done',
        closed: now - 500,
        updated: now - 500,
      }),
    ],
    bots: [bot],
    activityRegistry: registry,
  })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  const res = await h.request('GET')
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.attentionItems.some(item => item.entityKey === 'task:plugin-task'), false)
  assert.equal(res.body.attentionItems.some(item => item.entityKey === 'plugin:demo:item-1'), true)
  assert.equal(res.body.attentionItems.some(item => item.entityKey === 'task:broken-task'), true, 'failed provider keeps the built-in fallback')
  assert.equal(res.body.summary.actionCount, 2)
  assert.equal(res.body.providerErrors.length, 1)
  assert.equal(res.body.providerErrors[0].providerId, 'broken')
  assert.equal(res.body.processedItems.some(item => item.entityKey === 'task:task-done'), false)
  assert.equal(res.body.processedItems.some(item => item.entityKey === 'plugin:demo:done-1'), true)
  assert.equal(res.body.processedItems[0].result.label, '已发送')
  assert.equal(res.body.summary.badgeCount, 2, 'processed plugin items never affect the badge')
})

test('processed history merges closed tasks and resolved sessions, filters 24h history, and paginates up to 50', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const now = Date.now()
  const tasks = Array.from({ length: 25 }, (_, index) => task(`done-${index}`, {
    title: `已完成 ${index}`,
    status: 'done',
    closed: now - index * 1000 - 1000,
    updated: now - index * 1000 - 1000,
  }))
  tasks.push(task('old-done', {
    title: '超过 24 小时',
    status: 'cancelled',
    closed: now - 25 * 3600 * 1000,
    updated: now - 25 * 3600 * 1000,
  }))
  const h = harness({
    tasks,
    bots: [bot],
    pending: [{ kind: 'approval', key: 'pending-1', title: '仍在等待', sessionId: 's-pending' }],
    processed: [
      {
        entityKey: 'session-resolved:r1',
        key: 'r1',
        kind: 'session_interaction',
        interactionKind: 'question',
        title: '已回答的问题',
        summary: '答案',
        result: { value: 'answered', tone: 'blue' },
        resolvedAt: now - 500,
        sessionId: 's1',
        targetSessionId: 'root-1',
      },
      {
        entityKey: 'session-resolved:r2',
        key: 'r2',
        kind: 'session_interaction',
        interactionKind: 'plan-review',
        title: '已拒绝的计划',
        result: { value: 'rejected', tone: 'rose' },
        resolvedAt: now - 600,
        sessionId: 's2',
      },
    ],
  })
  const { dispose } = await h.register(dir)
  t.after(dispose)

  const first = await h.request('GET')
  assert.equal(first.body.summary.actionCount, 1)
  assert.equal(first.body.processedTotal, 27)
  assert.equal(first.body.processedItems.length, 20)
  assert.equal(first.body.processedHasMore, true)
  assert.equal(first.body.processedOffset, 0)
  assert.equal(first.body.processedItems.some(item => item.entityKey === 'task:old-done'), false)
  for (let index = 1; index < first.body.processedItems.length; index += 1) {
    assert.ok(first.body.processedItems[index - 1].resolvedAt >= first.body.processedItems[index].resolvedAt)
  }
  assert.equal(first.body.processedItems.some(item => item.action === 'undo' || /undo/i.test(JSON.stringify(item))), false)

  const page = await h.request('GET', undefined, '/api/kode/activity?processed_offset=20&processed_limit=20')
  assert.equal(page.body.processedItems.length, 7)
  assert.equal(page.body.processedHasMore, false)
  assert.equal(page.body.processedOffset, 20)
  const postPage = await h.request('POST', { action: 'processed_page', offset: 20, limit: 20 })
  assert.deepEqual(postPage.body.processedItems.map(item => item.entityKey), page.body.processedItems.map(item => item.entityKey))
  assert.deepEqual(new Set(page.body.processedItems.map(item => item.entityKey)).size, 7)
})

test('plugin actions dispatch through the owner-only activity API and never optimistically reduce the badge', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const now = Date.now()
  let active = true
  const requests = []
  const registry = createActivityRegistry()
  t.after(() => registry.dispose())
  registry.registerProvider({
    id: 'demo',
    contractVersion: 1,
    async list() {
      return active ? [{
        id: 'item-1',
        title: '插件活动',
        updatedAt: now,
        actions: [{ id: 'send', label: '发送', style: 'primary', scope: 'both' }],
      }] : []
    },
    async listProcessed() {
      return active ? [] : [{
        id: 'item-1',
        title: '插件活动',
        resolvedAt: now + 1,
        result: { value: 'sent', label: '已发送' },
      }]
    },
    async act(request) {
      requests.push(request)
      if (request.actionId === 'fail') return { ok: false, code: 'blocked', error: '暂时不能执行' }
      if (request.actionId === 'send') {
        active = false
        return { ok: true, accepted: true, message: '已接受' }
      }
      return { ok: true }
    },
  })
  const h = harness({ bots: [bot], activityRegistry: registry })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  assert.equal((await h.request('GET')).body.summary.actionCount, 1)

  const failed = await h.request('POST', {
    action: 'plugin_action', providerId: 'demo', itemId: 'item-1', actionId: 'fail',
  })
  assert.equal(failed.statusCode, 200)
  assert.equal(failed.body.ok, false)
  assert.equal(failed.body.code, 'blocked')
  assert.equal(failed.body.error, '暂时不能执行')
  assert.equal(failed.body.summary.actionCount, 1, 'failed action preserves the authoritative badge')
  assert.equal(requests.at(-1).itemId, 'item-1')

  const sent = await h.request('POST', {
    action: 'plugin_action', providerId: 'demo', itemId: 'item-1', actionId: 'send',
    payload: { content: '用户看到的正文' }, requestId: 'req-1',
  })
  assert.equal(sent.statusCode, 200)
  assert.equal(sent.body.ok, true)
  assert.equal(sent.body.accepted, true)
  assert.equal(sent.body.summary.actionCount, 0)
  assert.equal(sent.body.processedItems[0].entityKey, 'plugin:demo:item-1')
  assert.deepEqual(requests.at(-1).payload, { content: '用户看到的正文' })
  assert.equal(requests.at(-1).requestId, 'req-1')

  const beforeUndo = requests.length
  const undo = await h.request('POST', {
    action: 'plugin_action', providerId: 'demo', itemId: 'item-1', actionId: 'undo',
  })
  assert.equal(undo.statusCode, 400)
  assert.equal(requests.length, beforeUndo, 'processed history cannot be undone')
  assert.equal((await h.request('POST', { action: 'plugin_action', providerId: 'demo' })).statusCode, 400)
  const missing = await h.request('POST', {
    action: 'plugin_action', providerId: 'missing', itemId: 'x', actionId: 'send',
  })
  assert.equal(missing.statusCode, 200)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.code, 'provider_not_found')

  const guest = harness({ activityRegistry: registry, owner: false })
  const guestRegistration = await guest.register(dir)
  t.after(guestRegistration.dispose)
  const denied = await guest.request('POST', {
    action: 'plugin_action', providerId: 'demo', itemId: 'item-1', actionId: 'send',
  })
  assert.equal(denied.statusCode, 403)
})

test('ActivityNotice delivery is deduplicated, absorbed by active subjects, and read state is idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({ tasks: [task('task-1', { payload: { subject: 'linked' } })], bots: [bot] })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  const now = Date.now()

  const first = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'task:task-1', dedupeKey: 'watch:1', title: '被折叠的提醒', body: '不应重复',
      createdAt: now - 1000, deepLink: { type: 'session', sessionId: 'root-1' },
    },
  })
  assert.equal(first.statusCode, 200)
  assert.equal(first.body.notifications.length, 0, 'unread notice with an active attention subject is folded')
  assert.equal(first.body.summary.unreadNoticeCount, 0)

  const second = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:report:2', dedupeKey: 'watch:2', title: '新的巡检报告', body: '主分支通过',
      createdAt: now - 900, deepLink: { type: 'session', sessionId: 'root-2' },
    },
  })
  assert.equal(second.statusCode, 200)
  assert.equal(second.body.notifications.length, 1)
  assert.equal(second.body.summary.unreadNoticeCount, 1)
  assert.equal(second.body.summary.badgeCount, 1, 'unread notices do not enter the v1 desktop badge')
  assert.equal(second.body.notifications[0].unread, true)

  const replay = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:report:2', dedupeKey: 'watch:2', title: '重复标题', createdAt: now - 800,
    },
  })
  assert.equal(replay.body.notifications.length, 1, 'same dedupeKey does not add a notice')
  assert.equal(replay.body.notifications[0].title, '新的巡检报告')

  const read = await h.request('POST', { action: 'read', id: second.body.noticeId })
  assert.equal(read.statusCode, 200)
  assert.equal(read.body.summary.unreadNoticeCount, 0)
  assert.equal(read.body.summary.readNoticeCount, 1)
  assert.equal(read.body.notifications.length, 0, 'read notices are excluded from active notifications')
  const versions = read.body.revision
  const again = await h.request('POST', { action: 'read', id: second.body.noticeId })
  assert.equal(again.body.revision, versions, 'repeated read is idempotent')
})

test('Task Center sync notice captures bounded highlights and ack is idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({ bots: [bot] })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  const now = Date.now()
  const highlights = Array.from({ length: 8 }, (_, index) => ({
    taskKey: `tc_${index}`, externalId: `bug:${index}`, title: `任务 ${index}`,
    cause: index === 0 ? 'mention' : 'new', severity: index === 0 ? 'high' : 'normal',
  }))
  const ingest = await h.request('POST', {
    action: 'ingest_task_center',
    notice: {
      schemaVersion: 1, noticeId: 'tc_notice_1', providerId: 'tapd', installationId: 'inst',
      sourceName: 'TAPD', project: { key: '701', label: '支付平台' }, batchId: 'batch_1',
      count: 3, highlights, createdAt: now - 1000,
      deepLink: { entry: 'task-center', filter: { view: 'new', batchId: 'batch_1' }, highlightTaskKeys: ['tc_0'] },
      systemNotification: { eligible: true, reason: 'mention' },
      dedupeKey: 'tapd:inst:701:batch_1',
    },
  })
  assert.equal(ingest.statusCode, 200)
  assert.equal(ingest.body.summary.unreadNoticeCount, 1)
  assert.equal(ingest.body.summary.badgeCount, 0, 'Task Center notices stay outside the v1 badge')
  const notice = ingest.body.notifications[0]
  assert.equal(notice.kind, 'task_center_sync')
  assert.equal(notice.payload.count, 3)
  assert.equal(notice.payload.highlights.length, 5)
  assert.equal(notice.payload.systemNotification.eligible, true)
  assert.equal(notice.systemNotification.eligible, true)

  const duplicate = await h.request('POST', {
    action: 'ingest_task_center',
    notice: {
      schemaVersion: 1, noticeId: 'tc_notice_1', providerId: 'tapd', project: { key: '701', label: '支付平台' },
      batchId: 'batch_1', count: 3, dedupeKey: 'tapd:inst:701:batch_1', createdAt: now - 1000,
    },
  })
  assert.equal(duplicate.body.summary.unreadNoticeCount, 1)
  assert.equal(duplicate.body.notifications.length, 1)

  const ack = await h.request('POST', {
    action: 'ack_task_center', noticeId: 'tc_notice_1', ackId: 'ack_1', batchId: 'batch_1',
    viewedTaskKeys: ['tc_0'], viewedAt: 1100,
  })
  assert.equal(ack.statusCode, 200)
  assert.equal(ack.body.summary.unreadNoticeCount, 0)
  assert.equal(ack.body.summary.readNoticeCount, 1)
  assert.equal(ack.body.notifications.length, 0, 'acked task-center notice leaves active notifications')
  const ackVersion = ack.body.revision
  const repeat = await h.request('POST', {
    action: 'ack_task_center', noticeId: 'tc_notice_1', ackId: 'ack_1', batchId: 'batch_1',
    viewedTaskKeys: ['tc_0'], viewedAt: 1200,
  })
  assert.equal(repeat.body.summary.unreadNoticeCount, 0)
  assert.equal(repeat.body.revision, ackVersion, 'duplicate ack does not decrement again')
})

test('activity notices expire, retract, validate, and reject non-owner requests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({ bots: [bot] })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  const now = Date.now()
  const base = {
    schemaVersion: 1, kind: 'extension.ci', source: { type: 'extension' }, subjectKey: 'ci:1',
    dedupeKey: 'ci:1:fail', title: 'CI 失败', body: '3 个失败用例', createdAt: now - 1000,
  }
  const expired = await h.request('POST', { action: 'deliver', notice: { ...base, dedupeKey: 'ci:expired', expiresAt: now - 1 } })
  assert.equal(expired.body.notifications.length, 0)
  const bad = await h.request('POST', { action: 'deliver', notice: { ...base, schemaVersion: 0 } })
  assert.equal(bad.statusCode, 400)
  const delivered = await h.request('POST', { action: 'deliver', notice: base })
  const noticeId = delivered.body.noticeId
  assert.equal(delivered.body.notifications.length, 1)
  const retracted = await h.request('POST', { action: 'retract', id: noticeId })
  assert.equal(retracted.body.notifications.length, 0)
  assert.equal(retracted.body.summary.unreadNoticeCount, 0)
  const guest = harness({ bots: [bot], owner: false })
  const guestRegistration = await guest.register(dir)
  t.after(guestRegistration.dispose)
  assert.equal((await guest.request('GET')).statusCode, 403)
  assert.equal((await h.request('POST', { action: 'unknown-action' })).statusCode, 400)
})

test('activity viewing suppresses background completion notices until the session is left', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({ bots: [bot] })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  assert.equal((await h.request('POST', { action: 'viewing', clientId: 'desktop-1', sessionId: 'sess-1' })).statusCode, 200)
  assert.equal(dispose.isViewing('sess-1'), true)
  assert.equal(dispose.isViewing('sess-2'), false)
  await h.request('POST', { action: 'viewing', clientId: 'desktop-1', sessionId: '' })
  assert.equal(dispose.isViewing('sess-1'), false)

  const notice = {
    schemaVersion: 1, kind: 'session_completed',
    source: { type: 'session', id: 'sess-2', label: '会话' },
    subjectKey: 'session:sess-2', dedupeKey: 'session-completed:sess-2:1',
    title: '后台会话', body: '本轮已完成', createdAt: Date.now(), severity: 'info',
    deepLink: { type: 'session', entry: 'session', sessionId: 'sess-2', targetSessionId: 'sess-2' },
  }
  const delivered = await dispose.deliver(notice)
  assert.equal(delivered.changed, true)
  const snapshot = await h.request('GET')
  assert.equal(snapshot.body.summary.unreadNoticeCount, 1)
  assert.equal(snapshot.body.notifications[0].kind, 'session_completed')
  assert.equal(snapshot.body.notifications[0].deepLink.targetSessionId, 'sess-2')
  assert.equal((await dispose.deliver(notice)).changed, false, 'the same completion dedupe key is written once')
})

test('session completion notices fold while the same session still has a pending interaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({
    bots: [bot],
    pending: [{ kind: 'approval', key: 'a1', title: '等待确认', sessionId: 'sess-9' }],
  })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  await dispose.deliver({
    schemaVersion: 1, kind: 'session_completed',
    source: { type: 'session', id: 'sess-9', label: '会话' },
    subjectKey: 'session:sess-9', dedupeKey: 'session-completed:sess-9:1',
    title: '等待你的会话', body: '本轮已完成', createdAt: Date.now(), severity: 'info',
  })
  const snapshot = await h.request('GET')
  assert.equal(snapshot.body.summary.actionCount, 1)
  assert.equal(snapshot.body.summary.unreadNoticeCount, 0, 'a completion notice for an active session subject is folded')
  assert.equal(snapshot.body.notifications.length, 0)
})

test('unified activity forwards owner actions and overlays native blocking approvals', async t => {
  const calls = []
  const h = harness({ pending: [{ kind: 'approval', sessionId: 'local', title: 'Allow?' }],
    bridgeRequest: async (method, path, body) => {
      calls.push({method,path,body})
      if (method === 'POST') return { ok: true }
      return { summary: { action_count: 1, blocking_count: 0 }, items: path.includes('completed') ? [] :
        [{ entity_key: 'proposal:one', id:'one', kind:'proposal', title:'Review', data:{}, actions:['approve'] }] }
    } })
  t.after((await h.register()).dispose)
  const { body } = await h.request('GET')
  assert.equal(body.summary.badgeCount, 2)
  assert.equal(body.attentionItems.find(r => r.blocking).sessionId, 'local')
  assert.equal(h.calls.includes(WATCHES), false)
  assert.equal(h.calls.includes(BOTS), false)
  const action = { action:'approve', entity_key:'proposal:one' }
  await h.request('POST', { action:'activity_act', body:action })
  assert.deepEqual(calls.at(-1), { method:'POST',path:'/api/v1/activity/act',body:action })
})

test('legacySnapshot filters read notices consistently and supports read_all, clear_all, and retract_all', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({ tasks: [task('needs-approval', { kind: 'plan', title: '审批计划' })], bots: [bot] })
  const { dispose } = await h.register(dir)
  t.after(dispose)
  const now = Date.now()

  await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'session_completed', source: { type: 'session', label: '会话' },
      subjectKey: 'task:needs-approval', dedupeKey: 'folded:1', title: '被折叠的通知', createdAt: now - 4000,
    },
  })
  const n1 = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:1', dedupeKey: 'notice:1', title: '巡检报告 1', body: '正常', createdAt: now - 3000,
    },
  })
  const n2 = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:2', dedupeKey: 'notice:2', title: '巡检报告 2', body: '正常', createdAt: now - 2000,
    },
  })
  await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:expired', dedupeKey: 'notice:expired', title: '已过期', createdAt: now - 5000, expiresAt: now - 10,
    },
  })

  const before = await h.request('GET')
  assert.equal(before.body.notifications.length, 2)
  assert.equal(before.body.summary.unreadNoticeCount, 2)
  assert.equal(before.body.summary.readNoticeCount, 0)
  assert.equal(before.body.summary.actionCount, 1, 'needs_user plan stays in actionCount')

  const singleRead = await h.request('POST', { action: 'read', id: n1.body.noticeId })
  assert.equal(singleRead.body.notifications.length, 1)
  assert.equal(singleRead.body.notifications[0].id, n2.body.noticeId)
  assert.equal(singleRead.body.summary.unreadNoticeCount, 1)
  assert.equal(singleRead.body.summary.readNoticeCount, 1)

  const readAll = await h.request('POST', { action: 'read_all' })
  assert.equal(readAll.statusCode, 200)
  assert.equal(readAll.body.readCount, 2, 'marks remaining unread active notices (including folded) without touching expired')
  assert.equal(readAll.body.notifications.length, 0, 'read notices never linger in active notifications')
  assert.equal(readAll.body.summary.unreadNoticeCount, 0)
  assert.equal(readAll.body.summary.readNoticeCount, 3)
  assert.equal(readAll.body.attentionItems.length, 1, 'read_all never deletes needs_user tasks')

  const readAllRepeat = await h.request('POST', { action: 'read_all' })
  assert.equal(readAllRepeat.body.readCount, 0)
  assert.equal(readAllRepeat.body.revision, readAll.body.revision, 'repeated read_all is idempotent')

  const clearAll = await h.request('POST', { action: 'clear_all' })
  assert.equal(clearAll.statusCode, 200)
  assert.equal(clearAll.body.clearedCount, 3, 'clear_all retracts all non-expired active notices including read ones')
  assert.equal(clearAll.body.notifications.length, 0)
  assert.equal(clearAll.body.summary.unreadNoticeCount, 0)
  assert.equal(clearAll.body.summary.readNoticeCount, 0)
  assert.equal(clearAll.body.attentionItems.length, 1, 'clear_all never deletes needs_user tasks')

  const clearAllRepeat = await h.request('POST', { action: 'clear_all' })
  assert.equal(clearAllRepeat.body.clearedCount, 0)
  assert.equal(clearAllRepeat.body.revision, clearAll.body.revision, 'repeated clear_all is idempotent')

  const dedupedAfterClear = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:2', dedupeKey: 'notice:2', title: '重复送达', createdAt: now - 100,
    },
  })
  assert.equal(dedupedAfterClear.body.notifications.length, 0, 'cleared dedupeKey stays suppressed')

  await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:3', dedupeKey: 'notice:3', title: '新通知 3', createdAt: now,
    },
  })
  const retractAll = await h.request('POST', { action: 'retract_all' })
  assert.equal(retractAll.statusCode, 200)
  assert.equal(retractAll.body.clearedCount, 1)
  assert.equal(retractAll.body.notifications.length, 0)
  assert.equal(retractAll.body.summary.unreadNoticeCount, 0)
  assert.equal(retractAll.body.summary.readNoticeCount, 0)
})

test('unified snapshot separates unread notifications from completed read notices', async t => {
  const h = harness({
    bridgeRequest: async (_method, path) => {
      if (path.includes('completed')) {
        return {
          summary: { action_count: 1, blocking_count: 0 },
          items: [
            { entity_key: 'notice:read-1', id: 'read-1', kind: 'notice', title: '已读通知', excerpt: 'ok', updated_at: 100, completed: true, data: { id: 'read-1', readAt: 100 } },
          ],
        }
      }
      return {
        summary: { action_count: 2, blocking_count: 0 },
        items: [
          { entity_key: 'notice:unread-1', id: 'unread-1', kind: 'notice', title: '未读通知', excerpt: 'new', updated_at: 200, completed: false, data: { id: 'unread-1', readAt: null }, actions: ['complete'] },
          { entity_key: 'plan:p1', id: 'p1', kind: 'plan', title: '待批计划', excerpt: 'review', updated_at: 150, completed: false, data: {}, actions: ['approve', 'reject'] },
        ],
      }
    },
  })
  t.after((await h.register()).dispose)
  const { body } = await h.request('GET')
  assert.equal(body.unified, true)
  assert.equal(body.notifications.length, 1)
  assert.equal(body.notifications[0].id, 'unread-1')
  assert.equal(body.notifications[0].unread, true)
  assert.equal(body.summary.unreadNoticeCount, 1)
  assert.equal(body.summary.readNoticeCount, 1)
})

test('unified snapshot reads global notice counts from activity-notifications beyond 24h and off-page, with safe fallback on read error', async t => {
  const now = Date.now()
  let docRev = 3
  let docValue = {
    version: 1,
    revision: 3,
    notifications: [
      { id: 'old-read', dedupeKey: 'old-read', subjectKey: 's:1', title: '超过 24 小时已读', createdAt: now - 48 * 3600 * 1000, readAt: now - 36 * 3600 * 1000, retractedAt: null, expiresAt: null },
      { id: 'offpage-read', dedupeKey: 'offpage-read', subjectKey: 's:2', title: '被挤出分页已读', createdAt: now - 2 * 3600 * 1000, readAt: now - 3600 * 1000, retractedAt: null, expiresAt: null },
      { id: 'expired-read', dedupeKey: 'expired-read', subjectKey: 's:3', title: '已过期', createdAt: now - 5 * 3600 * 1000, readAt: now - 4 * 3600 * 1000, retractedAt: null, expiresAt: now - 1000 },
      { id: 'retracted-read', dedupeKey: 'retracted-read', subjectKey: 's:4', title: '已撤回', createdAt: now - 5 * 3600 * 1000, readAt: now - 4 * 3600 * 1000, retractedAt: now - 2000, expiresAt: null },
      { id: 'still-unread', dedupeKey: 'still-unread', subjectKey: 's:5', title: '未读', createdAt: now - 1000, readAt: null, retractedAt: null, expiresAt: null },
    ],
    acks: [],
  }
  const h = harness({
    bridgeRequest: async (_method, path) => {
      if (path.includes('completed')) {
        // Simulate page 1 / 24h filter containing zero notice items even though doc has 2 live read notices.
        return { summary: { action_count: 1, blocking_count: 0 }, items: [], cursor: '20' }
      }
      const unread = docValue.notifications.filter(n => !n.readAt && !n.retractedAt && !(n.expiresAt && n.expiresAt <= now))
      return {
        summary: { action_count: unread.length, blocking_count: 0 },
        items: unread.map(n => ({ entity_key: `notice:${n.id}`, id: n.id, kind: 'notice', title: n.title, excerpt: '', updated_at: n.createdAt, completed: false, data: n, actions: ['complete'] })),
      }
    },
    documentCall: async (_path, body) => {
      if (body === undefined) return { revision: docRev, value: structuredClone(docValue) }
      docRev += 1
      docValue = structuredClone(body.value)
      return { revision: docRev, value: structuredClone(docValue) }
    },
  })
  t.after((await h.register()).dispose)

  const initial = await h.request('GET')
  assert.equal(initial.statusCode, 200)
  assert.equal(initial.body.summary.unreadNoticeCount, 1)
  assert.equal(initial.body.summary.readNoticeCount, 2, 'counts both >24h and off-page read notices while excluding expired and retracted')

  const cleared = await h.request('POST', { action: 'clear_all' })
  assert.equal(cleared.statusCode, 200)
  assert.equal(cleared.body.clearedCount, 3, 'clears 1 unread + 2 live read notices')
  assert.equal(cleared.body.summary.unreadNoticeCount, 0)
  assert.equal(cleared.body.summary.readNoticeCount, 0)

  // Document read error safely falls back to current page counts and logs a debug message.
  const debugLogs = []
  const fallbackHarness = harness({
    logger: { debug: (...args) => debugLogs.push(args.join(' ')) },
    bridgeRequest: async (_method, path) => {
      if (path.includes('completed')) {
        return {
          summary: { action_count: 0, blocking_count: 0 },
          items: [{ entity_key: 'notice:r1', id: 'r1', kind: 'notice', title: '已读', excerpt: '', updated_at: now - 500, completed: true, data: { id: 'r1', readAt: now - 500 } }],
        }
      }
      return { summary: { action_count: 0, blocking_count: 0 }, items: [] }
    },
    documentCall: async () => { throw Object.assign(new Error('backend busy'), { status: 503 }) },
  })
  t.after((await fallbackHarness.register()).dispose)
  const fallback = await fallbackHarness.request('GET')
  assert.equal(fallback.statusCode, 200)
  assert.equal(fallback.body.summary.readNoticeCount, 1, 'falls back to page count when document read fails')
  assert.ok(debugLogs.some(line => line.includes('backend busy')), 'logs debug message on document read fallback')
})

test('mutate retries up to 3 times on 409 document conflicts and fails cleanly when conflicts persist', async t => {
  let docRev = 1
  let docValue = { version: 1, revision: 1, notifications: [], acks: [] }
  let failWrites = 3
  let writeAttempts = 0
  const h = harness({
    bots: [bot],
    documentCall: async (_path, body) => {
      if (body === undefined) return { revision: docRev, value: structuredClone(docValue) }
      writeAttempts += 1
      if (failWrites > 0) {
        failWrites -= 1
        docRev += 1
        throw Object.assign(new Error('configuration changed (409)'), { status: 409 })
      }
      docRev += 1
      docValue = structuredClone(body.value)
      return { revision: docRev, value: structuredClone(docValue) }
    },
  })
  t.after((await h.register()).dispose)

  const delivered = await h.request('POST', {
    action: 'deliver',
    notice: {
      schemaVersion: 1, kind: 'watch_report', source: { type: 'extension', label: 'Watch' },
      subjectKey: 'watch:retry', dedupeKey: 'retry:1', title: '409 重试测试', createdAt: Date.now(),
    },
  })
  assert.equal(delivered.statusCode, 200, 'succeeds on the 4th write attempt after 3 consecutive 409 conflicts')
  assert.equal(writeAttempts, 4)
  assert.equal(delivered.body.summary.unreadNoticeCount, 1)

  failWrites = 5
  writeAttempts = 0
  const exhausted = await h.request('POST', { action: 'clear_all' })
  assert.equal(exhausted.statusCode, 409, 'returns 409 once 3 retries are exhausted')
  assert.equal(writeAttempts, 4, 'performs 1 initial write + 3 retries')
})
