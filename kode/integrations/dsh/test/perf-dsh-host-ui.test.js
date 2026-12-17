import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { RuntimeBridge, installRuntimeBridge } from '../src/runtime-bridge.js'
import { invalidateSessionList, readSessionList, sessionListRevision } from '../src/session-list-read.js'
import { importSavedSession } from '../src/workbench-import.js'
import { registerWorktreeApi } from '../src/worktree-api.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

test('RuntimeBridge start() decouples fast command claim loop from a stalled publish pass', async () => {
  let releaseSlowPublish
  const slowPublishGate = new Promise(resolve => { releaseSlowPublish = resolve })
  let publishStarted
  const slowPublishStarted = new Promise(resolve => { publishStarted = resolve })
  let listCalls = 0
  const claimTimes = []
  const settled = []
  let commandQueued = false
  let commandDispatchedAt = 0

  const services = {
    sessionController: {
      list: async () => {
        listCalls++
        if (listCalls >= 2) {
          publishStarted()
          await slowPublishGate
        }
        return { items: [{ sessionId: 's1', cwd: '/repo', title: 'S1', blank: false, updatedAt: 100 }] }
      },
      inspect: async () => ({ events: [{ seq: 0, type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: 'hi' }] } }] }),
      cancel: async ({ sessionId }) => ({ canceled: sessionId }),
    },
    agents: { get: () => undefined, values: () => [] },
    workspaceRegistry: { archivedSessionIds: [], list: () => [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }

  const backend = {
    call: async (path, body) => {
      if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: false } }
      if (path.endsWith('/publish')) {
        return { sessions: (body.sessions ?? []).map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
      }
      if (path.endsWith('/claim')) {
        claimTimes.push(Date.now())
        if (commandQueued) {
          commandQueued = false
          return { commands: [{ id: 'fast-cmd-1', kind: 'interrupt', session_id: 's1', payload: {} }] }
        }
        return { commands: [] }
      }
      if (path.endsWith('/settle')) {
        settled.push({ id: body.id, result: body.result, elapsedMs: Date.now() - commandDispatchedAt })
        return { ok: true }
      }
      return {}
    },
  }

  const bridge = new RuntimeBridge(
    { get: key => services[key], logger: { warn() {}, info() {} } },
    backend,
    { intervalMs: 25, idlePublishIntervalMs: 5000 },
  )
  bridge.start()
  try {
    // Wait until the background publish loop is blocked inside slowPublishGate.
    await slowPublishStarted
    assert.equal(bridge.initialPublishDone, true)
    assert.ok(bridge.publishActive, 'background publish is actively stalled on slow IO')

    // Enqueue a command while publish is completely blocked; command loop must still claim & settle quickly.
    commandDispatchedAt = Date.now()
    commandQueued = true
    for (let i = 0; i < 40 && settled.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    assert.equal(settled.length, 1, 'command must be claimed and settled while slow publish is blocked')
    assert.equal(settled[0].id, 'fast-cmd-1')
    assert.deepEqual(settled[0].result, { value: { canceled: 's1' } })
    assert.ok(settled[0].elapsedMs < 500, `expected command claim+settle < 500ms while publish stalled, got ${settled[0].elapsedMs}ms`)
    assert.ok(claimTimes.length >= 2, 'claim loop kept ticking independently during blocked publish')
  } finally {
    releaseSlowPublish()
    await bridge.close()
  }
})

