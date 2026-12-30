import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { ExtensionHub, HUB_PATH } from '../src/extension-hub.js'
import { withNativePlugins } from '../src/native-extensions.js'
import { computeExtensionInvalidation, goalSnapshot, registerAgentHubApi } from '../src/agent-hub-api.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { CodexSession } from '../src/codex-session.js'
import { projectSessionEvent } from '../src/runtime-bridge.js'

test('extension adapter delegates writes and reads backend changes before launching an Agent', async () => {
  const calls = []; let path = '/srv/fixtures/release-1'
  const backend = { call: async (endpoint, input) => { calls.push({ endpoint, input }); return { sources: [{ targets: ['claude'], plugins: { claude: [{ path }] } }] } } }
  const hub = new ExtensionHub(backend), profile = { type: 'claude', args: ['--fixture'] }
  assert.deepEqual((await hub.nativeProfile(profile)).args, ['--fixture', '--plugin-dir', path])
  path = '/srv/fixtures/release-2'
  assert.deepEqual((await hub.nativeProfile(profile)).args, ['--fixture', '--plugin-dir', path])
  assert.deepEqual(profile.args, ['--fixture'])
  const input = { action: 'sync-source', id: 'team' }; await hub.change(input)
  assert.ok(calls.every(call => call.endpoint === HUB_PATH)); assert.equal(calls.at(-1).input, input)
})
test('native goal controls update the persisted UI snapshot', async () => {
  const events = [], fixture = fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))
  const session = new CodexSession({ executable: process.execPath, args: [fixture] }, tmpdir(), { goal: goal => events.push({ type: 'plugin:kode/goal-state', data: { goal } }) })
  try {
    await session.open({}, [])
    await session.goal('a goal'); assert.equal(goalSnapshot({ snapshotEvents: () => events }).objective, 'a goal')
    await session.goal('pause'); assert.equal(goalSnapshot({ snapshotEvents: () => events }).status, 'paused')
    await session.goal('edit changed'); assert.equal(goalSnapshot({ snapshotEvents: () => events }).objective, 'changed')
    assert.equal(goalSnapshot({ snapshotEvents: () => events }).status, 'paused')
    await session.goal('resume'); assert.equal(goalSnapshot({ snapshotEvents: () => events }).status, 'active')
    await session.goal('clear'); assert.equal(goalSnapshot({ snapshotEvents: () => events }), null)
  } finally { await session.close() }
})
test('publications retain provenance for backend filtering and exclude hidden reasoning from text', () => {
  const event = projectSessionEvent({ seq: 1, type: 'user/message', data: { id: 'peer', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'Peer context' }] } })[0]
  assert.equal(event.payload.source_kind, 'agent-message')
  const assistant = projectSessionEvent({ seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Visible' }, { type: 'reasoning', text: 'Hidden' }] } } })[0]
  assert.equal(assistant.payload.text, 'Visible')
})
test('HTTP adapter authenticates owners and migrates a cold session without starting its Agent', async t => {
  const calls = [], events = [{ type: 'plugin:kode/goal-state', data: { goal: { objective: 'durable', status: 'paused' } } }]
  let sourceAvailable = false, legacyBackend = false
  let handler, resumed = 0, reads = 0, closed = 0; const controlled = []
  const migrationPath = '/api/v1/messaging/workbench/handoff/history'
  const backend = { call: async (path, input) => {
    calls.push({ path, input })
    if (path === migrationPath && legacyBackend) throw Object.assign(new Error('Missing history route'), { status: 404 })
    if (path.startsWith('/api/v1/messaging/workbench/handoff/pending?')) return { pending: [{ requestId: 'old-request', targetName: 'Claude' }] }
    if (path.includes('/workbench/handoff')) return { sessionId: 'target' }
    return { sources: [], keepAwake: false, power: { active: false } }
  }, asset: async path => { calls.push({ path }); return { contentType: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) } } }
  const hub = new ExtensionHub(backend)
  const brief = '# Goal\nResume verification on the current branch.'
  const human = text => ({ id: 'prompt', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const cold = [
    { seq: 0, type: 'user/message', data: human('Cleared context') },
    { seq: 1, type: 'user/message', data: { ...human(''), source: { kind: 'kode-session-clear' } } },
    { seq: 2, type: 'turn/start' },
    { seq: 3, type: 'user/message', data: human('Replaced context') },
    { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Replaced answer' }] } } },
    { seq: 5, type: 'turn/start' },
    { seq: 6, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 }, data: { ...human('Current task'), id: 'history-edit-3-' + 'a'.repeat(64) } },
    { seq: 7, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'Hidden context' }, { type: 'text', text: 'Current answer' }] } } },
    { seq: 8, type: 'user/message', data: { ...human('Private peer context'), source: { kind: 'agent-message' } } },
    { seq: 9, type: 'tool/result', data: { content: [{ type: 'text', text: 'Tool payload' }] } },
  ]
  let generations = 0, activity = Promise.resolve(), reply = brief
  const agent = {
    id: 'source', status: 'idle', session: { snapshotEvents: () => events },
    ctx: { sessionProjections: { stateOf: () => ({ lastUsed: { model: 'fixture' } }) }, sessions: { flush: async () => {} } },
    followup(message) {
      assert.match(message.content[0].text, /name: kode-handoff/)
      const turn = ++generations
      events.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } })
      activity = new Promise(resolve => setImmediate(() => {
        events.push({ type: 'turn/start', data: { turn } }, { type: 'user/message', data: message },
          { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: reply ? 'BEGIN_KODE_HANDOFF\n' + reply + '\nEND_KODE_HANDOFF' : 'Unstructured reply' }] } } },
          { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
        resolve()
      }))
    },
    whenIdle: () => activity,
  }
  const ctx = {
    webServer: { register: route => { handler = route.handler; return () => {} } },
    connection: { admit: req => req.headers['x-role'] === 'owner' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } },
    agents: { get: () => null }, get: name => ({
      sessionController: { list: async () => ({ items: [{ sessionId: 'source', cwd: tmpdir(), title: 'Cold source' }] }),
        inspect: async id => { assert.equal(id, 'source'); reads++; return { header: { cwd: tmpdir() }, events: cold } },
        resolveAgent: async () => { resumed++; return sourceAvailable ? { agent } : { error: { message: 'Source CLI unavailable' } } } },
      sessionPersistence: { open: async () => ({ read: async () => ({ events }), close: async () => { closed++ } }) },
      kodeRuntimeBridge: { publish: async () => assert.fail('handoff must not publish the full session directory') },
    })[name],
  }
  const service = { hasRuntime: () => true, profiles: { binding: () => ({ profile: { type: 'codex' } }), list: () => [{ id: 'target-agent', type: 'claude' }] }, adapter: { catalogs: new Map(), live: new Map([['source', { goal() {} }]]), controlGoal: async (_agent, input) => { controlled.push(input) } } }
  registerAgentHubApi(ctx, { hub, backend, service })
  let carrierPeer
  const server = http.createServer((req, res) => void handler(req, res, carrierPeer)); server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = 'http://127.0.0.1:' + server.address().port + '/api/kode/agent-hub'
  const request = (body, suffix = '', role = 'owner') => fetch(url + suffix, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-role': role }, ...(body ? { body: JSON.stringify(body) } : {}) })
  assert.equal((await request({ action: 'power', enabled: true }, '', 'guest')).status, 403); assert.equal(calls.length, 0)
  assert.equal((await request({ action: 'unknown' })).status, 400)
  assert.equal((await request({ action: 'sync-source', id: 'team' })).status, 200)
  assert.deepEqual(calls.at(-1), { path: HUB_PATH, input: { action: 'sync-source', id: 'team' } })
  const migrate = { action: 'handoff', sessionId: 'source', profileId: 'target-agent', requestId: 'fixture-request' }
  const identity = { source_session_id: 'source', source_runtime: 'dsh', profile_id: 'target-agent', target_runtime: 'dsh', request_id: 'fixture-request' }
  assert.deepEqual(await (await request({ action: 'handoff-pending', sessionId: 'source' })).json(), { pending: [{ requestId: 'old-request', targetName: 'Claude' }] })
  const query = new URLSearchParams(calls.at(-1).path.split('?')[1])
  assert.equal(query.get('source_session_id'), 'source')
  assert.equal(query.get('cwd'), tmpdir())
  const retried = await request({ action: 'handoff-retry', sessionId: 'source', requestId: 'old-request' })
  assert.equal(retried.status, 200)
  assert.deepEqual(calls.at(-1), { path: '/api/v1/messaging/workbench/handoff/retry', input: { source: { source_session_id: 'source', cwd: tmpdir() }, request_id: 'old-request' } })
  assert.equal(reads, 0); assert.equal(resumed, 0)
  assert.equal((await request(migrate)).status, 200)
  assert.deepEqual(calls.at(-1), { path: migrationPath, input: { ...identity,
    history: { cwd: tmpdir(), title: 'Cold source', transcript: 'USER: Current task\n\nASSISTANT: Current answer', truncated: false } } })
  assert.equal((await request({ ...migrate, requestId: 'cursor-handoff', model: 'grok', fast: false, modelConfig: { context: '256k' } })).status, 200)
  assert.equal(calls.at(-1).input.fast, false)
  assert.deepEqual(calls.at(-1).input.model_config, { context: '256k' })
  const huge = '界😀'.repeat(12000)
  cold.push({ seq: 10, type: 'user/message', data: human(huge + ' Latest task') })
  assert.equal((await request({ ...migrate, requestId: 'long-history' })).status, 200)
  const bounded = calls.at(-1).input.history
  assert.equal(bounded.truncated, true)
  assert.ok(Buffer.byteLength(bounded.transcript) <= 48000)
  assert.match(bounded.transcript, /^USER: [界😀]+ Latest task$/u)
  cold.push({ seq: 11, type: 'user/message', data: human('The user asked to keep going') },
    { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: huge + ' Last response' }] } } })
  assert.equal((await request({ ...migrate, requestId: 'long-answer' })).status, 200)
  const tail = calls.at(-1).input.history
  assert.ok(Buffer.byteLength(tail.transcript) <= 48000)
  assert.match(tail.transcript, /^USER: The user asked to keep going\n\nASSISTANT: [界😀]+ Last response$/u)
  legacyBackend = true
  assert.equal((await request(migrate)).status, 404)
  assert.equal(calls.at(-1).path, migrationPath)
  const response = await request(undefined, '?session_id=source')
  assert.equal((await response.json()).goal.objective, 'durable'); assert.equal(resumed, 0); assert.equal(closed, 1)
  sourceAvailable = true
  assert.equal((await request({ action: 'goal', sessionId: 'source', command: 'pause' })).status, 200)
  assert.deepEqual(controlled, ['pause']); assert.equal(resumed, 1)
  assert.equal((await request({ action: 'goal', sessionId: 'source', command: 'x'.repeat(4001) })).status, 400)
  assert.equal((await request(undefined, '?logo=team&package=0', 'guest')).status, 403)
  const logo = await request(undefined, '?logo=team&package=0'); assert.equal(logo.status, 200)
  assert.equal(logo.headers.get('content-type'), 'image/png'); assert.equal(logo.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual([...new Uint8Array(await logo.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47])
  assert.equal(calls.at(-1).path, HUB_PATH + '?logo=team&package=0')

  const before = calls.length
  carrierPeer = { principal: { kind: 'guest' } }
  assert.equal((await request({ action: 'power', enabled: true })).status, 403)
  assert.equal(calls.length, before)
  carrierPeer = { principal: { kind: 'owner' } }
  assert.equal((await request({ action: 'sync-source', id: 'admitted' }, '', 'guest')).status, 200)
  assert.deepEqual(calls.at(-1), { path: HUB_PATH, input: { action: 'sync-source', id: 'admitted' } })

  const skill = { action: 'handoff-skill', sessionId: 'source', profileId: 'target-agent', requestId: 'fixture-skill' }
  carrierPeer = { principal: { kind: 'guest' } }
  assert.equal((await request(skill)).status, 403)
  assert.equal(generations, 0)
  carrierPeer = { principal: { kind: 'owner' } }
  agent.status = 'running'
  assert.equal((await request(skill)).status, 400)
  assert.equal(generations, 0)
  agent.status = 'idle'
  const simultaneous = await Promise.all([request(skill), request(skill)])
  assert.ok(simultaneous.every(response => response.status === 200))
  assert.equal((await request(skill)).status, 200)
  assert.equal(generations, 1)
  const last = calls.at(-1)
  assert.equal(last.path, '/api/v1/messaging/workbench/handoff/skill')
  assert.equal(last.input.brief, brief)
  assert.equal((await request({ ...skill, model: 'fixture', reasoningEffort: 'high' })).status, 200)
  assert.equal(calls.at(-1).input.reasoning_effort, 'high')
  assert.equal(calls.at(-1).input.source_cwd, tmpdir())
  const lastSuccessful = calls.at(-1)
  reply = ''
  assert.equal((await request({ ...skill, requestId: 'invalid-brief' })).status, 400)
  assert.equal(calls.at(-1), lastSuccessful)
})

test('native launch uses only the synced destination and skips a changed CLI home', () => {
  const profile = { id: 'fixture', type: 'claude', args: ['--print'], env: { CLAUDE_CONFIG_DIR: '/example/config' } }
  const sources = [{ targets: ['claude'], syncedTargets: ['directory-fixture'], plugins: { claude: [{ path: '/example/plugin' }] } }]
  const profileTargets = { fixture: 'directory-fixture', tclaude: 'tclaude', other: 'claude' }
  const destinations = { 'directory-fixture': '/example/config/skills' }
  assert.deepEqual(withNativePlugins(profile, sources, profileTargets, destinations).args, ['--print', '--plugin-dir', '/example/plugin'])
  assert.equal(withNativePlugins(profile, sources, profileTargets, { 'directory-fixture': '/example/changed/skills' }), profile)
  assert.deepEqual(withNativePlugins({ id: 'other', type: 'claude' }, sources, profileTargets, destinations), { id: 'other', type: 'claude' })
  assert.deepEqual(withNativePlugins({ id: 'tclaude', type: 'claude' }, [{ ...sources[0], syncedTargets: ['tclaude'] }], profileTargets, destinations).args,
    ['--plugin-dir', '/example/plugin'])
  const cursor = { id: 'fixture', type: 'cursor', env: { CURSOR_CONFIG_DIR: '/example/config' } }
  const synced = [{ ...sources[0], plugins: { cursor: [{ path: '/example/cursor-plugin' }] } }]
  assert.deepEqual(withNativePlugins(cursor, synced, profileTargets, destinations).args, ['--plugin-dir', '/example/cursor-plugin'])
  assert.equal(withNativePlugins(cursor, synced, profileTargets, {}), cursor)
})

test('real backend owns native plugin snapshots, installer updates, and removal without a running dsh Host', { skip: !process.env.KODE_TEST_BACKEND_URL || process.env.KODE_TEST_NATIVE_PLUGIN_CLI !== '1' }, async t => {
  const { BackendClient } = await import('../src/backend-client.js'), { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises'), { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'kode-plugin-backend-')); t.after(() => rm(root, { recursive: true, force: true }))
  const backend = new BackendClient(process.env.KODE_TEST_BACKEND_URL, (await readFile(process.env.KODE_TEST_TOKEN_FILE, 'utf8')).trim())
  const source = join(root, 'source'); await mkdir(join(source, '.codex-plugin'), { recursive: true })
  const manifest = version => writeFile(join(source, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'kode-backend-fixture', version, description: 'Offline fixture' }))
  const id = 'backend-fixture'; await manifest('0.0.1')
  await backend.call(HUB_PATH, { action: 'save-source', source: { id, kind: 'local', location: source, targets: ['codex'] } })
  t.after(() => backend.call(HUB_PATH, { action: 'remove-source', id }))
  let synced = await backend.call(HUB_PATH, { action: 'sync-source', id })
  assert.equal(synced.sources.find(row => row.id === id).nativeStatus.codex, 'installed')
  await manifest('0.0.2'); synced = await backend.call(HUB_PATH, { action: 'sync-source', id })
  assert.equal(synced.sources.find(row => row.id === id).nativeStatus.codex, 'installed')
  const independent = new BackendClient(backend.url, backend.token)
  assert.equal((await independent.call(HUB_PATH)).sources.find(row => row.id === id).nativeStatus.codex, 'installed')
})

