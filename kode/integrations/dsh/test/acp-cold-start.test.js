import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpSession } from '../src/acp-session.js'
import { AgentProfiles, normalizeProfile, profileRoute } from '../src/agent-profiles.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { pendingInitialInputs } from '../src/history-edit.js'
import { spawnAgent } from '../src/managed-agent-process.js'

const fixture = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
const input = (id, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text: id }] })
const startup = ['initialize', 'session/new', 'session/resume', 'session/load', 'session/fork']

test('ACP startup RPCs share the profile deadline; regular calls and cancel wait use 30s, prompts have no deadline', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout')
  for (const startupTimeoutMs of [undefined, 1234]) {
    const profile = normalizeProfile({ type: 'cursor', name: 'Cursor', startupTimeoutMs })
    const session = new AcpSession(profile, process.cwd())
    session.connection = { agent: { request: async () => ({}), notify: async () => {} } }
    for (const method of startup) {
      await session.request(method, {})
      assert.equal(timeout.mock.calls.at(-1).arguments[0], startupTimeoutMs ?? 60_000, method)
    }
    await session.request('session/set_mode', {})
    assert.equal(timeout.mock.calls.at(-1).arguments[0], 30_000)
    const count = timeout.mock.callCount()
    session.active = { ready: true, signal: session.lifetime.signal, promptAbort: new AbortController(), tools: new Map(), push() {}, end() {} }
    await session.steer([])
    assert.deepEqual(timeout.mock.calls.slice(count).map(row => row.arguments[0]), [30_000])
  }
  for (const startupTimeoutMs of [0, -1, 0.5, 2 ** 31, '5000']) {
    assert.throws(() => normalizeProfile({ type: 'cursor', name: 'Cursor', startupTimeoutMs }), /startupTimeoutMs/)
  }
})

test('ACP timeout includes method, deadline and bounded stderr without masking caller cancellation', async () => {
  const session = new AcpSession({ type: 'custom', startupTimeoutMs: 10 }, process.cwd())
  session.process = { stderr: 'omitted' + '.'.repeat(2000) + 'last diagnostic' }
  session.connection = { agent: { request: () => new Promise(() => {}) } }
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    await assert.rejects(session.request('session/new', {}), error => {
      assert.equal(error.name, 'TimeoutError')
      assert.equal(error.method, 'session/new')
      assert.equal(error.timeoutMs, 10)
      assert.match(error.message, /session\/new.*timeoutMs=10.*last diagnostic/)
      assert.doesNotMatch(error.message, /omitted/)
      return true
    })
    const reason = new Error('explicit cancel')
    await assert.rejects(session.request('session/load', {}, AbortSignal.abort(reason)), error => error === reason)
  } finally { clearTimeout(keepAlive) }
})

test('timed-out ACP cleanup escalates quickly for a child ignoring SIGTERM', { skip: process.platform === 'win32' }, async t => {
  const session = new AcpSession({ type: 'antigravity' }, process.cwd())
  const proc = session.process = spawnAgent(process.execPath, ['-e', `
    process.on('SIGTERM', () => {})
    setInterval(() => {}, 1000)
    process.stdout.write('ready')
  `], process.cwd())
  t.after(() => proc.close())
  await new Promise((resolve, reject) => { proc.child.stdout.once('data', resolve); proc.child.once('error', reject) })
  const exit = new Promise(resolve => proc.child.once('exit', (_, signal) => resolve(signal)))
  session.timedOut = true
  const timer = t.mock.method(globalThis, 'setTimeout')
  await session.close()
  assert.equal(await exit, 'SIGKILL')
  assert.equal(timer.mock.calls[0].arguments[1], 250)
})

async function runtimeFixture(t, services = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-cold-')), log = join(root, 'wire.jsonl')
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{
    id: 'cursor', type: 'cursor', name: 'Cursor', executable: process.execPath, args: [fixture],
    env: { CURSOR_CONFIG_DIR: root, KODE_ACP_FIXTURE_CURSOR: 'extension', KODE_ACP_FIXTURE_LOG: log },
  }])
  const events = []
  const session = {
    header: { cwd: root }, snapshotEvents: () => events,
    append: (type, data) => events.push({ seq: events.length, type, data }),
  }
  const agent = { id: 'test', session, ctx: { parallel: async () => {}, get: key => services[key] } }
  const ctx = { agents: new Map([[agent.id, agent]]), sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } }) } }
  const adapter = new AgentRuntimeAdapter(ctx, profiles, { recordNative() {}, modelCatalogCacheFile: join(root, 'catalog.json') })
  t.after(async () => { await adapter.close(); await adapter.diskCatalogSaving; await rm(root, { recursive: true, force: true }) })
  const provider = profileRoute('cursor')
  const run = (messages, reasoningEffort) => Array.fromAsync(adapter.stream({
    sessionId: agent.id, provider, model: 'grok', messages, reasoningEffort, tools: [], signal: AbortSignal.timeout(15_000),
  }))
  const records = async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
  return { adapter, profiles, provider, session, events, run, records }
}

