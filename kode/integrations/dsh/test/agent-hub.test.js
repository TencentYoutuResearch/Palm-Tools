import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { ExtensionHub, HUB_PATH } from '../src/extension-hub.js'
import { withNativePlugins } from '../src/native-extensions.js'
import { goalSnapshot, registerAgentHubApi } from '../src/agent-hub-api.js'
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
      const out = node.type(node.props ?? {})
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
  const openedHubTargets = []

  const scope = {
    React: { Fragment: 'fragment', ...hooks },
    ...hooks,
    h, kodeT,
    AbortController, AbortSignal, URLSearchParams, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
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
    openHubPage: target => openedHubTargets.push(target),
    openSettings: () => {},
    Button: 'Button', Modal: 'Modal', Failure: 'Failure', SelectField: 'SelectField', SettingsTag: 'SettingsTag', SettingsTitle: 'SettingsTitle',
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
    hostSettingsSrc.slice(hostSettingsSrc.indexOf('  function IntegrationSettingsBody('), hostSettingsSrc.indexOf('  function MemoryApprovalRow(')),
    'Object.assign(globalThis, { publishHubData, normalizePluginScope, computeCapabilityConflicts, sourceMcpProfilesForScope, buildHubCapabilities, writePackageScope, KodeHubPage, HubSummaryCard, IntegrationSettingsBody, SourcePreview, rememberedScopeBots })',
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

  // 2. Render KodeHubPage: verify isolation strip, 3 tabs, inheritToChildren default OFF, conflict banner
  const renderPage = () => expand(h(scope.KodeHubPage, { slots: {}, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } }))
  let tree = renderPage()
  const pageText = textOf(tree)
  assert.match(pageText, /普通工作区只加载全局能力，不加载伙伴专属插件/)
  assert.match(pageText, /已安装与分配/)
  assert.match(pageText, /SkillHub 市场/)
  assert.match(pageText, /插件来源/)
  assert.match(pageText, /同名技能冲突/)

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

  // Active partner session reload notice appears and triggers sync_main with reload_process: true
  tree = renderPage()
  const reloadBtn = findAll(tree, n => n.type === 'Button' && textOf(n) === '重载会话进程')[0]
  assert.ok(reloadBtn, 'active partner session change renders 重载会话进程 button')
  await reloadBtn.props.onClick()
  await new Promise(r => setImmediate(r))
  assert.equal(botRequests.at(-1).action, 'sync_main')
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

  // 7. HubSummaryCard opens Hub page
  const summaryTree = expand(h(scope.HubSummaryCard, { host: 'local', hosts: [{ id: 'local', name: '此计算机' }], slots: {} }), 'summary')
  const openHubBtn = findAll(summaryTree, n => n.type === 'Button' && textOf(n).includes('打开插件与技能中心'))[0]
  assert.ok(openHubBtn)
  openHubBtn.props.onClick()
  assert.deepEqual({ ...openedHubTargets.at(-1) }, { tab: 'installed', host: 'local' })
})