test('real backend dispatches only the skill brief once through the existing dsh runtime bridge', { skip: !process.env.KODE_TEST_BACKEND_URL }, async t => {
  const { BackendClient } = await import('../src/backend-client.js'), { BackendAgentProfiles } = await import('../src/backend-state.js'), { RuntimeBridge } = await import('../src/runtime-bridge.js')
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { join } = await import('node:path'), { randomUUID } = await import('node:crypto')
  const root = await mkdtemp(join(tmpdir(), 'kode-handoff-backend-')); t.after(() => rm(root, { recursive: true, force: true }))
  const backend = new BackendClient(process.env.KODE_TEST_BACKEND_URL, (await readFile(process.env.KODE_TEST_TOKEN_FILE, 'utf8')).trim())
  const profiles = await new BackendAgentProfiles(backend, join(root, 'agents.json')).open()
  const profile = await profiles.save({ id: 'handoff-fixture-' + randomUUID(), name: 'Handoff fixture', type: 'codex', executable: process.execPath })
  t.after(() => profiles.remove(profile.id))
  const sourceId = 'handoff-source-' + randomUUID(), sourceEvents = [
    { seq: 0, type: 'user/message', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Original fixture task' }] } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', content: [{ type: 'text', text: 'Original fixture answer' }, { type: 'reasoning', text: 'PRIVATE REASONING' }] } } },
    { seq: 2, type: 'user/message', data: { id: 'p1', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'PRIVATE PEER' }] } },
  ]
  await profiles.bind(sourceId, profile.id)
  const events = new Map([[sourceId, sourceEvents]]), live = new Map(); let created = 0, submitted = 0
  const rows = () => [...events.keys()].map(sessionId => ({ sessionId, cwd: root, projections: { values: { title: 'Fixture history' } } }))
  const controller = {
    list: async () => ({ items: rows() }), inspect: async id => ({ events: events.get(id) }),
    create: async ({ sessionId }) => { created++; events.set(sessionId, []); live.set(sessionId, { id: sessionId, session: { header: { cwd: root }, snapshotEvents: () => events.get(sessionId), requestHeader: () => ({ config: { model: 'fixture' } }) }, ctx: { sessions: { flush: async () => {} } }, }); return { sessionId } },
    resolveAgent: async id => ({ agent: live.get(id) }),
    prompt: async input => { submitted++; const text = input.content[0].text; assert.match(text, /Only the prepared Markdown brief/); assert.doesNotMatch(text, /Original fixture|PRIVATE REASONING|PRIVATE PEER/); return { accepted: true } },
  }
  const services = { sessionController: controller, kodeNativeFactory: { promote: async agent => { agent.selectModel = route => { assert.equal(route.model, 'fixture'); assert.equal(route.reasoningEffort, 'high') }; return agent } }, agents: { get: id => live.get(id) }, kodeAgents: { profiles, hasRuntime: () => true, adapter: { listModels: async () => [{ id: 'fixture', isDefault: true, reasoningEfforts: [{ id: 'high' }] }] }, recordBinding() {} }, workspaceRegistry: { resolveByPath: async () => ({ id: 'fixture-workspace' }) } }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend, { intervalMs: 10 })
  await bridge.publish(); bridge.start(); t.after(() => bridge.close())
  const secondHost = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend)
  await assert.rejects(secondHost.publish(), /Another Host already owns this runtime/)
  const request = { source_session_id: 'unpublished-' + sourceId, source_cwd: root, source_runtime: 'dsh', profile_id: profile.id, target_runtime: 'dsh', request_id: 'handoff-' + randomUUID(), brief: 'Only the prepared Markdown brief', model: 'fixture', reasoning_effort: 'high' }
  const first = await backend.call('/api/v1/messaging/workbench/handoff/skill', request)
  const repeated = await backend.call('/api/v1/messaging/workbench/handoff/skill', request)
  assert.deepEqual(repeated, first); assert.equal(created, 1); assert.equal(submitted, 1); assert.notEqual(first.sessionId, sourceId)
})

test('the backend owns and releases its screen-off idle inhibitor', { skip: !process.env.KODE_TEST_BACKEND_URL || process.platform !== 'darwin' }, async t => {
  const { BackendClient } = await import('../src/backend-client.js'), { readFile } = await import('node:fs/promises')
  const backend = new BackendClient(process.env.KODE_TEST_BACKEND_URL, (await readFile(process.env.KODE_TEST_TOKEN_FILE, 'utf8')).trim())
  t.after(() => backend.call(HUB_PATH, { action: 'power', enabled: false }))
  await backend.call(HUB_PATH, { action: 'power', enabled: true })
  await new Promise(resolve => setTimeout(resolve, 50))
  const state = await backend.call(HUB_PATH)
  assert.equal(state.keepAwake, true); assert.equal(state.power.active, true)
  const released = await backend.call(HUB_PATH, { action: 'power', enabled: false })
  assert.equal(released.keepAwake, false); assert.equal(released.power.active, false)
})

