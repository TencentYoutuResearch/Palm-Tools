// Regression coverage for the same-origin HTTP/1.1 connection budget: a window
// keeps one notification stream per relevant Host and no parked long polls
// while that stream is healthy, so `<video>` Range requests are not starved.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { installSessionNotifications } from '../packages/transport/notifications.js'
import { registerSessionNotifications } from '../src/session-notifications.js'
import { createBrowserAgentBroker, registerBrowserAgentApi } from '../src/browser-agent-broker.js'
import { installSidebarBrowserAgent } from '../packages/browser/agent-page.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const session = 'session-first'
const client = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'

class FakeEventSource {
  static all = []
  constructor(path) { this.path = path; this.listeners = new Map(); this.readyState = 0; FakeEventSource.all.push(this) }
  addEventListener(name, fn) { this.listeners.set(name, [...this.listeners.get(name) ?? [], fn]) }
  close() { this.closed = true; this.readyState = 2 }
  open(features = ['directory_changed', 'watches_changed', 'browser_agent_command']) {
    this.readyState = 1; this.onopen?.()
    this.emit('kode_capabilities', { features })
  }
  emit(name, data) { for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) }) }
  fail(readyState = 0) { this.readyState = readyState; this.onerror?.() }
}

function browserNotifications() {
  FakeEventSource.all = []
  const changes = new Set(), effects = []
  let current = 'local'
  const env = {
    EventSource: FakeEventSource, Notification: { permission: 'granted' },
    window: { addEventListener() {}, removeEventListener() {}, focus() {} },
    localStorage: { getItem: () => null, setItem() {} }, setTimeout, clearTimeout,
  }
  const transport = {
    get current() { return current }, getSnapshot: () => ({ switching: false }), path: (path, host) => `${host}${path}`,
    subscribe: fn => { changes.add(fn); return () => changes.delete(fn) },
  }
  const service = installSessionNotifications({ provide() {}, effect: fn => effects.push(fn()) }, transport, env)
  const open = () => FakeEventSource.all.filter(stream => !stream.closed)
  return {
    service, open,
    stream: host => open().find(stream => stream.path === `${host}/api/kode/notifications`),
    switch(host) { current = host; for (const fn of changes) fn() },
    dispose: () => effects.forEach(fn => fn()),
  }
}

test('switching Hosts keeps only local plus the viewed Host stream and never leaks old Hosts', () => {
  const b = browserNotifications()
  try {
    assert.deepEqual(b.open().map(stream => stream.path), ['local/api/kode/notifications'])
    for (const host of ['ssh-a', 'ssh-b', 'ssh-c', 'ssh-a']) {
      b.switch(host)
      assert.deepEqual(b.open().map(stream => stream.path).sort(), ['local/api/kode/notifications', `${host}/api/kode/notifications`].sort())
    }
    b.switch('local')
    assert.deepEqual(b.open().map(stream => stream.path), ['local/api/kode/notifications'])
    // Four remote visits, at most two concurrent streams; every remote stream closed.
    assert.equal(FakeEventSource.all.filter(stream => stream.path.startsWith('ssh-')).every(stream => stream.closed), true)
    // A closed (server-rejected) stream reopens on the next Host change instead of staying dead.
    b.stream('local').fail(2)
    assert.equal(b.service.streamState('local'), 'closed')
    b.switch('ssh-a')
    assert.equal(b.service.streamState('local'), 'connecting')
  } finally { b.dispose() }
  assert.equal(FakeEventSource.all.every(stream => stream.closed), true)
})

