import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import { zstdCompressSync } from 'node:zlib'
import { RuntimeBridge, installRuntimeBridge } from '../src/runtime-bridge.js'
import { invalidateSessionList, readSessionList, readSessionListSnapshot, sessionListRevision, sessionListStats } from '../src/session-list-read.js'
import { ByteBudgetLruCache } from '../src/byte-lru-cache.js'
import { sessionInspector, oversizedNegativeCacheHit } from '../src/empty-session.js'
import { registerBotsApi } from '../src/bots-api.js'
import { perfSnapshot } from '../src/startup-trace.js'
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
    // Wait until initial directory publish completes, then trigger a structural
    // refresh that stalls inside slowPublishGate.
    for (let i = 0; i < 40 && !bridge.initialPublishDone; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(bridge.initialPublishDone, true)
    bridge.markDirty('s1', { structural: true })
    // Wait until the background publish loop is blocked inside slowPublishGate.
    await slowPublishStarted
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

test('directory uses SSE while worktree and name polling retain their visibility guards', async () => {
  const clientSource = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(clientSource, /DIRECTORY_FALLBACK_POLL_MS/)
  assert.match(clientSource, /source\.onopen = .*align\(\)/)
  assert.match(clientSource, /source\.addEventListener\('directory_changed'/)
  assert.match(clientSource, /addEventListener\?\.\('online', wake\)/)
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

test('RuntimeBridge 60-warm-session fixture and read-error exponential backoff stay idle/bounded over 6.5s', async () => {
  // Run both 6.5s real-clock scenarios concurrently so total runtime stays ~6.6s.
  const runWarmFixture = async () => {
    const now = Date.now()
    const warmRows = Array.from({ length: 60 }, (_, i) => ({
      sessionId: `warm-${i}`,
      cwd: '/repo',
      title: `Warm ${i}`,
      blank: false,
      running: false,
      updatedAt: now - (2 * 24 * 60 * 60 * 1000) - i * 1000,
    }))
    let listCalls = 0
    let inspectCalls = 0
    let claimCalls = 0
    let heartbeatCalls = 0
    const services = {
      sessionController: {
        list: async () => { listCalls++; return { items: warmRows } },
        inspect: async () => { inspectCalls++; return { events: [] } },
      },
      agents: { get: () => undefined, values: () => [] },
      workspaceRegistry: { archivedSessionIds: [], list: () => [] },
      kodeAgents: { profiles: { binding: () => undefined } },
    }
    const backend = {
      call: async (path, body) => {
        if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
        if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: false } }
        if (path.endsWith('/claim')) { claimCalls++; return { commands: [] } }
        if (path.endsWith('/publish')) {
          if (!body.sessions?.length) heartbeatCalls++
          return { sessions: (body.sessions ?? []).map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
        }
        return {}
      },
    }
    const bridge = new RuntimeBridge(
      { get: key => services[key], logger: { warn() {}, info() {} } },
      backend,
      { intervalMs: 500, idlePublishIntervalMs: 5000, fullPublishIntervalMs: 60_000 },
    )
    bridge.start()
    try {
      await new Promise(resolve => setTimeout(resolve, 6500))
      assert.equal(bridge.initialPublishDone, true)
      assert.equal(listCalls, 1, `expected exactly 1 initial scan across 60 warm sessions in 6.5s, got ${listCalls}`)
      assert.equal(inspectCalls, 0, 'warm sessions waiting for 10s tier deadline must not be inspected early')
      assert.equal(bridge.needsFullPublish(), false, 'deferred warm sessions must never mark directory dirty')
      assert.ok(claimCalls >= 5, `independent command claim loop must keep running, got ${claimCalls}`)
      assert.ok(heartbeatCalls >= 1, `independent heartbeat must keep firing, got ${heartbeatCalls}`)
    } finally {
      await bridge.close()
    }
  }

  const runErrorBackoff = async () => {
    const now = Date.now()
    const rows = [{
      sessionId: 'broken-recent',
      cwd: '/repo',
      title: 'Broken',
      blank: false,
      running: false,
      updatedAt: now,
    }]
    let listCalls = 0
    const errorAttemptTimes = []
    const services = {
      sessionController: {
        list: async () => { listCalls++; return { items: rows } },
        inspect: async () => {
          errorAttemptTimes.push(Date.now())
          throw new Error('corrupt session log')
        },
      },
      agents: { get: () => undefined, values: () => [] },
      workspaceRegistry: { archivedSessionIds: [], list: () => [] },
      kodeAgents: { profiles: { binding: () => undefined } },
    }
    const backend = {
      call: async (path, body) => {
        if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
        if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: false } }
        if (path.endsWith('/claim')) return { commands: [] }
        if (path.endsWith('/publish')) {
          return { sessions: (body.sessions ?? []).map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
        }
        return {}
      },
    }
    const bridge = new RuntimeBridge(
      { get: key => services[key], logger: { warn() {}, info() {} } },
      backend,
      { intervalMs: 500, idlePublishIntervalMs: 5000, fullPublishIntervalMs: 60_000 },
    )
    bridge.start()
    try {
      await new Promise(resolve => setTimeout(resolve, 6500))
      assert.equal(listCalls, 1, `read errors must not trigger full directory rescans, got ${listCalls}`)
      assert.ok(errorAttemptTimes.length >= 2 && errorAttemptTimes.length <= 4,
        `expected exponential backoff (2-4 attempts in 6.5s, not 13), got ${errorAttemptTimes.length}`)
      if (errorAttemptTimes.length >= 3) {
        const gap1 = errorAttemptTimes[1] - errorAttemptTimes[0]
        const gap2 = errorAttemptTimes[2] - errorAttemptTimes[1]
        assert.ok(gap1 >= 1500, `first error backoff should be ~2000ms, got ${gap1}ms`)
        assert.ok(gap2 >= gap1 * 1.5, `second error backoff (${gap2}ms) should grow exponentially from first (${gap1}ms)`)
      }
    } finally {
      await bridge.close()
    }
  }

  await Promise.all([runWarmFixture(), runErrorBackoff()])
})

test('RuntimeBridge deletes empty extra keys on publish/archive so dirty updates on A cause 0 full scans after archiving B', async () => {
  const archived = new Set()
  const rows = [
    { sessionId: 'A', cwd: '/repo', title: 'Session A', blank: false, running: false, updatedAt: Date.now() },
    { sessionId: 'B', cwd: '/repo', title: 'Session B', blank: false, running: false, updatedAt: Date.now() },
  ]
  const eventsById = {
    A: [{ seq: 0, type: 'user/message', data: { id: 'ua', content: [{ type: 'text', text: 'A' }] } }],
    B: [{ seq: 0, type: 'user/message', data: { id: 'ub', content: [{ type: 'text', text: 'B' }] } }],
  }
  const agentA = {
    id: 'A',
    status: 'running',
    session: { snapshotEvents: () => eventsById.A, header: { cwd: '/repo' }, requestHeader: () => ({ config: { model: 'm' } }) },
    ctx: { sessionProjections: { stateOf: () => undefined } },
  }
  const agents = new Map([['A', agentA]])
  let listCalls = 0
  const services = {
    sessionController: {
      list: async () => { listCalls++; return { items: rows } },
      inspect: async id => ({ events: eventsById[id] }),
    },
    agents: { get: id => agents.get(id), values: () => agents.values() },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      list: () => [],
      archiveSession: async id => { archived.add(id) },
    },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const backend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: {} }
      if (path.endsWith('/publish')) {
        return { sessions: (body.sessions ?? []).map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge(
    { get: key => services[key], logger: { warn() {}, info() {} } },
    backend,
    { fullPublishIntervalMs: 60_000 },
  )
  await bridge.publish()
  assert.equal(listCalls, 1)

  // Emit an extra event on B and publish it: B's empty extra key must be removed.
  bridge.emit('B', { key: 'meta:b', kind: 'meta', payload: { model: 'm' } })
  assert.equal(bridge.extra.has('B'), true)
  await bridge.publish({ dirtyOnly: true, coldLimit: 1, priorityIds: ['B'] })
  assert.equal(bridge.extra.has('B'), false, 'draining extra events must delete the empty key instead of leaving []')

  // Archive B via RuntimeBridge delete command (structural publish retires B).
  await bridge.execute({ id: 'del-b', kind: 'delete', session_id: 'B', payload: {} })
  assert.equal(bridge.extra.has('B'), false)
  // Even if an empty array key is defensively present for an archived session,
  // incremental publish must prune it instead of falling back to full scans.
  bridge.extra.set('B', [])
  const listCallsAfterArchive = listCalls

  // Trigger 5 dirty updates on A: must all use incremental publish with 0 full scans.
  for (let i = 1; i <= 5; i++) {
    eventsById.A.push({ seq: i, type: 'assistant/message', data: { turn: i, step: 0, message: { id: `a-${i}`, content: [{ type: 'text', text: `msg ${i}` }] } } })
    bridge.markDirty('A')
    assert.equal(bridge.needsIncrementalPublish(), true)
    await bridge.publish({ dirtyOnly: true, coldLimit: 0 })
  }
  assert.equal(listCalls, listCallsAfterArchive, '5 dirty updates on A after archiving B must cause 0 extra full scans')
})

test('oversized zstd log hits size+mtime negative cache without reopening file and invalidates when mtime changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-oversized-negcache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'huge.v4.jsonl.zstd')
  const frame = zstdCompressSync(Buffer.from(JSON.stringify({ text: 'x'.repeat(6 * 1024 * 1024) }) + '\n'))
  const compressed = Buffer.concat([frame, frame])
  await writeFile(path, compressed)

  let mtimeMs = 1_700_000_000_000
  let sizeBytes = compressed.length
  let observedCalls = 0
  const controller = {}
  const query = {
    observeSession: async () => {
      observedCalls++
      return { events: [{ seq: 0, type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: 'now small' }] } }], [Symbol.dispose]() {} }
    },
  }
  const persistence = {
    stat: async () => ({ location: { kind: 'jsonl', path }, sizeBytes, mtimeMs }),
  }
  const inspect = sessionInspector(controller, query, persistence)

  // First probe streams zstd, detects >10MiB decoded size, and populates negative cache.
  const first = await inspect('huge')
  assert.equal(first, null)
  assert.equal(observedCalls, 0)
  const cached = oversizedNegativeCacheHit(controller, query, 'huge')
  assert.ok(cached?.versionKey?.includes(String(mtimeMs)))

  // Delete file on disk: if a second probe with identical size+mtime tried to
  // open/decompress the file, it would fail with ENOENT. Negative cache must short-circuit.
  await unlink(path)
  const second = await inspect('huge')
  assert.equal(second, null, 'unchanged size+mtime must hit negative cache without opening the file')
  assert.equal(observedCalls, 0)

  // Write a small replacement file and bump mtime+size -> negative cache invalidates and reads normally.
  const smallCompressed = zstdCompressSync(Buffer.from(JSON.stringify({ text: 'tiny' }) + '\n'))
  await writeFile(path, smallCompressed)
  sizeBytes = smallCompressed.length
  mtimeMs += 5000
  const third = await inspect('huge')
  assert.ok(third, 'changed size+mtime must bypass negative cache and read the session')
  assert.equal(observedCalls, 1)
})