test('RuntimeBridge incremental dirty-ID publish avoids scanning 1100+ sessions on single-session updates', async () => {
  const totalSessions = 1126
  const rows = Array.from({ length: totalSessions }, (_, i) => ({
    sessionId: `sess-${i}`,
    cwd: '/repo',
    title: `Session ${i}`,
    blank: false,
    updatedAt: 1000 + i,
  }))
  let listCalls = 0
  let inspectCalls = 0
  const publishedBatches = []

  const liveEvents = [{ seq: 0, type: 'user/message', data: { id: 'u0', content: [{ type: 'text', text: 'hello' }] } }]
  const liveAgent = {
    id: 'sess-7',
    status: 'running',
    session: { snapshotEvents: () => liveEvents, header: { cwd: '/repo' }, requestHeader: () => ({ config: { model: 'm' } }) },
    ctx: { sessionProjections: { stateOf: () => undefined } },
  }
  const agents = new Map([['sess-7', liveAgent]])

  const services = {
    sessionController: {
      list: async () => { listCalls++; return { items: rows } },
      inspect: async () => { inspectCalls++; return { events: [] } },
    },
    agents: { get: id => agents.get(id), values: () => agents.values() },
    workspaceRegistry: { archivedSessionIds: [], list: () => [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }

  const backend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: {} }
      if (path.endsWith('/publish')) {
        publishedBatches.push(body.sessions ?? [])
        return { sessions: (body.sessions ?? []).map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
      }
      return {}
    },
  }

  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {}, info() {} } }, backend, {
    idlePublishIntervalMs: 5000,
    fullPublishIntervalMs: 60_000,
  })
  // Initial directory-only publish scans once and populates lastDirectoryItems.
  await bridge.publish({ directoryOnly: true })
  assert.equal(listCalls, 1)
  bridge.hasDeferredCold = false
  bridge.fullPublishNeeded = false

  // Simulate streaming update on just sess-7.
  liveEvents.push({ seq: 1, type: 'assistant/message', data: { turn: 1, step: 0, message: { id: 'a1', content: [{ type: 'text', text: 'reply' }] } } })
  bridge.markDirty('sess-7')
  assert.equal(bridge.needsIncrementalPublish(), true)

  publishedBatches.length = 0
  const started = performance.now()
  await bridge.publish({ dirtyOnly: true, coldLimit: 0 })
  const elapsedMs = performance.now() - started

  assert.equal(listCalls, 1, 'incremental dirty publish must not re-scan controller.list() across 1126 sessions')
  assert.equal(inspectCalls, 0, 'incremental dirty publish must not inspect cold sessions')
  assert.equal(publishedBatches.length, 1)
  assert.deepEqual(publishedBatches[0].map(row => row.session_id), ['sess-7'])
  assert.ok(elapsedMs < 200, `incremental publish over 1 dirty session should be fast, got ${elapsedMs.toFixed(1)}ms`)
})

test('readSessionList shares revisioned read-only cache across startup consumers and invalidates on structural mutation', async () => {
  let calls = 0
  const controller = { list: async () => ({ items: [{ sessionId: `rev-${++calls}` }] }) }

  const r0 = sessionListRevision(controller)
  const first = await readSessionList(controller, undefined, { maxAgeMs: 5000 })
  const second = await readSessionList(controller, undefined, { maxAgeMs: 5000 })
  assert.equal(calls, 1, 'revisioned cache shares directory across sequential startup readers')
  assert.equal(first, second)
  assert.equal(sessionListRevision(controller), r0)

  const nextRev = invalidateSessionList(controller)
  assert.equal(nextRev, r0 + 1)
  const third = await readSessionList(controller, undefined, { maxAgeMs: 5000 })
  assert.equal(calls, 2, 'invalidation forces a fresh directory read')
  assert.equal(third.items[0].sessionId, 'rev-2')
})

test('workbench-import and RuntimeBridge fail fast on missing unregistered cwd without scanning sessions or reloading transcripts', async () => {
  const missingCwd = '/nonexistent/kode-perf-audit-missing-cwd-20261217'
  let listCalls = 0
  let transcriptFullReads = 0
  const services = {
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [],
      resolveByPath: async () => { throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${missingCwd}'`), { code: 'ENOENT' }) },
      create: async () => { throw new Error('must not create workspace for missing cwd') },
    },
    kodeAgents: {
      profiles: { list: () => [{ id: 'kode-codex', name: 'codex', type: 'codex' }], binding: () => undefined, bindings: {} },
      hasRuntime: () => true,
      recordBinding() {},
    },
    kodeNativeFactory: { importHistory: async () => { throw new Error('must not seed history for missing cwd') } },
    sessionController: {
      list: async () => { listCalls++; return { items: [] } },
      create: async () => { throw new Error('must not create session for missing cwd') },
    },
  }
  const client = {
    call: async (path, body) => {
      if (path.endsWith('/runtime/sessions')) return { sessions: [] }
      if (path.endsWith('/transcript')) {
        if (!body?.limit) transcriptFullReads++
        return { available: true, messages: [] }
      }
      return { revision: 1, value: { version: 1 } }
    },
  }
  const ctx = { get: key => services[key] }

  // 1. importSavedSession fails fast with clear error on ENOENT from resolveByPath.
  await assert.rejects(
    importSavedSession(ctx, client, { backend_key: 'codex', session_id: 'thread-missing', cwd: missingCwd }),
    /working directory does not exist/i,
  )
  assert.equal(listCalls, 0, 'must not scan session list when cwd is missing')
  assert.equal(transcriptFullReads, 0, 'must not fetch full transcript when cwd is missing')

  // 2. RuntimeBridge import_session & create_session pre-validate missing cwd before dispatch.
  const bridge = new RuntimeBridge(ctx, client)
  await assert.rejects(
    bridge.execute({ id: 'cmd-imp-missing', kind: 'import_session', payload: { backend_key: 'codex', session_id: 'thread-missing', cwd: missingCwd } }),
    /working directory does not exist/i,
  )
  await assert.rejects(
    bridge.execute({ id: 'cmd-create-missing', kind: 'create_session', payload: { backend_key: 'dsh:kode-codex', cwd: missingCwd } }),
    /existing absolute directory/i,
  )
})