test('named directory, watch and browser-agent events dispatch per Host and ignore closed streams', () => {
  const b = browserNotifications(), seen = []
  try {
    b.service.onDirectoryChanged((host, data) => seen.push(['directory', host, data.revision]))
    b.service.onWatchesChanged((host, data) => seen.push(['watches', host, data.revision]))
    const off = b.service.onBrowserAgentCommand((host, data) => seen.push(['browser', host, data.sessionId, data.clientId]))
    const states = []
    b.service.onStreamState((host, state) => states.push([host, state]))
    const local = b.stream('local')
    assert.equal(b.service.supports('local', 'watches_changed'), false)
    local.open()
    assert.equal(b.service.supports('local', 'watches_changed'), true)
    assert.equal(b.service.getSnapshot().connection, 'connected')
    local.emit('directory_changed', { revision: 3 })
    local.emit('watches_changed', { revision: 9 })
    local.emit('browser_agent_command', { sessionId: session, clientId: client })
    b.switch('ssh-a')
    const remote = b.stream('ssh-a')
    remote.open(['directory_changed'])
    assert.equal(b.service.supports('ssh-a', 'browser_agent_command'), false)
    remote.emit('directory_changed', { revision: 1 })
    b.switch('local')
    remote.emit('directory_changed', { revision: 2 })
    off()
    local.emit('browser_agent_command', { sessionId: session, clientId: client })
    local.fail()
    assert.equal(b.service.supports('local', 'watches_changed'), false)
    assert.equal(b.service.streamState('local'), 'reconnecting')
    assert.deepEqual(seen, [
      ['directory', 'local', 3], ['watches', 'local', 9], ['browser', 'local', session, client], ['directory', 'ssh-a', 1],
    ])
    assert.deepEqual(states.filter(([host]) => host === 'local').map(([, state]) => state), ['connected', 'connected', 'reconnecting'])
    assert.deepEqual(states.filter(([host]) => host === 'ssh-a').map(([, state]) => state), ['connected', 'connected', 'closed'])
  } finally { b.dispose() }
})

function serverHost(options = {}) {
  const ctx = new Context(), routes = []
  new AgentRegistry(ctx)
  ctx.provide('webServer', { register: route => { routes.push(route); return () => routes.splice(routes.indexOf(route), 1) } })
  ctx.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
  const unregister = registerSessionNotifications(ctx, { waitMs: 5, ...options })
  const open = () => {
    const res = new EventEmitter(); res.chunks = []
    res.writeHead = () => {}; res.write = text => { res.chunks.push(text); return true }; res.end = () => res.emit('close')
    routes[0].handler({ owner: true, method: 'GET', headers: {} }, res)
    res.named = name => res.chunks.filter(chunk => chunk.startsWith(`event: ${name}\n`)).map(chunk => JSON.parse(chunk.split('\n')[1].slice(6)))
    return res
  }
  return { ctx, open, dispose: () => { unregister(); return ctx.fiber.dispose() } }
}

test('the notification stream announces features and carries directory, board and browser wake-ups', async () => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true })
  let revision = 4, release
  const calls = []
  const backend = {
    async stream() { return new ReadableStream({ start() {} }) },
    async call(path, _body, signal) {
      calls.push(path)
      if (path.includes('after=')) {
        await new Promise((resolve, reject) => { release = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true }) })
      }
      return { revision, watches: [] }
    },
  }
  const h = serverHost({ backend, browserAgent: broker, boardWatch: true, boardThrottleMs: 0 })
  try {
    const stream = h.open()
    assert.deepEqual(stream.named('kode_capabilities'), [{ features: ['directory_changed', 'browser_agent_command', 'browser_auth_required', 'watches_changed'] }])
    assert.deepEqual(stream.named('directory_changed'), [{ revision: 0 }])
    await tick(); await tick()
    assert.deepEqual(stream.named('watches_changed'), [{ revision: 4 }])
    assert.deepEqual(calls, ['/api/v1/messaging/workbench/watches', '/api/v1/messaging/workbench/watches?after=4'])
    revision = 5; release(); await tick(); await tick()
    assert.deepEqual(stream.named('watches_changed'), [{ revision: 4 }, { revision: 5 }])
    // Late joiners learn the current board revision immediately.
    const late = h.open()
    assert.deepEqual(late.named('watches_changed'), [{ revision: 5 }])
    late.end()
    h.ctx.emit('kode/directory-changed', 7)
    assert.deepEqual(stream.named('directory_changed'), [{ revision: 0 }, { revision: 7 }])
    // A non-blocking renderer is woken over the stream; no command content leaks into it.
    assert.deepEqual(broker.poll(session, client, undefined, { nonBlocking: true }), { command: null, nonBlocking: true })
    const answer = broker.call({ id: session }, { action: 'snapshot', secret: 'page text' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(stream.named('browser_agent_command'), [{ sessionId: session, clientId: client }])
    assert.equal(stream.chunks.some(chunk => chunk.includes('page text')), false)
    const { command } = broker.poll(session, client, undefined, { nonBlocking: true })
    assert.equal(command.request.action, 'snapshot')
    assert.equal(broker.result(session, client, command.id, { ok: true }), true)
    assert.deepEqual(await answer, { ok: true })
    // The Node-side board long poll stops with the last browser stream.
    const before = calls.length
    stream.end()
    await tick()
    revision = 6; release?.(); await delay(5)
    assert.equal(calls.length, before)
  } finally { await h.dispose(); broker.close() }
})

