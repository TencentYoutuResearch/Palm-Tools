import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { registerBotsApi } from '../src/bots-api.js'
import { armStartupPriority, coldHistoryBudget, isModelCatalogDeferred, markViewInteractive, modelCatalogNextAt } from '../src/startup-priority.js'
import { eventLoopMaxLagMs, startStartupStallWatch, startupTrace } from '../src/startup-trace.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const runtime = {
  hasRuntime: () => true,
  profiles: { list: () => [{ id: 'p-claude', name: 'Claude Code', type: 'claude' }], sharedState: { desktop_ids: { 'p-claude': 'claude' } } },
}

/** Workbench reads other than the roster are held until `release()` fires. */
function coldHarness() {
  let handler, release
  const gate = new Promise(resolve => { release = resolve })
  const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'main' } }] }
  const backend = { call: async path => {
    if (path === '/api/v1/messaging/workbench/bots') return roster
    await gate
    if (path === '/api/v1/messaging/workbench/watches') return { watches: [], runs: [] }
    return {}
  } }
  const services = {
    kodeAgents: runtime,
    sessionController: { list: async () => { await gate; return { items: [{ sessionId: 'main' }] } } },
    workspaceRegistry: { list: () => [], archivedSessionIds: [] },
  }
  const ctx = {
    get: name => services[name],
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { handler = route.handler; return () => {} } },
  }
  // Keep the roster timing assertion independent of GitHub authentication.
  registerBotsApi(ctx, backend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  const get = async () => {
    const req = { method: 'GET', url: '/api/kode/bots', headers: {} }
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
    await handler(req, res)
    return res.body
  }
  return { get, release }
}

test('the first roster view is not held up by cold workbench reads, then completes', async () => {
  const { get, release } = coldHarness()
  const first = await get()
  assert.equal(first.bots[0].name, 'Kit')
  assert.equal(first.partial, true, 'the sidebar can render the roster immediately')
  assert.equal(first.bots[0].main_session_id, 'main', 'a cold partial view exposes the known unarchived dsh main session without waiting for session-list')
  assert.deepEqual(first.bots[0].sessions, [], 'a partial view never invents unverified session rows')
  release()
  // The background read settles on its own; the next poll sees the full view.
  for (let i = 0; i < 100; i++) {
    const next = await get()
    if (!next.partial) {
      assert.equal(next.bots[0].main_session_id, 'main')
      return
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('the complete roster view never arrived')
})

test('cold history inspection stays deferred during startup and after the first view', () => {
  assert.equal(coldHistoryBudget(2), 2, 'hosts that do not arm the policy keep their normal cadence')
  armStartupPriority()
  assert.equal(coldHistoryBudget(2), 0)
  markViewInteractive()
  assert.equal(coldHistoryBudget(2), 0, 'a short quiet window follows the first view')
})

test('host startup traces reach the app log through the extension stderr channel', () => {
  const lines = []
  const write = process.stderr.write
  process.stderr.write = chunk => { lines.push(String(chunk)); return true }
  try { startupTrace('partners view-ready', { bots: 3, total_ms: 12.6 }) }
  finally { process.stderr.write = write }
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^dsh: \[kode-startup\] partners view-ready ms=\d+ bots=3 total_ms=13\n$/)
})

test('a partial roster view polls briefly and stops once the full view arrives', async () => {
  const source = await readAgentClientSource()
  const start = source.indexOf('  let botsSnapshot =')
  const end = source.indexOf('  // Avatars change outside this view', start)
  assert.ok(start > 0 && end > start)
  const timers = []
  const scope = vm.createContext({
    botsCall: async () => ({ bots: [] }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: id => { timers[id - 1] = null },
  })
  vm.runInContext(source.slice(start, end), scope)
  scope.publishBots({ data: { bots: [{ id: 'b1' }], partial: true }, error: '' })
  assert.equal(timers.length, 1)
  assert.ok(timers[0].ms >= 400)
  timers[0].fn()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(vm.runInContext('botsSnapshot.data.partial', scope), undefined)
  assert.equal(vm.runInContext('botsPartialAttempts', scope), 0, 'the poll budget resets when details arrive')
  assert.equal(timers.length, 1, 'the full view does not schedule another poll')
})

test('model catalog stays deferred during cold startup priority window and clears after grace', t => {
  armStartupPriority()
  markViewInteractive()
  const releaseAt = modelCatalogNextAt()
  assert.ok(releaseAt > 0)
  let now = releaseAt - 1
  t.mock.method(Date, 'now', () => now)
  assert.equal(isModelCatalogDeferred(), true)
  now = releaseAt
  assert.equal(isModelCatalogDeferred(), false)
})

test('whenDshStartupSettled defers background work until composer and directory settle or fallback elapses', async () => {
  const source = await readAgentClientSource()
  const start = source.indexOf('  const kodeEmbedded = () =>')
  const end = source.indexOf('  const sidebarIconSize =', start)
  assert.ok(start > 0 && end > start)
  const timers = []
  const marks = []
  const perf = { now: () => 120 }
  const scope = vm.createContext({
    globalThis: {
      document: { documentElement: { hasAttribute: name => name === 'data-kode-embed' } },
      performance: perf,
    },
    performance: perf,
    window: { kodeHost: { request: (_channel, payload) => marks.push(payload.message) } },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].cleared = true },
  })
  scope.globalThis.window = scope.window
  vm.runInContext(source.slice(start, end), scope)

  let ranA = 0, ranB = 0, ranCancelled = 0
  scope.whenDshStartupSettled(() => { ranA += 1 }, { fallbackMs: 3000 })
  const cancel = scope.whenDshStartupSettled(() => { ranCancelled += 1 }, { fallbackMs: 3000 })
  cancel()
  assert.equal(ranA, 0)

  scope.markDshStartup('session-directory-loaded')
  assert.equal(ranA, 0, 'waiting for composer-editable and session-directory-complete')
  scope.markDshStartup('composer-editable')
  assert.equal(ranA, 0, 'keeps background fetches deferred until session-directory-complete')
  scope.markDshStartup('session-directory-complete')
  assert.equal(ranA, 1, 'flushes immediately once both composer and full directory are ready')
  assert.equal(ranCancelled, 0, 'cancelled callback does not fire')

  scope.whenDshStartupSettled(() => { ranB += 1 })
  assert.equal(ranB, 1, 'subsequent callers run immediately once settled')
})

test('startStartupStallWatch returns a disposer and eventLoopMaxLagMs returns a finite number', () => {
  const stop = startStartupStallWatch({ windowMs: 100, intervalMs: 50, thresholdMs: 500 })
  try {
    assert.equal(typeof stop, 'function')
    assert.equal(Number.isFinite(eventLoopMaxLagMs()), true)
  } finally {
    stop()
  }
})