test('worktree-api short cache serves passive reads without rescanning and invalidates on mutation or force=1', async () => {
  const routes = new Map()
  let ledgerScans = 0
  let actionCalls = 0
  const dispose = registerWorktreeApi({
    webServer: { register(spec) { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path) } },
    get: () => ({ list: () => [], refreshCatalog: async () => {} }),
  }, {
    ledgerCacheMs: 15_000,
    backendClient: {
      async call(endpoint) {
        if (endpoint.startsWith('/api/v1/messaging/worktrees/')) {
          actionCalls++
          return { cleaned: 1 }
        }
        ledgerScans++
        return { effective_root_dir: '/wt', settings: {}, repositories: [{ primary_path: '/repo', scan: ledgerScans }] }
      },
    },
  })
  const callRoute = (path, { method = 'GET', query = '', body = null } = {}) => new Promise(resolve => {
    const raw = body ? JSON.stringify(body) : ''
    const req = Object.assign(Readable.from(raw ? [raw] : []), {
      method,
      url: path + query,
      headers: body ? { 'content-type': 'application/json' } : {},
    })
    let status = 200
    let text = ''
    const res = {
      writeHead(code) { status = code; return this },
      end(chunk = '') { text += chunk; resolve({ status, body: JSON.parse(text) }) },
    }
    void routes.get(path)(req, res, { principal: { kind: 'owner' } })
  })

  try {
    const first = await callRoute('/api/kode/worktrees/ledger', { query: '?cached=1' })
    const second = await callRoute('/api/kode/worktrees/ledger', { query: '?cached=1' })
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(ledgerScans, 1, 'second passive read within TTL returns cached ledger')
    assert.equal(second.body.repositories[0].scan, 1)

    const forced = await callRoute('/api/kode/worktrees/ledger', { query: '?force=1' })
    assert.equal(forced.status, 200)
    assert.equal(ledgerScans, 2, 'force=1 bypasses short TTL cache')
    assert.equal(forced.body.repositories[0].scan, 2)

    // Mutation clears cache so next passive read fetches fresh state.
    const act = await callRoute('/api/kode/worktrees/action', { method: 'POST', body: { action: 'cleanup', repo_path: '/repo' } })
    assert.equal(act.status, 200)
    assert.equal(actionCalls, 1)

    const afterMutation = await callRoute('/api/kode/worktrees/ledger', { query: '?cached=1' })
    assert.equal(afterMutation.status, 200)
    assert.equal(ledgerScans, 3, 'mutation invalidates cached ledger immediately')
  } finally {
    await dispose()
  }
})