test('Plugin-Bot Hub frontend: 3-state scope switching, remembered botIds, zero-bot confirm, inheritToChildren default false, conflict resolution, MCP trimming and legacy downgrade', async () => {
  const vm = await import('node:vm')
  const { readFileSync } = await import('node:fs')
  const integrationHubSrc = readFileSync(new URL('../src/agent-client/integration-hub.js', import.meta.url), 'utf8')
  const capabilityHubSrc = readFileSync(new URL('../src/agent-client/capability-hub.js', import.meta.url), 'utf8')
  const hostSettingsSrc = readFileSync(new URL('../src/agent-client/host-settings.js', import.meta.url), 'utf8')

  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key
  const findAll = (node, pred, out = []) => {
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) findAll(c, pred, out)
    return out
  }
  const textOf = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object') return (node.children ?? []).map(textOf).join('')
    return ''
  }

  // Minimal stateful renderer
  const hosts = new Map()
  let current = null
  const getHost = key => { if (!hosts.has(key)) hosts.set(key, { states: [], cursor: 0 }); return hosts.get(key) }
  const hooks = {
    useState: initial => {
      const i = current.cursor++
      if (!(i in current.states)) current.states[i] = typeof initial === 'function' ? initial() : initial
      const host = current
      return [host.states[i], next => { host.states[i] = typeof next === 'function' ? next(host.states[i]) : next }]
    },
    useRef: initial => { const i = current.cursor++; return current.states[i] ??= { current: initial } },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
  }
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.flatMap((c, idx) => expand(c, `${path}.${idx}`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const prev = current
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`
      current = getHost(key)
      current.cursor = 0
      const out = node.type({ ...(node.props ?? {}), children: node.children })
      current = prev
      return expand(out, key)
    }
    return { ...node, children: (node.children ?? []).flatMap((c, idx) => { const r = expand(c, `${path}.${idx}`); return Array.isArray(r) ? r : [r] }) }
  }

  const bots = [
    { id: 'violet', name: '薇尔莉特', backend_key: 'antigravity', agent_type: 'antigravity', main_session_id: 'sess-violet', skills: [{ slug: 'testx-api', name: 'testx-api', source: 'local' }] },
    { id: 'fern', name: '菲伦', backend_key: 'claude', agent_type: 'claude', main_session_id: null, skills: [] },
    { id: 'kanade', name: '小奏', backend_key: 'codex', agent_type: 'codex', main_session_id: null, skills: [] },
  ]
  let hubState = {
    capabilities: { packageToggle: true, botScopedPlugins: true },
    targets: { antigravity: '~/.agy', claude: '~/.claude', codex: '~/.codex' },
    profileTargets: { p_agy: 'antigravity', p_claude: 'claude', p_codex: 'codex' },
    sources: [
      {
        id: 'palm-device-toolkit',
        kind: 'git',
        location: 'https://git.example/palm',
        targets: ['antigravity', 'claude', 'codex'],
        updatedAt: 1000,
        release: 'r1',
        packages: [
          {
            key: 'plugins/palm-device-plugin',
            path: 'plugins/palm-device-plugin',
            name: 'palm-device-plugin',
            displayName: 'palm-device-plugin',
            version: '1.8.2',
            enabled: true,
            scope: 'bots',
            botIds: ['violet', 'fern'],
            inheritToChildren: false,
            skills: [{ name: 'analyse-log' }, { name: 'testx-api' }],
            mcp: [{ name: 'gongfeng', type: 'http' }],
          },
        ],
      },
    ],
  }
  const hubRequests = []
  const botRequests = []

  const intervalCallbacks = []
  const timeoutEntries = []
  let customHubHandler = null
  let customBotsHandler = null
  const docListeners = new Map()
  const emitDoc = (type, event) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
  }
  const scope = {
    React: { Fragment: 'fragment', ...hooks },
    ...hooks,
    h, kodeT,
    AbortController, AbortSignal, URLSearchParams,
    setTimeout: (fn, ms) => { const id = timeoutEntries.length + 1; timeoutEntries.push({ id, fn, ms, cleared: false }); return id },
    clearTimeout: id => { const row = timeoutEntries.find(item => item.id === id); if (row) row.cleared = true },
    setInterval: (fn, ms) => { intervalCallbacks.push({ fn, ms, cleared: false }); return intervalCallbacks.length },
    clearInterval: id => { if (intervalCallbacks[id - 1]) intervalCallbacks[id - 1].cleared = true },
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: {
      hidden: false,
      head: { append() {} },
      createElement() { return { remove() {} } },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    },
    localStorage: { getItem: () => null, setItem() {} },
    transport: { current: 'local', path: p => p },
    parseHostJson: res => res.json(),
    fetchHost: async (path, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      if (path.startsWith('/api/kode/agent-hub')) {
        hubRequests.push(body)
        if (body?.action === 'set-package-scope') {
          const pkg = hubState.sources[0].packages[0]
          pkg.scope = body.scope
          pkg.botIds = body.botIds
          pkg.enabled = body.scope !== 'disabled'
          pkg.inheritToChildren = body.inheritToChildren
        }
        if (body?.action === 'set-package-enabled') {
          const pkg = hubState.sources[0].packages[0]
          pkg.enabled = body.enabled
          pkg.scope = body.enabled ? 'global' : 'disabled'
        }
        if (body?.action === 'resolve-skill-conflict') {
          bots[0].skills = bots[0].skills.filter(s => s.slug !== body.skillSlug)
        }
        return { ok: true, status: 200, json: async () => structuredClone(hubState) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
    botsCall: async body => { botRequests.push(body); return { bots } },
    botsQuery: async () => ({ categories: [], skills: [] }),
    publishBots() {},
    refreshBots: async () => {},
    useBots: () => ({ data: { bots, agents: [{ backend_key: 'antigravity', profile_id: 'p_agy', type: 'antigravity' }, { backend_key: 'claude', profile_id: 'p_claude', type: 'claude' }, { backend_key: 'codex', profile_id: 'p_codex', type: 'codex' }] }, error: '' }),
    useProjectHosts: () => ({ data: { hosts: [{ id: 'local', name: '此计算机' }] }, loaded: true }),
    directory: () => ({
      subscribe: () => () => {},
      getSnapshot: () => ({ data: { profiles: [{ id: 'p_agy', name: 'Antigravity', type: 'antigravity' }, { id: 'p_claude', name: 'Claude Code', type: 'claude' }, { id: 'p_codex', name: 'Codex', type: 'codex' }] } }),
      load: async () => {},
    }),
    openSettings: () => {},
    Button: 'Button', Modal: ({ open, title, description, footer, className, children }) => (open ? h('div', { className: `test-modal ${className || ''}`.trim(), 'data-title': title, 'data-description': description }, title && h('span', { className: 'test-modal-title' }, title), description && h('span', { className: 'test-modal-desc' }, description), children, footer && h('div', { className: 'test-modal-footer' }, footer)) : null), Failure: 'Failure', SelectField: 'SelectField', SettingsTag: 'SettingsTag', SettingsTitle: 'SettingsTitle',
    LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar', SkeletonRows: 'SkeletonRows', BotAvatar: 'BotAvatar',
    IconCheckOutlineRegular: 'IconCheck', IconPlusOutlineRegular: 'IconPlus', IconLoadingOutlineRegular: 'IconSpin',
    IconWarningOutlineRegular: 'IconWarn', IconInfoOutlineRegular: 'IconInfo', IconSearchOutlineRegular: 'IconSearch',
    IconCloseOutlineRegular: 'IconClose', IconRefreshOutlineRegular: 'IconRefresh', IconPluginPinwheelOutlineRegular: 'IconPlug',
    IconClockOutlineRegular: 'IconClock', IconGlobeOutlineRegular: 'IconGlobe', IconGaugeOutlineRegular: 'IconGauge',
    IconSkillOutlineRegular: 'IconSkill',
    sidebarIconSize: 18,
  }
  vm.runInNewContext([
    integrationHubSrc,
    capabilityHubSrc,
    hostSettingsSrc.slice(hostSettingsSrc.indexOf('  function useIntegrationRows('), hostSettingsSrc.indexOf('  function SessionNamingSettings(')),
    'Object.assign(globalThis, { publishHubData, normalizePluginScope, computeCapabilityConflicts, sourceMcpProfilesForScope, buildHubCapabilities, writePackageScope, KodeHubPage, SessionMessagingSettings, SharedMemorySettingsBody, SourcePreview, rememberedScopeBots })',
  ].join('\n'), scope)

  scope.publishHubData('local', structuredClone(hubState))

  // 1. MCP trimming: palm-device-plugin is only assigned to violet (antigravity) + fern (claude) -> codex excluded!
  const trimmedMcp = scope.sourceMcpProfilesForScope(
    hubState.sources[0],
    hubState.sources[0].packages[0],
    hubState,
    [{ id: 'p_agy', name: 'Antigravity', type: 'antigravity' }, { id: 'p_claude', name: 'Claude Code', type: 'claude' }, { id: 'p_codex', name: 'Codex', type: 'codex' }],
    bots,
    [{ backend_key: 'antigravity', profile_id: 'p_agy', type: 'antigravity' }, { backend_key: 'claude', profile_id: 'p_claude', type: 'claude' }, { backend_key: 'codex', profile_id: 'p_codex', type: 'codex' }],
  )
  assert.deepEqual(trimmedMcp.map(row => row.profile.id), ['p_agy', 'p_claude'], 'MCP checks trim to authorized partner CLIs only')
  assert.deepEqual(trimmedMcp[0].matchedBots.map(b => b.id), ['violet'])

  // 2. Render KodeHubPage: verify Proposal B TopBar (sources capsule + rules popover), 3 tabs, partner filter strip, inline scope disclosure, inheritToChildren default OFF, conflict banner
  const renderPage = () => expand(h(scope.KodeHubPage, { slots: {}, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } }))
  let tree = renderPage()
  const pageText = textOf(tree)
  assert.match(pageText, /隔离规则/)
  assert.match(pageText, /1 来源 · 已同步/)
  assert.match(pageText, /已安装与分配/)
  assert.match(pageText, /SkillHub 市场/)
  assert.match(pageText, /插件来源/)
  assert.match(pageText, /同名技能冲突/)

  // Open ⓘ 隔离规则 popover and verify rule copy (replaces permanent 44px strip)
  const rulesBtn = findAll(tree, n => n.type === 'Button' && n.props?.className === 'kode-hub-rules-btn')[0]
  assert.ok(rulesBtn, 'rules popover trigger exists in Row 1 TopBar')
  rulesBtn.props.onClick()
  tree = renderPage()
  assert.match(textOf(tree), /普通工作区只加载全局能力，不加载伙伴专属插件/)
  assert.match(textOf(tree), /伙伴插件 > 伙伴独立技能 > 全局技能/)
  // Close rules popover
  rulesBtn.props.onClick()
  tree = renderPage()

  // Open sources sync capsule popover
  const syncCapsuleBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-hub-sync-capsule-main')[0]
  assert.ok(syncCapsuleBtn, 'sources sync capsule exists in Row 1 TopBar')
  syncCapsuleBtn.props.onClick()
  tree = renderPage()
  assert.match(textOf(tree), /插件来源状态（1）/)
  syncCapsuleBtn.props.onClick()
  tree = renderPage()

  // Partner avatar filter strip: click filters and shows 筛选：X (n/m) × 清除, click again clears
  const fernFilterBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-hub-partner-pill' && textOf(n).includes('菲伦'))[0]
  assert.ok(fernFilterBtn, 'partner avatar filter chip renders in Row 2')
  fernFilterBtn.props.onClick()
  tree = renderPage()
  assert.match(textOf(tree), /筛选：菲伦 \(1\/2\)/)
  const fernFilterActive = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-hub-partner-pill' && textOf(n).includes('菲伦'))[0]
  fernFilterActive.props.onClick()
  tree = renderPage()
  assert.doesNotMatch(textOf(tree), /筛选：菲伦/)

  // Toggle 展开详情 ▾ on palm-device-plugin card
  const expandDetailBtn = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-hub-rail-toggle')[0]
  assert.ok(expandDetailBtn, 'rail detail toggle exists')
  expandDetailBtn.props.onClick()
  tree = renderPage()
  assert.match(textOf(tree), /包含能力（2）/)
  expandDetailBtn.props.onClick()
  tree = renderPage()

  // Open inline scope editor via 调整分配 on palm-device-plugin card
  const editScopeBtn = findAll(tree, n => n.type === 'Button' && textOf(n) === '调整分配')[0]
  assert.ok(editScopeBtn, '调整分配 button exists on resting card')
  editScopeBtn.props.onClick()
  tree = renderPage()
  const expandedPluginCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('palm-device-plugin'))[0]
  assert.equal(expandedPluginCard.props['data-span'], 'true', 'editing card spans full 2-column width')

  // Verify inheritToChildren switch defaults to false (aria-checked=false) and toggles to true
  const inheritSwitch = findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && /子会话与定时 Watch 继承/.test(n.props['aria-label'] || ''))[0]
  assert.ok(inheritSwitch, 'inheritToChildren 36x20 role=switch exists')
  assert.equal(inheritSwitch.props['aria-checked'], false, 'inheritToChildren defaults to false')
  await inheritSwitch.props.onClick({ preventDefault() {}, stopPropagation() {} })
  await new Promise(r => setImmediate(r))
  assert.equal(hubRequests.at(-1).action, 'set-package-scope')
  assert.equal(hubRequests.at(-1).inheritToChildren, true)
  assert.equal(hubRequests.at(-1).includeNonBot, false)

  // 3. Switch bots -> global -> bots restores remembered botIds ['violet', 'fern']
  tree = renderPage()
  const globalRadio = findAll(tree, n => n.type === 'button' && n.props?.role === 'radio' && textOf(n) === '全局')[0]
  await globalRadio.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(hubRequests.at(-1).scope, 'global')

  tree = renderPage()
  const botsRadio = findAll(tree, n => n.type === 'button' && n.props?.role === 'radio' && textOf(n) === '仅指定伙伴')[0]
  await botsRadio.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(hubRequests.at(-1).scope, 'bots')
  assert.deepEqual(Array.from(hubRequests.at(-1).botIds), ['violet', 'fern'], 'switching back to bots restores remembered botIds')

  // 4. Zero-bot inline confirm: remove fern (now only violet remains), then click violet -> inline confirm!
  tree = renderPage()
  const fernPill = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-bot-scope-pill' && textOf(n).includes('菲伦'))[0]
  await fernPill.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(Array.from(hubRequests.at(-1).botIds), ['violet'])

  tree = renderPage()
  const reqCountBeforeLast = hubRequests.length
  const violetPill = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-bot-scope-pill' && textOf(n).includes('薇尔莉特'))[0]
  await violetPill.props.onClick()
  assert.equal(hubRequests.length, reqCountBeforeLast, 'clicking last partner does NOT silently disable')
  tree = renderPage()
  assert.match(textOf(tree), /取消最后一个伙伴后将停用/)
  const confirmDisableBtn = findAll(tree, n => n.type === 'Button' && textOf(n) === '确认停用')[0]
  assert.ok(confirmDisableBtn)
  await confirmDisableBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(hubRequests.at(-1).scope, 'disabled')
  assert.deepEqual(Array.from(hubRequests.at(-1).botIds), [])

  // Active partner session reload notice appears and triggers sync_bot_sessions with reload_process: true
  tree = renderPage()
  const reloadBtn = findAll(tree, n => n.type === 'Button' && textOf(n) === '重载会话进程')[0]
  assert.ok(reloadBtn, 'active partner session change renders 重载会话进程 button')
  await reloadBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(botRequests.at(-1).action, 'sync_bot_sessions')
  assert.equal(botRequests.at(-1).id, 'violet')
  assert.equal(botRequests.at(-1).reload_process, true)

  // 5. Conflict resolution calls resolve-skill-conflict
  // Re-enable for violet so conflict banner renders
  hubState.sources[0].packages[0].scope = 'bots'
  hubState.sources[0].packages[0].botIds = ['violet']
  scope.publishHubData('local', structuredClone(hubState))
  tree = renderPage()
  const cleanBtn = findAll(tree, n => n.type === 'Button' && textOf(n) === '清理重复副本')[0]
  assert.ok(cleanBtn)
  await cleanBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(hubRequests.at(-1).action, 'resolve-skill-conflict')
  assert.equal(hubRequests.at(-1).botId, 'violet')
  assert.equal(hubRequests.at(-1).skillSlug, 'testx-api')

  // 6. Legacy backend downgrade (capabilities.botScopedPlugins = false)
  hubState.capabilities.botScopedPlugins = false
  scope.publishHubData('local', structuredClone(hubState))
  tree = renderPage()
  assert.match(textOf(tree), /尚未启用分伙伴插件作用域/)
  const disabledBotsRadio = findAll(tree, n => n.type === 'button' && n.props?.role === 'radio' && textOf(n) === '仅指定伙伴')[0]
  assert.equal(disabledBotsRadio.props.disabled, true, 'legacy backend disables 仅指定伙伴 radio')

})

test('MR-Review UX Batch fixes: global->bots first-time switch, shared-profile multi-bot MCP, honest sync/pendingMcpCount, single-skill global round-trip, remote host routing, detail toggle preserves scope, and bot capability modal controls', async () => {
  const vm = await import('node:vm')
  const { readFileSync } = await import('node:fs')
  const integrationHubSrc = readFileSync(new URL('../src/agent-client/integration-hub.js', import.meta.url), 'utf8')
  const capabilityHubSrc = readFileSync(new URL('../src/agent-client/capability-hub.js', import.meta.url), 'utf8')
  const botProfileSrc = readFileSync(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
  const botStatusSrc = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')

  // The Bridge receives scope unchanged and owns authorization checks.
  {
    const forwarded = []
    const apiBackend = {
      call: async (path, input) => {
        if (input) forwarded.push(structuredClone(input))
        if (path === HUB_PATH && input?.action === 'mcp-status') return { rows: [{ packageKey: 'pkg-a', name: 'gongfeng', botId: 'violet', status: 'authorized' }, { packageKey: 'pkg-a', name: 'gongfeng', botId: 'iris', status: 'login-required' }] }
        if (path === HUB_PATH && input?.action === 'mcp-login') return { partial: true, rows: [{ packageKey: 'pkg-a', name: 'gongfeng', botId: input.botId, status: 'authorized' }] }
        return {}
      },
    }
    const apiHub = new ExtensionHub(apiBackend)
    let apiHandler
    registerAgentHubApi(
      {
        webServer: { register: route => { apiHandler = route.handler; return () => {} } },
        connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      },
      {
        hub: apiHub,
        backend: apiBackend,
        service: { profiles: { list: () => [{ id: 'p_claude', type: 'claude' }] }, adapter: { catalogs: new Map() } },
      },
    )
    const callApi = async body => {
      const req = { method: 'POST', url: '/api/kode/agent-hub', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield JSON.stringify(body) } }
      const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.body = JSON.parse(text) } }
      await apiHandler(req, res)
      return res
    }
    await callApi({ action: 'mcp-status', id: 'shared-src', profileId: 'p_claude' })
    assert.equal('botId' in forwarded.at(-1), false, 'agent-hub-api forwards unscoped mcp-status without botId')

    await callApi({ action: 'mcp-login', id: 'shared-src', profileId: 'p_claude', packageKey: 'pkg-a', name: 'gongfeng' })
    assert.equal('botId' in forwarded.at(-1), false, 'agent-hub-api forwards multi-bot unscoped mcp-login without injecting botIds[0]')

    await callApi({ action: 'mcp-login', id: 'shared-src', profileId: 'p_claude', packageKey: 'pkg-a', name: 'gongfeng', botId: 'iris' })
    assert.equal(forwarded.at(-1).botId, 'iris', 'agent-hub-api forwards explicit row.botId on mcp-login')
  }

  // Part B: Frontend VM harness for CapabilityHub, IntegrationHub, and BotProfile
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key
  const findAll = (node, pred, out = []) => {
    if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) findAll(c, pred, out)
    return out
  }
  const textOf = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object') return (node.children ?? []).map(textOf).join('')
    return ''
  }

  const hostsMap = new Map()
  let current = null
  const effects = []
  const getHost = key => { if (!hostsMap.has(key)) hostsMap.set(key, { states: [], cursor: 0 }); return hostsMap.get(key) }
  const hooks = {
    useState: initial => {
      const i = current.cursor++
      if (!(i in current.states)) current.states[i] = typeof initial === 'function' ? initial() : initial
      const host = current
      return [host.states[i], next => { host.states[i] = typeof next === 'function' ? next(host.states[i]) : next }]
    },
    useRef: initial => { const i = current.cursor++; return current.states[i] ??= { current: initial } },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: (fn, deps) => {
      const i = current.cursor++
      const slot = current.states[i] ?? (current.states[i] = { deps: null, cleanup: null })
      const changed = !slot.deps || !deps || deps.length !== slot.deps.length || deps.some((d, idx) => !Object.is(d, slot.deps[idx]))
      if (changed) {
        slot.deps = deps ?? null
        effects.push({ fn, slot })
      }
    },
    useSyncExternalStore: (_sub, get) => get(),
  }
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.flatMap((c, idx) => expand(c, `${path}.${idx}`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const prev = current
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`
      current = getHost(key)
      current.cursor = 0
      const out = node.type({ ...(node.props ?? {}), children: node.children })
      current = prev
      return expand(out, key)
    }
    return { ...node, children: (node.children ?? []).flatMap((c, idx) => { const r = expand(c, `${path}.${idx}`); return Array.isArray(r) ? r : [r] }) }
  }
  const flushEffects = async () => {
    while (effects.length) {
      const { fn, slot } = effects.shift()
      if (typeof slot.cleanup === 'function') {
        const prevCleanup = slot.cleanup
        slot.cleanup = null
        prevCleanup()
      }
      const nextCleanup = fn()
      if (typeof nextCleanup === 'function') slot.cleanup = nextCleanup
    }
    await new Promise(r => setImmediate(r))
  }

  const localBots = [
    { id: 'violet', name: '薇尔莉特', backend_key: 'claude', agent_type: 'claude', main_session_id: 'sess-violet', skills: [{ slug: 'daily-brief', name: 'daily-brief', source: 'skillhub' }] },
    { id: 'iris', name: '爱丽丝', backend_key: 'claude', agent_type: 'claude', main_session_id: null, skills: [] },
  ]
  let localGlobalSkills = []
  const remoteBots = [
    { id: 'remote-bot', name: '远端伙伴', backend_key: 'codex', agent_type: 'codex', main_session_id: 'sess-remote', skills: [] },
  ]
  const hubByHost = {
    local: {
      capabilities: { packageToggle: true, botScopedPlugins: true },
      targets: { claude: '~/.claude', codex: '~/.codex' },
      profileTargets: { p_claude: 'claude', p_codex: 'codex' },
      sources: [
        {
          id: 'global-first-src',
          kind: 'git',
          location: 'https://git.example/global-first',
          targets: ['claude'],
          syncedTargets: ['claude'],
          updatedAt: 1000,
          release: 'r1',
          packages: [
            {
              key: 'pkg-global',
              path: 'pkg-global',
              name: 'pkg-global',
              displayName: 'GlobalFirstPkg',
              enabled: true,
              scope: 'global',
              botIds: [],
              installScope: { mode: 'all', botIds: [], inheritToChildren: false },
              inheritToChildren: false,
              skills: [],
              mcp: [{ name: 'gongfeng', type: 'http' }],
            },
            {
              key: 'pkg-second',
              path: 'pkg-second',
              name: 'pkg-second',
              displayName: 'SecondPkg',
              enabled: true,
              scope: 'bots',
              botIds: ['violet', 'iris'],
              installScope: { mode: 'selected', botIds: ['violet', 'iris'], inheritToChildren: false },
              inheritToChildren: false,
              skills: [],
              mcp: [{ name: 'tapd', type: 'http' }],
            },
          ],
        },
      ],
    },
    'ssh-dev': {
      capabilities: { packageToggle: true, botScopedPlugins: true },
      targets: { codex: '~/.codex' },
      profileTargets: { p_codex: 'codex' },
      sources: [
        {
          id: 'remote-src',
          kind: 'git',
          location: 'https://git.example/remote',
          targets: ['codex'],
          syncedTargets: [],
          updatedAt: 0,
          release: 'r-remote',
          packages: [
            {
              key: 'pkg-remote',
              path: 'pkg-remote',
              name: 'pkg-remote',
              displayName: 'RemotePkg',
              enabled: true,
              scope: 'global',
              botIds: [],
              inheritToChildren: false,
              skills: [],
              mcp: [],
            },
          ],
        },
      ],
    },
  }

  const fetchCalls = []
  const agentsList = [
    { backend_key: 'claude', profile_id: 'p_claude', type: 'claude', name: 'Claude Code' },
    { backend_key: 'codex', profile_id: 'p_codex', type: 'codex', name: 'Codex' },
  ]
  const profilesList = [
    { id: 'p_claude', name: 'Claude Code', type: 'claude' },
    { id: 'p_codex', name: 'Codex', type: 'codex' },
  ]
  const intervalCallbacks = []
  const timeoutEntries = []
  let customHubHandler = null
  let customBotsHandler = null
  const docListeners = new Map()
  const emitDoc = (type, event) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
  }
  const scope = {
    React: { Fragment: 'fragment', ...hooks },
    ...hooks,
    h, kodeT,
    AbortController, AbortSignal, URLSearchParams,
    setTimeout: (fn, ms) => { const id = timeoutEntries.length + 1; timeoutEntries.push({ id, fn, ms, cleared: false }); return id },
    clearTimeout: id => { const row = timeoutEntries.find(item => item.id === id); if (row) row.cleared = true },
    setInterval: (fn, ms) => { intervalCallbacks.push({ fn, ms, cleared: false }); return intervalCallbacks.length },
    clearInterval: id => { if (intervalCallbacks[id - 1]) intervalCallbacks[id - 1].cleared = true },
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: {
      hidden: false,
      head: { append() {} },
      createElement() { return { remove() {} } },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    },
    localStorage: { getItem: () => null, setItem() {} },
    kodeEmbedded: () => false,
    avatarContext: null,
    avatarSnapshot: { loaded: true, avatars: [] },
    avatarPending: false,
    loadAvatars: async () => {},
    transport: { current: 'local', path: p => p },
    parseHostJson: res => res.json(),
    fetchHost: async (path, options = {}, host = 'local') => {
      const targetHost = host || 'local'
      const body = options.body ? JSON.parse(options.body) : null
      fetchCalls.push({ path, body, host: targetHost })
      if (path.startsWith('/api/kode/agent-hub') && typeof customHubHandler === 'function') {
        const overridden = await customHubHandler(body, targetHost, options)
        if (overridden) return overridden
      }
      if (path.startsWith('/api/kode/agent-hub')) {
        const state = hubByHost[targetHost]
        if (body?.action === 'mcp-status') {
          if (body.botId === 'violet') return { ok: true, status: 200, json: async () => ({ rows: [{ packageKey: 'pkg-second', name: 'tapd', status: 'authorized' }] }) }
          if (body.botId === 'iris') return { ok: true, status: 200, json: async () => ({ rows: [{ packageKey: 'pkg-second', name: 'tapd', status: 'login-required' }] }) }
          return { ok: true, status: 200, json: async () => ({ rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'login-required' }] }) }
        }
        if (body?.action === 'mcp-login') {
          return { ok: true, status: 200, json: async () => ({ partial: true, rows: [{ packageKey: body.packageKey, name: body.name, status: 'authorized' }] }) }
        }
        if (body?.action === 'set-package-scope') {
          const src = state.sources.find(s => s.id === body.id)
          const pkg = src.packages.find(p => p.key === body.packageKey || p.path === body.packageKey)
          pkg.scope = body.scope
          pkg.botIds = [...body.botIds]
          pkg.enabled = body.scope !== 'disabled'
          pkg.inheritToChildren = Boolean(body.inheritToChildren)
          pkg.installScope = { mode: body.scope === 'global' ? 'all' : 'selected', botIds: [...body.botIds], inheritToChildren: Boolean(body.inheritToChildren) }
        }
        if (body?.action === 'set-package-enabled') {
          const src = state.sources.find(s => s.id === body.id)
          const pkg = src.packages.find(p => p.key === body.packageKey || p.path === body.packageKey)
          pkg.enabled = Boolean(body.enabled)
          // Backend preserves installScope when toggling enabled!
          pkg.scope = !pkg.enabled ? 'disabled' : (pkg.installScope?.mode === 'all' ? 'global' : (pkg.installScope?.botIds?.length ? 'bots' : 'disabled'))
          pkg.botIds = pkg.scope === 'bots' ? [...(pkg.installScope?.botIds ?? [])] : []
        }
        if (body?.action === 'remove-source') {
          state.sources = state.sources.filter(s => s.id !== body.id)
        }
        return { ok: true, status: 200, json: async () => structuredClone(state) }
      }
      if (path.startsWith('/api/kode/bots?')) {
        if (path.includes('skillhub=categories')) return { ok: true, status: 200, json: async () => ({ categories: [{ key: 'dev', name: '开发' }] }) }
        if (path.includes('skillhub=list')) return { ok: true, status: 200, json: async () => ({ skills: [{ slug: 'remote-skill', name: 'RemoteSkill' }] }) }
        return { ok: true, status: 200, json: async () => ({ skills: [] }) }
      }
      if (path === '/api/kode/bots') {
        if (typeof customBotsHandler === 'function') {
          const overridden = await customBotsHandler(body, targetHost, options)
          if (overridden) return overridden
        }
        const list = targetHost === 'ssh-dev' ? remoteBots : localBots
        if (body?.action === 'skill_install') {
          if (body.scope === 'global') {
            localGlobalSkills = [...localGlobalSkills.filter(s => s.slug !== body.slug), {
              slug: body.slug, name: body.name || body.slug, source: body.source || 'skillhub',
              scope: 'global', inheritToChildren: Boolean(body.inheritToChildren),
            }]
          } else {
            const bot = list.find(b => b.id === body.id)
            if (bot) bot.skills = [...bot.skills.filter(s => s.slug !== body.slug), { slug: body.slug, name: body.name || body.slug, source: body.source || 'skillhub' }]
          }
        }
        if (body?.action === 'skill_remove') {
          if (body.scope === 'global') {
            localGlobalSkills = localGlobalSkills.filter(s => s.slug !== body.slug)
          } else {
            const bot = list.find(b => b.id === body.id)
            if (bot) bot.skills = bot.skills.filter(s => s.slug !== body.slug)
          }
        }
        return { ok: true, status: 200, json: async () => ({ bots: structuredClone(list), agents: agentsList, global_skills: targetHost === 'local' ? structuredClone(localGlobalSkills) : [] }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
    useProjectHosts: () => ({ data: { hosts: [{ id: 'local', name: '此计算机' }, { id: 'ssh-dev', name: 'Dev SSH' }] }, loaded: true }),
    directory: () => ({
      subscribe: () => () => {},
      getSnapshot: () => ({ data: { profiles: profilesList } }),
      load: async () => {},
    }),
    openHubPage: () => {},
    openSettings: () => {},
    useWatches: () => ({ data: { tasks: [] } }),
    Button: 'Button', Modal: ({ open, title, description, footer, className, children }) => (open ? h('div', { className: `test-modal ${className || ''}`.trim(), 'data-title': title, 'data-description': description }, title && h('span', { className: 'test-modal-title' }, title), description && h('span', { className: 'test-modal-desc' }, description), children, footer && h('div', { className: 'test-modal-footer' }, footer)) : null), Failure: 'Failure', SelectField: 'SelectField', SettingsTag: 'SettingsTag', SettingsTitle: 'SettingsTitle',
    LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar', SkeletonRows: 'SkeletonRows', BotAvatar: 'BotAvatar', AgentAvatar: 'AgentAvatar', SkillGlyph: 'SkillGlyph',
    IconCheckOutlineRegular: 'IconCheck', IconPlusOutlineRegular: 'IconPlus', IconLoadingOutlineRegular: 'IconSpin',
    IconWarningOutlineRegular: 'IconWarn', IconInfoOutlineRegular: 'IconInfo', IconSearchOutlineRegular: 'IconSearch',
    IconCloseOutlineRegular: 'IconClose', IconRefreshOutlineRegular: 'IconRefresh', IconPluginPinwheelOutlineRegular: 'IconPlug',
    IconClockOutlineRegular: 'IconClock', IconGlobeOutlineRegular: 'IconGlobe', IconGaugeOutlineRegular: 'IconGauge',
    IconSkillOutlineRegular: 'IconSkill', IconChevronDownOutlineRegular: 'IconChevron',
    navigationStrokeWidth: 1.5, sidebarIconSize: 18,
  }
  const agyMcpSrc = readFileSync(new URL('../src/agent-client/agy-mcp-terminal.js', import.meta.url), 'utf8')
  vm.runInNewContext([
    botStatusSrc,
    botProfileSrc,
    integrationHubSrc,
    agyMcpSrc,
    capabilityHubSrc,
    'Object.assign(globalThis, { publishHubData, subscribeHubData, useHubData, hubPollers, updateMcpStatusCache, mcpStatusCache, reloadActiveBotSessions, publishBots, botsCall, botsQuery, useBots, sourceMcpProfilesForScope, computePendingMcpCount, mergeMcpLoginRows, mcpRowKey, mcpStatusKey, buildHubCapabilities, KodeHubPage, HubSettings, SourcePreview, AgyMcpTerminal, BotCapabilitiesPanel, HubSourcesCapsule, HubRulesPopover, ScopeInstallPopover, rememberedScopeBots })',
  ].join('\n'), scope)

  scope.publishHubData('local', structuredClone(hubByHost.local))
  scope.publishHubData('ssh-dev', structuredClone(hubByHost['ssh-dev']))
  scope.publishBots({ data: { bots: structuredClone(localBots), agents: agentsList, global_skills: [] }, error: '' }, 'local')
  scope.publishBots({ data: { bots: structuredClone(remoteBots), agents: agentsList, global_skills: [] }, error: '' }, 'ssh-dev')

  // 1. P1 #2: Two bots sharing Claude Code profile get separate (profile, botId) entries & independent MCP tags
  const sharedEntries = scope.sourceMcpProfilesForScope(
    hubByHost.local.sources[0],
    hubByHost.local.sources[0].packages[1],
    hubByHost.local,
    profilesList,
    localBots,
    agentsList,
  )
  assert.deepEqual(sharedEntries.map(e => [e.profile.id, e.botId]), [['p_claude', 'violet'], ['p_claude', 'iris']], 'shared profile expands per authorized botId')

  const mcpStatusSnapshot = {
    'global-first-src\0p_claude\0violet': { busy: false, error: '', rows: [{ packageKey: 'pkg-second', name: 'tapd', status: 'authorized' }] },
    'global-first-src\0p_claude\0iris': { busy: false, error: '', rows: [{ packageKey: 'pkg-second', name: 'tapd', status: 'login-required' }] },
  }
  const retriedMcp = []
  const previewTree = expand(h(scope.SourcePreview, {
    source: hubByHost.local.sources[0],
    packagePath: 'pkg-second',
    onPackageChange: () => {},
    host: 'local',
    packageToggle: true,
    botScopedPlugins: true,
    bots: localBots,
    botAgents: agentsList,
    mcpProfiles: [{ profile: profilesList[0], target: 'claude' }],
    mcpStatuses: mcpStatusSnapshot,
    onTogglePackage: null,
    onRetryMcp: (src, pid, row, botId) => retriedMcp.push({ srcId: src.id, pid, name: row.name, botId }),
  }), 'shared-mcp-preview')
  const mcpTags = findAll(previewTree, n => String(n.props?.className || '').split(/\s+/).includes('kode-mcp-agent'))
  assert.equal(mcpTags.length, 2, 'renders one MCP tag per bot sharing the same profile')
  assert.equal(mcpTags[0].props['data-status'], 'ok')
  assert.equal(mcpTags[1].props['data-status'], 'login')
  mcpTags[1].props.onClick()
  assert.deepEqual(retriedMcp, [{ srcId: 'global-first-src', pid: 'p_claude', name: 'tapd', botId: 'iris' }], 'login passes the specific botId')

  // Explicitly passing onTogglePackage: null hides dead toggle switches in SourcePreview (P3 #10)
  const switchesWhenReadOnly = findAll(previewTree, n => n.type === 'input' && n.props?.role === 'switch')
  assert.equal(switchesWhenReadOnly.length, 0, 'SourcePreview hides package toggle switches when onTogglePackage is null')

  // 2. P2 #3: pendingMcpCount & honest sync badge on CapabilityCard
  const renderHub = () => expand(h(scope.KodeHubPage, { slots: {}, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } }), 'hub-page')
  let tree = renderHub()
  const firstCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('GlobalFirstPkg'))[0]
  assert.doesNotMatch(textOf(firstCard), /✓ 已同步/, 'plugin with unchecked MCP must NOT fake ✓ 已同步')
  assert.match(textOf(firstCard), /MCP: 1 项待检测/)

  scope.updateMcpStatusCache('local', mcpStatusSnapshot)
  tree = renderHub()
  const secondCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('SecondPkg'))[0]
  assert.match(textOf(secondCard), /MCP: 1 项待授权/, 'shows real pending MCP login count across shared-profile bots')

  // 3. P1 #1: First-time global -> bots switch (Card view AND Matrix view)
  // Card view: click 调整分配 -> click 仅指定伙伴 on GlobalFirstPkg (no remembered bots) -> draftSelecting -> click 薇尔莉特 -> persists scope='bots', botIds=['violet']
  const firstEditBtn = findAll(firstCard, n => n.type === 'Button' && textOf(n) === '调整分配')[0]
  assert.ok(firstEditBtn, 'resting GlobalFirstPkg card exposes 调整分配')
  firstEditBtn.props.onClick()
  tree = renderHub()
  const firstCardOpen = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('GlobalFirstPkg'))[0]
  assert.equal(firstCardOpen.props['data-span'], 'true', 'editing GlobalFirstPkg spans full width')
  const firstBotsRadio = findAll(firstCardOpen, n => n.type === 'button' && n.props?.role === 'radio' && textOf(n) === '仅指定伙伴')[0]
  const callsBeforeDraft = fetchCalls.length
  await firstBotsRadio.props.onClick()
  assert.equal(fetchCalls.length, callsBeforeDraft, 'entering draft selection does not issue premature write')
  tree = renderHub()
  const draftCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('GlobalFirstPkg'))[0]
  assert.match(textOf(draftCard), /选择伙伴/, 'shows 选择伙伴 guidance state')
  const violetPill = findAll(draftCard, n => n.type === 'button' && n.props?.className === 'kode-bot-scope-pill' && textOf(n).includes('薇尔莉特'))[0]
  assert.ok(violetPill, 'bot pill is clickable during draft selection')
  await violetPill.props.onClick()
  const lastHubWrite = fetchCalls.filter(c => c.path.startsWith('/api/kode/agent-hub')).at(-1)
  assert.equal(lastHubWrite.body.action, 'set-package-scope')
  assert.equal(lastHubWrite.body.scope, 'bots')
  assert.deepEqual(Array.from(lastHubWrite.body.botIds), ['violet'], 'clicking a bot in draft selection persists selected scope')

  // Matrix view: switch GlobalFirstPkg back to global and clear remembered bots, then test matrix draft + direct cell click
  hubByHost.local.sources[0].packages[0].scope = 'global'
  hubByHost.local.sources[0].packages[0].botIds = []
  hubByHost.local.sources[0].packages[0].installScope = { mode: 'all', botIds: [], inheritToChildren: false }
  scope.rememberedScopeBots.delete('global-first-src:pkg-global')
  scope.publishHubData('local', structuredClone(hubByHost.local))

  const matrixBtn = findAll(tree, n => n.type === 'button' && textOf(n) === '矩阵')[0]
  matrixBtn.props.onClick()
  tree = renderHub()
  const globalRow = findAll(tree, n => n.type === 'tr' && textOf(n).includes('GlobalFirstPkg'))[0]
  // Matrix cell for global plugin is clickable!
  const inheritedCellBtn = findAll(globalRow, n => n.type === 'button' && n.props?.['data-inherited'] === 'true' && /爱丽丝/.test(n.props['aria-label'] || ''))[0]
  assert.ok(inheritedCellBtn, 'matrix cell for global plugin is clickable')
  // First test unchecking Global -> enters draftSelecting in matrix -> click Iris cell -> lands bots: ['iris']
  const globalCheckbox = findAll(globalRow, n => n.type === 'button' && n.props?.['data-global'] === 'true')[0]
  await globalCheckbox.props.onClick()
  tree = renderHub()
  const draftRow = findAll(tree, n => n.type === 'tr' && textOf(n).includes('GlobalFirstPkg'))[0]
  assert.match(textOf(draftRow), /选择伙伴/, 'matrix row shows 选择伙伴 guidance tag')
  const irisCell = findAll(draftRow, n => n.type === 'button' && /爱丽丝/.test(n.props['aria-label'] || ''))[0]
  await irisCell.props.onClick()
  const matrixWrite = fetchCalls.filter(c => c.path.startsWith('/api/kode/agent-hub')).at(-1)
  assert.equal(matrixWrite.body.scope, 'bots')
  assert.deepEqual(Array.from(matrixWrite.body.botIds), ['iris'])

  // Switch back to cards view for remaining assertions
  const cardsBtn = findAll(tree, n => n.type === 'button' && textOf(n) === '卡片')[0]
  cardsBtn.props.onClick()

  // 4. P2 #7: Detail modal package toggle preserves bot scope via set-package-enabled (never upgrades to global!)
  tree = renderHub()
  const secondCardFresh = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('SecondPkg'))[0]
  const detailBtn = findAll(secondCardFresh, n => n.type === 'Button' && textOf(n) === '详情')[0]
  detailBtn.props.onClick()
  tree = renderHub()
  const hubDetailModal = findAll(tree, n => String(n.props?.className || '').includes('kode-source-dialog'))[0]
  assert.ok(hubDetailModal, 'KodeHubPage opens unified kode-source-dialog modal')
  assert.match(hubDetailModal.props['data-description'] || '', /来源 global-first-src/, 'modal renders unified subtitle description')
  assert.match(textOf(hubDetailModal), /更新并同步/, 'modal renders unified footer sync action')
  const detailSwitches = findAll(tree, n => n.type === 'input' && n.props?.role === 'switch' && /SecondPkg/.test(n.props['aria-label'] || ''))
  assert.equal(detailSwitches.length, 1)
  await detailSwitches[0].props.onChange({ target: { checked: false } })
  let toggleReq = fetchCalls.filter(c => c.path.startsWith('/api/kode/agent-hub')).at(-1)
  assert.equal(toggleReq.body.action, 'set-package-enabled')
  assert.equal(toggleReq.body.enabled, false)

  tree = renderHub()
  const detailSwitchOff = findAll(tree, n => n.type === 'input' && n.props?.role === 'switch' && /SecondPkg/.test(n.props['aria-label'] || ''))[0]
  await detailSwitchOff.props.onChange({ target: { checked: true } })
  toggleReq = fetchCalls.filter(c => c.path.startsWith('/api/kode/agent-hub')).at(-1)
  assert.equal(toggleReq.body.action, 'set-package-enabled', 're-enabling uses set-package-enabled instead of upgrading to global')
  assert.equal(toggleReq.body.enabled, true)
  assert.equal(hubByHost.local.sources[0].packages[1].scope, 'bots', 'bot-scoped plugin remains bots scope after detail toggle round-trip')
  assert.deepEqual(hubByHost.local.sources[0].packages[1].botIds, ['violet', 'iris'])

  // 5. P2 #4: Single skill global scope round-trip (bots -> global -> inheritToChildren -> bots)
  tree = renderHub()
  const skillCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('daily-brief'))[0]
  assert.ok(skillCard)
  const skillEditBtn = findAll(skillCard, n => n.type === 'Button' && textOf(n) === '调整分配')[0]
  skillEditBtn.props.onClick()
  tree = renderHub()
  const skillCardOpen = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('daily-brief'))[0]
  const skillGlobalRadio = findAll(skillCardOpen, n => n.type === 'button' && n.props?.role === 'radio' && textOf(n) === '全局')[0]
  await skillGlobalRadio.props.onClick()
  const skillInstallGlobal = fetchCalls.findLast(c => c.path === '/api/kode/bots' && c.body?.action === 'skill_install')
  assert.equal(skillInstallGlobal.body.scope, 'global', 'single skill global switch persists scope: global')
  tree = renderHub()
  const skillGlobalCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('daily-brief'))[0]
  assert.equal(skillGlobalCard.props['data-scope'], 'global', 'single skill projects back as global scope')
  assert.match(textOf(skillGlobalCard), /全局生效/)
  assert.match(textOf(skillGlobalCard), /普通工作区 \+ 全部 2 位伙伴/)

  // Switch global skill back to bots -> removes global copy and restores remembered violet
  const skillBotsRadio = findAll(skillGlobalCard, n => n.type === 'button' && n.props?.role === 'radio' && textOf(n) === '仅指定伙伴')[0]
  await skillBotsRadio.props.onClick()
  const skillRemoveGlobal = fetchCalls.findLast(c => c.path === '/api/kode/bots' && c.body?.action === 'skill_remove' && c.body?.scope === 'global')
  assert.ok(skillRemoveGlobal, 'leaving global removes global skill copy')
  tree = renderHub()
  const skillRestoredCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('daily-brief'))[0]
  assert.equal(skillRestoredCard.props['data-scope'], 'bots', 'skill round-trips back to bots scope')

  // 6. P2 #5: Remote host selection uses remote host bots & queries, never local
  const hostSelect = findAll(tree, n => n.type === 'SelectField' && n.props?.label === '主机')[0]
  assert.ok(hostSelect)
  hostSelect.props.onChange('ssh-dev')
  tree = renderHub()
  await flushEffects()
  tree = renderHub()
  assert.match(textOf(tree), /远端伙伴/, 'remote host renders remote host bots')
  assert.doesNotMatch(textOf(tree), /薇尔莉特/, 'remote host does not show local bots')
  const remoteCard = findAll(tree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('RemotePkg'))[0]
  assert.match(textOf(remoteCard), /待同步/, 'unsynced remote plugin shows 待同步 instead of ✓ 已同步')

  // Enter SkillHub tab on remote host -> botsQuery forwards host='ssh-dev'
  const marketTabBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'SkillHub 市场')[0]
  marketTabBtn.props.onClick()
  tree = renderHub()
  await flushEffects()
  assert.ok(fetchCalls.some(c => c.path === '/api/kode/bots?skillhub=list' && c.host === 'ssh-dev'), 'SkillHub query routes to selected remote host')

  // 7. P3 #10: BotCapabilitiesPanel detail modal wires onPackageChange and onTogglePackage live
  const renderBotCap = () => expand(h(scope.BotCapabilitiesPanel, {
    bot: localBots[0],
    data: { bots: localBots, agents: agentsList },
    slots: {},
  }), 'bot-cap-panel')
  let botTree = renderBotCap()
  const botDetailBtn = findAll(botTree, n => n.type === 'Button' && textOf(n) === '详情')[0]
  assert.ok(botDetailBtn)
  botDetailBtn.props.onClick()
  botTree = renderBotCap()
  const pkgSelectButtons = findAll(botTree, n => n.type === 'button' && n.props?.className === 'kode-package-select')
  assert.equal(pkgSelectButtons.length, 2)
  assert.equal(pkgSelectButtons[1].props['aria-pressed'], true)
  // Clicking the first package switches selection cleanly
  pkgSelectButtons[0].props.onClick()
  botTree = renderBotCap()
  const pkgSelectAfter = findAll(botTree, n => n.type === 'button' && n.props?.className === 'kode-package-select')
  assert.equal(pkgSelectAfter[0].props['aria-pressed'], true, 'BotCapabilitiesPanel SourcePreview package switcher updates selected package')
  // Toggling switch in bot capability detail modal triggers set-package-enabled
  const botDetailToggle = findAll(botTree, n => n.type === 'input' && n.props?.role === 'switch' && /SecondPkg/.test(n.props['aria-label'] || ''))[0]
  assert.ok(botDetailToggle)
  await botDetailToggle.props.onChange({ target: { checked: false } })
  const botToggleReq = fetchCalls.filter(c => c.path.startsWith('/api/kode/agent-hub')).at(-1)
  assert.equal(botToggleReq.body.action, 'set-package-enabled')
  assert.equal(botToggleReq.body.packageKey, 'pkg-second')
  assert.equal(botToggleReq.body.enabled, false)

  // 8. Backend multi-bot MCP contract alignment:
  //    (a) mergeMcpLoginRows & mcpRowKey differentiate by (packageKey, name, botId)
  //    (b) unscoped mcp-status rows (global without botId + selected bots with row.botId) map cleanly in McpList & computePendingMcpCount
  //    (c) HubSettings loginMcp forwards row.botId and merges partial result without clobbering sibling bots
  const mergedRows = scope.mergeMcpLoginRows(
    [
      { packageKey: 'pkg-global', name: 'gongfeng', status: 'connected' },
      { packageKey: 'pkg-second', name: 'tapd', botId: 'violet', status: 'authorized' },
      { packageKey: 'pkg-second', name: 'tapd', botId: 'iris', status: 'login-required' },
    ],
    { partial: true, rows: [{ packageKey: 'pkg-second', name: 'tapd', botId: 'iris', status: 'authorized' }] },
  )
  assert.deepEqual(
    Array.from(mergedRows, r => [r.packageKey, r.name, r.botId ?? null, r.status]),
    [
      ['pkg-global', 'gongfeng', null, 'connected'],
      ['pkg-second', 'tapd', 'violet', 'authorized'],
      ['pkg-second', 'tapd', 'iris', 'authorized'],
    ],
    'mergeMcpLoginRows matches by (packageKey, name, botId)',
  )
  assert.notEqual(
    scope.mcpRowKey('global-first-src', 'p_claude', { packageKey: 'pkg-second', name: 'tapd', botId: 'violet' }),
    scope.mcpRowKey('global-first-src', 'p_claude', { packageKey: 'pkg-second', name: 'tapd', botId: 'iris' }),
    'mcpRowKey incorporates row.botId even when explicit botId param is omitted',
  )

  const unscopedStatusMap = {
    [scope.mcpStatusKey('global-first-src', 'p_claude')]: {
      busy: false,
      error: '',
      rows: [
        { packageKey: 'pkg-global', name: 'gongfeng', status: 'connected' },
        { packageKey: 'pkg-second', name: 'tapd', botId: 'violet', status: 'authorized' },
        { packageKey: 'pkg-second', name: 'tapd', botId: 'iris', status: 'login-required' },
      ],
    },
  }
  const unscopedPreview = expand(h(scope.SourcePreview, {
    source: {
      ...hubByHost.local.sources[0],
      packages: [
        hubByHost.local.sources[0].packages[0],
        { ...hubByHost.local.sources[0].packages[1], enabled: true, scope: 'bots', botIds: ['violet', 'iris'] },
      ],
    },
    packagePath: 'pkg-second',
    onPackageChange: () => {},
    host: 'local',
    packageToggle: true,
    botScopedPlugins: true,
    bots: localBots,
    botAgents: agentsList,
    mcpProfiles: [{ profile: profilesList[0], target: 'claude' }],
    mcpStatuses: unscopedStatusMap,
  }), 'unscoped-contract-preview')
  const unscopedTags = findAll(unscopedPreview, n => String(n.props?.className || '').split(/\s+/).includes('kode-mcp-agent'))
  assert.equal(unscopedTags.length, 2)
  assert.equal(unscopedTags[0].props['data-status'], 'ok')
  assert.equal(unscopedTags[1].props['data-status'], 'login')

  // Re-enable pkg-second in hubByHost.local and exercise HubSettings loginMcp end-to-end with botId forwarding
  hubByHost.local.sources[0].packages[1].enabled = true
  hubByHost.local.sources[0].packages[1].scope = 'bots'
  hubByHost.local.sources[0].packages[1].botIds = ['violet', 'iris']
  scope.publishHubData('local', structuredClone(hubByHost.local))
  scope.updateMcpStatusCache('local', unscopedStatusMap)
  const renderSettings = () => expand(h(scope.HubSettings, {
    host: 'local',
    hosts: [{ id: 'local', name: '此计算机' }],
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    slots: {},
    bots: localBots,
    botAgents: agentsList,
  }), 'hub-settings-contract')
  let settingsTree = renderSettings()
  const openDetailBtn = findAll(settingsTree, n => n.type === 'Button' && textOf(n) === '详情')[0]
  openDetailBtn.props.onClick()
  settingsTree = renderSettings()
  // Switch to pkg-second in SourcePreview inside HubSettings
  const pkgSecondBtn = findAll(settingsTree, n => n.type === 'button' && n.props?.className === 'kode-package-select' && textOf(n).includes('SecondPkg'))[0]
  pkgSecondBtn.props.onClick()
  settingsTree = renderSettings()
  const irisLoginTag = findAll(settingsTree, n => n.type === 'button' && n.props?.['data-status'] === 'login' && n.props?.['data-bot-id'] === 'iris')[0]
  assert.ok(irisLoginTag, 'HubSettings SourcePreview renders iris login tag from unscoped mcp-status rows')
  await irisLoginTag.props.onClick()
  await new Promise(r => setImmediate(r))
  const loginCall = fetchCalls.findLast(c => c.path.startsWith('/api/kode/agent-hub') && c.body?.action === 'mcp-login')
  assert.equal(loginCall.body.botId, 'iris', 'HubSettings loginMcp forwards row.botId in mcp-login request')
  assert.equal(loginCall.body.packageKey, 'pkg-second')
  assert.equal(loginCall.body.name, 'tapd')
  // After login, iris becomes ok while violet stays ok!
  settingsTree = renderSettings()
  const postLoginTags = findAll(settingsTree, n => String(n.props?.className || '').split(/\s+/).includes('kode-mcp-agent'))
  assert.deepEqual(postLoginTags.map(t => t.props['data-status']), ['ok', 'ok'], 'partial login merges into unscoped status map without clobbering sibling bot')

  // 9. Embedded HubSettings soft-danger remove button, P2-1/P2-2 confirm & edit safety, P2-3 capsule parity,
  //    P3-1 partner pill count parity, P3-2 rules detail chips, P3-4 popover Esc/outside-click/focus, P3-5 MCP data-warn
  const renderEmbedded = () => expand(h(scope.HubSettings, {
    host: 'local',
    hosts: [{ id: 'local', name: '此计算机' }],
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    slots: {},
    embedded: true,
    bots: localBots,
    botAgents: agentsList,
  }), 'hub-settings-embedded')
  let embTree = renderEmbedded()
  const removeBtn = findAll(embTree, n => n.type === 'Button' && textOf(n) === '移除')[0]
  assert.ok(removeBtn, 'embedded HubSettings renders remove button')
  assert.equal(removeBtn.props.variant, 'outline', 'remove button is soft-danger outline instead of solid primary')
  assert.equal(removeBtn.props.className, 'kode-source-remove')
  const callsBeforeRemove = fetchCalls.length
  removeBtn.props.onClick()
  assert.equal(fetchCalls.length, callsBeforeRemove, 'first click opens inline confirmation without deleting')
  embTree = renderEmbedded()
  assert.match(textOf(embTree), /卸载此来源的插件，确认？/)

  // P2-1: Second click on top 移除 button MUST NOT bypass confirmation to send remove-source (toggles confirmation off)
  const removeBtnAgain = findAll(embTree, n => n.type === 'Button' && textOf(n) === '移除')[0]
  removeBtnAgain.props.onClick()
  assert.equal(fetchCalls.length, callsBeforeRemove, 'second click on top 移除 never sends remove-source')
  embTree = renderEmbedded()
  assert.doesNotMatch(textOf(embTree), /卸载此来源的插件，确认？/, 'second click on top 移除 closes inline confirmation')

  // Clicking 取消 closes confirmation without deleting
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '移除')[0].props.onClick()
  embTree = renderEmbedded()
  assert.match(textOf(embTree), /卸载此来源的插件，确认？/)
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '取消')[0].props.onClick()
  embTree = renderEmbedded()
  assert.doesNotMatch(textOf(embTree), /卸载此来源的插件，确认？/)

  // P2-2a: Entering edit while confirmRemoveId is open clears confirmRemoveId cleanly
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '移除')[0].props.onClick()
  embTree = renderEmbedded()
  assert.match(textOf(embTree), /卸载此来源的插件，确认？/)
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '编辑')[0].props.onClick()
  embTree = renderEmbedded()
  assert.doesNotMatch(textOf(embTree), /卸载此来源的插件，确认？/, 'entering edit clears pending inline confirmation')
  assert.ok(findAll(embTree, n => n.type === 'form').length === 1, 'edit form opens cleanly')
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '收起')[0].props.onClick()
  embTree = renderEmbedded()

  // P2-2b: If confirmed/edited/previewed source disappears externally (poll returns empty list),
  //        confirmRemoveId, draft, previewId, and previewPackagePath ALL auto-reset, 添加来源 unlocks,
  //        and re-appearing with the same ID does not resurrect edit form or preview modal!
  await flushEffects()
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '详情')[0].props.onClick()
  embTree = renderEmbedded()
  findAll(embTree, n => n.type === 'button' && n.props?.className === 'kode-package-select' && textOf(n).includes('SecondPkg'))[0].props.onClick()
  embTree = renderEmbedded()
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '编辑')[0].props.onClick()
  embTree = renderEmbedded()
  assert.ok(findAll(embTree, n => n.type === 'form').length === 1, 'edit form is open before external disappearance')
  assert.ok(findAll(embTree, n => String(n.props?.className || '').includes('kode-source-dialog')).length === 1, 'preview modal is open before external disappearance')
  assert.equal(findAll(embTree, n => n.type === 'Button' && textOf(n).includes('添加来源'))[0].props.disabled, true, '添加来源 disabled while editing')
  const savedLocalHub = structuredClone(hubByHost.local)
  hubByHost.local.sources = []
  const pollTick = intervalCallbacks.findLast(item => !item.cleared)?.fn
  assert.equal(typeof pollTick, 'function', 'HubSettings registers background poll tick')
  pollTick()
  await new Promise(r => setImmediate(r))
  embTree = renderEmbedded()
  await flushEffects()
  embTree = renderEmbedded()
  assert.equal(findAll(embTree, n => n.type === 'form').length, 0, 'disappeared source clears editing draft')
  assert.equal(findAll(embTree, n => String(n.props?.className || '').includes('kode-source-dialog')).length, 0, 'disappeared source clears previewId')
  assert.equal(findAll(embTree, n => n.type === 'Button' && textOf(n).includes('添加来源'))[0].props.disabled, false, '添加来源 unlocks after disappeared source clears draft')
  // Re-appearing with the same ID must NOT resurrect edit form, preview modal, or stale previewPackagePath
  hubByHost.local = structuredClone(savedLocalHub)
  pollTick()
  await new Promise(r => setImmediate(r))
  embTree = renderEmbedded()
  assert.equal(findAll(embTree, n => n.type === 'form').length, 0, 're-appearing source does not resurrect edit form')
  assert.equal(findAll(embTree, n => String(n.props?.className || '').includes('kode-source-dialog')).length, 0, 're-appearing source does not resurrect preview modal')
  // Confirming removal + external disappearance also resets confirmRemoveId
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '移除')[0].props.onClick()
  embTree = renderEmbedded()
  assert.match(textOf(embTree), /卸载此来源的插件，确认？/)
  hubByHost.local.sources = []
  pollTick()
  await new Promise(r => setImmediate(r))
  embTree = renderEmbedded()
  await flushEffects()
  hubByHost.local = structuredClone(savedLocalHub)
  pollTick()
  await new Promise(r => setImmediate(r))
  embTree = renderEmbedded()
  assert.doesNotMatch(textOf(embTree), /卸载此来源的插件，确认？/, 'disappeared source resets confirmRemoveId')
  // Opening preview fresh starts at default first package (stale previewPackagePath was cleared)
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '详情')[0].props.onClick()
  embTree = renderEmbedded()
  const pkgBtnsAfterReset = findAll(embTree, n => n.type === 'button' && n.props?.className === 'kode-package-select')
  assert.equal(pkgBtnsAfterReset[0].props['aria-pressed'], true, 'previewPackagePath reset to default first package')
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '完成')[0].props.onClick()
  embTree = renderEmbedded()

  // P2-1 + P2-2c: Only clicking 确认移除 sends remove-source and cleans up previewId
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '详情')[0].props.onClick()
  embTree = renderEmbedded()
  assert.ok(findAll(embTree, n => String(n.props?.className || '').includes('kode-source-dialog')).length === 1)
  findAll(embTree, n => n.type === 'Button' && textOf(n) === '移除')[0].props.onClick()
  embTree = renderEmbedded()
  const confirmRemoveBtn = findAll(embTree, n => n.type === 'Button' && textOf(n) === '确认移除')[0]
  assert.ok(confirmRemoveBtn, 'inline confirm renders 确认移除 button')
  assert.equal(confirmRemoveBtn.props.variant, 'primary')
  await confirmRemoveBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  const removeCall = fetchCalls.findLast(c => c.path.startsWith('/api/kode/agent-hub') && c.body?.action === 'remove-source')
  assert.equal(removeCall?.body?.id, 'global-first-src', '确认移除 sends remove-source')
  embTree = renderEmbedded()
  assert.equal(findAll(embTree, n => String(n.props?.className || '').includes('kode-source-dialog')).length, 0, 'remove-source closes preview modal')

  // Restore local hub data with mixed global + bot-exclusive + package-level botSyncStatus.error + rules-only pkg
  hubByHost.local = structuredClone(savedLocalHub)
  hubByHost.local.sources[0].packages[0].scope = 'global'
  hubByHost.local.sources[0].packages[0].botIds = []
  hubByHost.local.sources[0].packages[1].scope = 'bots'
  hubByHost.local.sources[0].packages[1].botIds = ['violet', 'iris']
  hubByHost.local.sources[0].packages[1].botSyncStatus = { violet: { state: 'error', error: 'dir read-only' } }
  hubByHost.local.sources[0].packages.push({
    key: 'pkg-rules-only',
    path: 'pkg-rules-only',
    name: 'pkg-rules-only',
    displayName: 'RulesOnlyPkg',
    enabled: true,
    scope: 'bots',
    botIds: ['violet'],
    inheritToChildren: false,
    skills: [],
    agents: [],
    hooks: [],
    commands: [],
    rules: [{ name: 'no-force-push' }],
    mcp: [],
  })
  scope.publishHubData('local', structuredClone(hubByHost.local))

  // Render a fresh KodeHubPage on local host to verify P2-3, P3-1, P3-2
  const renderParityHub = () => expand(h(scope.KodeHubPage, { slots: {}, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } }), 'hub-parity')
  let parityTree = renderParityHub()
  // P2-3: Package-level botSyncStatus.error reflects in HubSourcesCapsule (data-state=error, 1 项同步失败) & syncErrorTotal
  const capsule = findAll(parityTree, n => n.props?.className === 'kode-hub-sync-capsule')[0]
  assert.equal(capsule?.props['data-state'], 'error', 'capsule reflects package-level botSyncStatus error')
  assert.match(textOf(capsule), /1 项同步失败/, 'capsule failed count matches syncErrorTotal')
  assert.match(textOf(parityTree), /同步异常 1/, 'sub-bar syncErrorTotal matches capsule count')

  // P2-3 edge (a): non-empty packages with pkg.botSyncStatus={} & updatedAt>0, while source.botSyncStatus has error
  //   -> cards & syncErrorTotal treat pkg.botSyncStatus as authoritative, so capsule & popover row MUST match (synced, 0 errors)!
  const edgeSrcA = structuredClone(savedLocalHub)
  edgeSrcA.sources[0].updatedAt = 2000
  edgeSrcA.sources[0].botSyncStatus = { violet: { state: 'error', error: 'stale source err' } }
  edgeSrcA.sources[0].packages[0].botSyncStatus = {}
  edgeSrcA.sources[0].packages[0].mcp = []
  edgeSrcA.sources[0].packages[1].botSyncStatus = {}
  edgeSrcA.sources[0].packages[1].mcp = []
  scope.publishHubData('local', edgeSrcA)
  const renderEdgeA = () => expand(h(scope.KodeHubPage, { slots: {}, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } }), 'hub-parity-edge-a')
  let edgeTreeA = renderEdgeA()
  const edgeCapsuleA = findAll(edgeTreeA, n => n.props?.className === 'kode-hub-sync-capsule')[0]
  assert.equal(edgeCapsuleA?.props['data-state'], 'synced', 'non-empty packages do not fall back to stale source.botSyncStatus')
  assert.doesNotMatch(textOf(edgeTreeA), /同步异常/, 'syncErrorTotal is 0 when packages have empty botSyncStatus')
  for (const card of findAll(edgeTreeA, n => n.type === 'article' && n.props?.className === 'kode-cap-card')) {
    assert.notEqual(card.props['data-accent'], 'error', 'no card shows error accent when pkg.botSyncStatus is empty')
  }
  // Open capsule popover to verify sourceAggregateSyncState row also reports synced (not stale source error)
  findAll(edgeCapsuleA, n => n.type === 'button' && n.props?.className === 'kode-hub-sync-capsule-main')[0].props.onClick()
  edgeTreeA = renderEdgeA()
  const edgePopoverA = findAll(edgeTreeA, n => n.props?.id === 'kode-hub-sources-popover')[0]
  assert.ok(edgePopoverA, 'sources capsule popover opens for edge (a)')
  assert.match(textOf(edgePopoverA), /已同步/, 'popover source row agrees with synced state')
  assert.doesNotMatch(textOf(edgePopoverA), /同步失败|stale source err/, 'popover source row ignores stale source.botSyncStatus')

  // P2-3 edge (b): non-empty packages ALL disabled + updatedAt=0 -> capsule, syncErrorTotal, syncPendingTotal & cards all agree (no pending/error)
  const edgeSrcB = structuredClone(savedLocalHub)
  edgeSrcB.sources[0].updatedAt = 0
  for (const pkg of edgeSrcB.sources[0].packages) {
    pkg.scope = 'disabled'
    pkg.enabled = false
    pkg.botIds = []
    pkg.mcp = []
  }
  scope.publishHubData('local', edgeSrcB)
  const renderEdgeB = () => expand(h(scope.KodeHubPage, { slots: {}, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } }), 'hub-parity-edge-b')
  let edgeTreeB = renderEdgeB()
  const edgeCapsuleB = findAll(edgeTreeB, n => n.props?.className === 'kode-hub-sync-capsule')[0]
  assert.equal(edgeCapsuleB?.props['data-state'], 'synced', 'all-disabled packages with updatedAt=0 do not mark capsule warn/error')
  assert.doesNotMatch(textOf(edgeCapsuleB), /待同步|同步失败/)
  for (const card of findAll(edgeTreeB, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && n.props['data-kind'] === 'plugin')) {
    assert.equal(card.props['data-accent'], 'disabled', 'all disabled plugin cards carry disabled accent')
  }
  findAll(edgeCapsuleB, n => n.type === 'button' && n.props?.className === 'kode-hub-sync-capsule-main')[0].props.onClick()
  edgeTreeB = renderEdgeB()
  const edgePopoverB = findAll(edgeTreeB, n => n.props?.id === 'kode-hub-sources-popover')[0]
  assert.ok(edgePopoverB, 'sources capsule popover opens for edge (b)')
  assert.doesNotMatch(textOf(edgePopoverB), /待同步|同步失败/, 'popover source row agrees with all-disabled synced state')

  // Restore parity fixture for P3-1 / P3-2 assertions
  scope.publishHubData('local', structuredClone(hubByHost.local))
  parityTree = renderParityHub()

  // P3-1: Mixed global (GlobalFirstPkg=1) + exclusive (violet has SecondPkg + RulesOnlyPkg + daily-brief = 3 -> covered = 4)
  //       Inline partner pill count strictly equals n in 筛选：薇尔莉特 (n/m)
  const violetInlinePill = findAll(parityTree, n => n.type === 'button' && n.props?.className === 'kode-hub-partner-pill' && textOf(n).includes('薇尔莉特'))[0]
  assert.ok(violetInlinePill, 'violet inline filter pill exists')
  const pillCountText = textOf(findAll(violetInlinePill, n => n.props?.className === 'kode-hub-chip-count')[0])
  violetInlinePill.props.onClick()
  parityTree = renderParityHub()
  assert.match(textOf(parityTree), new RegExp(`筛选：薇尔莉特 \\(${pillCountText}/4\\)`), 'inline partner pill count strictly matches filtered (n/m)')
  // Clear filter
  findAll(parityTree, n => n.type === 'button' && n.props?.className === 'kode-memory-filter-clear')[0].props.onClick()
  parityTree = renderParityHub()

  // P3-2: Rules-only plugin renders 1 Rules in rail and shows 包含能力（1） + no-force-push chip when expanded
  const rulesCard = findAll(parityTree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('RulesOnlyPkg'))[0]
  assert.match(textOf(rulesCard), /1 Rules/)
  findAll(rulesCard, n => n.type === 'button' && n.props?.className === 'kode-hub-rail-toggle')[0].props.onClick()
  parityTree = renderParityHub()
  const rulesCardExpanded = findAll(parityTree, n => n.type === 'article' && n.props?.className === 'kode-cap-card' && textOf(n).includes('RulesOnlyPkg'))[0]
  assert.match(textOf(rulesCardExpanded), /包含能力（1）/)
  assert.match(textOf(rulesCardExpanded), /no-force-push/)
  assert.doesNotMatch(textOf(rulesCardExpanded), /未声明技能或子任务/)

  // P3-4: HubSourcesCapsule, HubRulesPopover, and ScopeInstallPopover close on Escape & outside pointerdown + manage focus
  let focusLog = []
  const makeFakeEl = (name, insideSet = new Set()) => {
    const el = {
      focus() { focusLog.push(name) },
      contains(target) { return target === el || insideSet.has(target) },
      querySelector() { return null },
    }
    return el
  }
  const insideNode = { id: 'inside' }
  const outsideNode = { id: 'outside' }

  // (a) HubRulesPopover Esc & outside pointerdown
  let rulesTree = expand(h(scope.HubRulesPopover, {}), 'pop-rules-test')
  findAll(rulesTree, n => n.type === 'Button' && n.props?.className === 'kode-hub-rules-btn')[0].props.onClick()
  rulesTree = expand(h(scope.HubRulesPopover, {}), 'pop-rules-test')
  const rulesAnchorRef = findAll(rulesTree, n => n.props?.className?.includes('kode-hub-pop-anchor'))[0].props.ref
  const rulesPopRef = findAll(rulesTree, n => n.props?.id === 'kode-hub-rules-popover')[0].props.ref
  const rulesTriggerEl = makeFakeEl('rules-trigger')
  const rulesPanelEl = makeFakeEl('rules-panel', new Set([insideNode]))
  rulesAnchorRef.current = { contains: t => t === insideNode, querySelector: () => rulesTriggerEl }
  rulesPopRef.current = rulesPanelEl
  await flushEffects()
  assert.equal(focusLog.at(-1), 'rules-panel', 'HubRulesPopover moves focus into panel on open')
  emitDoc('pointerdown', { target: insideNode })
  rulesTree = expand(h(scope.HubRulesPopover, {}), 'pop-rules-test')
  assert.equal(findAll(rulesTree, n => n.props?.id === 'kode-hub-rules-popover').length, 1, 'inside pointerdown keeps HubRulesPopover open')
  emitDoc('pointerdown', { target: outsideNode })
  rulesTree = expand(h(scope.HubRulesPopover, {}), 'pop-rules-test')
  await flushEffects()
  assert.equal(findAll(rulesTree, n => n.props?.id === 'kode-hub-rules-popover').length, 0, 'outside pointerdown closes HubRulesPopover')
  assert.equal(focusLog.at(-1), 'rules-trigger', 'HubRulesPopover restores focus to trigger on close')

  // (b) HubSourcesCapsule Escape close
  let capTree = expand(h(scope.HubSourcesCapsule, { sources: hubByHost.local.sources, onSyncAll() {}, onOpenSources() {} }), 'pop-capsule-test')
  findAll(capTree, n => n.props?.className === 'kode-hub-sync-capsule-main')[0].props.onClick()
  capTree = expand(h(scope.HubSourcesCapsule, { sources: hubByHost.local.sources, onSyncAll() {}, onOpenSources() {} }), 'pop-capsule-test')
  await flushEffects()
  assert.equal(findAll(capTree, n => n.props?.id === 'kode-hub-sources-popover').length, 1)
  emitDoc('keydown', { key: 'Escape', stopPropagation() {} })
  capTree = expand(h(scope.HubSourcesCapsule, { sources: hubByHost.local.sources, onSyncAll() {}, onOpenSources() {} }), 'pop-capsule-test')
  assert.equal(findAll(capTree, n => n.props?.id === 'kode-hub-sources-popover').length, 0, 'Escape closes HubSourcesCapsule popover')

  // (c) ScopeInstallPopover Escape & outside pointerdown + focus restore
  let scopePopClosed = 0
  const renderScopePop = isOpen => expand(h(scope.ScopeInstallPopover, {
    skill: { slug: 'demo-skill', name: 'Demo Skill' },
    bots: localBots,
    open: isOpen,
    onClose: () => { scopePopClosed++ },
    onConfirm() {},
  }), 'pop-scope-install-test')
  let scopePopTree = renderScopePop(true)
  const scopePopRef = findAll(scopePopTree, n => String(n.props?.className || '').includes('kode-hub-install-popover'))[0].props.ref
  const scopeTriggerEl = makeFakeEl('scope-trigger')
  const scopeAnchorEl = { contains: t => t === insideNode, querySelector: () => scopeTriggerEl }
  const scopePanelEl = makeFakeEl('scope-panel', new Set([insideNode]))
  scopePanelEl.parentElement = scopeAnchorEl
  scopePopRef.current = scopePanelEl
  await flushEffects()
  assert.equal(focusLog.at(-1), 'scope-panel', 'ScopeInstallPopover moves focus into panel on open')
  emitDoc('pointerdown', { target: insideNode })
  assert.equal(scopePopClosed, 0, 'inside pointerdown does not close ScopeInstallPopover')
  emitDoc('pointerdown', { target: outsideNode })
  assert.equal(scopePopClosed, 1, 'outside pointerdown closes ScopeInstallPopover')
  emitDoc('keydown', { key: 'Escape', stopPropagation() {} })
  assert.equal(scopePopClosed, 2, 'Escape closes ScopeInstallPopover')
  renderScopePop(false)
  await flushEffects()
  assert.equal(focusLog.at(-1), 'scope-trigger', 'ScopeInstallPopover restores focus to trigger on close')

  // P3-5: BotCapabilitiesPanel MCP stat tile sets data-warn ONLY when login-required / error exists
  scope.updateMcpStatusCache('local', {
    [scope.mcpStatusKey('global-first-src', 'p_claude')]: {
      busy: false,
      error: '',
      rows: [
        { packageKey: 'pkg-global', name: 'gongfeng', status: 'connected' },
        { packageKey: 'pkg-second', name: 'tapd', botId: 'violet', status: 'authorized' },
      ],
    },
  })
  const botCapAllOk = expand(h(scope.BotCapabilitiesPanel, {
    bot: localBots[0],
    data: { bots: localBots, agents: agentsList },
    slots: {},
  }), 'bot-cap-warn-check')
  const mcpStatOk = findAll(botCapAllOk, n => n.props?.className === 'kode-bot-memory-stat' && textOf(n).includes('MCP 授权'))[0]
  assert.equal(mcpStatOk?.props['data-warn'], undefined, 'all-authorized MCPs must NOT carry data-warn')

  scope.updateMcpStatusCache('local', {
    [scope.mcpStatusKey('global-first-src', 'p_claude')]: {
      busy: false,
      error: '',
      rows: [
        { packageKey: 'pkg-global', name: 'gongfeng', status: 'connected' },
        { packageKey: 'pkg-second', name: 'tapd', botId: 'violet', status: 'login-required' },
      ],
    },
  })
  const botCapPending = expand(h(scope.BotCapabilitiesPanel, {
    bot: localBots[0],
    data: { bots: localBots, agents: agentsList },
    slots: {},
  }), 'bot-cap-warn-check')
  const mcpStatWarn = findAll(botCapPending, n => n.props?.className === 'kode-bot-memory-stat' && textOf(n).includes('MCP 授权'))[0]
  assert.equal(mcpStatWarn?.props['data-warn'], 'true', 'login-required MCP sets data-warn=true')
  assert.match(textOf(mcpStatWarn), /1 项待授权/)

  // P3-5 dedupe: same MCP present in BOTH unscoped and bot-scoped cache keys must count ONCE (1 项待授权, never 2)
  scope.updateMcpStatusCache('local', {
    [scope.mcpStatusKey('global-first-src', 'p_claude')]: {
      busy: false,
      error: '',
      rows: [
        { packageKey: 'pkg-global', name: 'gongfeng', status: 'connected' },
        { packageKey: 'pkg-second', name: 'tapd', botId: 'violet', status: 'login-required' },
      ],
    },
    [scope.mcpStatusKey('global-first-src', 'p_claude', 'violet')]: {
      busy: false,
      error: '',
      rows: [
        { packageKey: 'pkg-second', name: 'tapd', status: 'login-required' },
      ],
    },
  })
  const botCapDedup = expand(h(scope.BotCapabilitiesPanel, {
    bot: localBots[0],
    data: { bots: localBots, agents: agentsList },
    slots: {},
  }), 'bot-cap-warn-check')
  const mcpStatDedup = findAll(botCapDedup, n => n.props?.className === 'kode-bot-memory-stat' && textOf(n).includes('MCP 授权'))[0]
  assert.equal(mcpStatDedup?.props['data-warn'], 'true')
  assert.match(textOf(mcpStatDedup), /1 项待授权/, 'unscoped + bot-scoped cache entries for the same MCP count only once')

  const agyTree = expand(h(scope.AgyMcpTerminal, {
    target: { id: 'term-1', host: 'local', plugin: 'team-workflow', name: 'tapd-mcp', hostName: '此计算机' },
    onClose() {},
  }), 'agy-mcp-terminal')
  const agyModal = findAll(agyTree, n => String(n.props?.className || '').includes('kode-agy-mcp-dialog'))[0]
  assert.ok(agyModal, 'AgyMcpTerminal renders unified kode-agy-mcp-dialog modal')
  assert.equal(agyModal.props['data-description'], '此计算机 · team-workflow · tapd-mcp')
  assert.ok(findAll(agyTree, n => n.props?.className === 'kode-agy-mcp-banner').length === 1, 'AgyMcpTerminal renders structured status banner')
  assert.ok(findAll(agyTree, n => n.props?.className === 'kode-hub-dialog-footer').length === 1, 'AgyMcpTerminal renders unified modal footer')

  // 10. P0+P1 UI unblocking:
  // (a) publishHubData revision diff skips redundant subscriber notifications when revision is unchanged
  let hubNotifyCount = 0
  const unsubHub = scope.subscribeHubData(() => { hubNotifyCount++ })
  scope.publishHubData('rev-host', { revision: 10, keepAwake: false, power: { active: false }, sources: [] })
  assert.equal(hubNotifyCount, 1)
  scope.publishHubData('rev-host', { revision: 10, keepAwake: false, power: { active: false }, sources: [] })
  assert.equal(hubNotifyCount, 1, 'same revision does not trigger redundant subscriber notification')
  scope.publishHubData('rev-host', { revision: 11, keepAwake: false, power: { active: false }, sources: [] })
  assert.equal(hubNotifyCount, 2, 'incremented revision notifies subscribers')
  unsubHub()

  // (b) 「插件来源」Tab keeps HubSettings mounted (hidden instead of unmounted) + single unified poller per host
  const activeTimersBefore = intervalCallbacks.filter(item => !item.cleared).length
  const renderKeepMounted = () => expand(h(scope.KodeHubPage, {
    slots: {},
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
  }), 'hub-keep-mounted')
  let kmTree = renderKeepMounted()
  await flushEffects()
  const sourcesTabBtn = findAll(kmTree, n => n.type === 'button' && textOf(n).includes('插件来源'))[0]
  assert.ok(sourcesTabBtn)
  sourcesTabBtn.props.onClick()
  kmTree = renderKeepMounted()
  await flushEffects()
  const activeTimersWithSources = intervalCallbacks.filter(item => !item.cleared).length
  assert.ok(activeTimersWithSources <= activeTimersBefore + 1, 'embedded HubSettings shares KodeHubPage poller without spawning a duplicate 5s interval')
  const sourcesSectionVisible = findAll(kmTree, n => n.type === 'section' && n.props?.['aria-label'] === '插件来源')[0]
  assert.ok(sourcesSectionVisible && !sourcesSectionVisible.props.hidden)
  const installedTabBtn = findAll(kmTree, n => n.type === 'button' && textOf(n).includes('已安装与分配'))[0]
  installedTabBtn.props.onClick()
  kmTree = renderKeepMounted()
  const sourcesSectionHidden = findAll(kmTree, n => n.type === 'section' && n.props?.['aria-label'] === '插件来源')[0]
  assert.ok(sourcesSectionHidden, 'switching away from 插件来源 keeps HubSettings mounted')
  assert.equal(sourcesSectionHidden.props.hidden, true, 'hidden plugins sources section carries hidden=true')

  // (c) operate() unlocks global busy immediately on sync-source while MCP login runs in background with local cancel button
  let resolveSlowLogin
  let slowLoginAborted = false
  customHubHandler = async (body, targetHost, options) => {
    if (body?.action === 'sync-source') {
      const next = structuredClone(hubByHost[targetHost])
      next.revision = 99
      return { ok: true, status: 200, json: async () => next }
    }
    if (body?.action === 'mcp-login') {
      return new Promise((resolve, reject) => {
        resolveSlowLogin = () => resolve({ ok: true, status: 200, json: async () => ({ partial: true, rows: [{ packageKey: body.packageKey, name: body.name, status: 'authorized' }] }) })
        options?.signal?.addEventListener('abort', () => { slowLoginAborted = true; reject(new Error('aborted')) }, { once: true })
      })
    }
    return null
  }
  const renderAsyncHub = () => expand(h(scope.HubSettings, {
    host: 'local',
    hosts: [{ id: 'local', name: '此计算机' }],
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    slots: {},
    embedded: true,
    bots: localBots,
    botAgents: agentsList,
  }), 'hub-nonblocking-operate')
  let asyncTree = renderAsyncHub()
  await flushEffects()
  const syncSourceBtn = findAll(asyncTree, n => n.type === 'Button' && textOf(n) === '同步')[0]
  assert.ok(syncSourceBtn)
  await syncSourceBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  asyncTree = renderAsyncHub()
  // Global busy MUST already be released even while mcp-login is still pending!
  const syncBtnAfter = findAll(asyncTree, n => n.type === 'Button' && textOf(n) === '同步')[0]
  assert.equal(syncBtnAfter.props.disabled, false, 'operate() unlocks global busy immediately after sync-source response')
  const progressBar = findAll(asyncTree, n => String(n.props?.className || '').includes('kode-mcp-auth-progress'))[0]
  assert.ok(progressBar, 'background MCP login shows per-source local loading bar')
  const cancelAuthBtn = findAll(progressBar, n => n.type === 'Button' && textOf(n) === '取消')[0]
  assert.ok(cancelAuthBtn, 'background MCP login renders cancel button')
  cancelAuthBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(slowLoginAborted, true, 'clicking 取消 aborts in-flight background MCP login')
  asyncTree = renderAsyncHub()
  assert.equal(findAll(asyncTree, n => String(n.props?.className || '').includes('kode-mcp-auth-progress')).length, 0, 'cancelling clears per-source loading bar')

  // (d) grok unknown + canLogin:true is authorized when user clicks 一键授权 (not silently skipped)
  const grokLogins = []
  customHubHandler = async body => {
    if (body?.action === 'mcp-status') {
      return { ok: true, status: 200, json: async () => ({ rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'unknown', canLogin: true }] }) }
    }
    if (body?.action === 'mcp-login') {
      grokLogins.push(body)
      return { ok: true, status: 200, json: async () => ({ partial: true, rows: [{ packageKey: body.packageKey, name: body.name, status: 'authorized' }] }) }
    }
    return null
  }
  scope.updateMcpStatusCache('local', {
    [scope.mcpStatusKey('global-first-src', 'p_claude')]: {
      busy: false,
      error: '',
      rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'unknown', canLogin: true }],
    },
  })
  asyncTree = renderAsyncHub()
  findAll(asyncTree, n => n.type === 'Button' && textOf(n) === '详情')[0].props.onClick()
  asyncTree = renderAsyncHub()
  const authAllBtn = findAll(asyncTree, n => String(n.props?.className || '').includes('kode-mcp-authorize-all'))[0]
  assert.ok(authAllBtn, 'unknown + canLogin:true shows 一键授权 button')
  await authAllBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(grokLogins.length, 1, 'user-triggered 一键授权 initiates login for grok unknown+canLogin:true')
  assert.equal(grokLogins[0].name, 'gongfeng')

  // (e) refreshDetailMcp 30s timeout settles mcpStatusCache busy:false instead of wedging
  customHubHandler = async (body, _targetHost, options) => {
    if (body?.action === 'mcp-status') {
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    return null
  }
  const detailTimeoutKey = scope.mcpStatusKey('global-first-src', 'p_claude')
  scope.updateMcpStatusCache('local', {})
  timeoutEntries.length = 0
  const renderDetailTimeout = () => expand(h(scope.KodeHubPage, {
    slots: {},
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
  }), 'hub-detail-timeout')
  let dtTree = renderDetailTimeout()
  const detailTimeoutBtn = findAll(dtTree, n => n.type === 'Button' && textOf(n) === '详情')[0]
  assert.ok(detailTimeoutBtn)
  detailTimeoutBtn.props.onClick()
  dtTree = renderDetailTimeout()
  await flushEffects()
  assert.equal(scope.mcpStatusCache.get('local')?.[detailTimeoutKey]?.busy, true, 'detail mcp-status starts busy')
  const timer30s = timeoutEntries.find(item => item.ms === 30000 && !item.cleared)
  assert.ok(timer30s, 'refreshDetailMcp schedules 30s AbortController timeout')
  timer30s.fn()
  await new Promise(r => setImmediate(r))
  const settledEntry = scope.mcpStatusCache.get('local')?.[detailTimeoutKey]
  assert.equal(settledEntry?.busy, false, 'timeout settles mcpStatusCache busy:false')
  assert.match(settledEntry?.error || '', /30 秒/)

  // (f) AgyMcpTerminal launches directly from KodeHubPage detail modal (no longer throws error)
  let detailRefreshedAfterClose = 0
  customHubHandler = async body => {
    if (body?.action === 'mcp-login') {
      return { ok: true, status: 200, json: async () => ({ interactive: { id: 'term-detail-1', plugin: 'global-first-src' } }) }
    }
    if (body?.action === 'mcp-status') {
      detailRefreshedAfterClose++
      return { ok: true, status: 200, json: async () => ({ rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'authorized' }] }) }
    }
    return null
  }
  scope.updateMcpStatusCache('local', {
    [detailTimeoutKey]: {
      busy: false,
      error: '',
      rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'interactive' }],
    },
  })
  dtTree = renderDetailTimeout()
  const agyTagBtn = findAll(dtTree, n => n.type === 'button' && n.props?.['data-status'] === 'interactive')[0]
  assert.ok(agyTagBtn, 'detail modal renders interactive agy MCP tag')
  await agyTagBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  dtTree = renderDetailTimeout()
  const detailAgyModal = findAll(dtTree, n => String(n.props?.className || '').includes('kode-agy-mcp-dialog'))[0]
  assert.ok(detailAgyModal, 'clicking interactive tag in detail modal directly launches AgyMcpTerminal')
  const detailDialogWhileAgyOpen = findAll(dtTree, n => String(n.props?.className || '').includes('kode-source-dialog'))[0]
  assert.equal(detailDialogWhileAgyOpen, undefined, 'detail modal temporarily hides while AgyMcpTerminal is open')
  const closeAgyBtn = findAll(detailAgyModal, n => n.type === 'Button' && textOf(n) === '关闭')[0]
  closeAgyBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.ok(detailRefreshedAfterClose >= 1, 'closing AgyMcpTerminal refreshes detail MCP status')
  customHubHandler = null

  // 11. MR-Review P2 fixes:
  // (P2-3) Legacy host returning 400 {"error":"Unknown bot action"} falls back from sync_bot_sessions to sync_main
  const legacySyncCalls = []
  customBotsHandler = async body => {
    legacySyncCalls.push(body)
    if (body?.action === 'sync_bot_sessions') {
      return { ok: false, status: 400, json: async () => ({ error: 'Unknown bot action' }) }
    }
    if (body?.action === 'sync_main') {
      return { ok: true, status: 200, json: async () => ({ bots: structuredClone(localBots), agents: agentsList, sessionId: body.session_id }) }
    }
    return null
  }
  const fallbackRes = await scope.reloadActiveBotSessions([localBots[0]], 'local')
  assert.equal(fallbackRes.ok.length, 1)
  assert.equal(fallbackRes.failed.length, 0)
  assert.deepEqual(legacySyncCalls.map(c => c.action), ['sync_bot_sessions', 'sync_main'])
  assert.equal(legacySyncCalls[1].reload_process, true)
  customBotsHandler = null

  // (P2-4) useHubData distinguishes pollMs > 0 vs pollMs = 0 consumers and recomputes min interval on mount/unmount
  {
    const hostKey = 'mixed-poll-host'
    scope.publishHubData(hostKey, { revision: 1, sources: [] })
    const mountHook = (id, pollMs) => {
      const slot = { deps: null, cleanup: null }
      const savedCurrent = current
      const savedEffectsLen = effects.length
      current = getHost(`mixed-poll-${id}`)
      current.cursor = 0
      scope.useHubData(hostKey, { load: true, pollMs })
      current = savedCurrent
      const added = effects.splice(savedEffectsLen)
      const cleanups = []
      for (const eff of added) {
        const ret = eff.fn()
        if (typeof ret === 'function') {
          eff.slot.cleanup = ret
          cleanups.push(ret)
        }
      }
      return () => { for (const fn of cleanups) fn() }
    }
    const unmountSlow = mountHook('slow', 8000)
    const unmountZero = mountHook('zero', 0)
    assert.equal(scope.hubPollers.get(hostKey).pollRefs, 1)
    assert.equal(scope.hubPollers.get(hostKey).pollMs, 8000)
    const unmountFast = mountHook('fast', 3000)
    assert.equal(scope.hubPollers.get(hostKey).pollRefs, 2)
    assert.equal(scope.hubPollers.get(hostKey).pollMs, 3000, 'uses smallest positive pollMs across consumers')
    unmountFast()
    assert.equal(scope.hubPollers.get(hostKey).pollRefs, 1)
    assert.equal(scope.hubPollers.get(hostKey).pollMs, 8000, 'recomputes interval back to 8000ms when faster consumer unmounts')
    unmountSlow()
    assert.equal(scope.hubPollers.get(hostKey).pollRefs, 0)
    assert.equal(scope.hubPollers.get(hostKey).timer, null, 'clears timer when only pollMs=0 consumers remain')
    unmountZero()
    assert.equal(scope.hubPollers.has(hostKey), false, 'removes poller when all consumers unmount')
  }

  // (P2-5) Queued background sync -> direct 一键授权 -> cancel preserves single controller ownership
  {
    const secondSource = structuredClone(hubByHost.local.sources[0])
    secondSource.id = 'queued-src'
    secondSource.packages = [structuredClone(hubByHost.local.sources[0].packages[0])]
    secondSource.packages[0].key = 'pkg-queued'
    secondSource.packages[0].path = 'pkg-queued'
    secondSource.packages[0].name = 'QueuedPkg'
    secondSource.packages[0].displayName = 'QueuedPkg'
    const twoSourceHub = structuredClone(hubByHost.local)
    twoSourceHub.sources = [structuredClone(hubByHost.local.sources[0]), secondSource]
    scope.publishHubData('local', twoSourceHub)

    let releaseFirstLogin
    const queuedSrcCalls = []
    customHubHandler = async (body, _targetHost, options) => {
      if (body?.action === 'sync-source' || body?.action === 'set-package-enabled') {
        return { ok: true, status: 200, json: async () => structuredClone(twoSourceHub) }
      }
      if (body?.action === 'mcp-status') {
        if (body.id === 'queued-src') queuedSrcCalls.push(body)
        return { ok: true, status: 200, json: async () => ({ rows: [{ packageKey: body.id === 'queued-src' ? 'pkg-queued' : 'pkg-global', name: 'gongfeng', status: 'login-required' }] }) }
      }
      if (body?.action === 'mcp-login') {
        if (body.id === 'queued-src') queuedSrcCalls.push(body)
        if (body.id === 'global-first-src') {
          return new Promise((resolve, reject) => {
            releaseFirstLogin = () => resolve({ ok: true, status: 200, json: async () => ({ partial: true, rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'authorized' }] }) })
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        return { ok: true, status: 200, json: async () => ({ partial: true, rows: [{ packageKey: 'pkg-queued', name: 'gongfeng', status: 'authorized' }] }) }
      }
      return null
    }
    const renderRace = () => expand(h(scope.HubSettings, {
      host: 'local',
      hosts: [{ id: 'local', name: '此计算机' }],
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
      slots: {},
      embedded: true,
      bots: localBots,
      botAgents: agentsList,
    }), 'hub-queue-race')
    let raceTree = renderRace()
    await flushEffects()
    queuedSrcCalls.length = 0
    // 1. Trigger sync on source 1 (occupies queue)
    const syncBtns = findAll(raceTree, n => n.type === 'Button' && textOf(n) === '同步')
    await syncBtns[0].props.onClick()
    await new Promise(r => setImmediate(r))
    raceTree = renderRace()
    // 2. Trigger set-package-enabled on queued-src/pkg-queued (queued behind source 1 with package-level bulkKey)
    const detailBtns = findAll(raceTree, n => n.type === 'Button' && textOf(n) === '详情')
    detailBtns[1].props.onClick()
    raceTree = renderRace()
    const pkgSwitch = findAll(raceTree, n => n.type === 'input' && n.props?.role === 'switch')[0]
    assert.ok(pkgSwitch)
    await pkgSwitch.props.onChange({ target: { checked: true } })
    await new Promise(r => setImmediate(r))
    raceTree = renderRace()
    // 3. While queued, directly invoke the 一键授权 button handler on the SAME packageKey
    const previewNode = findAll(raceTree, n => String(n.props?.className || '').includes('kode-mcp-authorize-all'))[0]
    assert.ok(previewNode, 'queued package renders authorize button in preview')
    assert.equal(previewNode.props.disabled, true, 'authorize button is disabled while queued')
    await previewNode.props.onClick()
    await new Promise(r => setImmediate(r))
    assert.equal(queuedSrcCalls.length, 0, 'direct authorizeMcp during queued state must NOT start a second run or overwrite controller')
    // 4. Cancel while queued -> must abort the queued controller cleanly
    const cancelModalBtn = findAll(raceTree, n => String(n.props?.className || '').includes('kode-mcp-authorize-cancel'))[0]
    assert.ok(cancelModalBtn, 'queued package renders cancel button in preview')
    cancelModalBtn.props.onClick()
    await new Promise(r => setImmediate(r))
    // 5. Finish source 1 -> cancelled queued-src must NOT execute mcp-status/mcp-login
    releaseFirstLogin?.()
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    assert.equal(queuedSrcCalls.length, 0, 'cancelled queued package never executes after predecessor completes')
    customHubHandler = null
    scope.publishHubData('local', structuredClone(hubByHost.local))
  }

  // (P2-7) loginDetailMcp aborts on host switch, closes orphaned terminal on old host, and does not pollute new host state
  {
    let resolveDelayedLogin
    let loginSignalAborted = false
    const terminalCloses = []
    customHubHandler = async (body, targetHost, options) => {
      if (body?.action === 'mcp-login' && targetHost === 'local') {
        options?.signal?.addEventListener('abort', () => { loginSignalAborted = true }, { once: true })
        return new Promise(resolve => {
          resolveDelayedLogin = () => resolve({ ok: true, status: 200, json: async () => ({ interactive: { id: 'orphan-term-local', plugin: 'global-first-src' } }) })
        })
      }
      if (body?.action === 'mcp-terminal-close') {
        terminalCloses.push({ host: targetHost, terminalId: body.terminalId })
        return { ok: true, status: 200, json: async () => ({ closed: true }) }
      }
      return null
    }
    scope.updateMcpStatusCache('local', {
      [detailTimeoutKey]: {
        busy: false,
        error: '',
        rows: [{ packageKey: 'pkg-global', name: 'gongfeng', status: 'interactive' }],
      },
    })
    const renderHostSwitch = () => expand(h(scope.KodeHubPage, {
      slots: {},
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    }), 'hub-login-host-switch')
    let hsTree = renderHostSwitch()
    await flushEffects()
    findAll(hsTree, n => n.type === 'Button' && textOf(n) === '详情')[0].props.onClick()
    hsTree = renderHostSwitch()
    const tagBtn = findAll(hsTree, n => n.type === 'button' && n.props?.['data-status'] === 'interactive')[0]
    assert.ok(tagBtn)
    const loginPromise = tagBtn.props.onClick()
    await new Promise(r => setImmediate(r))
    // Switch host from local -> ssh-dev while local login is still in flight
    hsTree = renderHostSwitch()
    const hostPicker = findAll(hsTree, n => n.type === 'SelectField' && n.props?.label === '主机')[0]
    hostPicker.props.onChange('ssh-dev')
    hsTree = renderHostSwitch()
    await flushEffects()
    assert.equal(loginSignalAborted, true, 'switching hosts aborts in-flight loginDetailMcp AbortController')
    // Delayed response from old host resolves AFTER host switch
    resolveDelayedLogin()
    await loginPromise
    await new Promise(r => setImmediate(r))
    hsTree = renderHostSwitch()
    assert.equal(findAll(hsTree, n => String(n.props?.className || '').includes('kode-agy-mcp-dialog')).length, 0, 'stale login response from old host must NOT open AgyMcpTerminal on new host')
    assert.deepEqual(terminalCloses, [{ host: 'local', terminalId: 'orphan-term-local' }], 'orphaned interactive terminal is closed on originating host')
    customHubHandler = null
  }
})

