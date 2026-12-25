import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerActivityApi } from '../src/activity-api.js'

const WATCHES = '/api/v1/messaging/workbench/watches'
const BOTS = '/api/v1/messaging/workbench/bots'

function harness({ tasks = [], runs = [], watches = [], bots = [], pending = [], revision = 7, owner = true } = {}) {
  let handler
  let pendingRows = pending
  const calls = []
  const ctx = {
    connection: { admit: () => owner ? { peer: { principal: { kind: 'owner' } } } : { rejection: 403 } },
    webServer: { register: route => { handler = route.handler; return () => { handler = null } } },
  }
  const backend = {
    call: async path => {
      calls.push(path)
      if (path === WATCHES) return { revision, watches, tasks, runs }
      if (path === BOTS) return { bots }
      if (String(path).includes('/documents/')) {
        throw Object.assign(new Error('unknown workbench document'), { status: 404 })
      }
      throw new Error(`unexpected backend path: ${path}`)
    },
  }
  const request = async (method, body) => {
    const req = {
      method,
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
    const dispose = registerActivityApi(ctx, backend, { getPending: () => pendingRows, storageDir })
    return { dispose }
  }
  return {
    register, request, calls,
    setPending(next) { pendingRows = next },
    get handler() { return handler },
  }
}

const task = (id, overrides = {}) => ({
  id, bot: 'kit', kind: 'task', status: 'needs_user', title: id, detail: '', reason: '',
  payload: {}, session_uuid: null, created: 100, updated: 200, ...overrides,
})
const bot = { id: 'kit', name: 'Kit', avatar: null, agent_type: 'codex' }

test('activity snapshot aggregates tasks, deduplicates covered watch runs, and includes session interactions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-activity-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const h = harness({
    tasks: [
      task('plan-1', {
        kind: 'plan',
        title: '企微回复草稿',
        payload: { decision_summary: '问题：进度？\n回复：已完成', wecom_chat: { draftId: 'd1' } },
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

  const res = await h.request('GET')
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.summary.actionCount, 6, 'two tasks + one uncovered run + three session interactions')
  assert.equal(res.body.summary.badgeCount, 6)
  assert.equal(res.body.summary.unreadNoticeCount, 0)
  assert.equal(res.body.attentionItems.length, 6)
  assert.equal(res.body.attentionItems.some(item => item.entityKey === 'task:task-done'), false)
  assert.equal(res.body.attentionItems.some(item => item.entityKey === 'run:run-covered'), false)
  assert.equal(res.body.attentionItems.find(item => item.entityKey === 'task:plan-1').attentionType, 'wecom_reply_draft')
  assert.equal(res.body.attentionItems.filter(item => item.kind === 'session_interaction').length, 3)
  assert.ok(res.body.revision > 0)
  assert.equal(res.body.attentionItems.filter(item => item.bot).every(item => item.bot.name === 'Kit'), true)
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
  assert.equal(read.body.notifications[0].unread, false)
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
  assert.equal(ack.body.notifications[0].unread, false)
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