test('priority inspect enforces a log budget so opening a huge session cannot OOM the Host', async () => {
  let observedCalls = 0
  const query = {
    observeSession: async () => {
      observedCalls++
      return { inheritedEventCount: 0, events: [{ type: 'user/message' }], [Symbol.dispose]() {} }
    },
  }
  let sizeBytes = 33 * 1024 * 1024
  const persistence = { stat: async () => ({ sizeBytes, mtimeMs: 1_700_000_000_000 }) }
  const inspect = sessionInspector({}, query, persistence)

  const skipped = await inspect('huge', undefined, { priority: true })
  assert.equal(skipped, null, 'a priority read over the budget must not decode the log')
  assert.equal(observedCalls, 0)

  sizeBytes = 1024
  const loaded = await inspect('small', undefined, { priority: true })
  assert.ok(loaded)
  assert.equal(observedCalls, 1)
})

test('readSessionListSnapshot enforces strict revision fencing so stale in-flight results never overwrite newer snapshots', async () => {
  let resolveRev0
  let callIndex = 0
  const controller = {
    list: async () => {
      const idx = ++callIndex
      if (idx === 1) {
        return new Promise(resolve => { resolveRev0 = resolve })
      }
      return { items: [{ sessionId: `fresh-rev-${idx}` }] }
    },
  }

  // Start rev-0 read (stays in-flight).
  const rev0Promise = readSessionListSnapshot(controller, undefined, { source: 'test:rev0' })
  await Promise.resolve()
  assert.equal(callIndex, 1)

  // Invalidate -> bumps revision to 1 and detaches stale rev-0 in-flight promise.
  const newRev = invalidateSessionList(controller)
  assert.equal(newRev, 1)

  // Start rev-1 read -> must NOT join stale rev-0 promise; resolves immediately with rev-1 data.
  const rev1Snap = await readSessionListSnapshot(controller, undefined, { maxAgeMs: 5000, source: 'test:rev1' })
  assert.equal(callIndex, 2)
  assert.equal(rev1Snap.revision, 1)
  assert.equal(rev1Snap.stale, false)
  assert.deepEqual(rev1Snap.directory.items, [{ sessionId: 'fresh-rev-2' }])

  // Now resolve the older rev-0 in-flight read -> must be marked stale and MUST NOT overwrite rev-1 cache.
  resolveRev0({ items: [{ sessionId: 'stale-rev-0' }] })
  const rev0Snap = await rev0Promise
  assert.equal(rev0Snap.revision, 0)
  assert.equal(rev0Snap.stale, true)

  const cachedAfter = await readSessionList(controller, undefined, { maxAgeMs: 5000, source: 'test:after' })
  assert.equal(callIndex, 2, 'cached rev-1 snapshot must remain intact without rescanning')
  assert.deepEqual(cachedAfter.items, [{ sessionId: 'fresh-rev-2' }])

  const stats = sessionListStats(controller)
  assert.equal(stats.staleDiscarded, 1)
  assert.equal(stats.bySource['test:rev0'], 1)
  assert.equal(stats.bySource['test:rev1'], 1)

  const perf = perfSnapshot()
  assert.equal(typeof perf.el_lag_ms, 'number')
  assert.equal(typeof perf.heap_mb, 'number')
  assert.equal(typeof perf.external_mb, 'number')
  assert.equal(typeof perf.queue_wait_ms, 'number')
  assert.ok(perf.list_sources['test:rev1'] >= 1)
})