test('agent-hub-api and agent-runtime avoid global catalog clears on no-op/scoped edits and accurately mark running main+child sessions stale', async () => {
  const beforeHub = {
    revision: 1,
    sources: [{
      id: 'suite',
      release: 'r1',
      targets: ['claude'],
      packages: [{
        key: 'pkg-a',
        enabled: true,
        scope: 'bots',
        botIds: ['bot-a', 'bot-b'],
        inheritToChildren: false,
        installScope: { mode: 'selected', botIds: ['bot-a', 'bot-b'], inheritToChildren: false },
        mcp: [{ name: 'tapd_taihu', type: 'http', url: 'https://mcp.example/tapd' }],
      }],
    }],
  }

  // 1. No-op scope / note change produces empty invalidation plan.
  const sameAfter = structuredClone(beforeHub)
  sameAfter.sources[0].note = 'updated note'
  assert.deepEqual(computeExtensionInvalidation(beforeHub, sameAfter, { action: 'set-package-scope', id: 'suite', packageKey: 'pkg-a' }), [])

  // 2. Revoking bot-b while keeping bot-a invalidates ONLY bot-b (never bot-a or global).
  const revokedAfter = structuredClone(beforeHub)
  revokedAfter.sources[0].packages[0].botIds = ['bot-a']
  revokedAfter.sources[0].packages[0].installScope.botIds = ['bot-a']
  const revokePlans = computeExtensionInvalidation(beforeHub, revokedAfter, { action: 'set-package-scope', id: 'suite', packageKey: 'pkg-a' })
  assert.equal(revokePlans.length, 1)
  assert.deepEqual([...revokePlans[0].owners], ['bot-b'])
  assert.equal(revokePlans[0].childOnly, false)

  // 3. Toggling inheritToChildren only invalidates child sessions of kept bots.
  const inheritAfter = structuredClone(beforeHub)
  inheritAfter.sources[0].packages[0].inheritToChildren = true
  inheritAfter.sources[0].packages[0].installScope.inheritToChildren = true
  const inheritPlans = computeExtensionInvalidation(beforeHub, inheritAfter, { action: 'set-package-scope', id: 'suite', packageKey: 'pkg-a' })
  assert.equal(inheritPlans.length, 1)
  assert.deepEqual([...inheritPlans[0].owners], ['bot-a', 'bot-b'])
  assert.equal(inheritPlans[0].childOnly, true)

  // 4. End-to-end AgentRuntimeAdapter.invalidateExtensions keeps global model catalogs intact and marks running main+child sessions stale.
  const adapter = new AgentRuntimeAdapter({}, {})
  const globalCommands = new Map([['/cwd', ['cmd']]])
  adapter.catalogs.set('kode-agent-claude:rev:1:', { readyModels: [{ id: 'sonnet' }], commands: globalCommands })
  adapter.catalogs.set('kode-agent-claude:rev:1:bot-b:main:0:', { readyModels: [{ id: 'sonnet' }], commands: new Map() })
  adapter.catalogs.set('kode-agent-claude:rev:1:bot-a:main:0:', { readyModels: [{ id: 'sonnet' }], commands: new Map() })
  adapter.diskCatalog.set('kode-agent-claude:rev:1:', { models: [{ id: 'sonnet' }], savedAt: Date.now() })
  adapter.catalogFailures.set('kode-agent-other', { error: new Error('offline'), at: Date.now() })

  const closed = []
  adapter.live.set('bot-b-main-busy', { profile: { botContext: { botId: 'bot-b', child: false } }, close: () => closed.push('bot-b-main-busy') })
  adapter.live.set('bot-b-child-busy', { profile: { botContext: { botId: 'bot-b', child: true } }, close: () => closed.push('bot-b-child-busy') })
  adapter.live.set('bot-b-child-idle', { profile: { botContext: { botId: 'bot-b', child: true } }, close: () => closed.push('bot-b-child-idle') })
  adapter.live.set('bot-a-main-idle', { profile: { botContext: { botId: 'bot-a', child: false } }, close: () => closed.push('bot-a-main-idle') })
  adapter.live.set('ordinary-idle', { profile: {}, close: () => closed.push('ordinary-idle') })
  adapter.busy.add('bot-b-main-busy')
  adapter.busy.add('bot-b-child-busy')

  let syncedRev = null
  adapter.syncExtensionRevision = rev => { syncedRev = rev }

  let currentHub = structuredClone(beforeHub)
  const apiHub = {
    read: async () => structuredClone(currentHub),
    change: async input => {
      if (input.action === 'set-package-scope' && input.botIds?.includes('bot-a') && !input.botIds?.includes('bot-b')) {
        currentHub = structuredClone(revokedAfter)
        currentHub.revision = 2
      }
      return structuredClone(currentHub)
    },
  }
  let apiHandler
  registerAgentHubApi(
    {
      webServer: { register: route => { apiHandler = route.handler; return () => {} } },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    },
    { hub: apiHub, backend: { call: async () => ({}) }, service: { profiles: { list: () => [] }, adapter } },
  )
  const postHub = async body => {
    const req = { method: 'POST', url: '/api/kode/agent-hub', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield JSON.stringify(body) } }
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.body = JSON.parse(text) } }
    await apiHandler(req, res)
    return res
  }

  // No-op call must leave everything untouched.
  await postHub({ action: 'set-package-scope', id: 'suite', packageKey: 'pkg-a', scope: 'bots', botIds: ['bot-a', 'bot-b'], inheritToChildren: false })
  assert.deepEqual(closed, [])
  assert.equal(adapter.catalogs.size, 3)
  assert.equal(adapter.diskCatalog.size, 1)

  // Revoking bot-b closes bot-b idle child, marks bot-b busy main + busy child stale, and preserves global & bot-a catalogs + idle CLIs.
  await postHub({ action: 'set-package-scope', id: 'suite', packageKey: 'pkg-a', scope: 'bots', botIds: ['bot-a'], inheritToChildren: false })
  assert.deepEqual(closed, ['bot-b-child-idle'])
  assert.equal(adapter.live.get('bot-b-main-busy').extensionsStale, true)
  assert.equal(adapter.live.get('bot-b-child-busy').extensionsStale, true)
  assert.ok(!adapter.live.get('bot-a-main-idle').extensionsStale)
  assert.ok(!adapter.live.get('ordinary-idle').extensionsStale)
  assert.equal(adapter.catalogs.has('kode-agent-claude:rev:1:'), true, 'global model catalog preserved')
  assert.equal(adapter.catalogs.has('kode-agent-claude:rev:1:bot-a:main:0:'), true, 'unrelated bot catalog preserved')
  assert.equal(adapter.catalogs.has('kode-agent-claude:rev:1:bot-b:main:0:'), false, 'revoked bot catalog evicted')
  assert.equal(adapter.diskCatalog.size, 1, 'disk model catalog preserved')
  assert.equal(adapter.catalogFailures.size, 1, 'catalogFailures preserved')
  assert.equal(syncedRev, 2, 'host extensionRevision synced to avoid delayed global wipe')

  // (P2-2) When hub.read() fails before a successful install/revocation write, conservatively invalidate all extensions
  assert.deepEqual(
    computeExtensionInvalidation(undefined, revokedAfter, { action: 'remove-source', id: 'suite' }),
    [{ owners: null, childOnly: false }],
    'missing beforeHub conservatively falls back to full invalidation',
  )
  const failReadClosed = []
  const failReadAdapter = new AgentRuntimeAdapter({}, {})
  failReadAdapter.live.set('bot-a-idle', { profile: { botContext: { botId: 'bot-a', child: false } }, close: () => failReadClosed.push('bot-a-idle') })
  failReadAdapter.live.set('bot-b-busy', { profile: { botContext: { botId: 'bot-b', child: true } }, close: () => failReadClosed.push('bot-b-busy') })
  failReadAdapter.busy.add('bot-b-busy')
  let failReadHandler
  registerAgentHubApi(
    {
      webServer: { register: route => { failReadHandler = route.handler; return () => {} } },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    },
    {
      hub: {
        read: async () => { throw new Error('transient read error') },
        change: async () => ({ revision: 3, sources: [] }),
      },
      backend: { call: async () => ({}) },
      service: { profiles: { list: () => [] }, adapter: failReadAdapter },
    },
  )
  const failReadReq = { method: 'POST', url: '/api/kode/agent-hub', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield JSON.stringify({ action: 'remove-source', id: 'suite' }) } }
  const failReadRes = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.body = JSON.parse(text) } }
  await failReadHandler(failReadReq, failReadRes)
  assert.deepEqual(failReadClosed, ['bot-a-idle'], 'pre-change hub.read() failure triggers conservative full invalidation on idle sessions')
  assert.equal(failReadAdapter.live.get('bot-b-busy').extensionsStale, true, 'pre-change hub.read() failure marks busy sessions stale')
})

