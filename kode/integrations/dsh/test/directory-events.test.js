import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { registerAgentApi } from '../src/agent-api.js'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { followDirectoryEvents, registerDirectoryEvents } from '../src/directory-events.js'
import { KodeWorkspaceBackend } from '../src/workspace-backend.js'

test('Host coalesces local changes and reconciles Bridge commits before publishing a revision', async () => {
  const events = new EventEmitter(), routes = new Map()
  let bridge, reconciled = 0
  const ctx = {
    on(name, listener) { events.on(name, listener); return () => events.off(name, listener) },
    emit: events.emit.bind(events),
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    get: key => key === 'workspaceRegistry' ? { refreshCatalog: async () => { reconciled++ } } : undefined,
  }
  const dispose = registerDirectoryEvents(ctx, {
    stream(_path, signal) {
      return new ReadableStream({
        start(controller) {
          bridge = () => controller.enqueue(new TextEncoder().encode('event: directory_changed\ndata: 1\n\n'))
          signal.addEventListener('abort', () => controller.close(), { once: true })
        },
      })
    },
  })
  const disposeApi = registerAgentApi(ctx, {})
  const server = createServer((request, response) => routes.get(request.url)(request, response, { principal: { kind: 'owner' } }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const timeout = AbortSignal.timeout(3000)
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kode/runtimes`, { signal: timeout })
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const readRevision = async revision => {
    let frames = ''
    while (!frames.includes(`event: directory_changed\ndata: {"revision":${revision}}`)) {
      const { value, done } = await reader.read()
      assert.equal(done, false)
      frames += value
    }
  }
  try {
    await readRevision(0)
    const first = once(events, 'kode/directory-changed', { signal: timeout })
    bridge()
    assert.deepEqual(await first, [1])
    assert.equal(reconciled, 1)
    await readRevision(1)

    const second = once(events, 'kode/directory-changed', { signal: timeout })
    events.emit('session/created', { id: 'new' })
    let value = { version: 2, tables: { workspaces: { project: { path: '/project', sessionIds: [] } } },
      global: { workspaceIds: ['project'], archivedSessionIds: [] } }
    let revision = 1
    const storage = new KodeWorkspaceBackend({ call: async (_path, update) => {
      if (update) { value = update.value; revision++ }
      return { value, revision }
    } }, () => ctx.emit('kode/directory-invalidated'))
    const unit = await storage.kv.open({ name: 'workspace', version: 2, tables: ['workspaces'] })
    await unit.putRecord('workspaces', 'project', { path: '/project', sessionIds: ['new'] })
    assert.deepEqual(await second, [2])
    assert.equal(reconciled, 1)
    assert.deepEqual(value.tables.workspaces.project.sessionIds, ['new'])
    await readRevision(2)
    await storage.close()
  } finally {
    dispose()
    disposeApi()
    await reader.cancel()
    server.close()
  }
})

test('a newer directory revision during an in-flight read schedules one trailing fetch', async () => {
  const source = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  const start = source.indexOf('  let workspaceSnapshot =')
  const end = source.indexOf('  function useWorkspaceDirectory', start)
  const requests = []
  const context = vm.createContext({
    transport: { current: 'local' },
    lifecycleRequestedAt: 0,
    LIFECYCLE_IDLE_MS: 120_000,
    refreshSessionLifecycle() {},
    parseHostJson: response => response.json(),
    fetch: () => new Promise(resolve => requests.push(resolve)),
  })
  vm.runInContext(`${source.slice(start, end)}
    this.refresh = refreshWorkspaceDirectory
    this.snapshot = () => workspaceDirectoryStore.getSnapshot()
  `, context)

  const first = context.refresh()
  const second = context.refresh({ invalidated: true })
  const third = context.refresh({ invalidated: true })
  assert.equal(requests.length, 1)
  requests[0]({ ok: true, json: async () => ({ hosts: [] }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 2)
  const hosts = [{ id: 'local', sessions: [{ id: 'new', cwd: '/project', title: 'Feat-中文问候' }] }]
  requests[1]({ ok: true, json: async () => ({ hosts }) })
  await Promise.all([first, second, third])
  assert.deepEqual(context.snapshot().hosts, hosts)
  assert.equal(requests.length, 2)
})

test('EventSource aligns on open and reconnect and ignores repeated revisions', () => {
  const source = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  const start = source.indexOf('    ctx.inject([\'kodeTransport\']')
  const end = source.indexOf("    ctx.slots.inject('conversation.input.activity'", start)
  let refreshes = 0, treeReads = 0, nameReads = 0, directory, dispose
  const timers = new Map(), listeners = new Map()
  const transport = { current: 'local', path: path => path, subscribe: () => () => {} }
  vm.runInNewContext(source.slice(start, end), {
    transport,
    API: '/api/kode',
    nameListeners: new Set([() => {}]),
    document: { hidden: false },
    NAMES_EVENT_THROTTLE_MS: 800,
    refreshNames: options => { assert.equal(options.minIntervalMs, 800); nameReads++ },
    refreshWorkspaceDirectory: () => { refreshes++ },
    refreshSessionTree: (options) => {
      assert.ok(options.force && options.invalidated)
      treeReads++
    },
    window: {
      addEventListener: (name, callback) => listeners.set(name, callback),
      removeEventListener: name => listeners.delete(name),
    },
    setTimeout: (callback, ms) => { timers.set(ms, callback); return ms },
    clearTimeout: ms => timers.delete(ms),
    console: { warn: () => {} },
    ctx: {
      get: () => ({ onRuntimesChanged: () => () => {} }),
      inject: (_keys, run) => run({ kodeTransport: transport, effect: start => { dispose = start() } }),
    },
    EventSource: class {
      constructor() { directory = this; this.events = new Map() }
      addEventListener(name, receive) { this.events.set(name, receive) }
      close() { this.closed = true }
    },
  })
  assert.equal(refreshes, 0)
  directory.onopen()
  const change = revision => directory.events.get('directory_changed')({ data: JSON.stringify({ revision }) })
  change(1)
  change(1)
  change(0)
  assert.equal(refreshes, 1, 'directory_changed debounces instead of firing synchronously')
  assert.equal(nameReads, 0)
  assert.equal(typeof timers.get(200), 'function')
  timers.get(200)()
  assert.equal(refreshes, 2)
  assert.equal(nameReads, 1)
  // 7 rapid revisions coalesce into one refresh batch while preserving force/invalidated.
  for (let rev = 2; rev <= 8; rev += 1) change(rev)
  assert.equal(refreshes, 2)
  timers.get(200)()
  assert.equal(refreshes, 3)
  assert.equal(nameReads, 2)
  assert.equal(treeReads, 3)
  directory.onopen()
  change(1)
  timers.get(200)()
  assert.equal(refreshes, 5)
  assert.equal(nameReads, 3)
  assert.equal(treeReads, 5)
  listeners.get('focus')()
  assert.equal(treeReads, 6)
  const prior = directory
  directory.events.get('heartbeat')()
  timers.get(45000)()
  assert.equal(prior.closed, true)
  timers.get(1000)()
  assert.notEqual(directory, prior)
  directory.onopen()
  assert.equal(treeReads, 7)
  // Pending debounce timer is cleared on dispose.
  change(2)
  assert.equal(timers.has(200), true)
  dispose()
  assert.equal(timers.has(200), false)
  assert.equal(listeners.size, 0)
  assert.equal(directory.closed, true)
})

test('turn and title updates coalesce on the metadata timer while creation stays prompt', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = new EventEmitter()
  let publications = 0
  events.on('kode/directory-changed', () => publications++)
  const dispose = registerDirectoryEvents({
    on(name, callback) {
      events.on(name, callback)
      return () => events.off(name, callback)
    },
    emit: events.emit.bind(events),
  }, { stream: async () => { throw Object.assign(new Error('no bridge'), { status: 404 }) } })
  t.after(dispose)

  for (const type of ['turn/start', 'turn/end', 'request/header', 'session/title']) {
    events.emit('session/event', {}, { type })
  }
  t.mock.timers.tick(1999)
  assert.equal(publications, 0)
  t.mock.timers.tick(1)
  t.mock.timers.tick(60)
  assert.equal(publications, 1)
  events.emit('session/created', { id: 'new' })
  t.mock.timers.tick(60)
  assert.equal(publications, 2)
})

test('Bridge event IDs distinguish runtime updates from directory changes', async () => {
  const abort = new AbortController()
  const kinds = []
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'event: directory_changed\nid: directory\ndata: 1\n\n'
        + 'event: directory_changed\nid: runtime\ndata: 2\n\n',
      ))
      controller.close()
    },
  })
  await followDirectoryEvents(async () => body, runtimeOnly => {
    kinds.push(runtimeOnly)
    if (kinds.length === 2) abort.abort()
  }, abort.signal)
  assert.deepEqual(kinds, [false, true])
})