test('worktree ledger pauses background polling while collapsed/hidden and throttles passive refreshes', async () => {
  const source = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  const start = source.indexOf('  const emptyWorktreeLedger =')
  const end = source.indexOf('  function findRepoForWorkspace(', start)
  assert.ok(start > 0 && end > start)

  const state = { now: 1_800_000_000_000, hidden: false, fetches: [] }
  const context = vm.createContext({
    Date: { now: () => state.now },
    document: { get hidden() { return state.hidden } },
    transport: { current: 'local' },
    kodeT: text => text,
    parseHostJson: res => res.json(),
    maybeSyncPendingWorktreeReviews() {},
    fetch: async url => {
      state.fetches.push(url)
      return { ok: true, json: async () => ({ effective_root_dir: '/wt', settings: {}, repositories: [] }) }
    },
    setTimeout, clearTimeout,
    useCallback: fn => fn,
    useSyncExternalStore: (sub, get) => { sub(() => {}); return get() },
    useEffect: fn => fn(),
  })
  vm.runInContext(`${source.slice(start, end)}
this.__isActive = isWorktreeLedgerPollingActive
this.__refresh = refreshWorktreeLedger
this.__useState = useWorktreeLedgerState
this.__action = runWorktreeAction`, context)

  // Collapsed sidebar mounts with active=false: does one-time initial load for count badge,
  // but keeps background polling paused.
  context.__useState('local', { active: false, loadOnce: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.fetches.length, 1)
  assert.equal(state.fetches[0], '/api/kode/worktrees/ledger?cached=1')
  assert.equal(context.__isActive(), false, 'collapsed Worktrees section pauses background polling')

  // Expanding sets active=true -> polling active when visible, paused when document.hidden=true.
  context.__useState('local', { active: true })
  assert.equal(context.__isActive(), true, 'expanded visible Worktrees enables polling')
  state.hidden = true
  assert.equal(context.__isActive(), false, 'document.hidden pauses worktree polling')
  state.hidden = false

  // Passive refresh within minIntervalMs is throttled without another fetch.
  await context.__refresh('local', { minIntervalMs: 30_000 })
  assert.equal(state.fetches.length, 1, 'passive refresh inside throttle window reuses cache')

  // Explicit user action bypasses throttle and sends force=1.
  await context.__refresh('local', { force: true })
  assert.equal(state.fetches.length, 2)
  assert.equal(state.fetches[1], '/api/kode/worktrees/ledger?force=1')
})

test('agent-client background polling intervals are >= 120s and respect visibility/collapse guards', async () => {
  const clientSource = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  assert.match(clientSource, /DIRECTORY_FALLBACK_POLL_MS\s*=\s*120_000/)
  assert.match(clientSource, /WORKTREE_FALLBACK_POLL_MS\s*=\s*120_000/)
  assert.match(clientSource, /NAMES_FALLBACK_POLL_MS\s*=\s*120_000/)
  assert.match(clientSource, /isWorktreeLedgerPollingActive\(\)/)
  assert.doesNotMatch(clientSource, /refreshWorkspaceDirectory\(\)\s*\},\s*5000\)/)
  assert.doesNotMatch(clientSource, /refreshWorktreeLedger\(\)\s*\},\s*15000\)/)
  assert.doesNotMatch(clientSource, /refreshNames\(\)\s*\},\s*10000\)/)
})

test('workspace-sidebar isolates session status ticks from FederatedWorkspaceBrowser and slices SessionPendingBadge', () => {
  const sidebarSource = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  const browserStart = sidebarSource.indexOf('  function FederatedWorkspaceBrowser(')
  const browserEnd = sidebarSource.indexOf('  const SIDEBAR_SECTION_ORDER_KEY', browserStart)
  assert.ok(browserStart > 0 && browserEnd > browserStart)
  const browserCode = sidebarSource.slice(browserStart, browserEnd)
  assert.doesNotMatch(browserCode, /uiSession.*sessionStatus/, 'FederatedWorkspaceBrowser must not subscribe to global sessionStatus map')

  // SessionPendingBadge subscribes only to its own sessionId slice.
  const badgeStart = sidebarSource.indexOf('  function SessionPendingBadge(')
  const badgeEnd = sidebarSource.indexOf('  function SessionStatusAvatars(', badgeStart)
  assert.ok(badgeStart > 0 && badgeEnd > badgeStart)
  let currentStatuses = new Map([['s1', { pendingInteraction: { kind: 'approval' } }], ['s2', { running: true }]])
  let capturedGetSnapshot
  const scope = vm.createContext({
    React: { memo: fn => fn },
    h: (type, props) => ({ type, props }),
    PendingBadge: 'PendingBadge',
    avatarContext: { get: () => ({ sessionStatus: { subscribe: () => () => {}, getSnapshot: () => currentStatuses } }) },
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarSnapshot: () => new Map(),
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, getSnapshot) => { capturedGetSnapshot = getSnapshot; return getSnapshot() },
  })
  vm.runInContext(`${sidebarSource.slice(badgeStart, badgeEnd)}\nthis.__Badge = SessionPendingBadge`, scope)
  const first = scope.__Badge({ sessionId: 's1' })
  assert.equal(first.props.kind, 'approval')
  const sliceBefore = capturedGetSnapshot()
  // Unrelated session s2 changes -> s1 slice value remains strictly identical (Object.is).
  currentStatuses = new Map([['s1', { pendingInteraction: { kind: 'approval' } }], ['s2', { running: false }]])
  assert.equal(Object.is(sliceBefore, capturedGetSnapshot()), true, 'unrelated session tick must not change SessionPendingBadge slice')
})

