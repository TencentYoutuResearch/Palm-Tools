import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import vm from 'node:vm'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { AgentProfiles, profileRoute } from '../src/agent-profiles.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { registerAgentApi } from '../src/agent-api.js'
import { readCachedModelSelection } from '../src/model-selection-cache.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createTestSession } from './session-fixture.js'

const GLOBAL_DEFAULT = { provider: 'deepseek-official', model: 'deepseek-flash' }
const SAVED = { provider: 'kode-agent-native', model: 'remembered-model', reasoningEffort: 'high' }
const MODELS = [{ id: 'remembered-model', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' }]

/** A cold start where the session's projection is not published yet: no live
 *  Agent, no cold directory row, no native CLI probe. */
async function harness({ live = false, hidden = true, cached = true, stale = false, coldRow = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kode-model-restore-'))
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'native', name: 'Native', type: 'dsh' }])
  const session = createTestSession('conversation')
  let handler, statCalls = 0, cachedSnapshots = 0, probes = 0
  const agent = { id: 'conversation', status: 'idle', session, selectModel: () => ({ selected: SAVED }) }
  const services = {
    sessionController: { list: async () => assert.fail('a selection must not read the whole session directory'), listState: { summaryFor: () => undefined, summarizeCold: () => coldRow ? { sessionId: 'conversation', cwd: root, blank: false, projections: { values: { modelSelection: { next: SAVED } } } } : undefined } },
    remoteAccess: { allows: () => !hidden },
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async id => {
      statCalls++
      return cached ? { header: { id, cwd: root, formatVersion: 4, createdAt: 1, isSeeded: false } } : undefined
    } },
    sessionProjectionCache: { cachedSnapshot: (header, keys) => {
      cachedSnapshots++
      assert.deepEqual([...keys], ['modelSelection'], 'only the one-session selection checkpoint is read')
      assert.equal(header.id, 'conversation')
      return cached ? { values: { modelSelection: { lastUsed: SAVED, next: SAVED, ...(stale ? { savedAt: 1 } : {}) } } } : undefined
    } },
  }
  const ctx = {
    get: name => services[name],
    webServer: { register: route => { handler = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agents: { get: () => live ? agent : undefined },
    agentDefaultModel: { currentSelection: () => GLOBAL_DEFAULT },
    sessionProjections: { stateOf: () => ({ lastUsed: null, pending: null }) },
    sessionController: services.sessionController,
  }
  const service = {
    profiles,
    adapter: { warmModels: async () => MODELS, listModels: async () => { probes++; return MODELS } },
  }
  registerAgentApi(ctx, service)
  const server = http.createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${server.address().port}/api/kode/agents`
  return {
    get: async (query = '') => (await fetch(endpoint + query)).json(),
    post: async body => (await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(),
    statCalls: () => statCalls, cachedSnapshots: () => cachedSnapshots, probes: () => probes,
    close: () => server.close(),
  }
}

test('a hidden cold conversation restores its durable model without a directory read or probe', async () => {
  const h = await harness()
  try {
    const started = performance.now()
    const value = await h.get('?session_id=conversation')
    assert.ok(performance.now() - started < 250, 'the checkpoint is an on-demand local read')
    assert.deepEqual(value.selection, SAVED)
    assert.equal(value.modelsPending, undefined, 'the warm catalog is still served immediately')
    assert.equal(h.probes(), 0, 'restoring a choice never starts a native CLI')
    assert.equal(h.statCalls(), 1)
    assert.equal(h.cachedSnapshots(), 1)
  } finally { h.close() }
})

test('a live Agent with an empty projection falls back to the durable checkpoint after restart', async () => {
  const h = await harness({ live: true })
  try {
    const value = await h.get('?session_id=conversation')
    assert.deepEqual(value.selection, SAVED)
    assert.equal(h.statCalls(), 1)
    assert.equal(h.probes(), 0)
  } finally { h.close() }
})

test('the catalog cache has no choice to merge and the checkpoint has no TTL', async () => {
  const visible = await harness({ hidden: false, coldRow: true })
  try {
    assert.deepEqual((await visible.get('?session_id=conversation')).selection, SAVED, 'a visible cold row wins over a journal')
    assert.equal(visible.cachedSnapshots(), 0, 'no extra checkpoint read when the directory row is there')
  } finally { visible.close() }
  const stale = await harness({ hidden: true, stale: true })
  try {
    // A 24h catalog TTL / savedAt merge must never expire or overwrite a choice.
    const value = await stale.get('?session_id=conversation')
    assert.deepEqual(value.selection, SAVED)
    assert.equal(stale.statCalls(), 1, 'one bounded on-demand stat')
    assert.equal(value.selection.model, 'remembered-model')
  } finally { stale.close() }
  const missing = await readCachedModelSelection({ get: () => undefined }, 'conversation')
  assert.equal(missing, undefined, 'a Host without a projection cache stays on the old path')
})

test('without any checkpoint the home picker keeps its global default', async () => {
  const h = await harness({ cached: false })
  try {
    const value = await h.get()
    assert.deepEqual(value.selection, GLOBAL_DEFAULT)
    assert.equal(h.statCalls(), 0)
  } finally { h.close() }
})

const clientSource = await readAgentClientSource()
const memorySource = await readFile(new URL('../src/agent-client/model-selection-memory.js', import.meta.url), 'utf8')
const directorySource = clientSource.slice(clientSource.indexOf('  const API = '), clientSource.indexOf('  const catalogBlank'))

/** Evaluate the classic-script memory journal and the directory factory slice
 *  in one scope, with an in-memory localStorage and manually driven timers. */
function clientFixture(storageData = {}) {
  const store = new Map(Object.entries(storageData))
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
  const timers = new Map(), intervals = new Map(), responses = [], calls = []
  let timerId = 0
  let metadata = { selection: { ...GLOBAL_DEFAULT }, models: MODELS, selectedProfileId: 'native', partial: true }
  const scope = {
    localStorage: storage, console,
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id },
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id },
    clearInterval: id => intervals.delete(id),
    performance, Date, JSON, Math, Promise, Object, Array, Set, WeakMap, Number, String, Boolean, Error,
    fetch: async (url, options) => {
      calls.push({ url, options })
      const body = options?.body ? JSON.parse(options.body) : null
      if (body) return { ok: true, json: async () => ({ selected: body }) }
      const value = String(url).includes('metadata=1') ? metadata : (responses.shift() ?? metadata)
      return { ok: true, json: async () => value }
    },
    markDshStartup: () => {},
    parseHostJson: async response => response.json(),
  }
  vm.runInNewContext(memorySource + '\n' + directorySource, scope)
  return {
    scope, storage, calls, timers,
    setMetadata: value => { metadata = value },
    enqueue: value => responses.push(value),
    fireTimers: async () => {
      for (const [id, timer] of [...timers]) { timers.delete(id); await timer.fn() }
    },
    timerDelays: () => [...timers.values()].map(timer => timer.ms),
    intervals: () => [...intervals.values()],
  }
}

test('the client journal isolates choices by host, Agent and conversation', () => {
  const f = clientFixture()
  const s = f.scope
  s.saveKodeModelSelection('local', 'session-a', 'agent-a', { provider: 'kode-agent-agent-a', model: 'model-a' })
  s.saveKodeModelSelection('local', 'session-b', 'agent-b', { provider: 'kode-agent-agent-b', model: 'model-b' })
  s.saveKodeModelSelection('ssh-host', 'session-a', 'agent-a', { provider: 'kode-agent-agent-a', model: 'remote-model' })
  assert.equal(s.readKodeModelSelection('local', 'session-a', 'agent-a').model, 'model-a')
  assert.equal(s.readKodeModelSelection('local', 'session-b', 'agent-b').model, 'model-b')
  assert.equal(s.readKodeModelSelection('ssh-host', 'session-a', 'agent-a').model, 'remote-model')
  assert.equal(s.readKodeModelSelection('local', 'session-new', 'agent-b').model, 'model-b', 'a new conversation inherits its own Agent only')
  assert.equal(s.readKodeModelSelection('local', 'session-new', 'agent-c'), null)
  assert.equal(s.readKodeModelSelection('local', 'session-b', 'agent-a').model, 'model-a', 'only that Agent\'s last model is inherited')
  assert.equal(s.readKodeModelSelection('local', 'session-new', 'agent-c'), null)
  s.forgetKodeModelSelection('local', 'session-a')
  assert.equal(s.readKodeModelSelection('local', 'session-a', 'agent-a').model, 'model-a', 'the profile choice remains')
  // Another owner view chose a model between our first read and this write.
  f.storage.setItem('kode.model-selection:v1', JSON.stringify({
    ...JSON.parse(f.storage.getItem('kode.model-selection:v1')),
    'local:session:session-c': { provider: 'kode-agent-agent-c', model: 'model-c', at: Date.now() },
  }))
  s.saveKodeModelSelection('local', 'session-a', 'agent-a', { provider: 'kode-agent-agent-a', model: 'model-a2' })
  const rows = JSON.parse(f.storage.getItem('kode.model-selection:v1'))
  assert.equal(rows['local:session:session-c'].model, 'model-c', 'a stale cached read never clobbers another view')
  assert.equal(rows['local:session:session-a'].model, 'model-a2')
})

test('a partial first view never falls back to the default model and confirms in the background', async () => {
  const key = 'kode.model-selection:v1'
  const f = clientFixture({ [key]: JSON.stringify({ 'local:session:conversation': { provider: 'kode-agent-native', model: 'remembered-model', reasoningEffort: 'high', at: Date.now() } }) })
  const store = f.scope.directory('conversation')
  const started = performance.now()
  await store.load()
  assert.ok(performance.now() - started < 50, 'the journal is read synchronously, no startup await')
  assert.deepEqual({ ...store.getSnapshot().data.selection }, { provider: 'kode-agent-native', model: 'remembered-model', reasoningEffort: 'high' })
  assert.equal(store.getSnapshot().data.partial, true, 'the partial roster still paints')
  assert.equal(f.calls.length, 1, 'the first paint uses the existing metadata request')
  assert.deepEqual(f.timerDelays(), [1200], 'confirmation is a bounded background refresh')
  assert.equal(f.intervals().length, 0, 'a complete catalog needs no modelsPending poll')
  f.enqueue({ selection: { ...SAVED }, models: MODELS, selectedProfileId: 'native' })
  await f.fireTimers()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.deepEqual({ ...store.getSnapshot().data.selection }, SAVED, 'the Host later replaces the journal with its authoritative choice')
})

test('choosing a model writes the journal and never persists a failed selection', async () => {
  const f = clientFixture()
  const store = f.scope.directory('conversation')
  await store.operate({ action: 'select', sessionId: 'conversation', profileId: 'native', model: 'remembered-model', reasoningEffort: 'high' })
  const rows = JSON.parse(f.storage.getItem('kode.model-selection:v1'))
  assert.ok(Number.isFinite(rows['local:session:conversation'].at))
  assert.equal(rows['local:session:conversation'].model, 'remembered-model')
  assert.equal(rows['local:profile:native'].provider, 'kode-agent-native')
  assert.equal(f.scope.readKodeModelSelection('local', 'conversation', 'native').reasoningEffort, 'high')
  // An explicit `default` is authoritative: another conversation's model is not inherited.
  f.setMetadata({ selection: { provider: 'kode-agent-native', model: 'default' }, models: MODELS, selectedProfileId: 'native' })
  const other = f.scope.directory('other-conversation')
  await other.load()
  assert.equal(other.getSnapshot().data.selection.model, 'default')
})

test('a stale catalog tmp merge does not overwrite a newer model choice', async () => {
  const key = 'kode.model-selection:v1'
  const f = clientFixture({ [key]: JSON.stringify({ 'local:session:conversation': { provider: 'kode-agent-native', model: 'newer-model', at: Date.now() } }) })
  const root = await mkdtemp(join(tmpdir(), 'kode-catalog-merge-'))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([{ id: 'native', name: 'Native', type: 'dsh' }])
  const adapter = new AgentRuntimeAdapter({}, profiles, {})
  const family = adapter.catalogKey(profileRoute('native'), profiles.get('native'), 0, 'hint-A')
  await adapter.mergeDiskEntries({ version: 1, entries: { [family]: { models: [{ id: 'stale-model' }], savedAt: Date.now() - 1000 } } })
  await adapter.mergeDiskEntries({ version: 1, entries: { [family]: { models: [{ id: 'stale-model' }], savedAt: Date.now() - 23 * 3600_000 } } })
  assert.deepEqual(Object.keys(adapter.diskCatalog.get(family)).filter(field => ['selection', 'model', 'provider'].includes(field)), [], 'only catalogs live in the family cache')
  assert.equal(f.scope.readKodeModelSelection('local', 'conversation', 'native').model, 'newer-model', 'choices and catalogs are separate stores')
})

test('the classic combo can be re-evaluated with the selection journal in scope', () => {
  const context = vm.createContext({ window: { __ModuleLoader__: { load() {} } }, console })
  vm.runInContext(clientSource, context)
  vm.runInContext(clientSource, context)
  assert.equal(context.KODE_MODEL_SELECTION_KEY, 'kode.model-selection:v1')
  assert.equal(typeof context.readKodeModelSelection, 'function')
})