test('real Bridge releases mount partner capabilities without a native plugin registry', { skip: !process.env.KODE_TEST_BACKEND_URL }, async t => {
  const { BackendClient } = await import('../src/backend-client.js')
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'kode-scoped-plugin-backend-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const backend = new BackendClient(process.env.KODE_TEST_BACKEND_URL, (await readFile(process.env.KODE_TEST_TOKEN_FILE, 'utf8')).trim())
  const botsPath = '/api/v1/messaging/workbench/bots'
  const roster = await backend.call(botsPath, { action: 'upsert', bot: { name: 'Scoped plugin fixture', backend_key: 'claude' } })
  const bot = roster.bots.find(row => row.name === 'Scoped plugin fixture')
  t.after(() => backend.call(botsPath, { action: 'delete', id: bot.id }))
  await mkdir(join(root, '.claude-plugin'))
  await writeFile(join(root, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'fixture' }))
  await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { private_server: { command: process.execPath } } }))
  await writeFile(join(root, 'SKILL.md'), '---\nname: fixture\ndescription: Private skill\n---\nFixture')
  const hub = new ExtensionHub(backend)
  const id = 'scoped-plugin-fixture'
  await hub.change({ action: 'save-source', source: { id, kind: 'local', location: root, targets: ['dsh'],
    installScope: { mode: 'selected', botIds: [bot.id], inheritToChildren: false } } })
  t.after(() => hub.change({ action: 'remove-source', id }))
  const snapshot = await hub.change({ action: 'sync-source', id })
  assert.match(snapshot.sources.find(row => row.id === id).releaseRoot, /releases.*package$/)
  const profile = { id: 'future-backend', type: 'custom', protocol: 'acp', env: { CLAUDE_CONFIG_DIR: join(root, 'native') } }
  const main = await hub.nativeProfile(profile, { botId: bot.id })
  assert.deepEqual(main.env, profile.env)
  assert.ok(main.botCapabilities.servers.has('private_server'))
  assert.equal(main.botCapabilities.skills.size, 1)
  assert.equal((await hub.nativeProfile(profile, { botId: bot.id, child: true })).botCapabilities.servers.size, 0)
  assert.equal((await hub.nativeProfile(profile)).botCapabilities, undefined)
  await hub.change({ action: 'set-source-scope', id, mode: 'selected', botIds: [] })
  assert.equal((await hub.nativeProfile(profile, { botId: bot.id })).botCapabilities.servers.size, 0)
})