test('ByteBudgetLruCache and RuntimeBridge history/DTO caches enforce explicit byte budgets with LRU eviction', async () => {
  const lru = new ByteBudgetLruCache({ maxBytes: 1000 })
  assert.equal(lru.set('k1', 'a'.repeat(300), 400), true)
  assert.equal(lru.set('k2', 'b'.repeat(300), 400), true)
  assert.equal(lru.totalBytes, 800)
  // Touch k1 so k2 becomes least-recently-used.
  assert.ok(lru.get('k1'))
  assert.equal(lru.set('k3', 'c'.repeat(300), 400), true)
  assert.equal(lru.has('k2'), false, 'least-recently-used entry k2 must be evicted to stay within byte cap')
  assert.equal(lru.has('k1'), true)
  assert.equal(lru.has('k3'), true)
  assert.equal(lru.totalBytes, 800)
  assert.ok(lru.stats().evictions >= 1)
  // Single payload larger than maxBytes must never blow the budget.
  assert.equal(lru.set('giant', 'z'.repeat(2000), 1500), false)
  assert.ok(lru.totalBytes <= 1000)

  // Verify RuntimeBridge applies byte budget to its historyCache and knownDtoJson.
  const rows = Array.from({ length: 8 }, (_, i) => ({
    sessionId: `hist-${i}`,
    cwd: '/repo',
    title: `History ${i}`,
    blank: false,
    running: false,
    updatedAt: Date.now() - i * 100,
  }))
  const services = {
    sessionController: {
      list: async () => ({ items: rows }),
      inspect: async id => ({
        events: [{ seq: 0, time: 100, type: 'user/message', data: { id: `u-${id}`, source: { kind: 'user' }, content: [{ type: 'text', text: `${id}: ${'p'.repeat(90)}` }] } }],
      }),
    },
    agents: { get: () => undefined, values: () => [] },
    workspaceRegistry: { archivedSessionIds: [], list: () => [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const backend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: {} }
      if (path.endsWith('/publish')) {
        return { sessions: (body.sessions ?? []).map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge(
    { get: key => services[key], logger: { warn() {}, info() {} } },
    backend,
    { historyCacheMaxBytes: 900, dtoJsonCacheMaxBytes: 1200 },
  )
  await bridge.publish()
  assert.ok(bridge.historyCache.totalBytes <= 900, `historyCache must stay <= 900 bytes, got ${bridge.historyCache.totalBytes}`)
  assert.ok(bridge.historyCache.stats().evictions > 0, 'historyCache must evict older entries when byte cap is reached')
  assert.ok(bridge.knownDtoJson.totalBytes <= 1200, `knownDtoJson must stay <= 1200 bytes, got ${bridge.knownDtoJson.totalBytes}`)
  assert.ok(bridge.knownDtoJson.stats().evictions > 0, 'knownDtoJson must evict older entries when byte cap is reached')
})

test('bots-api decouples directory, session-tree, and environment so any single slow branch never blocks the others', async () => {
  const runtime = {
    hasRuntime: () => true,
    profiles: { list: () => [{ id: 'p-claude', name: 'Claude Code', type: 'claude' }], sharedState: { desktop_ids: { 'p-claude': 'claude' } }, binding: () => undefined },
  }
  const makeApi = ({ slowDirectory = false, slowTree = false, slowEnv = false }) => {
    let handler
    const never = new Promise(() => {})
    const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'main' } }] }
    const backend = {
      call: async path => {
        if (path === '/api/v1/messaging/workbench/bots') return roster
        if (path === '/api/v1/messaging/workbench/watches') return { watches: [], runs: [] }
        if (path === '/api/v1/messaging/workbench/documents/session-tree') {
          if (slowTree) await never
          return { value: { links: { 'sub-1': { kind: 'subtask', parent: 'main', title: 'Child Task' } } } }
        }
        if (path === '/api/v1/messaging/runtime/sessions') {
          return { sessions: [{ runtime: 'dsh', runtime_session_id: 'sub-1', title: 'Child Task', status: 'idle' }] }
        }
        return {}
      },
    }
    const services = {
      kodeAgents: runtime,
      sessionController: {
        list: async () => {
          if (slowDirectory) await never
          return { items: [{ sessionId: 'main', title: 'Main Chat', blank: false, updatedAt: 1000 }] }
        },
      },
      workspaceRegistry: { list: () => [], archivedSessionIds: [] },
    }
    const ctx = {
      get: name => services[name],
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { register: route => { if (route.path === '/api/kode/bots') handler = route.handler; return () => {} } },
    }
    registerBotsApi(ctx, backend, {
      execFile: async () => {
        if (slowEnv) await never
        return { stdout: 'Logged in to github.com account octocat', stderr: '' }
      },
    })
    return async () => {
      const req = { method: 'GET', url: '/api/kode/bots', headers: {} }
      const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
      await handler(req, res)
      return res.body
    }
  }

  // Case 1: slow environment must NOT block directory (main_session_id) or session-tree (sub-1).
  {
    const get = makeApi({ slowEnv: true })
    await get()
    await new Promise(resolve => setTimeout(resolve, 40))
    const view = await get()
    assert.equal(view.partial, true)
    assert.equal(view.bots[0].main_session_id, 'main', 'directory must deliver while environment is stalled')
    assert.ok(view.bots[0].sessions.some(s => s.id === 'sub-1'), 'session-tree must deliver while environment is stalled')
    assert.equal(view.connector_env, null)
  }

  // Case 2: slow session-tree must NOT block directory or environment.
  {
    const get = makeApi({ slowTree: true })
    await get()
    await new Promise(resolve => setTimeout(resolve, 40))
    const view = await get()
    assert.equal(view.partial, true)
    assert.equal(view.bots[0].main_session_id, 'main', 'directory must deliver while session-tree is stalled')
    assert.equal(view.connector_env?.github?.authenticated, true, 'environment must deliver while session-tree is stalled')
  }

  // Case 3: slow directory must NOT block environment or session-tree.
  {
    const get = makeApi({ slowDirectory: true })
    await get()
    await new Promise(resolve => setTimeout(resolve, 100))
    const view = await get()
    assert.equal(view.partial, true)
    assert.equal(view.connector_env?.github?.authenticated, true, 'environment must deliver while directory is stalled')
    assert.ok(view.bots[0].sessions.some(s => s.id === 'sub-1'), 'session-tree must deliver via fallback while directory is stalled')
  }
})