test('failed first open restores bootstrap and undelivered inputs exactly once; effort uses the real session', async t => {
  const { adapter, profiles, session, run, records } = await runtimeFixture(t)
  const probe = t.mock.method(adapter, 'probeCatalog')
  const patch = t.mock.method(profiles, 'patchBinding')
  t.mock.method(AcpSession.prototype, 'open', async () => { throw new Error('cold startup failed') }, { times: 1 })
  const first = [input('persona', 'kode-bootstrap'), input('first')]
  session.append('turn/start', { turn: 1 })
  for (const message of first) session.append('user/message', message)
  await assert.rejects(run(first, 'high'), /cold startup failed/)
  session.append('turn/end', { turn: 1, reason: { kind: 'error' } })
  assert.deepEqual(profiles.binding('test').seenInputs, [])
  assert.equal(profiles.binding('test').threadId, undefined)
  await run([input('retry')], 'obsolete')
  assert.equal(patch.mock.callCount(), 2, 'thread and admission share one write, then outcome')
  assert.deepEqual(profiles.binding('test').seenInputs, ['persona', 'first', 'retry'])
  await run([input('next')], 'high')
  assert.equal(probe.mock.callCount(), 0)
  const rows = await records()
  assert.equal(rows.filter(row => row.method === 'initialize').length, 1)
  assert.deepEqual(rows.filter(row => row.method === 'session/prompt').map(row => row.params.prompt.map(part => part.text)),
    [['persona', 'first', 'retry'], ['next']])
  assert.deepEqual(rows.filter(row => row.params.configId === 'reasoning_effort').map(row => row.params.value), ['high'])
})

test('initial input recovery respects clear, seen, cancellation and existing thread boundaries', () => {
  const user = (id, kind) => ({ type: 'user/message', data: input(id, kind) })
  const end = kind => ({ type: 'turn/end', data: { reason: { kind } } })
  const session = { snapshotEvents: () => [
    user('old', 'kode-bootstrap'), user('clear', 'kode-session-clear'), user('cancelled'), end('aborted'),
    user('seen'), user('pending'), user('retry'), end('error'),
  ] }
  assert.deepEqual(pendingInitialInputs(session, { seenInputs: ['seen'] }, [input('retry')]), [input('pending')])
  assert.deepEqual(pendingInitialInputs(session, { seenInputs: [], threadId: 'existing' }, []), [])
})

test('Cursor catalog failures are not cached; concurrent hints share one retry without a disposable session', async t => {
  const { adapter, profiles, provider, records } = await runtimeFixture(t)
  const profile = profiles.get('cursor')
  const request = AcpSession.prototype.request
  let failure
  t.mock.method(AcpSession.prototype, 'request', async function (method, ...args) {
    if (failure && method === 'cursor/list_available_models') throw failure
    return request.call(this, method, ...args)
  })
  for (failure of [new DOMException('timeout', 'TimeoutError'), new Error('connection lost')]) {
    await assert.rejects(adapter.listModels(provider, profile, 'grok'), error => error === failure)
    assert.equal(await adapter.warmModels(provider, profile), null)
    assert.equal(adapter.diskCatalog.size, 0)
  }
  failure = undefined
  const lists = await Promise.all(['grok', 'auto-smart'].map(model => adapter.listModels(provider, profile, model)))
  assert.deepEqual(lists[0], lists[1])
  assert.equal(lists[0].length, 2)
  const rows = await records()
  assert.equal(rows.filter(row => row.method === 'cursor/list_available_models').length, 1)
  assert.ok(!rows.some(row => row.method === 'session/new'))
})

test('Cursor legacy discovery only removes the directory created by its own probe', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-legacy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessions = join(root, 'acp-sessions')
  await mkdir(join(sessions, 'existing'), { recursive: true })
  for (const id of ['temporary', 'existing']) {
    const session = new AcpSession({ type: 'cursor', env: { CURSOR_CONFIG_DIR: root } }, root)
    session.initialize = async () => { session.info = { agentCapabilities: {} } }
    session.request = async method => {
      if (method === 'cursor/list_available_models') throw Object.assign(new Error('method not found'), { code: -32601 })
      assert.equal(method, 'session/new')
      await mkdir(join(sessions, id), { recursive: true })
      session.commandsReady.resolve()
      return { sessionId: id, models: { availableModels: [{ modelId: 'legacy' }] } }
    }
    assert.equal((await session.listModels())[0].id, 'legacy')
    await session.close()
    assert.deepEqual(await readdir(sessions), ['existing'])
  }
})

test('Cursor custom answers survive and multiline plan IDs pair without full-access auto-approval', async t => {
  const approvals = []
  const { events, run, records } = await runtimeFixture(t, {
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    approval: { effectivePolicy: () => 'never', request: async row => { approvals.push(row); return 'rejected' } },
    userQuestions: { ask: async () => ({ answers: [{ id: 'q', selected: ['First'], custom: 'custom choice' }] }) },
  })
  await run([input('CURSOR_INTERACTIONS')])
  const rows = await records()
  assert.equal(rows.find(row => row.method === 'cursor-plan').params.outcome.outcome, 'rejected')
  assert.equal(approvals[0].toolName, 'kode_native_plan')
  const answer = rows.find(row => row.method === 'cursor-question').params.outcome.answers[0]
  assert.deepEqual(answer.selectedOptionIds, ['a', 'custom choice'])
  assert.equal(answer.freeformText, 'custom choice')
  const calls = events.filter(row => row.type === 'tool/call').map(row => row.data.callId)
  assert.deepEqual(calls, [approvals[0].callId])
  assert.doesNotMatch(calls[0], /[\r\n]/)
  assert.deepEqual(events.filter(row => row.type === 'tool/result').map(row => row.data.message.toolCallId), calls)
})
