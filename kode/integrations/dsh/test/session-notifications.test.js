import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createBrowserAgentBroker, isOwnerBrowserSession } from '../src/browser-agent-broker.js'
import { registerSessionNotifications, registerNotificationSettings } from '../src/session-notifications.js'
import { installSessionNotifications } from '../packages/transport/notifications.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const nextTick = () => new Promise(resolve => setImmediate(resolve))
function host(backend, options = {}) {
  const ctx = new Context(), registry = new AgentRegistry(ctx), routes = [], detach = []
  ctx.provide('webServer', { register: route => { routes.push(route); return () => routes.splice(routes.indexOf(route), 1) } })
  ctx.provide('connection', { admit: req => req.owner ? { peer: { principal: { kind: 'owner' } } } : { rejection: 403 } })
  const opts = typeof options?.onWake === 'function' ? { browserAgent: options } : options
  const unregister = registerSessionNotifications(ctx, { waitMs: 5, backend, ...opts })
  const add = (id, parentSession) => {
    const agent = { id, status: 'running', session: { id, header: { title: 'Fixture conversation', parentSession } }, inbox: { nextTurn: [], nextStep: [] } }
    detach.push(registry.enter(agent))
    return agent
  }
  const agent = add('fixture-session')
  const dispose = () => {
    unregister()
    for (const leave of detach) leave()
    return ctx.fiber.dispose()
  }
  const open = (options = {}) => {
    const res = new EventEmitter(); res.chunks = []; res.writeHead = status => { res.status = status }; res.write = text => { res.chunks.push(text); return true }; res.end = () => res.emit('close')
    routes[0].handler({ owner: true, method: 'GET', headers: {}, ...options }, res)
    // Named events (capabilities, directory and board wake-ups) are not notices.
    res.rows = () => res.chunks.filter(chunk => !chunk.startsWith('event: ')).flatMap(chunk => chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))))
    res.cursors = () => res.chunks.flatMap(chunk => chunk.split('\n').filter(line => line.startsWith('id: ')).map(line => line.slice(4)))
    return res
  }
  return { ctx, agent, add, open, dispose,
    disposeActivityProcessed: () => unregister.activityProcessed?.() ?? [],
    event: (kind, seq = 1, target = agent) => ctx.emit('session/event', target.session, { type: 'turn/end', seq, data: { reason: { kind } } }),
    idle(target = agent) { target.status = 'idle'; ctx.emit('agent/status', { agent: target, status: 'idle' }) },
  }
}
const botNotice = { kind: 'bot-notice', bot: 'kit', session_id: 'stale-main', source_session_id: 42, notification_id: 'bn_live', title: '伙伴提醒', body: '看一下' }

function treeBackend(readTree, sessions = []) {
  return {
    async stream() { return new ReadableStream({ start(controller) { controller.close() } }) },
    async call(path) {
      if (path.endsWith('/session-tree')) return { value: await readTree() }
      if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions }
      if (path.endsWith('/workspaces')) return { value: {} }
      assert.fail(`Unexpected backend read: ${path}`)
    },
  }
}

function routeFields(source, parent, root) {
  return { sessionId: source, sourceSessionId: source, parentSessionId: parent, rootSessionId: root, targetSessionId: root }
}

function assertRoute(event, source, parent, root) {
  const expected = routeFields(source, parent, root)
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, event[key]])), expected)
}