test('runtime ownership announces acquisition, expiry, and recovery without periodic checks', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const changes = []
  const bridge = new RuntimeBridge({ emit: event => changes.push([event, bridge.ownsRuntime]) }, {
    call: async () => ({}),
  })
  t.after(() => bridge.close())
  await bridge.call('claim')
  t.mock.timers.tick(10_000)
  await bridge.call('claim')
  t.mock.timers.tick(5_000)
  assert.deepEqual(changes, [['kode/runtimes-changed', true]])
  t.mock.timers.tick(10_000)
  await bridge.call('publish')
  await bridge.close()
  assert.deepEqual(changes, [
    ['kode/runtimes-changed', true],
    ['kode/runtimes-changed', false],
    ['kode/runtimes-changed', true],
    ['kode/runtimes-changed', false],
  ])
})

test('protected event paths do not restart periodic requests', () => {
  const source = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  assert.doesNotMatch(source('../src/desktop-host.mjs'), /\bsetInterval\s*\(/)
  const pills = source('../src/agent-client/subagents-pill.js')
  // The one interval updates elapsed-time labels without fetching.
  assert.doesNotMatch(pills.replace(/setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/g, ''), /\bsetInterval\s*\(/)
  assert.doesNotMatch(pills, /setTimeout\s*\([^;]*?refreshSessionTree/)
  assert.doesNotMatch(source('../../../apps/gui/src-tauri/src/model_monitor.rs'), /\binterval\s*\([^;]*?from_millis\([0-9]{1,3}\)/)
  for (const file of ['host.js', 'mcp.js']) {
    const endpoints = [...source(`../src/${file}`).matchAll(/events\?after=[^`]+/g)]
    assert.ok(endpoints.length, file)
    for (const [endpoint] of endpoints) assert.match(endpoint, /&wait(?:_ms)?=/, file)
  }
})