test('the board feed is opt-in so hosts without it never advertise watches_changed', async () => {
  const h = serverHost()
  try {
    assert.deepEqual(h.open().named('kode_capabilities'), [{ features: ['directory_changed'] }])
  } finally { await h.dispose() }
})

test('non-blocking polls keep a woken lease alive and legacy polls keep their 20 s semantics', async () => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true, pollMs: 30, graceMs: 5, idleMs: 60 })
  try {
    assert.deepEqual(broker.poll(session, client, undefined, { nonBlocking: true }), { command: null, nonBlocking: true })
    await delay(20)
    // Past the 5 ms grace: a woken lease is still reachable.
    const pending = broker.call({ id: session }, { action: 'snapshot' })
    await new Promise(resolve => setImmediate(resolve))
    const { command } = broker.poll(session, client, undefined, { nonBlocking: true })
    broker.result(session, client, command.id, { ok: 1 })
    assert.deepEqual(await pending, { ok: 1 })
    await delay(90)
    await assert.rejects(broker.call({ id: session }, { action: 'snapshot' }), { code: 'NO_HOST_BROWSER' })
    // Legacy: a blocking poll still parks until its timer.
    const started = Date.now()
    assert.deepEqual(await broker.poll(session, client), { command: null })
    assert.ok(Date.now() - started >= 25)
  } finally { broker.close() }
})

test('the HTTP bridge answers `nonBlocking` and `waitMs: 0` polls immediately', async () => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true, pollMs: 5000 })
  let handle
  registerBrowserAgentApi({
    webServer: { register(route) { handle = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }, broker)
  const call = body => new Promise(resolve => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-kode-browser-agent': '1' },
      async *iterator() { yield Buffer.from(JSON.stringify({ sessionId: session, clientId: client, ...body })) },
    })
    const res = Object.assign(new EventEmitter(), { writeHead(status) { this.status = status }, end(text) { resolve({ status: this.status, body: JSON.parse(text) }) } })
    handle(req, res)
  })
  try {
    const started = Date.now()
    assert.deepEqual(await call({ action: 'poll', nonBlocking: true }), { status: 200, body: { command: null, nonBlocking: true } })
    assert.deepEqual(await call({ action: 'poll', waitMs: 0 }), { status: 200, body: { command: null, nonBlocking: true } })
    assert.ok(Date.now() - started < 1000)
  } finally { broker.close() }
})