test('bot-profile caps partial startup polling with exponential backoff, pauses when hidden, and stops on error', async () => {
  const source = await readAgentClientSource()
  const start = source.indexOf('  let botsSnapshot =')
  const end = source.indexOf('  // Avatars change outside this view', start)
  assert.ok(start > 0 && end > start)

  const timers = []
  let hidden = false
  let calls = 0
  let failNext = false
  const scope = vm.createContext({
    document: { get hidden() { return hidden } },
    botsCall: async () => {
      calls++
      if (failNext) throw new Error('offline')
      return { bots: [{ id: 'b1' }], partial: true }
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: id => { timers[id - 1] = null },
  })
  vm.runInContext(source.slice(start, end), scope)

  const maxPolls = vm.runInContext('MAX_BOTS_PARTIAL_POLLS', scope)
  assert.ok(maxPolls <= 10, `expected bounded partial poll budget <= 10, got ${maxPolls}`)

  // Exhaust partial polls and verify strict cap & exponential backoff.
  scope.publishBots({ data: { bots: [{ id: 'b1' }], partial: true }, error: '' })
  for (let i = 0; i < 20; i++) {
    const next = timers[i]
    if (!next) break
    next.fn()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(timers.length, maxPolls, 'partial polling must stop once tight budget is exhausted')
  assert.ok(timers[timers.length - 1].ms > timers[0].ms, 'partial polling uses exponential backoff')

  // Hidden document suppresses scheduling partial polls.
  scope.stopBotsPartialPoll()
  timers.length = 0
  hidden = true
  scope.publishBots({ data: { bots: [{ id: 'b1' }], partial: true }, error: '' })
  assert.equal(timers.length, 0, 'document.hidden must suppress partial polling')

  // Error response stops partial polling instead of retrying forever.
  hidden = false
  failNext = true
  await scope.refreshBots()
  assert.equal(timers.length, 0, 'failed refresh must not keep scheduling partial polls')
})

test('usage-island and host.js stagger probes and apply client-side short caching', () => {
  const islandSource = readFileSync(new URL('../packages/chat/usage-island.js', import.meta.url), 'utf8')
  const chatClient = readFileSync(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
  const hostSource = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8')

  assert.match(islandSource, /QUOTA_CLIENT_CACHE_MS\s*=\s*30_000/)
  assert.match(islandSource, /USAGE_CLIENT_CACHE_MS\s*=\s*15_000/)
  assert.match(islandSource, /180_000\s*:\s*120_000/)
  assert.match(chatClient, /QUOTA_CLIENT_CACHE_MS\s*=\s*30_000/, 'packages/chat/client.js must be rebuilt with usage-island optimizations')
  assert.match(hostSource, /warmDelayMs:\s*4500/)
  assert.match(hostSource, /service\.adapter\.warmModels\?\./, 'host model warmup skips cold probe when warm cache already exists')
})

test('installRuntimeBridge marks session/event and agent/status as incremental dirty IDs instead of full scans', async () => {
  const handlers = new Map()
  const ctx = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    provide() {},
    effect() {},
    get: () => undefined,
    logger: { warn() {}, info() {} },
  }
  const backend = { call: async () => ({ sessions: [], commands: [] }) }
  const bridge = installRuntimeBridge(ctx, backend, { intervalMs: 60_000, idlePublishIntervalMs: 60_000 })
  try {
    bridge.fullPublishNeeded = false
    bridge.dirtyIds.clear()
    for (const fn of handlers.get('session/event') ?? []) fn({ id: 'sess-incremental' }, { type: 'user/message' })
    assert.equal(bridge.dirtyIds.has('sess-incremental'), true)
    assert.equal(bridge.fullPublishNeeded, false, 'session/event should trigger incremental dirty publish, not full scan')

    for (const fn of handlers.get('session/created') ?? []) fn({ id: 'sess-new' })
    assert.equal(bridge.dirtyIds.has('sess-new'), true)
    assert.equal(bridge.fullPublishNeeded, true, 'session/created triggers structural full publish')
  } finally {
    await bridge.close()
  }
})