test('host forwards live partner notifications once and snapshots unread without replaying history', async () => {
  let incoming, stop
  const backend = { stream: async (path, signal) => {
    assert.equal(path, '/api/v1/messaging/extensions/ui/stream')
    stop = signal
    return new ReadableStream({ start(controller) { incoming = controller } })
  } }
  const h = host(backend), stream = h.open()
  const encoder = new TextEncoder()
  const write = (event, fields, parts = false) => {
    const bytes = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(fields)}\n\n`)
    if (parts) {
      const split = bytes.indexOf(229) + 1
      incoming.enqueue(bytes.subarray(0, split))
      incoming.enqueue(bytes.subarray(split))
    } else incoming.enqueue(bytes)
  }
  try {
    h.event('completed'); h.idle(); await nextTick()
    const [cursor] = stream.cursors()
    write('bot-notifications-snapshot', { unread_by_bot: { kit: 1 } })
    write('bot-notifications-updated', { extension: 'kode', bot: 'kit', notification_unread: 2 })
    const { kind, ...payload } = botNotice
    write('notify', { extension: 'third-party', ...payload, notification_id: 'spoof' })
    write('notify', { extension: 'kode', ...payload }, true)
    write('notify', { extension: 'kode', ...payload })
    await delay(10)
    assert.deepEqual(stream.rows().map(row => row.kind), ['completed', 'bot-notifications-snapshot', 'bot-notifications-updated', 'bot-notice'])
    const { id, key, ...notice } = stream.rows().at(-1)
    assert.equal(key, botNotice.notification_id)
    assert.equal(id, botNotice.notification_id)
    assert.deepEqual(notice, { ...botNotice, group: 'bot:kit', body_plain: botNotice.body, silent: false })
    assert.deepEqual(h.open().rows(), [{ kind: 'bot-notifications-snapshot', unread_by_bot: { kit: 2 } }])
    assert.deepEqual(h.open({ headers: { 'last-event-id': cursor } }).rows().map(row => row.kind), ['bot-notice', 'bot-notifications-snapshot'])
    assert.deepEqual(h.open({ headers: { 'last-event-id': stream.cursors().at(-1) } }).rows().map(row => row.kind), ['bot-notifications-snapshot'])
    write('stream.missed', { snapshot: { notification_unread: { rex: 3 } } })
    write('bot-notifications-updated', { extension: 'kode', bot: 'rex', notification_unread: 0 })
    await delay(10)
    assert.deepEqual(h.open().rows(), [{ kind: 'bot-notifications-snapshot', unread_by_bot: {} }])
    const metadata = { extension: 'kode', bot: 'kit', bot_name: 'Kit', avatar: 'gallery/kit', bot_agent_type: 'codex', severity: 'success', title: 'Kit', subtitle: '完成报告', body: '**Done**', body_plain: 'Done', source_session_id: 42, session_id: 1, silent: true }
    write('notify', { ...metadata, desktop_only: true, turn_id: 'turn-1' })
    write('notify', { ...metadata, notification_kind: 'digest', key: 'turn-1' })
    write('notification-close', { extension: 'kode', bot: 'kit', group: 'bot:kit', target_id: 'report:kit:turn-1' })
    write('notification-close', { extension: 'kode', bot: 'kit', group: 'bot:kit' })
    await delay(10)
    const [report, digest, close, closeGroup] = stream.rows().slice(-4)
    assert.deepEqual(report, { kind: 'bot-notice', id: 'report:kit:turn-1', key: 'report:kit:turn-1', group: 'bot:kit', notification_kind: 'report', desktop_only: true,
      ...Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== 'extension')) })
    assert.equal(digest.id, 'digest-kit-turn-1')
    assert.deepEqual(close, { kind: 'notification-close', group: 'bot:kit', target_id: report.id })
    assert.deepEqual(closeGroup, { kind: 'notification-close', group: 'bot:kit' })
  } finally { h.dispose(); incoming.close() }
  assert.equal(stop.aborted, true)
})
test('completion waits for the idle edge and skips queued work, cancellation and errors', async () => {
  const h = host(), stream = h.open()
  try {
    h.event('completed'); assert.equal(stream.rows().length, 0)
    h.idle(); await nextTick(); assert.equal(stream.rows()[0].kind, 'completed')
    assertRoute(stream.rows()[0], h.agent.id, null, h.agent.id)
    h.idle(); assert.equal(stream.rows().length, 1)
    h.agent.inbox.nextTurn.push({}); h.event('completed', 2); h.idle(); h.agent.inbox.nextTurn = []
    h.event('completed', 3); h.event('error', 4); h.idle()
    for (const kind of ['aborted', 'interrupted', 'error']) { h.event(kind); h.idle() }
    await nextTick()
    assert.equal(stream.rows().length, 1)
  } finally { h.dispose() }
})
test('completion preserves the source and resolves both single-level and nested header routes', async () => {
  const h = host(), stream = h.open()
  try {
    const a = h.add('A'), b = h.add('B', a.id), c = h.add('C', b.id)
    for (const agent of [b, c]) { h.event('completed', 1, agent); h.idle(agent) }
    await nextTick()
    const [first, second] = stream.rows()
    assertRoute(first, 'B', 'A', 'A')
    assertRoute(second, 'C', 'B', 'A')
    assert.deepEqual(stream.rows().map(row => row.key), ['B:1', 'C:1'])
  } finally { await h.dispose() }
})
test('background session completions feed activity reminders while the session currently viewed stays quiet', async () => {
  const delivered = []
  const h = host(undefined, {
    deliverActivity: async notice => { delivered.push(notice) },
    isActivityViewing: sessionId => sessionId === 'viewed',
  })
  try {
    const viewed = h.add('viewed')
    h.event('completed', 1, viewed); h.idle(viewed)
    const background = h.add('background')
    h.event('completed', 2, background); h.idle(background)
    await nextTick()
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].kind, 'session_completed')
    assert.equal(delivered[0].subjectKey, 'session:background')
    assert.equal(delivered[0].dedupeKey, 'session-completed:background:2')
    assert.deepEqual(delivered[0].deepLink, { type: 'session', entry: 'session', sessionId: 'background', targetSessionId: 'background' })
    assert.equal(delivered[0].message, undefined)
  } finally { await h.dispose() }
})
test('tree-only helper and subtask edges resolve aliases and combine with a header parent', async () => {
  const h = host(treeBackend(() => ({ links: {
    'alias-B': { parent: 'A', kind: 'helper' },
    C: { parent: 'alias-B', kind: 'subtask' },
    D: { parent: 'other', kind: 'helper' },
  } }), [{ runtime: 'dsh', session_uuid: 'alias-B', runtime_session_id: 'B' }]))
  const stream = h.open()
  try {
    h.add('A'); h.add('B')
    const c = h.add('C'), d = h.add('D', 'B')
    for (const agent of [c, d]) { h.event('completed', 1, agent); h.idle(agent) }
    await nextTick()
    assertRoute(stream.rows()[0], 'C', 'B', 'A')
    assertRoute(stream.rows()[1], 'D', 'B', 'A')
  } finally { await h.dispose() }
})
test('cyclic delegation falls back to the source and self links are ignored', async () => {
  const h = host(treeBackend(() => ({ links: {
    B: { parent: 'C', kind: 'helper' },
    C: { parent: 'B', kind: 'helper' },
    D: { parent: 'D', kind: 'helper' },
  } })))
  const stream = h.open()
  try {
    const c = h.add('C'), d = h.add('D', 'D')
    for (const agent of [c, d]) { h.event('completed', 1, agent); h.idle(agent) }
    await nextTick()
    assertRoute(stream.rows()[0], 'C', 'B', 'C')
    assertRoute(stream.rows()[1], 'D', null, 'D')
  } finally { await h.dispose() }
})
test('owner-only SSE reconnects after its cursor and never replays old completion on a fresh connection', async () => {
  const h = host()
  try {
    assert.equal(h.open({ owner: false }).status, 403)
    assert.equal(h.open({ method: 'POST' }).status, 405)
    const stream = h.open(); h.event('completed'); h.idle(); await nextTick()
    const [cursor] = stream.cursors(); h.event('completed', 2); h.idle(); await nextTick()
    assert.equal(h.open().rows().length, 0)
    assert.deepEqual(h.open({ headers: { 'last-event-id': cursor } }).rows().map(row => row.key), [`${h.agent.id}:2`])
  } finally { h.dispose() }
})
for (const event of ['user-questions/request', 'approval/request']) test(`${event}: live wait notifies once, resolves and preserves the answerer`, async () => {
  const h = host(), stream = h.open(), gate = Promise.withResolvers()
  const off = h.ctx.on(event, () => gate.promise)
  try {
    h.add('A'); h.add('B', 'A'); const agent = h.add('C', 'B')
    const waiting = h.ctx.waterfall(event, { agent }, () => { throw Error('must not lose the answerer') })
    await delay(15); assert.equal(stream.rows().length, 1)
    const [banner] = stream.rows()
    assert.equal(h.open().rows()[0].id, banner.id)
    assertRoute(banner, 'C', 'B', 'A')
    gate.resolve('original-answer'); assert.equal(await waiting, 'original-answer')
    const resolved = stream.rows().at(-1)
    assert.equal(resolved.kind, 'resolved'); assert.equal(h.open().rows().length, 0)
    assert.equal(resolved.key, banner.key)
    assertRoute(resolved, 'C', 'B', 'A')
  } finally { gate.resolve(); off(); h.dispose() }
})
test('plan-review intent publishes a stable blocking notice and records a read-only resolution', async () => {
  const changes = []
  const h = host(undefined, { waitMs: 5, onPendingChange: () => changes.push(Date.now()) }), stream = h.open(), gate = Promise.withResolvers()
  const off = h.ctx.on('user-questions/request', () => gate.promise)
  try {
    const waiting = h.ctx.waterfall('user-questions/request', {
      agent: h.agent,
      questions: [{ question: '是否批准该发布计划？', intent: { kind: 'plan-review' } }],
    }, () => gate.promise)
    await delay(20)
    const pending = stream.rows().find(row => row.kind === 'plan-review')
    assert.ok(pending)
    assert.equal(pending.subtitle, '计划待审')
    assert.equal(pending.activitySummary, '是否批准该发布计划？')
    const replay = h.open().rows().find(row => row.kind === 'plan-review')
    assert.equal(replay.createdAt, pending.createdAt, 'pending createdAt stays stable across snapshots')
    assert.equal(replay.updatedAt, pending.updatedAt, 'pending updatedAt stays stable across snapshots')
    assert.equal(changes.length, 1)

    gate.resolve({ answers: [{ selected: ['不同意'] }] })
    const value = await waiting
    assert.deepEqual(value, { answers: [{ selected: ['不同意'] }] })
    const resolved = stream.rows().at(-1)
    assert.equal(resolved.kind, 'resolved')
    assert.equal(resolved.key, pending.key)
    await nextTick()
    assert.equal(changes.length, 2)
    const processed = h.disposeActivityProcessed()
    assert.equal(processed.length, 1)
    assert.equal(processed[0].interactionKind, 'plan-review')
    assert.equal(processed[0].result.value, 'rejected')
  } finally { gate.resolve({ answers: [] }); off(); await h.dispose() }
})
test('a wait resolved while the tree read is pending never emits a stale banner', async () => {
  const reading = Promise.withResolvers(), tree = Promise.withResolvers(), answer = Promise.withResolvers()
  const h = host(treeBackend(() => { reading.resolve(); return tree.promise })), stream = h.open()
  const off = h.ctx.on('approval/request', () => answer.promise)
  try {
    const waiting = h.ctx.waterfall('approval/request', { agent: h.agent }, assert.fail)
    await reading.promise
    answer.resolve('approved'); assert.equal(await waiting, 'approved')
    tree.resolve({ links: { [h.agent.id]: { parent: 'A', kind: 'helper' } } })
    await nextTick()
    assert.deepEqual(stream.rows(), [])
  } finally { answer.resolve(); tree.resolve({}); off(); await h.dispose() }
})
test('instant answers, cancellation and teardown do not emit spurious wait notifications', async () => {
  const h = host(), stream = h.open()
  h.ctx.on('user-questions/request', async () => 'instant')
  await h.ctx.waterfall('user-questions/request', { agent: h.agent }, () => {})
  await delay(10); assert.equal(stream.rows().length, 0)
  const abort = new AbortController(); abort.abort()
  await h.ctx.waterfall('user-questions/request', { agent: h.agent, signal: abort.signal }, () => {})
  h.dispose(); await delay(10); assert.equal(stream.rows().length, 0)
})
function browser({ openTarget = { sessionId: 'current-main' }, openError, navigationError, desktop, embedded, timers, initialSaved } = {}) {
  const notifications = [], events = [], effects = [], hooks = new Map(), opened = [], changes = new Set()
  const actions = []
  let focusCount = 0
  let current = 'local', focused = false, selected = 'other', saved = initialSaved
  class Notification {
    static permission = 'granted'
    static async requestPermission() { return Notification.permission }
    constructor(title, options) { Object.assign(this, { title, options }); notifications.push(this) }
    close() { this.closed = true; this.onclose?.() }
  }
  class EventSource { constructor(path) { this.path = path; events.push(this) } close() { this.closed = true } }
  const env = { Notification, EventSource, kodeDesktop: desktop, document: { documentElement: { dataset: { kodePlatform: embedded } }, visibilityState: 'visible', hasFocus: () => focused }, window: { kodeHost: embedded ? {} : undefined, focus() { focusCount++ }, addEventListener: (key, fn) => hooks.set(key, fn), removeEventListener: key => hooks.delete(key) }, localStorage: { getItem: () => saved, setItem: (_key, value) => { saved = value } }, setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return timer }, clearTimeout }
  Object.assign(env, timers)
  const ctx = { get: name => name === 'sessions' ? { list: { getSnapshot: () => ({ byId: { [selected]: { retainedBy: { mainView: 1 } } } }) } } : undefined, provide() {}, effect: fn => effects.push(fn()) }
  const transport = { get current() { return current }, getSnapshot: () => ({ switching: false }), path: (path, host) => `${host}${path}`, subscribe: fn => { changes.add(fn); return () => changes.delete(fn) },
    async fetch(path, init, host) {
      assert.equal(path, '/api/kode/bots')
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      actions.push({ host, ...body })
      if (body.action === 'open_for_notification') return { ok: !openError, json: async () => openError ? { error: openError } : openTarget }
      actions.push({ opened: opened.length })
      return { ok: true, json: async () => ({}) }
    },
    async select(host, target) { if (navigationError) throw new Error(navigationError); opened.push({ host, ...target }) },
  }
  const service = installSessionNotifications(ctx, transport, env)
  const send = (patch = {}, stream = 0) => events[stream].onmessage({ data: JSON.stringify({ id: 'event-1', kind: 'completed', sessionId: 's', key: 's:turn1', title: 'My task', ...patch }) })
  return { env, service, send, events, notifications, opened, actions, get saved() { return saved }, get focusCount() { return focusCount }, dispose: () => effects.forEach(fn => fn()), focus: id => { focused = true; selected = id }, switch(host) { current = host; for (const fn of changes) fn() } }
}

test('Web notice click opens the latest main session on the notifying host, then clears that partner', async () => {
  const b = browser({ openTarget: { sessionId: 'current-main', resume: true } }), counts = []
  try {
    b.service.onBotNotifications((host, event) => counts.push([host, event]))
    b.switch('remote')
    const update = { kind: 'bot-notifications-updated', bot: 'kit', notification_unread: 2 }
    b.send(update, 1)
    assert.equal(counts[0][0], 'remote')
    assert.equal(counts[0][1].notification_unread, 2)
    b.send(botNotice, 1); b.send({ ...botNotice, id: 'replayed' }, 1)
    assert.equal(b.notifications.length, 1)
    assert.equal(b.notifications[0].title, botNotice.title)
    assert.equal(b.notifications[0].options.body, botNotice.body)
    b.switch('local')
    b.notifications[0].onclick()
    await delay(0)
    assert.equal(b.focusCount, 1)
    assert.deepEqual(b.opened, [{ host: 'remote', sessionId: 'current-main', resume: true }])
    assert.deepEqual(b.actions, [
      { host: 'remote', action: 'open_for_notification', id: 'kit', notification_id: 'bn_live' },
      { host: 'remote', action: 'mark_notifications_read', id: 'kit' }, { opened: 1 },
    ])
  } finally { b.dispose() }
})

test('partner notices remain unread when open fails', async () => {
  for (const options of [{ openError: 'Missing session' }, { navigationError: 'Cannot navigate' }]) {
    const b = browser(options)
    try {
      b.send(botNotice)
      b.notifications[0].onclick()
      await delay(0)
      assert.deepEqual(b.actions, [{ host: 'local', action: 'open_for_notification', id: 'kit', notification_id: 'bn_live' }])
    } finally { b.dispose() }
  }
})

test('transport notification service forwards live pending and resolved events to activity listeners', () => {
  const b = browser()
  const seen = []
  try {
    b.service.onPendingChanged((host, event) => seen.push([host, event.kind, event.key]))
    b.send({ kind: 'plan-review', sessionId: 's', key: 'wait-1' })
    b.send({ kind: 'resolved', sessionId: 's', key: 'wait-1' })
    assert.deepEqual(seen, [
      ['local', 'plan-review', 'wait-1'],
      ['local', 'resolved', 'wait-1'],
    ])
  } finally { b.dispose() }
})

for (const platform of ['macos', 'windows', 'linux']) {
  test(`embedded Kode on ${platform} leaves local partner notices to the shell`, () => {
    const calls = []
    const embedded = browser({ embedded: platform, desktop: { async notify(request) { calls.push(request) } } })
    const report = { ...botNotice, id: 'report:kit:turn', notification_id: undefined, desktop_only: true }
    try {
      embedded.send(botNotice)
      embedded.send(report)
      assert.deepEqual(calls, [])
      embedded.send()
      assert.equal(calls[0].kind, 'completed', 'ordinary completion remains unchanged')
      embedded.switch('remote')
      embedded.send(botNotice, 1)
      embedded.send(report, 1)
      assert.deepEqual(calls.slice(1).map(call => [call.host, call.kind]), [['remote', 'bot-notice'], ['remote', 'bot-notice']])
    } finally { embedded.dispose() }
  })
}

test('Electron bot notice uses the native carrier and clears unread after a GUI-owned main session is focused', async () => {
  const calls = []
  let nativeClick
  const b = browser({ openTarget: { guiSessionId: 'gui-main' }, desktop: {
    async notify(request) { calls.push(request); return { status: 'shown' } },
    onNotificationClick(listener) { nativeClick = listener },
  } })
  try {
    b.env.Notification.permission = 'denied'
    b.send(botNotice)
    assert.equal(calls[0].key, 'local:bn_live')
    assert.equal(calls[0].sessionId, botNotice.session_id)
    assert.equal(calls[0].silent, true, 'subsession bot notice defaults to silent when silentSubsessions is on')
    nativeClick('local:bn_live')
    await delay(0)
    assert.deepEqual(b.opened, [], 'GUI ownership stays with the native runtime')
    assert.deepEqual(b.actions.slice(0, 2).map(call => call.action), ['open_for_notification', 'mark_notifications_read'])
  } finally { b.dispose() }
})
test('browser deduplicates, notifies the visible session, honors preferences and navigates notification clicks', async () => {
  const b = browser()
  try {
    b.send(); b.send(); assert.equal(b.notifications.length, 1)
    b.notifications[0].onclick(); await delay(0)
    assert.deepEqual(b.opened, [{ host: 'local', sessionId: 's' }])
    b.focus('s'); b.send({ id: 'event-2', key: 's:turn2' }); assert.equal(b.notifications.length, 2)
    b.service.update({ waiting: false }); b.send({ kind: 'question', id: 'q', key: 'q', sessionId: 'other' }); assert.equal(b.notifications.length, 2)
    b.service.update({ waiting: true }); b.send({ kind: 'question', id: 'q2', key: 'q2', sessionId: 'other' }); assert.equal(b.notifications.length, 3)
    b.send({ kind: 'resolved', key: 'q2' }); assert.equal(b.notifications[2].closed, true)
    b.env.Notification.permission = 'denied'; b.send({ id: 'event-3', sessionId: 'other' }); assert.equal(b.notifications.length, 3)
  } finally { b.dispose() }
})

test('native notices preserve metadata, use the bot session, and close by ID or host-scoped group', async () => {
  const calls = []
  let click
  const b = browser({ desktop: { async notify(request) { calls.push(request); return { status: 'shown' } }, onNotificationClick(fn) { click = fn } } })
  const metadata = { bot_name: 'Kit', avatar: 'gallery/kit', bot_agent_type: 'codex', severity: 'success' }
  const message = { ...botNotice, ...metadata, id: 'report:kit:turn', notification_id: undefined, notification_kind: 'report', title: 'Kit', subtitle: '完成报告', body: '**Done**', body_plain: 'Done', silent: true }
  try {
    b.send(message)
    assert.deepEqual(calls[0], { key: 'local:report:kit:turn', id: message.id, group: 'bot:kit', host: 'local', kind: 'bot-notice', sessionId: 'stale-main', targetSessionId: 'stale-main', title: 'Kit', subtitle: '完成报告', body: 'Done', body_plain: 'Done', silent: true, ...metadata })
    b.send({ ...message, id: 'other' })
    b.switch('remote'); b.send(message, 1)
    assert.equal(calls[2].group, 'bot:kit')
    assert.notEqual(calls[2].id, calls[0].id, 'the same business ID on another Host must not replace the local notice')
    assert.equal(calls[2].threadIdentifier, 'host:["remote","bot:kit"]')
    b.send({ kind: 'notification-close', group: 'bot:kit', target_id: message.id })
    assert.deepEqual(calls.at(-1), { key: 'local:report:kit:turn', close: true })
    click('local:report:kit:turn'); assert.deepEqual(b.actions, [])
    b.send({ kind: 'notification-close', group: 'bot:kit' })
    assert.deepEqual(calls.at(-1), { close: true, group: 'bot:kit' })
    click('local:other'); assert.deepEqual(b.actions, [])
    click('remote:report:kit:turn'); await delay(0)
    assert.deepEqual(b.opened, [{ host: 'remote', sessionId: 'current-main' }])
    assert.equal(b.actions[0].notification_id, message.id)
    b.send({ kind: 'notification-close', group: 'bot:kit' }, 1)
    assert.deepEqual(calls.at(-1), { close: true, group: 'bot:kit', threadIdentifier: 'host:["remote","bot:kit"]' })
  } finally { b.dispose() }
})

test('group-only close reaches the native carrier even without a tracked notice', async () => {
  const calls = []
  const b = browser({ desktop: { async notify(request) {
    calls.push(request)
    if (request.close && !request.key) throw new Error('Legacy carrier requires a key')
  } } })
  try {
    b.send({ kind: 'notification-close', group: 'bot:kit' })
    assert.deepEqual(calls[0], { close: true, group: 'bot:kit' })
    b.send(botNotice)
    b.send({ kind: 'notification-close', group: 'bot:kit' })
    await nextTick()
    assert.deepEqual(calls.at(-1), { key: 'local:bn_live', close: true })
  } finally { b.dispose() }
})

test('browser uses grapheme limits, expires only completions and reports, and caps shown and seen', () => {
  const scheduled = new Set()
  const b = browser({ timers: { setTimeout(fn, ms) { assert.equal(ms, 60000); scheduled.add(fn); return fn }, clearTimeout: fn => scheduled.delete(fn) } })
  const cluster = '👩🏽‍💻'
  try {
    b.send({ title: cluster.repeat(81), body_plain: cluster.repeat(221) })
    b.send({ ...botNotice, id: 'report', notification_id: undefined, notification_kind: 'report' })
    b.send({ kind: 'question', id: 'waiting', key: 'waiting', title: ' ' })
    const [completion, report, waiting] = b.notifications
    assert.equal(completion.title, cluster.repeat(80))
    assert.equal(completion.options.body, `本轮已完成\n${cluster.repeat(220)}`)
    assert.equal(completion.options.silent, false)
    assert.equal(waiting.title, '未命名会话')
    assert.equal(scheduled.size, 2)
    for (const expire of scheduled) expire()
    assert.ok(completion.closed && report.closed)
    assert.equal(waiting.closed, undefined)
    const send = i => b.send({ kind: 'question', id: `q${i}`, key: `q${i}` })
    for (let i = 0; i < 511; i++) send(i)
    assert.ok(waiting.closed, 'oldest shown entry was closed on eviction')
    assert.equal(b.notifications.filter(n => !n.closed).length, 64)
    send(0) // Refresh its position in seen, even though it was evicted from shown.
    send(511); send(512)
    const count = b.notifications.length
    send(0); assert.equal(b.notifications.length, count)
    send(1); assert.equal(b.notifications.length, count + 1)
  } finally { b.dispose() }
})
test('browser clicks follow the explicit target, root, parent and legacy source in order', async () => {
  const b = browser()
  const fields = routeFields('C', 'B', 'A')
  try {
    for (const [index, [patch, target]] of [
      [{ ...fields, targetSessionId: 'chosen-target' }, 'chosen-target'],
      [{ ...fields, targetSessionId: null }, 'A'],
      [{ ...fields, targetSessionId: null, rootSessionId: null }, 'B'],
      [{ ...fields, targetSessionId: null, rootSessionId: null, parentSessionId: null }, 'C'],
    ].entries()) {
      b.send({ ...patch, id: `route-${index}`, key: `C:${index}` })
      assert.equal(b.service.getSnapshot().lastEvent.sessionId, target)
      b.notifications[index].onclick()
      assert.deepEqual(b.opened[index], { host: 'local', sessionId: target })
    }
  } finally { b.dispose() }
})
test('host events open the same root in the browser and embedded native view and resolve by source key', async () => {
  const h = host(), stream = h.open(), gate = Promise.withResolvers()
  const web = browser(), calls = []
  let click
  const native = browser({ embedded: 'macos', desktop: {
    async notify(request) { calls.push(request); return { status: 'shown' } },
    onNotificationClick(fn) { click = fn },
  } })
  const off = h.ctx.on('approval/request', () => gate.promise)
  const deliver = row => {
    for (const client of [web, native]) client.events[0].onmessage({ data: JSON.stringify(row) })
  }
  try {
    h.add('A'); h.add('B', 'A'); const c = h.add('C', 'B')
    h.event('completed', 1, c); h.idle(c); await nextTick()
    const [completion] = stream.rows()
    deliver(completion)
    web.notifications[0].onclick(); click(`local:${completion.key}`)
    for (const client of [web, native]) {
      assert.deepEqual(client.opened, [{ host: 'local', sessionId: 'A' }])
      assert.equal(client.service.getSnapshot().lastEvent.sessionId, 'A')
    }
    assert.equal(calls[0].sessionId, 'C', 'native artwork and main completion suppression use the source')
    assert.equal(calls[0].targetSessionId, 'A')
    const waiting = h.ctx.waterfall('approval/request', { agent: c }, assert.fail)
    await delay(15)
    const banner = stream.rows().at(-1)
    deliver(banner)
    gate.resolve(); await waiting
    deliver(stream.rows().at(-1))
    assert.equal(web.notifications[1].closed, true)
    assert.deepEqual(calls.at(-1), { key: `local:${banner.key}`, close: true })
    click(`local:${banner.key}`)
    assert.equal(native.opened.length, 1)
  } finally { gate.resolve(); off(); web.dispose(); native.dispose(); await h.dispose() }
})
test('switching Hosts closes the previous SSH stream, keeps the local hub and releases everything on unload', () => {
  const b = browser()
  b.switch('fixture-ssh')
  // Local stays open as the Desktop hub; the viewed SSH Host gets its own stream.
  assert.equal(b.events.length, 2); assert.equal(b.events[0].closed, undefined); assert.equal(b.events[1].closed, undefined)
  b.send({ id: 'ssh-event', sessionId: 'remote' }, 1)
  b.switch('local')
  // Each visited Host used to keep one HTTP/1.1 connection forever.
  assert.equal(b.events[1].closed, true); assert.equal(b.events[0].closed, undefined)
  b.send({ id: 'late-ssh-event', sessionId: 'remote-late', key: 's:late' }, 1)
  assert.equal(b.notifications.length, 1, 'a closed stream delivers nothing')
  b.notifications[0].onclick()
  assert.equal(b.opened[0].host, 'fixture-ssh')
  b.switch('fixture-ssh'); b.switch('other-ssh')
  assert.deepEqual(b.events.filter(stream => !stream.closed).map(stream => stream.path), ['local/api/kode/notifications', 'other-ssh/api/kode/notifications'])
  b.dispose(); assert.ok(b.events.every(stream => stream.closed)); assert.equal(b.notifications[0].closed, true)
})

test('notification settings explain denied permission and expose independently named switches', async () => {
  const vm = await import('node:vm')
  const source = await readAgentClientSource()
  const fragment = source.slice(source.indexOf('  function notificationState('), source.indexOf('  const settingsSections ='))
  const h = (type, props, ...children) => ({ type, props, children: children.flat() })
  const updates = []
  const state = { permission: 'denied', completed: true, waiting: false, silentSubsessions: true }
  const service = { subscribe() {}, getSnapshot: () => state, update: patch => updates.push(patch) }
  const scope = { SettingsTitle: 'SettingsTitle', SettingsTag: 'SettingsTag', Switch: 'Switch', Tag: 'Tag', IconInfoOutlineRegular: 'info', h, React: { Fragment: 'fragment', useCallback: fn => fn, useMemo: fn => fn() }, useSyncExternalStore: (_subscribe, get) => get(), useState: initial => [initial, () => {}], Button: 'button', Failure: 'failure', IconCheckOutlineRegular: 'check', IconWarningOutlineRegular: 'warning', IconLoadingOutlineRegular: 'loading', avatarContext: { get: () => service } }
  vm.runInNewContext(fragment, scope)
  const collect = tree => { const out = []; const visit = value => { if (!value || typeof value !== 'object') return; out.push(value); for (const child of value.children ?? []) visit(child) }; visit(tree); return out }
  const view = scope.NotificationSettingsBody(), nodes = collect(view)
  assert.ok(JSON.stringify(view).includes('macOS 系统设置'))
  const switches = nodes.filter(node => node.type === 'Switch')
  assert.equal(switches.length, 3)
  assert.equal(nodes.some(node => node.type === 'button'), false)
  assert.ok(nodes.some(node => node.type === 'Tag' && node.props?.tone === 'danger'), 'uses DSH Tag with danger tone for denied permission')
  const silentRow = nodes.find(node => node.props?.className?.includes('kode-setting-row') && JSON.stringify(node).includes('子会话静默通知'))
  assert.ok(silentRow)
  const silentSwitch = collect(silentRow).find(node => node.type === 'Switch')
  assert.equal(silentSwitch.props.checked, true)
  assert.equal(silentSwitch.props.label, '子会话静默通知')
  silentSwitch.props.onChange(false)
  assert.deepEqual(updates.map(patch => ({ ...patch })), [{ silentSubsessions: false }])
  state.silentSubsessions = false
  const silentSwitchOff = collect(scope.NotificationSettingsBody()).filter(node => node.type === 'Switch')[2]
  assert.equal(silentSwitchOff.props.checked, false)
  delete state.silentSubsessions
  const silentSwitchFallback = collect(scope.NotificationSettingsBody()).filter(node => node.type === 'Switch')[2]
  assert.equal(silentSwitchFallback.props.checked, true)
  state.permission = 'granted'
  assert.ok(!JSON.stringify(scope.NotificationSettingsBody()).includes('发送测试通知'))
  state.systemSettings = true
  assert.ok(JSON.stringify(scope.NotificationSettingsBody()).includes('前往系统设置'))
  assert.ok(!JSON.stringify(scope.NotificationSettingsBody()).includes('已获授权'))
})

test('silentSubsessions defaults to true, falls back for legacy configs, persists and controls silent flag', () => {
  const fresh = browser()
  try {
    assert.equal(fresh.service.getSnapshot().silentSubsessions, true)
    let notified = 0
    const off = fresh.service.subscribe(() => { notified++ })
    fresh.service.update({ silentSubsessions: false })
    assert.equal(fresh.service.getSnapshot().silentSubsessions, false)
    assert.equal(notified, 1)
    assert.deepEqual(JSON.parse(fresh.saved), { completed: true, waiting: true, silentSubsessions: false })
    off()
    const reloaded = browser({ initialSaved: fresh.saved })
    try { assert.equal(reloaded.service.getSnapshot().silentSubsessions, false) }
    finally { reloaded.dispose() }
  } finally { fresh.dispose() }

  const legacy = browser({ initialSaved: JSON.stringify({ completed: true, waiting: false }) })
  try {
    assert.deepEqual(
      { completed: legacy.service.getSnapshot().completed, waiting: legacy.service.getSnapshot().waiting, silentSubsessions: legacy.service.getSnapshot().silentSubsessions },
      { completed: true, waiting: false, silentSubsessions: true },
    )
  } finally { legacy.dispose() }

  const web = browser()
  try {
    // Main session notices stay audible when silentSubsessions is enabled.
    web.send({ id: 'm1', key: 'm1', sessionId: 'main' })
    web.send({ id: 'm2', key: 'm2', sessionId: 'main', parentSessionId: 'main', rootSessionId: 'main', targetSessionId: 'main' })
    web.send({ ...botNotice, notification_id: 'bn_main', session_id: 'main', source_session_id: 'main' })
    assert.deepEqual(web.notifications.slice(0, 3).map(n => n.options.silent), [false, false, false])

    // Subsession notices via parentSessionId, rootSessionId, targetSessionId or bot source_session_id !== session_id are silent.
    web.send({ id: 'c1', key: 'c1', sessionId: 'child-1', parentSessionId: 'main' })
    web.send({ id: 'c2', key: 'c2', sessionId: 'child-2', rootSessionId: 'root-1' })
    web.send({ id: 'c3', key: 'c3', kind: 'question', sessionId: 'child-3', targetSessionId: 'target-1' })
    web.send({ ...botNotice, notification_id: 'bn_sub', session_id: 'main', source_session_id: 'sub-1' })
    assert.deepEqual(web.notifications.slice(3, 7).map(n => n.options.silent), [true, true, true, true])

    // Turning off silentSubsessions restores audible subsession notices, while honoring explicit upstream silent: true.
    web.service.update({ silentSubsessions: false })
    web.send({ id: 'c4', key: 'c4', sessionId: 'child-4', parentSessionId: 'main' })
    web.send({ id: 'c5', key: 'c5', sessionId: 'child-5', rootSessionId: 'root-1' })
    web.send({ id: 'c6', key: 'c6', sessionId: 'child-6', targetSessionId: 'target-1' })
    web.send({ ...botNotice, notification_id: 'bn_sub_off', session_id: 'main', source_session_id: 'sub-2' })
    web.send({ id: 'u1', key: 'u1', sessionId: 'main', silent: true })
    web.send({ id: 'u2', key: 'u2', sessionId: 'child-7', parentSessionId: 'main', silent: true })
    web.send({ ...botNotice, notification_id: 'bn_upstream_silent', session_id: 'main', source_session_id: 'main', silent: true })
    assert.deepEqual(web.notifications.slice(7, 14).map(n => n.options.silent), [false, false, false, false, true, true, true])
  } finally { web.dispose() }

  const calls = []
  const desktop = browser({ desktop: { async notify(request) { calls.push(request); return { status: 'shown' } } } })
  try {
    desktop.send({ id: 'd1', key: 'd1', sessionId: 'child-d1', parentSessionId: 'main' })
    desktop.send({ id: 'd2', key: 'd2', sessionId: 'main' })
    desktop.service.update({ silentSubsessions: false })
    desktop.send({ id: 'd3', key: 'd3', sessionId: 'child-d3', parentSessionId: 'main' })
    desktop.send({ id: 'd4', key: 'd4', sessionId: 'main', silent: true })
    const deliveries = calls.filter(call => !call.close)
    assert.deepEqual(deliveries.map(call => [call.sessionId, call.silent]), [
      ['child-d1', true],
      ['main', false],
      ['child-d3', false],
      ['main', true],
    ])
  } finally { desktop.dispose() }
})


test('system settings are local, owner-only, POST-only and use a fixed macOS destination', async () => {
  let route
  const calls = []
  const ctx = { webServer: { register(value) { route = value; return () => {} } }, connection: { admit: req => req.owner ? { peer: { principal: { kind: 'owner' } } } : { rejection: 403 } } }
  const request = async patch => {
    const res = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
    await route.handler({ owner: true, method: 'POST', ...patch }, res)
    return res
  }
  registerNotificationSettings(ctx, { platform: 'darwin', open: async (...args) => calls.push(args) })
  assert.equal((await request({ owner: false })).status, 403)
  assert.equal((await request({ method: 'GET' })).status, 405)
  assert.equal(calls.length, 0)
  assert.equal((await request({})).status, 200)
  assert.deepEqual(calls[0], ['/usr/bin/open', ['x-apple.systempreferences:com.apple.Notifications-Settings.extension'], { timeout: 5000 }])
  registerNotificationSettings(ctx, { platform: 'linux', open: async () => assert.fail('must not open settings on a remote non-macOS Host') })
  assert.equal((await request({})).status, 400)
  registerNotificationSettings(ctx, { platform: 'darwin', open: async () => { throw new Error('failed') } })
  assert.equal((await request({})).status, 503)
})

test('notification failures reach settings and the test notification action is absent', () => {
  const b = browser()
  try {
    assert.equal(b.service.test, undefined)
    b.send()
    b.notifications[0].onerror()
    assert.equal(b.service.getSnapshot().deliveryError, true)
    b.notifications[0].onshow()
    assert.equal(b.service.getSnapshot().deliveryError, false)
  } finally { b.dispose() }
})

test('Desktop permission flow opens local system settings even while viewing SSH', async () => {
  const b = browser(), calls = []
  b.dispose()
  const env = { ...b.env, navigator: { platform: 'MacIntel', userAgent: 'Chrome Electron/44.7.0' } }
  const ctx = { get() {}, provide() {}, effect() {} }
  const transport = { current: 'fixture-ssh', getSnapshot: () => ({ switching: true }), subscribe: () => () => {}, async fetch(...args) { calls.push(args); return { ok: true } } }
  const service = installSessionNotifications(ctx, transport, env)
  await service.enable()
  assert.deepEqual(calls[0], ['/api/kode/notification-settings', { method: 'POST' }, 'local'])
})


test('Desktop uses the native carrier, reports failures and routes native clicks', async () => {
  const b = browser(), calls = []
  let click, disposed = false
  b.env.Notification.permission = 'denied'
  b.env.kodeDesktop = {
    async notify(data) { calls.push(data); return { status: 'failed' } },
    onNotificationClick(fn) { click = fn; return () => { disposed = true } },
  }
  // Install after the bridge exists, as happens before client boot in Desktop.
  b.dispose()
  const effects = [], streams = []
  b.env.EventSource = class { constructor() { streams.push(this) } close() {} }
  const opened = []
  const service = installSessionNotifications({ provide() {}, effect: fn => effects.push(fn()) }, {
    current: 'local', getSnapshot: () => ({}), path: p => p, subscribe: () => () => {},
    async select(host, target) { opened.push({ host, ...target }) },
  }, b.env)
  streams[0].onopen()
  assert.equal(service.getSnapshot().connection, 'connected')
  streams[0].onmessage({ data: JSON.stringify({ id: 'native-1', kind: 'completed', sessionId: 'native-session', key: 'native-key', title: 'Native task' }) })
  await delay(0)
  assert.equal(calls[0].title, 'Native task')
  assert.equal(calls[0].subtitle, '本轮已完成')
  assert.equal(calls[0].body, '')
  assert.equal(calls[0].group, 'session:local:native-session')
  assert.equal(b.notifications.length, 0)
  assert.equal(service.getSnapshot().deliveryError, true)
  click('local:native-key'); await delay(0)
  assert.deepEqual(opened, [{ host: 'local', sessionId: 'native-session' }])
  assert.deepEqual(calls[1], { key: 'local:native-key', close: true })
  effects.forEach(fn => fn())
  assert.equal(disposed, true)
})

test('runtimes-changed events multiplex over the notification SSE stream without replaying on fresh connections', () => {
  const h = host(), stream = h.open()
  try {
    h.ctx.emit('kode/runtimes-changed')
    assert.deepEqual(stream.rows(), [{ kind: 'runtimes-changed' }])
    assert.equal(h.open().rows().length, 0)
  } finally { h.dispose() }
  const b = browser(), seen = []
  try {
    const off = b.service.onRuntimesChanged(name => seen.push(name))
    b.events[0].onmessage({ data: JSON.stringify({ kind: 'runtimes-changed' }) })
    assert.deepEqual(seen, ['local'])
    assert.equal(b.notifications.length, 0)
    off()
    b.events[0].onmessage({ data: JSON.stringify({ kind: 'runtimes-changed' }) })
    assert.deepEqual(seen, ['local'])
  } finally { b.dispose() }
})

test('background browser wake exposes its scope over SSE', async () => {
  let wake
  const h = host(undefined, { onWake(fn) { wake = fn; return () => {} } })
  try {
    const stream = h.open()
    const event = { sessionId: '__kode_desktop_background__', clientId: 'desktop', scope: 'background' }
    wake(event)
    assert.ok(stream.chunks.some(chunk => chunk.startsWith('event: browser_agent_command') && chunk.includes(JSON.stringify(event))))
  } finally { await h.dispose() }
})

test('background login and CAPTCHA notices are owner-only, named, and stripped of URL secrets', async t => {
  let code = 'AUTH_REQUIRED'
  const broker = createBrowserAgentBroker({
    isTrusted: agent => isOwnerBrowserSession(agent, () => undefined),
    fallbackExecutor: { execute(_id, _request, { ephemeral }) {
      assert.equal(ephemeral, true)
      throw Object.assign(new Error('challenge'), {
        code, url: 'https://login.example/signin?ticket=secret#fragment', loginHost: 'login.example',
      })
    } },
  })
  const h = host(null, broker)
  t.after(async () => { broker.close(); await h.dispose() })
  h.agent.session.snapshotEvents = () => [
    { type: 'user/message', data: { id: 'legacy', source: { kind: 'user', rpcId: 'unknown' } } },
  ]
  const client = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
  broker.poll(h.agent.id, client, undefined, { nonBlocking: true })
  const stream = h.open()
  const denied = h.open({ owner: false })
  for (const challenge of ['AUTH_REQUIRED', 'CAPTCHA_REQUIRED']) {
    code = challenge
    await assert.rejects(broker.call(h.agent, { action: 'navigate', url: 'https://app.example/private?token=secret' }), {
      code, visibility: 'background',
    })
  }
  assert.equal(broker.poll(h.agent.id, client, undefined, { nonBlocking: true }).command, null)
  const events = stream.chunks.filter(frame => frame.startsWith('event: browser_auth_required\n'))
  assert.deepEqual(events.map(frame => JSON.parse(frame.split('\n')[1].slice(6))), ['AUTH_REQUIRED', 'CAPTCHA_REQUIRED'].map(code => ({
    sessionId: h.agent.id, code, url: 'https://login.example/signin', requestedUrl: 'https://app.example/private',
    loginHost: 'login.example', ephemeral: true,
  })))
  assert.deepEqual(stream.rows(), [])
  assert.equal(denied.status, 403)
  assert.deepEqual(denied.chunks, [])
  assert.equal(h.open().chunks.some(frame => frame.startsWith('event: browser_auth_required\n')), false)
})

test('partner browser auth routing forwards only trusted ephemeral:false partner children and stays fail-closed for ephemeral and non-partner sessions', async t => {
  let emitAuth
  const fakeBroker = { onAuthRequired(fn) { emitAuth = fn; return () => {} } }
  const linksDoc = {
    links: {
      'child-tree': { parent: 'partner-main', child: 'child-tree', kind: 'helper', title: '子任务-树路由' },
      'grandchild-tree': { parent: 'child-tree', child: 'grandchild-tree', kind: 'subtask', title: '孙任务-多跳路由' },
      'plain-child': { parent: 'plain-main', child: 'plain-child', kind: 'helper', title: '普通子任务' },
    },
  }
  const roster = {
    bots: [
      { id: 'bot-kit', name: 'Kit', main_session: { runtime: 'dsh', session_id: 'partner-main' } },
      { id: 'bot-archived', name: 'OldBot', main_session: { runtime: 'dsh', session_id: 'archived-main' } },
    ],
    adopted: {
      'child-adopted': 'bot-kit',
      'child-of-archived': 'bot-archived',
    },
  }
  const backend = {
    async stream() { return new ReadableStream({ start(controller) { controller.close() } }) },
    async call(path) {
      if (path.endsWith('/session-tree')) return { value: linksDoc }
      if (path.endsWith('/runtime/sessions?live_only=1') || path.endsWith('/runtime/sessions?runtime=dsh')) return { sessions: [] }
      if (path.endsWith('/workspaces')) return { archived_session_ids: ['archived-main'] }
      if (path.endsWith('/workbench/bots')) return roster
      assert.fail(`Unexpected backend read: ${path}`)
    },
  }
  const h = host(backend, { browserAgent: fakeBroker })
  t.after(() => h.dispose())

  const partnerMain = h.add('partner-main')
  partnerMain.session.header.title = 'Kit 主对话'
  const directChild = h.add('child-header', 'partner-main')
  directChild.session.header.title = '排查 SSO 登录'
  const treeChild = h.add('child-tree')
  treeChild.session.header.title = '子任务-树路由'
  const grandChild = h.add('grandchild-tree')
  grandChild.session.header.title = '孙任务-多跳路由'
  const adoptedChild = h.add('child-adopted')
  adoptedChild.session.header.title = '领养子任务'
  const plainMain = h.add('plain-main')
  plainMain.session.header.title = '普通主会话'
  const plainChild = h.add('plain-child', 'plain-main')
  plainChild.session.header.title = '普通子任务'
  const archivedChild = h.add('child-of-archived')
  archivedChild.session.header.title = '归档伙伴子任务'

  const stream = h.open()
  const readAuthEvents = () => stream.chunks
    .filter(frame => frame.startsWith('event: browser_auth_required\n'))
    .map(frame => JSON.parse(frame.split('\n')[1].slice(6)))

  const base = {
    code: 'AUTH_REQUIRED',
    url: 'https://sso.example.com/login',
    requestedUrl: 'https://internal.example.com/doc',
    loginHost: 'sso.example.com',
  }

  // 1. Trusted partner child via header.parentSession -> routed to partner-main
  emitAuth({ ...base, sessionId: 'child-header', ephemeral: false })
  // 2. Trusted partner grandchild via session-tree -> routed to partner-main
  emitAuth({ ...base, sessionId: 'grandchild-tree', ephemeral: false })
  // 3. Trusted partner child via bot.main_session_id / adopted fallback -> routed to partner-main
  emitAuth({ ...base, sessionId: 'child-adopted', ephemeral: false })
  // 4. Partner child with ephemeral:true (even with spoofed targetSessionId/partnerRoute!) -> NEVER routed
  emitAuth({ ...base, sessionId: 'child-header', ephemeral: true, targetSessionId: 'partner-main', partnerRoute: true })
  // 5. Partner child with non-boolean ephemeral -> NEVER routed
  emitAuth({ ...base, sessionId: 'child-header', ephemeral: null, targetSessionId: 'partner-main', partnerRoute: true })
  // 6. Ordinary non-partner child with ephemeral:false -> stays in plain-child, never cross-routed
  emitAuth({ ...base, sessionId: 'plain-child', ephemeral: false })
  // 7. Partner main session itself -> stays self-session, not routed as child
  emitAuth({ ...base, sessionId: 'partner-main', ephemeral: false })
  // 8. Child of archived partner main session -> fail-closed, never routed
  emitAuth({ ...base, sessionId: 'child-of-archived', ephemeral: false })

  await delay(40)
  const events = readAuthEvents()
  assert.equal(events.length, 8)

  const by = (sid, ephemeral) => events.find(e => e.sessionId === sid && e.ephemeral === ephemeral)
  const evHeader = by('child-header', false)
  assert.equal(evHeader.partnerRoute, true)
  assert.equal(evHeader.sessionId, 'child-header')
  assert.equal(evHeader.sourceSessionId, 'child-header')
  assert.equal(evHeader.targetSessionId, 'partner-main')
  assert.equal(evHeader.parentSessionId, 'partner-main')
  assert.equal(evHeader.botId, 'bot-kit')
  assert.equal(evHeader.sourceTitle, '排查 SSO 登录')

  const evGrand = by('grandchild-tree', false)
  assert.equal(evGrand.partnerRoute, true)
  assert.equal(evGrand.sourceSessionId, 'grandchild-tree')
  assert.equal(evGrand.parentSessionId, 'child-tree')
  assert.equal(evGrand.targetSessionId, 'partner-main')
  assert.equal(evGrand.botId, 'bot-kit')

  const evAdopted = by('child-adopted', false)
  assert.equal(evAdopted.partnerRoute, true)
  assert.equal(evAdopted.targetSessionId, 'partner-main')
  assert.equal(evAdopted.botId, 'bot-kit')

  const evEphemeralTrue = by('child-header', true)
  assert.equal(evEphemeralTrue.partnerRoute, undefined)
  assert.equal(evEphemeralTrue.targetSessionId, undefined)

  const evEphemeralNull = by('child-header', null)
  assert.equal(evEphemeralNull.partnerRoute, undefined)
  assert.equal(evEphemeralNull.targetSessionId, undefined)

  const evPlainChild = by('plain-child', false)
  assert.equal(evPlainChild.partnerRoute, undefined)
  assert.equal(evPlainChild.targetSessionId, undefined)

  const evPartnerMain = by('partner-main', false)
  assert.equal(evPartnerMain.partnerRoute, undefined)
  assert.equal(evPartnerMain.targetSessionId, undefined)

  const evArchived = by('child-of-archived', false)
  assert.equal(evArchived.partnerRoute, undefined)
  assert.equal(evArchived.targetSessionId, undefined)
})

test('partner browser auth routing prefers live successor in main_aliases over stale/archived main_session and fails closed on archive/runtime error or spoofed partnerRoute', async t => {
  let emitAuth
  const fakeBroker = { onAuthRequired(fn) { emitAuth = fn; return () => {} } }
  let failArchiveProjection = false
  let failRuntimeSessions = false
  const roster = {
    bots: [
      { id: 'bot-restarted', name: 'RestartedBot', main_session: { runtime: 'dsh', session_id: 'stale-archived-main' } },
      { id: 'bot-exited', name: 'ExitedBot', main_session: { runtime: 'dsh', session_id: 'exited-main' } },
    ],
    main_aliases: {
      'bot-restarted': ['stale-archived-main', 'live-successor-main'],
      'bot-exited': ['exited-main'],
    },
    adopted: {
      'child-adopted-restarted': 'bot-restarted',
      'child-adopted-exited': 'bot-exited',
    },
  }
  const backend = {
    async stream() { return new ReadableStream({ start(controller) { controller.close() } }) },
    async call(path) {
      if (path.endsWith('/session-tree')) return { value: { links: {} } }
      if (path.endsWith('/runtime/sessions?runtime=dsh')) {
        if (failRuntimeSessions) throw new Error('runtime sessions unavailable')
        return {
          sessions: [
            { runtime: 'dsh', runtime_session_id: 'live-successor-main', status: 'idle' },
            { runtime: 'dsh', runtime_session_id: 'exited-main', status: 'exited' },
          ],
        }
      }
      if (path.endsWith('/workspaces')) {
        if (failArchiveProjection) throw new Error('archive projection unavailable')
        return { archived_session_ids: ['stale-archived-main'] }
      }
      if (path.endsWith('/workbench/bots')) return roster
      assert.fail(`Unexpected backend read: ${path}`)
    },
  }
  const h = host(backend, { browserAgent: fakeBroker })
  t.after(() => h.dispose())

  const liveMain = h.add('live-successor-main')
  liveMain.session.header.title = '重启后的主会话'
  const childPath1 = h.add('child-path1', 'live-successor-main')
  childPath1.session.header.title = 'Path1 子任务'
  const childPath2 = h.add('child-adopted-restarted')
  childPath2.session.header.title = 'Path2 领养子任务'
  const childExited = h.add('child-adopted-exited')
  childExited.session.header.title = '已退出伙伴子任务'
  const plainChild = h.add('plain-spoofed-child')
  plainChild.session.header.title = '伪造路由子任务'

  const stream = h.open()
  const readAuthEvents = () => stream.chunks
    .filter(frame => frame.startsWith('event: browser_auth_required\n'))
    .map(frame => JSON.parse(frame.split('\n')[1].slice(6)))

  const base = {
    code: 'AUTH_REQUIRED',
    url: 'https://sso.example.com/login',
    requestedUrl: 'https://internal.example.com/doc',
    loginHost: 'sso.example.com',
  }

  // 1. Path 1: stale/archived main_session + live successor in main_aliases -> routes to live-successor-main
  emitAuth({ ...base, sessionId: 'child-path1', ephemeral: false })
  // 2. Path 2: adopted child with stale/archived main_session -> resolves live-successor-main from main_aliases
  emitAuth({ ...base, sessionId: 'child-adopted-restarted', ephemeral: false })
  // 3. Exited main_session with no live successor -> fail-closed (not routed)
  emitAuth({ ...base, sessionId: 'child-adopted-exited', ephemeral: false })
  // 4. External/spoofed partnerRoute: true without internal verified Symbol -> re-verified and stripped
  emitAuth({
    ...base,
    sessionId: 'plain-spoofed-child',
    ephemeral: false,
    partnerRoute: true,
    targetSessionId: 'live-successor-main',
    botId: 'bot-restarted',
  })

  await delay(40)
  const firstBatch = readAuthEvents()
  assert.equal(firstBatch.length, 4)

  const evPath1 = firstBatch.find(e => e.sessionId === 'child-path1')
  assert.equal(evPath1.partnerRoute, true)
  assert.equal(evPath1.targetSessionId, 'live-successor-main')
  assert.equal(evPath1.botId, 'bot-restarted')

  const evPath2 = firstBatch.find(e => e.sessionId === 'child-adopted-restarted')
  assert.equal(evPath2.partnerRoute, true)
  assert.equal(evPath2.targetSessionId, 'live-successor-main')
  assert.equal(evPath2.botId, 'bot-restarted')

  const evExited = firstBatch.find(e => e.sessionId === 'child-adopted-exited')
  assert.equal(evExited.partnerRoute, undefined)
  assert.equal(evExited.targetSessionId, undefined)

  const evSpoofed = firstBatch.find(e => e.sessionId === 'plain-spoofed-child')
  assert.equal(evSpoofed.partnerRoute, undefined)
  assert.equal(evSpoofed.targetSessionId, undefined)
  assert.equal(evSpoofed.botId, undefined)

  // 5. Archive projection failure -> fail-closed (never cross-routes)
  failArchiveProjection = true
  emitAuth({ ...base, sessionId: 'child-path1', ephemeral: false })
  await delay(40)
  const afterArchiveFailure = readAuthEvents()
  assert.equal(afterArchiveFailure.length, 5)
  const evArchiveFailed = afterArchiveFailure.at(-1)
  assert.equal(evArchiveFailed.sessionId, 'child-path1')
  assert.equal(evArchiveFailed.partnerRoute, undefined)
  assert.equal(evArchiveFailed.targetSessionId, undefined)

  // 6. Runtime sessions failure -> fail-closed (never cross-routes to a possibly exited main)
  failArchiveProjection = false
  failRuntimeSessions = true
  emitAuth({ ...base, sessionId: 'child-path1', ephemeral: false })
  await delay(40)
  const afterRuntimeFailure = readAuthEvents()
  assert.equal(afterRuntimeFailure.length, 6)
  const evRuntimeFailed = afterRuntimeFailure.at(-1)
  assert.equal(evRuntimeFailed.sessionId, 'child-path1')
  assert.equal(evRuntimeFailed.partnerRoute, undefined)
  assert.equal(evRuntimeFailed.targetSessionId, undefined)
})

test('PA SSE events (pa.updated, pa.notification, pa.revision, pa.*) fan out via pa_event and reach kodeNotifications.onPaEvents', async () => {
  const sseBody = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder()
      controller.enqueue(enc.encode('event: pa.updated\ndata: {"active_session_cursor":"pa-1"}\n\n'))
      controller.enqueue(enc.encode('event: pa.notification\ndata: {"proposal_id":"prop-2"}\n\n'))
      controller.enqueue(enc.encode('event: pa.revision\ndata: {"revision_id":"rev-3","kind":"partner_delegation"}\n\n'))
      controller.enqueue(enc.encode('event: pa.mind_sync\ndata: {"version":2}\n\n'))
    },
  })
  const h = host({ stream: async () => sseBody })
  const stream = h.open()
  try {
    await delay(40)
    const paFrames = stream.chunks
      .filter(frame => frame.startsWith('event: pa_event\n'))
      .map(frame => JSON.parse(frame.split('\n')[1].slice(6)))
    assert.deepEqual(paFrames, [
      { active_session_cursor: 'pa-1', event: 'pa.updated' },
      { proposal_id: 'prop-2', event: 'pa.notification' },
      { revision_id: 'rev-3', kind: 'partner_delegation', event: 'pa.revision' },
      { version: 2, event: 'pa.mind_sync' },
    ])
  } finally {
    await h.dispose()
  }

  // Client side: installSessionNotifications exposes onPaEvents with clean unsubscribe.
  const b = browser()
  const listeners = new Map()
  b.events[0].addEventListener = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name).add(fn)
  }
  // Re-open with addEventListener wired on EventSource prototype.
  b.dispose()
  const received = []
  const esListeners = new Map()
  class ListeningEventSource {
    constructor(path) { this.path = path }
    addEventListener(name, fn) {
      if (!esListeners.has(name)) esListeners.set(name, new Set())
      esListeners.get(name).add(fn)
    }
    close() { this.closed = true }
  }
  const effects = []
  const env = {
    EventSource: ListeningEventSource,
    window: { addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout, clearTimeout,
  }
  const ctx = { get: () => undefined, provide() {}, effect: fn => effects.push(fn()) }
  const transport = { current: 'local', getSnapshot: () => ({ switching: false }), path: (p, host) => `${host}${p}`, subscribe: () => () => {} }
  const service = installSessionNotifications(ctx, transport, env)
  const off = service.onPaEvents((hostName, payload) => received.push([hostName, payload]))
  for (const fn of esListeners.get('pa_event') ?? []) {
    fn({ data: JSON.stringify({ event: 'pa.revision', revision_id: 'rev-3' }) })
  }
  for (const fn of esListeners.get('pa.updated') ?? []) {
    fn({ data: JSON.stringify({ cursor: 'pa-2' }) })
  }
  off()
  for (const fn of esListeners.get('pa_event') ?? []) {
    fn({ data: JSON.stringify({ event: 'pa.updated', ignored: true }) })
  }
  effects.forEach(fn => fn())
  assert.deepEqual(received, [
    ['local', { event: 'pa.revision', revision_id: 'rev-3' }],
    ['local', { cursor: 'pa-2', event: 'pa.updated' }],
  ])
})