function agentPageHarness({ notifications, legacyHost = false } = {}) {
  const listeners = new Set()
  const current = { getSnapshot: () => ({ key: session }), subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) } }
  const host = { current: 'local', switching: false }
  const doc = new EventTarget(); doc.visibilityState = 'visible'
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true })
  const calls = [], parked = []
  let reply = legacyHost ? () => ({ command: null }) : () => ({ command: null, nonBlocking: true })
  const transport = {
    get current() { return host.current }, getSnapshot: () => host, subscribe: () => () => {},
    async fetch(_path, init, target) {
      const body = JSON.parse(init.body)
      calls.push({ host: target, ...body })
      if (body.action !== 'poll') return new Response(null, { status: 204 })
      if (body.nonBlocking) return Response.json(reply())
      return new Promise((resolve, reject) => {
        parked.push(init.signal)
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    },
  }
  let cleanup
  const scope = {
    uiSession: { adapter: { current } }, kodeTransport: transport, kodeNotifications: notifications,
    effect(install) { cleanup = install() },
  }
  installSidebarBrowserAgent({ inject(_names, install) { install(scope) }, sidebarRight: {} }, () => ({ ok: true }))
  return {
    calls, parked, setReply: fn => { reply = fn },
    polls: () => calls.filter(call => call.action === 'poll'),
    dispose: () => { cleanup?.(); delete globalThis.document },
  }
}

function fakeWakeChannel({ ready = true } = {}) {
  const commands = new Set(), states = new Set()
  return {
    ready,
    supports(host, feature) { return this.ready && host === 'local' && feature === 'browser_agent_command' },
    onBrowserAgentCommand: fn => { commands.add(fn); return () => commands.delete(fn) },
    onStreamState: fn => { states.add(fn); return () => states.delete(fn) },
    wake: data => { for (const fn of commands) fn('local', data) },
    state(ready) { this.ready = ready; for (const fn of states) fn('local', ready ? 'connected' : 'reconnecting') },
    get listeners() { return commands.size + states.size },
  }
}

test('sidebar browser agent never parks a blocking poll while the wake channel is up', { timeout: 5000 }, async () => {
  const channel = fakeWakeChannel()
  const h = agentPageHarness({ notifications: channel })
  try {
    await tick()
    assert.deepEqual(h.polls().map(call => call.nonBlocking), [true])
    // A wake for another renderer or session does nothing.
    channel.wake({ sessionId: 'other-session', clientId: h.calls[0].clientId })
    channel.wake({ sessionId: session, clientId: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' })
    await tick()
    assert.equal(h.polls().length, 1)
    // A matching wake drains every queued command with short polls.
    const queue = [{ id: 'cccccccc-cccc-4ccc-cccc-cccccccccccc', request: { action: 'unsupported' }, expiresAt: Date.now() + 5000 }]
    h.setReply(() => ({ command: queue.shift() ?? null, nonBlocking: true }))
    channel.wake({ sessionId: session, clientId: h.calls[0].clientId })
    for (let i = 0; i < 20 && h.polls().length < 3; i++) await delay(5)
    assert.deepEqual(h.polls().map(call => call.nonBlocking), [true, true, true])
    assert.equal(h.calls.filter(call => call.action === 'result').length, 1)
    assert.equal(h.parked.length, 0)
    // Losing the stream falls back to the timed poll; regaining it abandons that poll at once.
    channel.state(false)
    await tick()
    assert.equal(h.parked.length, 1)
    assert.equal(h.polls().at(-1).nonBlocking, undefined)
    channel.state(true)
    await tick(); await tick()
    assert.equal(h.parked[0].aborted, true)
    for (let i = 0; i < 20 && h.polls().at(-1).nonBlocking !== true; i++) await delay(5)
    assert.equal(h.polls().at(-1).nonBlocking, true)
  } finally { h.dispose() }
  await tick(); await tick()
  assert.equal(channel.listeners, 0)
})

test('sidebar browser agent falls back to timed polls on Hosts that ignore nonBlocking', { timeout: 5000 }, async () => {
  const channel = fakeWakeChannel()
  const h = agentPageHarness({ notifications: channel, legacyHost: true })
  try {
    for (let i = 0; i < 20 && !h.parked.length; i++) await delay(5)
    assert.deepEqual(h.polls().map(call => call.nonBlocking), [true, undefined])
    assert.equal(h.parked.length, 1)
  } finally { h.dispose() }
})

function watchesHarness(service) {
  const source = readFileSync(new URL('../src/agent-client/bot-watches.js', import.meta.url), 'utf8')
  const start = source.indexOf('  async function watchesCall(')
  const end = source.indexOf('  function useWatches()')
  const requests = []
  const context = {
    avatarContext: { get: name => name === 'kodeNotifications' ? service : undefined },
    AbortController, setTimeout, clearTimeout, Error,
    parseHostJson: response => response.json(),
    fetchHost: (url, init) => {
      requests.push(url)
      if (url.includes('after=')) {
        return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
      }
      return Promise.resolve({ ok: true, json: async () => ({ revision: context.revision, watches: [{ id: 'w' }], runs: [], tasks: [] }) })
    },
    revision: 1,
  }
  vm.createContext(context)
  vm.runInContext(`${source.slice(start, end)}\nthis.store = watchesStore`, context)
  return { context, requests, store: context.store }
}

function fakeBoardChannel({ ready = true } = {}) {
  const changes = new Set(), states = new Set()
  return {
    ready,
    supports(host, feature) { return this.ready && host === 'local' && feature === 'watches_changed' },
    onWatchesChanged: fn => { changes.add(fn); return () => changes.delete(fn) },
    onStreamState: fn => { states.add(fn); return () => states.delete(fn) },
    change: revision => { for (const fn of changes) fn('local', { revision }) },
    state(ready) { this.ready = ready; for (const fn of states) fn('local', ready ? 'connected' : 'reconnecting') },
    get listeners() { return changes.size + states.size },
  }
}

test('watches read on push events instead of a 40 s long poll and fall back when the stream drops', { timeout: 5000 }, async () => {
  const channel = fakeBoardChannel()
  const h = watchesHarness(channel)
  const stop = h.store.subscribe(() => {})
  try {
    await tick(); await tick()
    assert.deepEqual(h.requests, ['/api/kode/bots?watches=1'])
    assert.equal(h.store.getSnapshot().data.revision, 1)
    // The revision already shown does not cause a read.
    channel.change(1); await tick()
    assert.equal(h.requests.length, 1)
    h.context.revision = 2
    channel.change(2); await tick(); await tick()
    assert.deepEqual(h.requests, ['/api/kode/bots?watches=1', '/api/kode/bots?watches=1'])
    assert.equal(h.store.getSnapshot().data.revision, 2)
    assert.equal(h.requests.some(url => url.includes('after=')), false)
    // Stream lost: back to the long poll; stream back: abandon it and re-read once.
    channel.state(false); await tick(); await tick()
    assert.equal(h.requests.at(-1), '/api/kode/bots?watches=1&after=2')
    channel.state(true); await tick(); await tick(); await tick()
    assert.equal(h.requests.at(-1), '/api/kode/bots?watches=1')
  } finally { stop() }
  await tick()
  assert.equal(channel.listeners, 0)
})

test('agent client reuses the notification stream and sends no idle directory requests', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const source = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  const start = source.indexOf('    ctx.inject([\'kodeTransport\']')
  const end = source.indexOf("    ctx.slots.inject('conversation.input.activity'", start)
  let refreshes = 0, treeRefreshes = 0, dispose, directory
  const opened = []
  const transport = { current: 'local', path: path => path, subscribe: () => () => {} }
  const listeners = new Set()
  vm.runInNewContext(source.slice(start, end), {
    transport, API: '/api/kode', setInterval, clearInterval, setTimeout, clearTimeout,
    refreshWorkspaceDirectory: () => { refreshes++ },
    refreshSessionTree: () => { treeRefreshes++ },
    ctx: {
      get: () => ({ onRuntimesChanged: () => () => {}, onDirectoryChanged: fn => { directory = fn; listeners.add(fn); return () => listeners.delete(fn) } }),
      inject: (_keys, run) => run({ kodeTransport: transport, effect: start => { dispose = start() } }),
    },
    EventSource: class { constructor(path) { opened.push(path) } close() {} },
  })
  t.mock.timers.tick(60_000)
  assert.deepEqual(opened, [], 'no /api/kode/runtimes or /api/kode/agents/runtimes EventSource')
  assert.equal(treeRefreshes, 0, 'no session-tree requests without a directory event')
  directory('local', { revision: 0 })
  assert.equal(refreshes, 1, 'initial revision 0 aligns immediately')
  directory('local', { revision: 1 })
  directory('local', { revision: 1 })
  directory('ssh-a', { revision: 5 })
  assert.equal(refreshes, 1, 'directory_changed coalesces inside debounce window')
  t.mock.timers.tick(200)
  assert.equal(refreshes, 2)
  // Burst of 7 concurrent creations coalesces into a single refresh after debounce.
  for (let rev = 2; rev <= 8; rev += 1) {
    directory('local', { revision: rev })
    t.mock.timers.tick(25)
  }
  assert.equal(refreshes, 2, 'rapid burst does not fire before debounce settles')
  t.mock.timers.tick(200)
  assert.equal(refreshes, 3)
  assert.equal(treeRefreshes, 3)
  directory('local', { revision: 0 })
  assert.equal(refreshes, 4, 'reconnect revision 0 aligns immediately')
  directory('local', { revision: 1 })
  t.mock.timers.tick(200)
  assert.equal(refreshes, 5)
  assert.equal(treeRefreshes, 5)
  // Pending debounced timer is cancelled cleanly on dispose.
  directory('local', { revision: 2 })
  dispose()
  t.mock.timers.tick(500)
  assert.equal(refreshes, 5, 'dispose cancels pending debounced directory refresh')
  assert.equal(listeners.size, 0)
})
