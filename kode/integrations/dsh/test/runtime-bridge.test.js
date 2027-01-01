import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, stat as fsStat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { RuntimeBridge, projectSessionEvent, permissionSnapshot, dshUsage } from '../src/runtime-bridge.js'
import { BackendClient } from '../src/backend-client.js'
import { BackendAgentProfiles } from '../src/backend-state.js'
import { isolatedHub } from './support/isolated-hub.js'
import { registerAgentHubApi } from '../src/agent-hub-api.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { format } from 'node:util'
import { tmpdir } from 'node:os'

test('lists model efforts and projects an effort-only switch before the next turn', async () => {
  const profile = { id: 'fixture', defaultModel: 'm', defaultReasoningEffort: 'low' }
  const reasoningEfforts = [
    { id: 'low', name: 'Low' },
    { id: 'high', label: 'High', description: 'More reasoning' },
  ]
  const model = { id: 'm', name: 'Model', reasoningEfforts, defaultReasoningEffort: 'low' }
  let next, flushed = false
  const agent = {
    session: { requestHeader: () => ({ config: { model: 'm', reasoningEffort: 'low' } }), header: {} },
    selectModel: selection => { next = selection; return { selected: selection } },
    ctx: {
      sessionProjections: { stateOf: () => ({ next }) },
      sessions: { flush: async () => { flushed = true } },
    },
  }
  const services = {
    kodeAgents: {
      profiles: { list: () => [profile], binding: () => ({ profile }) },
      adapter: { listModels: async () => [model] },
    },
    sessionController: { resolveAgent: async () => ({ agent }) },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, {})
  const result = await bridge.execute({ kind: 'models', payload: { backend_key: 'dsh:fixture' } })
  assert.deepEqual(result.models, [{
    id: 'm', label: 'Model', is_default: true,
    reasoning_efforts: reasoningEfforts, default_reasoning_effort: 'low',
  }])
  await bridge.execute({
    id: 'effort-switch', kind: 'model', session_id: 's', payload: { model: 'm', reasoning_effort: 'high' },
  }, { deferPublish: true })
  assert.equal(bridge.dirtyIds.has('s'), true)
  assert.equal(flushed, true)
  assert.equal(next.reasoningEffort, 'high')
  assert.deepEqual(bridge.extra.get('s')[0].payload, { model: 'm', reasoning_effort: 'high' })
  assert.equal(bridge.projection({ sessionId: 's' }, agent).reasoning_effort, 'high')
})

test('mobile input follows the host busy-send setting and only steers a running, capable agent', async () => {
  const profile = { id: 'codex-main', type: 'codex' }
  const agent = {
    id: 'session-1',
    status: 'running',
    options: { provider: 'kode-agent-codex-main' },
    session: { header: { cwd: '/tmp' }, requestHeader: () => ({ config: {} }), snapshotEvents: () => [] },
    ctx: { sessionProjections: { stateOf: () => undefined } },
  }
  const prompts = []
  const services = {
    kodeAgents: {
      profiles: { list: () => [profile], binding: () => ({ profile }) },
      adapter: { supportsSteering: candidate => candidate.id === 'session-1' },
    },
    agents: { get: id => id === 'session-1' ? agent : undefined },
    sessionController: { prompt: async request => { prompts.push(request); return { accepted: true } } },
    settings: { describe: () => [{ ns: 'ui-conversation', value: { busyEnter: 'steer' } }] },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, {})

  assert.deepEqual(
    await bridge.execute({ id: 'steer-default', session_id: 'session-1', kind: 'input', payload: { text: 'redirect' } }),
    { accepted: true, delivery: 'steered', item_id: 'steer-default' },
  )
  assert.equal(prompts.at(-1).mode, 'steer')
  assert.equal(bridge.projection({ sessionId: 'session-1' }, agent).steering_available, true)
  assert.equal(bridge.projection({ sessionId: 'session-1' }, agent).busy_send_mode, 'steer')

  await bridge.execute({ id: 'queue-override', session_id: 'session-1', kind: 'input', payload: { text: 'later', mode: 'queue' } })
  assert.equal(prompts.at(-1).mode, 'queue')

  agent.status = 'idle'
  await bridge.execute({ id: 'idle-queue', session_id: 'session-1', kind: 'input', payload: { text: 'start' } })
  assert.equal(prompts.at(-1).mode, 'queue')

  agent.status = 'running'
  services.kodeAgents.adapter.supportsSteering = () => false
  await bridge.execute({ id: 'unsupported-queue', session_id: 'session-1', kind: 'input', payload: { text: 'still queue' } })
  assert.equal(prompts.at(-1).mode, 'queue')

  services.kodeAgents.adapter.supportsSteering = candidate => candidate.id === 'session-1'
  services.settings.describe = () => [{ ns: 'ui-conversation', value: { busyEnter: 'queue' } }]
  assert.equal(bridge.busySendMode(), 'queue')
  await bridge.execute({ id: 'explicit-steer', session_id: 'session-1', kind: 'input', payload: { text: 'correct', mode: 'steer' } })
  assert.equal(prompts.at(-1).mode, 'steer')
})

test('forget_restart and explicit input clear persisted recovery quarantine', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bridge-recovery-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'state.restart.json')
  await writeFile(file, JSON.stringify({ closed: true }))
  await writeFile(`${file}.discovery-v1.json`, JSON.stringify({ recentSince: null, pending: ['closed'], checkedResumeFailures: true }))
  await writeFile(`${file}.recovery-v1.json`, JSON.stringify({
    version: 1,
    failures: { closed: { fingerprint: 'abc', quarantined: true, generation: 0 } },
    generations: {},
  }))
  const bridge = new RuntimeBridge({}, {}, { restartFile: file })
  assert.deepEqual(
    await bridge.execute({ id: 'forget-closed', session_id: 'closed', kind: 'forget_restart', payload: {} }),
    { accepted: true, removed: true },
  )
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {})
  assert.deepEqual(JSON.parse(await readFile(`${file}.discovery-v1.json`, 'utf8')).pending, [])
  assert.deepEqual(JSON.parse(await readFile(`${file}.recovery-v1.json`, 'utf8')).failures, {})

  const agent = {
    id: 'session-1',
    status: 'idle',
    options: { provider: 'kode-agent-codex-main' },
    session: { header: { cwd: '/tmp' }, requestHeader: () => ({ config: {} }), snapshotEvents: () => [] },
    ctx: { sessionProjections: { stateOf: () => undefined } },
  }
  const profile = { id: 'codex-main', type: 'codex' }
  const services = {
    kodeAgents: {
      profiles: { list: () => [profile], binding: () => ({ profile }) },
      adapter: { supportsSteering: () => false },
    },
    agents: { get: id => id === 'session-1' ? agent : undefined },
    sessionController: { prompt: async () => ({ accepted: true }) },
    settings: { describe: () => [] },
  }
  await writeFile(`${file}.recovery-v1.json`, JSON.stringify({
    version: 1,
    failures: { 'session-1': { fingerprint: 'def', quarantined: true, generation: 0 } },
    generations: {},
  }))
  const retry = new RuntimeBridge({ get: key => services[key] }, {}, { restartFile: file })
  await retry.execute({
    id: 'manual-retry',
    session_id: 'session-1',
    kind: 'input',
    payload: { text: 'Retry this session' },
  })
  const recovery = JSON.parse(await readFile(`${file}.recovery-v1.json`, 'utf8'))
  assert.deepEqual(recovery.failures, {})
  assert.equal(recovery.generations['session-1'], 1)
})

test('runtime queue projection and operations leave relay work untouched', async () => {
  const pending = { id: 'pending', content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }
  const relay = { id: 'relay', content: [{ type: 'text', text: 'private' }], source: { kind: 'agent-message', form: 'relay' } }
  const events = [{ type: 'agent/inbox/spliced', data: { inserted: [pending, relay] } }]
  const nextTurn = [pending, relay]
  const agent = {
    status: 'running',
    inbox: { nextTurn, nextStep: [] },
    session: { snapshotEvents: () => events, append: (type, data) => events.push({ type, data }) },
    ctx: { sessions: { flush: async () => {} } },
    cancelInput: async (_, options) => {
      assert.equal(options.queuedOnly, true)
      if (nextTurn[0] === pending) nextTurn.shift()
      return { state: 'queued_removed' }
    },
  }
  const services = {
    kodeAgents: { adapter: { supportsSteering: () => false } },
    sessionController: {
      resolveAgent: async () => ({ agent }),
      updateQueue: async ({ action }) => { pending.content = action.content },
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, {})
  const command = (kind, itemId, text) => bridge.execute({
    id: kind, session_id: 'test', kind, payload: { item_id: itemId, text },
  })
  assert.deepEqual(bridge.queuedInputs(agent).map(row => row.id), ['pending'])
  await assert.rejects(command('queue_edit', 'relay', 'new'), /already_consumed/)
  await assert.rejects(command('queue_steer', 'pending'), /steer_unsupported/)
  await command('queue_edit', 'pending', 'updated')
  assert.deepEqual(nextTurn.map(row => row.id), ['pending', 'relay'])
  assert.equal(bridge.queuedInputs(agent)[0].text, 'updated')
  await command('queue_remove', 'pending')
  await command('queue_remove', 'pending')
  await assert.rejects(command('queue_edit', 'pending', 'late'), /already_consumed/)
  assert.deepEqual(nextTurn.map(row => row.id), ['relay'])
})

test('runtime publishes a stalled queue and reconciles waiting input at a bounded rate', async () => {
  const queued = { id: 'pending', content: [{ type: 'text', text: 'waiting' }], source: { kind: 'user' } }
  const events = [{ type: 'agent/inbox/spliced', data: { inserted: [queued] } }]
  const agent = (extra = {}) => ({
    id: 'test', isKodeNativeAgent: true, status: 'idle', wakes: 0, nudges: 0,
    session: { snapshotEvents: () => events, header: { cwd: '/tmp' } }, ctx: {},
    inbox: { nextTurn: [queued], nextStep: [] }, hasPendingWork: () => true,
    wake() { this.wakes++ }, resumeStalled() { this.nudges++; return true },
    ...extra,
  })
  const row = { sessionId: 'test', projections: { values: {} } }
  const services = { kodeAgents: { profiles: { binding: () => undefined } } }
  const warnings = [], warn = (...args) => warnings.push(format(...args))
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn } }, {})
  // A running or healthy idle Agent never reports a stall.
  assert.equal('queue_stalled' in bridge.projection(row, agent()), false)
  assert.equal('queue_stalled' in bridge.projection(row, agent({ status: 'running' })), false)
  const since = Date.now() - 1000
  const stalled = { since, attempts: 6, error: 'EIO: Agent registry write failed' }
  assert.deepEqual(
    bridge.projection(row, agent({ parked: true, stalled })).queue_stalled,
    { since, attempts: 6, retry_at: null, error: 'EIO: Agent registry write failed' },
  )
  // While the driver is still backing off, the publication says so.
  assert.equal(bridge.projection(row, agent({ parked: true, stalled: { ...stalled, retryAt: since + 5000 } })).queue_stalled.retry_at, since + 5000)
  assert.deepEqual(bridge.projection(row, agent({ parked: true, stalled })).queued_inputs.map(item => item.id), ['pending'])

  // An idle Agent that merely lost its wake is started right away.
  const lost = agent()
  services.agents = { values: () => [lost] }
  bridge.reconcileQueues(1000)
  assert.equal(lost.wakes, 1)
  assert.equal(lost.nudges, 0)
  // A retry the driver already scheduled is left to it.
  const retrying = agent({ parked: true, stalled: { ...stalled, retryAt: 5000 } })
  services.agents = { values: () => [retrying] }
  bridge.reconcileQueues(1000)
  assert.equal(retrying.nudges, 0)
  // An exhausted stall gets one logged attempt per interval, not a loop.
  const exhausted = agent({ parked: true, stalled })
  const later = agent({ id: 'later', parked: true, stalled })
  services.agents = { values: () => [exhausted, later] }
  bridge.reconcileQueues(1000)
  assert.deepEqual([exhausted.nudges, later.nudges], [1, 1])
  assert.match(warnings.at(-1), /retrying the stalled queue of later/)
  bridge.reconcileQueues(1000 + 60_000)
  assert.deepEqual([exhausted.nudges, later.nudges], [1, 1])
  bridge.reconcileQueues(1000 + 5 * 60_000 + 1)
  assert.deepEqual([exhausted.nudges, later.nudges], [2, 2])
  // Foreign Agents, busy Agents and empty queues are none of the bridge's business.
  const foreign = agent({ isKodeNativeAgent: false, wakes: 0 })
  const busy = agent({ status: 'running', wakes: 0 })
  const empty = agent({ hasPendingWork: () => false, wakes: 0 })
  services.agents = { values: () => [foreign, busy, empty] }
  bridge.reconcileQueues(9000)
  assert.deepEqual([foreign.wakes, busy.wakes, empty.wakes], [0, 0, 0])
  // One Agent that cannot be woken does not stop the others.
  const broken = agent({ id: 'broken', wake() { throw new Error('scope disposed') } })
  const healthy = agent({ id: 'healthy' })
  services.agents = { values: () => [broken, healthy] }
  bridge.reconcileQueues(9000)
  assert.equal(healthy.wakes, 1)
  assert.match(warnings.at(-1), /could not resume the queue of broken: scope disposed/)
  // Every publication pass runs the reconciliation.
  let passes = 0
  const publish = new RuntimeBridge({ get: key => services[key], logger: { warn } }, {})
  publish.reconcileQueues = () => { passes++ }
  publish.publishSnapshot = async () => {}
  await publish.publish({})
  await publish.publish({})
  assert.equal(passes, 2)
})

test('runtime exposes Fast capabilities and sends Fast-only or combined changes through conversation selection', async () => {
  const profile = { id: 'worker', type: 'cursor' }
  const fastCapability = { transport: 'config-option', defaultEnabled: true }
  const model = { id: 'grok', fastCapability, modelConfigOptions: [{ id: 'context', options: [{ value: '256k' }] }] }
  const calls = []
  const services = {
    kodeAgents: {
      profiles: { list: () => [profile], binding: () => ({ profile }) },
      adapter: { listModels: async () => [model] },
      selectConversation: async input => { calls.push(input); return { next: input } },
    },
    sessionController: { resolveAgent: async () => ({ agent: {} }) },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, {})
  const { models } = await bridge.execute({ kind: 'models', payload: { backend_key: 'dsh:worker' } })
  assert.deepEqual(models[0].fastCapability, fastCapability)
  assert.deepEqual(models[0].modelConfigOptions, model.modelConfigOptions)
  const publications = []
  bridge.publish = async options => publications.push(options)
  const select = payload => bridge.execute({ kind: 'model', session_id: 's', id: 'switch', payload: { model: 'grok', ...payload } })
  await select({ fast: false })
  await select({ fast: true, model_config: { context: '256k' }, reasoning_effort: 'high' })
  assert.deepEqual(publications, Array(2).fill({ coldLimit: 0, dirtyOnly: true, dirtyIds: ['s'] }))
  assert.equal(calls[0].fast, false)
  assert.deepEqual(calls[1], { sessionId: 's', profileId: 'worker', model: 'grok', fast: true, reasoningEffort: 'high', modelConfig: { context: '256k' } })
  await assert.rejects(select({ fast: 'false' }), /Fast/)
})

test('blank handoffs stay hidden while explicit mobile creations remain idle across publications', async () => {
  const agents = new Map(), rows = [], publications = []
  let creates = 0, allocations = 0
  const profile = { id: 'fixture', name: 'Fixture Claude', type: 'claude', executable: process.execPath, defaultModel: 'fixture-model' }
  const services = {
    agents: { get: id => agents.get(id) },
    workspaceRegistry: { resolveByPath: async () => ({ id: 'fixture-workspace' }) },
    kodeAgents: { hasRuntime: () => true, profiles: { list: () => [profile], bind: async () => {}, binding: () => ({ profile }) }, adapter: { listModels: async () => [{ id: 'fixture-model' }] }, recordBinding() {} },
    sessionController: {
      list: async () => ({ items: rows }),
      create: async ({ sessionId }) => {
        creates++; rows.push({ sessionId, cwd: tmpdir(), blank: true })
        agents.set(sessionId, { id: sessionId, status: 'idle', session: { snapshotEvents: () => [], header: { cwd: tmpdir() } }, selectModel() {}, ctx: { sessions: { flush: async () => {} } } })
        return { sessionId }
      },
      resolveAgent: async id => ({ agent: agents.get(id) }),
    },
  }
  const backend = { call: async (path, body) => {
    if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }
    publications.push(body)
    if (body.sessions.length && allocations++ === 0) return { sessions: [] }
    return { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: 101 })) }
  } }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  const command = { id: 'handoff:fixture:create', kind: 'create_session', payload: { cwd: tmpdir(), backend_key: 'dsh:fixture' } }
  assert.equal((await bridge.execute({ kind: 'backends' })).capabilities.delegationSelection, true)
  for (const [override, error] of [
    [{ backend_key: 'claude' }, /configuration unavailable/],
    [{ model: 'missing' }, /no longer advertised/],
    [{ reasoning_effort: 'invalid' }, /推理强度/],
  ]) {
    await assert.rejects(bridge.execute({ ...command, payload: { ...command.payload, strict_selection: true, ...override } }), error)
  }
  assert.equal(creates, 0)
  await assert.rejects(bridge.execute(command), /did not allocate.*identity/)
  const result = await bridge.execute(command)
  assert.equal(result.id, 101)
  assert.equal(result.runtime_session_id, rows[0].sessionId)
  assert.equal(publications.flatMap(row => row.sessions).find(row => row.session_id === result.runtime_session_id).dto.status, 'exited')
  assert.deepEqual(await bridge.execute(command), result)
  assert.equal(creates, 1)
  const mobile = await bridge.execute({ ...command, id: 'phone-create', payload: { ...command.payload, publish_empty_session: true } })
  await bridge.publish()
  const mobileRows = publications.flatMap(publication => publication?.sessions ?? []).filter(row => row.session_id === mobile.runtime_session_id)
  assert.ok(mobileRows.length >= 1)
  assert.ok(mobileRows.every(row => row.dto.status === 'idle'))
  assert.equal(bridge.known.get(mobile.runtime_session_id)?.status, 'idle')

})

test('recovered handoff input is only queued for an unused target', async () => {
  const events = [], pending = []
  const agent = {
    status: 'idle', session: { snapshotEvents: () => events }, inbox: { nextTurn: pending },
    followup: message => events.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } }),
    ctx: { sessions: { flush: async () => {} } },
  }
  const controller = {
    resolveAgent: async () => ({ agent }),
    prompt: async () => assert.fail('recovery must check for activity and queue without yielding'),
  }
  const bridge = new RuntimeBridge({ get: key => key === 'sessionController' ? controller : undefined }, {})
  const command = { id: 'handoff:recovery:input', session_id: 'target', kind: 'input',
    payload: { only_if_blank: true, text: 'Continue the saved task.' } }
  pending.push({ id: 'human-message' })
  assert.deepEqual(await bridge.execute(command), { accepted: false, existing_conversation: true })
  assert.equal(events.length, 0)
  pending.pop()
  assert.deepEqual(await Promise.all([bridge.execute(command), bridge.execute(command)]), [{ accepted: true }, { accepted: true }])
  assert.equal(events.length, 1)
  assert.equal(events[0].data.inserted[0].source.rpcId, command.id)
})

test('migration from a missing source CLI reaches a blank Claude target once through the real backend', { skip: !process.env.KODE_TEST_BACKEND_URL }, async t => {
  const hub = await isolatedHub('claude-handoff')
  t.after(() => hub.close())
  const backend = hub.client
  const profiles = await new BackendAgentProfiles(backend, join(hub.root, 'profiles.json')).open()
  const configured = await profiles.save({
    type: 'claude', name: 'Claude fixture', executable: process.execPath, defaultModel: 'fixture-model',
  })
  const registry = await backend.call('/api/v1/messaging/workbench/documents/agents')
  const profile = registry.value.profiles.find(row => row.id === configured.id && row.type === 'claude')
  assert.ok(profile, 'fixture backend must advertise the configured Claude profile')
  const agents = new Map(), rows = []
  const sourceId = `handoff-source-${randomUUID()}`, sourceEvents = [{ type: 'user/message', seq: 0, data: { id: 'fixture-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue the fixture task' }] } }]
  rows.push({ sessionId: sourceId, cwd: tmpdir(), blank: false, title: 'Original fixture' })
  let creates = 0, inputs = 0
  const services = {
    agents: { get: id => agents.get(id) },
    workspaceRegistry: { resolveByPath: async () => ({ id: 'fixture-workspace' }) },
    kodeAgents: { hasRuntime: () => true, profiles: { list: () => [profile], bind: async () => {}, binding: () => ({ profile }) }, adapter: { listModels: async () => [{ id: 'fixture-model' }] }, recordBinding() {} },
    sessionController: {
      list: async () => ({ items: rows }), inspect: async () => ({ events: sourceEvents }),
      create: async ({ sessionId }) => {
        creates++; rows.push({ sessionId, cwd: tmpdir(), blank: true })
        agents.set(sessionId, { id: sessionId, status: 'idle', session: { snapshotEvents: () => [], header: { cwd: tmpdir() } }, selectModel() {}, ctx: { sessions: { flush: async () => {} } } })
        return { sessionId }
      },
      resolveAgent: async id => {
        assert.notEqual(id, sourceId, 'the old Agent cannot be launched')
        return { agent: agents.get(id) }
      },
      prompt: async ({ sessionId, content }) => {
        inputs++
        assert.match(content[0].text, /Continue the fixture task/)
        assert.match(content[0].text, /Draft a short handoff brief/)
        rows.find(row => row.sessionId === sessionId).blank = false
        return { accepted: true }
      },
    },
  }
  const host = { get: key => services[key], agents: services.agents, logger: { warn() {} },
    webServer: { register: route => { host.handler = route.handler } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } }
  const bridge = new RuntimeBridge(host, backend, { intervalMs: 20 }).start()
  services.kodeRuntimeBridge = bridge
  const dispose = registerAgentHubApi(host, { backend, service: services.kodeAgents })
  t.after(dispose)
  const http = createServer((req, res) => void host.handler(req, res))
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => { http.closeAllConnections(); http.close() })
  try {
    await bridge.publish()
    const request = { action: 'handoff', sessionId: sourceId, profileId: profile.id, requestId: `fixture-${randomUUID()}` }
    const migrate = async () => {
      const response = await fetch(`http://127.0.0.1:${http.address().port}/api/kode/agent-hub`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
      })
      const result = await response.json()
      assert.equal(response.status, 200, result.error)
      return result
    }
    const result = await migrate()
    assert.ok(Number.isSafeInteger(result.id))
    assert.equal(result.sessionId, rows[1].sessionId)
    assert.deepEqual(await migrate(), result)
    assert.equal(creates, 1); assert.equal(inputs, 1)
  } finally { await bridge.close() }
})
import { createTestSession } from './session-fixture.js'

test('empty ungrouped placeholders retire old publications without being inspected or republished',async()=>{
  const publications=[]
  const controller={list:async()=>({items:[{sessionId:'blank',blank:true}]}),inspect:async()=>{throw new Error('empty placeholder must not be inspected')}}
  const services={sessionController:controller}
  const backend={call:async(path,body)=>{
    if(path.split('?')[0].endsWith('/sessions'))return{sessions:[{runtime:'dsh',runtime_session_id:'blank',status:'idle'}]}
    publications.push(body);return{sessions:[]}
  }}
  const bridge=new RuntimeBridge({get:key=>services[key]},backend)
  await bridge.publish()
  assert.equal(publications.flatMap(row=>row.sessions).length,1)
  assert.equal(publications[0].sessions[0].session_id,'blank')
  assert.equal(publications[0].sessions[0].dto.status,'exited')
  await bridge.publish()
  assert.equal(publications.flatMap(row=>row.sessions).length,1)
})

test('archived sessions retire old publications without inspecting or starting an Agent', async () => {
  const publications = []
  const services = {
    workspaceRegistry: { archivedSessionIds: ['archived'] },
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'archived', blank: false }] }),
      inspect: async () => { throw new Error('Archived history must not be inspected') },
    },
  }
  const backend = { call: async (path, body) => {
    if (path.split('?')[0].endsWith('/sessions')) return { sessions: [{ runtime: 'dsh', runtime_session_id: 'archived', status: 'idle' }] }
    publications.push(body); return { sessions: [] }
  } }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  await Promise.all([bridge.publish(), bridge.publish()])
  const rows = publications.flatMap(row => row.sessions)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].session_id, 'archived')
  assert.equal(rows[0].dto.status, 'exited')
})

test('canonical messages, native tools and turn boundaries retain identities and content', () => {
  const content = [{ type: 'text', text: 'A reply' }, { type: 'image', attachment: { id: 'image-1' } }]
  const [message] = projectSessionEvent({ seq: 5, type: 'assistant/message', data: { message: { id: 'native-message', content } } }, 'shared-message')
  assert.equal(message.payload.id, 'shared-message'); assert.equal(message.payload.text, 'A reply'); assert.deepEqual(message.payload.content, content)
  const [call] = projectSessionEvent({ seq: 6, type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1', name: 'exec_command', arguments: '{}' } })
  // dsh carries the call identity on the result message, not on the event data.
  const [result] = projectSessionEvent({ seq: 7, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'result-1', role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: 'Command failed' }] } } })
  assert.equal(result.payload.id, call.payload.id); assert.equal(result.payload.status, 'error'); assert.equal(result.payload.output, 'Command failed')
  assert.equal(projectSessionEvent({ seq: 8, type: 'turn/end', data: {} })[0].payload.status, 'idle')
  assert.deepEqual(projectSessionEvent({ seq: 9, type: 'request/header', data: { private: 'not a chat message' } }), [])
  const [used] = projectSessionEvent({ seq: 10, type: 'assistant/message', data: {
    message: { id: 'usage-message', content: [{ type: 'text', text: 'Done' }] },
    usage: { inputTokens: 10, cacheReadTokens: 5, outputTokens: 6, reasoningTokens: 1 }
  } }, "display-id")
  assert.equal(used.payload.generation_id, "usage-message")
  assert.deepEqual(used.payload.usage, { input_tokens: 15, output_tokens: 7, cached_tokens: 5 })
  assert.equal(message.payload.usage, undefined)
  assert.equal(dshUsage({ inputTokens: 0, outputTokens: 0 }), undefined)
})

test('stream snapshots are bounded and a committed reply wins over buffered deltas', async () => {
  const publications = [], events = [{ seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'native', content: [{ type: 'text', text: 'Finished' }] } } }]
  const services = { sessionController: { list: async () => ({ items: [{ sessionId: 'one' }] }), inspect: async () => ({ events }) }, agents: { get: () => undefined }, kodeAgents: { profiles: { binding: () => undefined } } }
  const bridge = new RuntimeBridge({ get: key => services[key] }, { call: async (path, body) => { if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }; publications.push(body); return { sessions: [{ id: 100, session_id: 'one' }] } } })
  for (let index = 0; index < 100; index++) bridge.emit('one', { key: `stream:${index}`, kind: 'message', payload: { id: 'dsh:one:1:1:0', text: `Partial ${index}`, streaming: true } })
  assert.equal(bridge.extra.get('one').length, 1)
  await bridge.publish()
  const projected = publications[0].sessions[0].events
  assert.equal(projected.length, 1); assert.equal(projected[0].payload.id, 'dsh:one:1:1:0')
  assert.equal(projected.at(-1).payload.text, 'Finished'); assert.equal(projected.at(-1).payload.streaming, false)
})

test('real Kode backend routes mobile input into the existing dsh session and preserves replay', { skip: !process.env.KODE_TEST_BACKEND_URL }, async () => {
  const token = (await readFile(process.env.KODE_TEST_TOKEN_FILE, 'utf8')).trim()
  const backend = new BackendClient(process.env.KODE_TEST_BACKEND_URL, token)
  const sessionId = `runtime-${randomUUID()}`, runtimeId = `runtime-${randomUUID()}`
  const events = [{ seq: 0, type: 'user/message', data: { id: 'old-user', content: [{ type: 'text', text: 'Existing desktop prompt' }] } }]
  let submissions = 0
  const controller = {
    list: async () => ({ items: [{ sessionId, cwd: '/tmp', title: 'Shared session' }] }), inspect: async () => ({ events }),
    prompt: async request => { assert.equal(request.sessionId, sessionId); submissions++; events.push({ seq: events.length, type: 'user/message', data: { id: request.requestId, content: request.content } }); return { accepted: true } },
  }
  const services = { sessionController: controller, agents: { get: () => undefined }, kodeAgents: { profiles: { binding: () => undefined } } }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend, { runtime: runtimeId, intervalMs: 20 }).start()
  try {
    const deadline = Date.now() + 5000
    while (!bridge.ids.has(sessionId)) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 20)) }
    const publicId = bridge.ids.get(sessionId), requestId = randomUUID()
    const request = { session_id: publicId, kind: 'input', payload: { text: 'Sent from phone' }, request_id: requestId }
    const result = await backend.call('/api/v1/messaging/runtime/command', request)
    assert.equal(result.accepted, true)
    await backend.call('/api/v1/messaging/runtime/command', request)
    assert.equal(submissions, 1)
    await assert.rejects(backend.call('/api/v1/messaging/runtime/command', { ...request, payload: { text: 'Conflicting retry' } }), /identity conflicts/)
    await bridge.publish()
    const projected = await backend.call(`/api/v1/messaging/runtime/history?id=${publicId}`)
    assert.deepEqual(projected.events.filter(event => event.type === 'message').map(event => event.payload.text), ['Existing desktop prompt', 'Sent from phone'])
  } finally { await bridge.close() }
})


test('permission changes preserve the deployment preset catalog and flush durable state', async () => {
  const session = {}, changes = []
  let current = 'restricted'
  const service = { names: ['restricted', 'reviewed'], current: () => current, catalog: () => ({ options: [{ value: 'restricted', name: 'Restricted', description: 'Read only' }, { value: 'reviewed', name: 'Reviewed', description: 'Review every change' }] }), set: (target, mode) => { assert.equal(target, session); changes.push(mode); current = mode } }
  let flushed = 0
  const agent = { session, ctx: { sessions: { flush: async target => { assert.equal(target, session); flushed++ } } } }
  const services = { permissionPresets: service, sessionController: { resolveAgent: async () => ({ agent }) } }
  const bridge = new RuntimeBridge({ get: key => services[key] }, {})
  assert.deepEqual(permissionSnapshot(service, session).permission_modes.map(mode => mode.id), ['restricted', 'reviewed'])
  await assert.rejects(bridge.execute({ id: 'bad', kind: 'mode', session_id: 'one', payload: { mode: 'bypassPermissions' } }), /Unsupported permission preset/)
  assert.equal(changes.length, 0)
  assert.deepEqual(await bridge.execute({ id: 'ok', kind: 'mode', session_id: 'one', payload: { mode: 'reviewed' } }), { accepted: true, mode: 'reviewed' })
  assert.equal(flushed, 1)
})

// A rejected full-directory publish must not settle `create_session` with an
// error: the conversation is durable already, and the backend cannot replay a
// failed dsh creation on the same Host boot. The caller would see an
// ApiException while the session shows up on the next publish pass.
test('a rejected directory publication cannot fail a durable create_session', async () => {
  const profile = { id: 'worker', name: 'Worker', type: 'codex', defaultModel: 'fixture-model' }
  const rows = [], agents = new Map(), publications = [], warnings = []
  const services = {
    kodeAgents: {
      profiles: { list: () => [profile], sharedState: { desktop_ids: {} }, bind: async () => {}, binding: () => ({ profile }) },
      hasRuntime: () => true, recordBinding() {},
      adapter: { listModels: async () => [{ id: 'fixture-model' }] },
    },
    agents: { get: id => agents.get(id) },
    workspaceRegistry: { resolveByPath: async () => ({ id: 'workspace' }) },
    sessionController: {
      create: async ({ sessionId }) => {
        agents.set(sessionId, { id: sessionId, status: 'idle', session: { snapshotEvents: () => [], header: { cwd: tmpdir() } }, selectModel() {}, ctx: { sessions: { flush: async () => {} } } })
        rows.push({ sessionId, cwd: tmpdir(), blank: true })
        return { sessionId }
      },
      resolveAgent: async id => ({ agent: agents.get(id) }),
      list: async () => ({ items: rows }),
    },
  }
  const backend = { call: async (path, body) => {
    if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }
    publications.push(body)
    return { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: 101 })) }
  } }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn: (...args) => warnings.push(args) } }, backend)
  bridge.publish = async () => { throw new Error('Kode backend returned invalid JSON (HTTP 413, /api/v1/messaging/runtime/publish)') }
  const result = await bridge.execute({ id: 'phone-create', kind: 'create_session', payload: { cwd: tmpdir(), backend_key: 'dsh:worker', publish_empty_session: true } })
  assert.equal(result.id, 101)
  assert.equal(result.runtime_session_id, rows[0].sessionId)
  assert.equal(result.agent, 'Worker')
  assert.equal(result.model, 'fixture-model')
  assert.equal(publications.length, 1, 'only the small reservation publish is required')
  assert.equal(publications[0].sessions.length, 1)
  assert.equal(publications[0].sessions[0].dto.status, 'idle')
  assert.ok(warnings.length >= 1, 'the failed directory publish is logged for the next pass')
})

test('mobile session creation applies the shared default model, effort and Fast', async () => {
  const profile = { id: 'worker', name: 'Worker', type: 'codex' }, selections = [], rows = [], probes = []
  const initial = createTestSession('mobile-defaults'), session = createTestSession('mobile-defaults', [], { ...initial.header, cwd: '/tmp' })
  const agent = { id: 'mobile-defaults', session, selectModel: route => selections.push(route), ctx: { sessions: { flush: async () => {} } } }
  const runtime = {
    profiles: { list: () => [profile], defaultModelFor: () => ({ model: 'fast-model', reasoningEffort: 'high', fast: true }), bind: async () => {}, binding: () => ({ profile }) },
    hasRuntime: () => true, recordBinding() {}, adapter: { listModels: async (...args) => { probes.push(args); return [{ id: 'fast-model', ...(args[2] === 'fast-model' ? { reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high', fastCapability: { transport: 'service-tier', tier: 'priority', defaultEnabled: false } } : {}) }] } },
  }
  let preset = 'workspace-write'
  const services = {
    permissionPresets: { names: ['read-only', 'workspace-write', 'danger-full-access'],
      set: (_session, mode) => { preset = mode }, current: () => preset, catalog: () => ({ options: [] }) },
    kodeAgents: runtime, agents: { get: () => undefined },
    workspaceRegistry: { resolveByPath: async path => ({ id: 'workspace', path, title: 'Workspace' }) },
    sessionController: { create: async request => { agent.id = request.sessionId; rows.push({ sessionId: request.sessionId, cwd: '/tmp', blank: true }); return { sessionId: request.sessionId } }, resolveAgent: async () => ({ agent }), list: async () => ({ items: rows }) },
  }
  const backend = { call: async (path, body) => path.split('?')[0].endsWith('/sessions') ? { sessions: [] } : { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: 100 })) } }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  await bridge.execute({ id: 'create-defaults', kind: 'create_session', payload: { backend_key: 'dsh:worker', cwd: '/tmp' } })
  assert.equal(probes[0][2], 'fast-model', 'mobile ACP discovery receives the configured default model')
  assert.deepEqual(selections, [{ provider: 'kode-agent-worker', model: 'fast-model', reasoningEffort: 'high' }])
  const fast = session.snapshotEvents().find(event => event.type === 'plugin:kode/model-fast')
  assert.equal(fast.data.fast, true); assert.equal(fast.data.serviceTier, 'priority')
  const override = await bridge.execute({ id: 'create-fast-off', kind: 'create_session', payload: { backend_key: 'dsh:worker', cwd: '/tmp', fast: false } })
  assert.equal(override.fast, false)
  assert.equal(session.snapshotEvents().findLast(event => event.type === 'plugin:kode/model-fast').data.fast, false)
  let workspaceTitle
  services.workspaceRegistry = {
    resolveByPath: async () => undefined,
    create: async (path, title) => { workspaceTitle = title; return { id: 'workspace', path, title } },
  }
  const pa = await bridge.execute({ id: 'create-full-access', kind: 'create_session',
    payload: { backend_key: 'dsh:worker', cwd: '/tmp', pa_main: true, title: 'Atlas', permission_mode: 'bypassPermissions', system_prompt: 'private instructions' } })
  assert.equal(pa.system_prompt_applied, true)
  assert.deepEqual(session.snapshotEvents().filter(e => e.type === 'plugin:kode/system-context').map(e => e.data.text), ['private instructions'])
  assert.equal(workspaceTitle, 'Atlas')
  await bridge.execute({ id: 'create-pa-default-title', kind: 'create_session',
    payload: { backend_key: 'dsh:worker', cwd: '/tmp', pa_main: true, title: '   ', permission_mode: 'bypassPermissions' } })
  assert.equal(workspaceTitle, 'Kira', 'blank PA session title falls back to default PA name Kira')
  assert.equal(preset, 'danger-full-access', 'a hosted PA session starts in full access')
  const capped = await bridge.execute({ id: 'read-only-role', kind: 'create_session',
    payload: { backend_key: 'dsh:worker', cwd: '/tmp', rolePermissionCeiling: 'plan', roleReadOnly: true } })
  assert.equal(preset, 'read-only')
  assert.equal(capped.roleReadOnly, true)
  assert.equal(capped.rolePermissionCeiling, 'plan')
  assert.deepEqual(session.snapshotEvents().findLast(event => event.type === 'plugin:kode/role-permission').data,
    { permissionCeiling: 'plan', roleReadOnly: true })
  await assert.rejects(bridge.execute({ id: 'raise-role-mode', kind: 'mode', session_id: capped.runtime_session_id,
    payload: { mode: 'workspace-write' } }), /permission ceiling is plan/)
  assert.equal(preset, 'read-only')
  runtime.adapter.listModels = async () => [{ id: 'fast-model' }]
  await assert.rejects(bridge.execute({ id: 'unsupported', kind: 'create_session', payload: { backend_key: 'dsh:worker', cwd: '/tmp', fast: true } }), /Fast/)
})

test('continued timed questions stay answerable through the original dsh service', async () => {
  const question = { callId: 'timed-call', state: 'continued', questions: [{ id: 'target', question: 'Choose a target', options: [{ label: 'Local' }] }] }
  const row = { sessionId: 'continued-session', projections: { values: { userQuestions: { questions: { active: [question] } } } } }
  const agent = { id: row.sessionId }, publications = []
  let replies = 0
  const services = {
    sessionController: { list: async () => ({ items: [row] }), inspect: async () => ({ events: [] }), resolveAgent: async () => ({ agent }) },
    agents: { get: () => undefined }, kodeAgents: { profiles: { binding: () => undefined } },
    userQuestions: { answer: (owner, callId, answer) => { assert.equal(owner, agent); assert.equal(callId, question.callId); assert.deepEqual(answer.answers, [{ id: 'target', selected: ['Local'] }]); replies++; return true } },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, { call: async (path, body) => { if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }; publications.push(body); return { sessions: [{ id: 100 }] } } })
  await bridge.publish()
  const card = publications.at(-1).sessions[0].events.find(event => event.kind === 'ask_user_question')
  assert.ok(card)
  await bridge.answer(row.sessionId, { request_id: card.payload.request_id, response: { action: 'accept', content: { target: 'Local' } } }, 'answer')
  assert.equal(replies, 1)
  assert.throws(() => bridge.answer(row.sessionId, { request_id: card.payload.request_id }, 'answer'), /already settled/)
  await bridge.publish()
  assert.ok(!publications.at(-1).sessions[0].events.some(event => event.kind === 'ask_user_question'))
  row.projections.values.userQuestions.questions.active = []
  await bridge.publish()
  assert.equal(bridge.continued.has(row.sessionId), false)
  assert.equal(bridge.answeredContinued.size, 0)
})

test('retirement frees cached routing and questions after publication, preserving live and reopened conversations', async () => {
  const question = { callId: 'continued', state: 'continued', questions: [{ id: 'target', question: 'Choose a target' }] }
  const row = sessionId => ({ sessionId, cwd: '/tmp', blank: false, projections: { values: { userQuestions: { questions: { active: [question] } } } } })
  const archived = new Set(['already-exited']), live = { id: 'live', session: { header: {}, snapshotEvents: () => [] } }
  const rows = [row('returns'), row('live'), row('stays')], publications = []
  const publicIds = new Map([['returns', 10], ['live', 11], ['stays', 12]])
  let rejectExit = false, invalidateOnExit = false, answers = 0
  const services = {
    workspaceRegistry: { get archivedSessionIds() { return [...archived] } },
    sessionController: { list: async () => ({ items: rows }), inspect: async () => ({ events: [] }), resolveAgent: async id => ({ agent: { id } }) },
    agents: { get: id => id === 'live' ? live : undefined },
    kodeAgents: { profiles: { binding: () => undefined } },
    userQuestions: { continued: () => [question], answer: () => { answers++; return true } },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, { call: async (path, body) => {
    if (path.includes('/sessions?')) return { sessions: [{ runtime: 'dsh', runtime_session_id: 'already-exited', status: 'exited', id: 5 }] }
    if (path.endsWith('/publish')) {
      if (body.sessions.some(row => row.dto.status === 'exited')) {
        if (rejectExit) throw new Error('publish failed')
        if (invalidateOnExit) bridge.markDirty('returns', { structural: true })
      }
      publications.push(...body.sessions)
      return { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: publicIds.get(row.session_id) })) }
    }
    return {}
  } })
  bridge.ids.set('already-exited', 5)
  await bridge.publish()
  assert.equal(bridge.known.has('already-exited'), false)
  assert.equal(bridge.ids.has('already-exited'), false)
  const answer = { request_id: 'dsh-question:returns:continued', response: { action: 'accept', content: { target: 'Local' } } }
  await bridge.answer('returns', answer, 'answer')
  await bridge.publish()
  archived.add('returns')
  rows.splice(rows.findIndex(row => row.sessionId === 'live'), 1)
  rejectExit = true
  await assert.rejects(bridge.publish(), /publish failed/)
  assert.equal(bridge.ids.get('returns'), 10)
  assert.equal(bridge.answeredContinued.has(answer.request_id), true)
  rejectExit = false
  invalidateOnExit = true
  await bridge.publish()
  assert.equal(bridge.known.get('returns').status, 'exited')
  assert.equal(bridge.ids.get('returns'), 10)
  assert.equal(bridge.answeredContinued.has(answer.request_id), true)
  invalidateOnExit = false
  await bridge.publish()
  assert.deepEqual([...bridge.known.keys()].sort(), ['live', 'stays'])
  assert.deepEqual([...bridge.ids.keys()].sort(), ['live', 'stays'])
  assert.deepEqual([...bridge.continued.keys()].sort(), ['live', 'stays'])
  assert.equal(bridge.answeredContinued.size, 0)
  assert.equal(bridge.pending.has('dsh-question:live:continued'), true)
  assert.equal(bridge.pending.has('dsh-question:stays:continued'), true)

  archived.delete('returns')
  await bridge.publish()
  assert.equal(bridge.ids.get('returns'), 10)
  assert.equal(bridge.known.get('returns').status, 'idle')
  assert.equal(bridge.answeredContinued.has(answer.request_id), true)
  assert.throws(() => bridge.answer('returns', answer, 'answer'), /already settled/)
  assert.equal(answers, 1)
  const updates = publications.filter(row => row.session_id === 'returns')
  assert.deepEqual(updates.slice(-2).map(row => row.dto.status), ['exited', 'idle'])
  assert.equal(updates.at(-1).events.some(event => event.kind === 'ask_user_question'), false)
})

test('recent retired question state is bounded and expires', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 })
  const bridge = new RuntimeBridge({}, {})
  bridge.known = new Map()
  for (let i = 0; i < 520; i++) {
    const id = `retired-${i}`, question = `dsh-question:${id}:call`
    bridge.known.set(id, { status: 'exited' })
    bridge.ids.set(id, i + 1)
    bridge.continued.set(id, new Set([question]))
    bridge.answeredContinued.add(question)
    bridge.forgetExitedSession(id)
  }
  assert.equal(bridge.known.size, 0)
  assert.equal(bridge.ids.size, 0)
  assert.equal(bridge.continued.size, 0)
  assert.equal(bridge.answeredContinued.size, 0)
  assert.equal(bridge.retiredContinued.size, 512)
  assert.equal(bridge.retiredContinued.has('retired-0'), false)
  assert.equal(bridge.retiredContinued.has('retired-519'), true)
  t.mock.timers.tick(600_000)
  bridge.pruneRetiredContinued()
  assert.equal(bridge.retiredContinued.size, 0)
})

test('0.2.2 query-only cold placeholders retire existing shared publications without activation', async () => {
 let disposed=0
 const publications=[],services={
  sessionController:{list:async()=>({items:[{sessionId:'cold-draft',blank:false,running:false}]})},
  sessionQuery:{observeSession:async()=>({inheritedEventCount:0,events:[{type:'permission/preset'},{type:'session/end-seed',data:{}}],[Symbol.dispose](){disposed++}})},
  agents:{get:()=>undefined},
 }
 const backend={call:async(path,body)=>{
  if(path.split('?')[0].endsWith('/sessions'))return {sessions:[{runtime:'dsh',runtime_session_id:'cold-draft',status:'idle'}]}
  publications.push(body);return {sessions:[]}
 }}
 const bridge=new RuntimeBridge({get:key=>services[key]},backend)
 await bridge.publish();await bridge.publish()
 assert.equal(disposed,2);assert.equal(publications.length,1)
 assert.equal(publications[0].sessions[0].dto.status,'exited');assert.deepEqual(publications[0].sessions[0].events,[])
})
test('unchanged unloaded conversations are not re-read every pass, changed or unarchived ones are', async () => {
 let reads=0,row={sessionId:'cold',blank:false,running:false,updatedAt:1,title:'Cold',cwd:'/srv/project'}
 const archived=[]
 const services={
  sessionController:{list:async()=>({items:[row]})},
  sessionQuery:{observeSession:async()=>{reads++;return{inheritedEventCount:0,events:[{type:'turn/start',seq:0,time:1,data:{turn:1}},{type:'turn/end',seq:1,time:2,data:{turn:1,reason:{kind:'completed'}}}],[Symbol.dispose](){}}}},
  agents:{get:()=>undefined},
  workspaceRegistry:{get archivedSessionIds(){return archived}},
  kodeAgents:{profiles:{binding:()=>undefined}},
 }
 const publications=[]
 let index={version:1,gui:{tabs:[]}},revision=0
 const backend={call:async(path,body)=>{
  if(path.split('?')[0].endsWith('/sessions'))return{sessions:[]}
  if(path.endsWith('/documents/session-index')){if(body){assert.equal(body.expected_revision,revision);index=body.value;revision++}return{revision,value:structuredClone(index)}}
  publications.push(body);return{sessions:(body.sessions??[]).map((s,i)=>({session_id:s.session_id,id:i+1}))}}}
 const bridge=new RuntimeBridge({get:key=>services[key]},backend)
 const last=()=>publications.filter(body=>body.sessions?.[0]?.session_id==='cold').at(-1).sessions[0].dto.status
 await bridge.publish();await bridge.publish();await bridge.publish()
 assert.equal(reads,1)
 row={...row,updatedAt:2};await bridge.publish()
 assert.equal(reads,2)
 const call = backend.call
 row={...row,updatedAt:3}
 backend.call=async(path,body)=>{ if(body?.sessions?.[0]?.session_id==='cold')throw Error('service restarting'); return call(path,body) }
 await assert.rejects(bridge.publish(),/service restarting/)
 backend.call=call
 await bridge.publish()
 assert.equal(reads,4, 'retry the failed publication even though the catalog row is unchanged')
 archived.push('cold');await bridge.publish()
 assert.equal(last(),'exited')
 archived.pop();await bridge.publish()
 assert.equal(reads,5);assert.notEqual(last(),'exited')
 // Archiving and unarchiving here edit Kode's shared open list; the first pass
 // only took the baseline, so nothing was added for what was open before.
 assert.deepEqual(index.gui.tabs.map(tab=>tab.dsh_session_id),['cold'])
 archived.push('cold');await bridge.publish()
 assert.deepEqual(index.gui.tabs,[])
})

test('claimTick runs at most three creates and serializes creates for the same session', async () => {
  const bridge = new RuntimeBridge({}, {})
  const commands = [
    { id: 'a1', session_id: 'a' }, { id: 'a2', session_id: 'a' },
    { id: 'b' }, { id: 'c' }, { id: 'd' },
  ].map(command => ({ ...command, kind: 'create_session' }))
  bridge.claimCommands = async () => commands
  const active = new Map(), settled = []
  bridge.execute = command => new Promise(resolve => active.set(command.id, resolve))
  bridge.settleOne = async (id, result) => {
    assert.deepEqual(result, { value: id })
    active.delete(id)
    settled.push(id)
  }
  const tick = bridge.claimTick()
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  assert.deepEqual([...active.keys()], ['a1', 'b', 'c'])
  active.get('b')('b')
  await flush()
  assert.deepEqual([...active.keys()], ['a1', 'c', 'd'])
  active.get('a1')('a1')
  await flush()
  assert.deepEqual([...active.keys()], ['c', 'd', 'a2'])
  for (const [id, resolve] of active) resolve(id)
  await tick
  assert.deepEqual(settled, ['b', 'a1', 'c', 'd', 'a2'])
})

test('tick executes consecutive delete commands concurrently with one batched publish', async () => {
  const archived = [], released = [], settled = [], publishedExits = []
  let activeArchives = 0, peakArchives = 0, publishSnapshots = 0
  const services = {
    sessionController: {
      list: async () => ({
        items: ['s1', 's2', 's3'].filter(id => !archived.includes(id)).map(sessionId => ({ sessionId, cwd: '/srv/project', title: sessionId })),
      }),
      inspect: async () => ({ events: [] }),
    },
    agents: { get: () => undefined },
    kodeAgents: { profiles: { binding: () => undefined } },
    workspaceRegistry: {
      get archivedSessionIds() { return archived },
      archiveSession: async id => {
        activeArchives++
        peakArchives = Math.max(peakArchives, activeArchives)
        await new Promise(resolve => setTimeout(resolve, 25))
        archived.push(id)
        activeArchives--
      },
    },
    kodeNativeFactory: { release: async id => { released.push(id) } },
  }
  const commands = [
    { id: 'cmd-1', kind: 'delete', session_id: 's1', payload: {} },
    { id: 'cmd-2', kind: 'delete', session_id: 's2', payload: {} },
    { id: 'cmd-3', kind: 'delete', session_id: 's3', payload: {} },
  ]
  const claimBodies = []
  const backend = {
    call: async (path, body) => {
      if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: true } }
      if (path.endsWith('/documents/session-index')) return { revision: 0, value: { version: 1, gui: { tabs: [] } } }
      if (path.endsWith('/claim')) {
        claimBodies.push(body)
        return { commands: claimBodies.length === 1 ? commands : [] }
      }
      if (path.endsWith('/settle')) { settled.push(body); return { ok: true } }
      if (path.endsWith('/publish')) {
        publishSnapshots++
        const exited = (body.sessions ?? []).filter(row => row.dto?.status === 'exited')
        if (exited.length) publishedExits.push(exited.map(row => row.session_id))
        return { sessions: (body.sessions ?? []).map((row, i) => ({ session_id: row.session_id, id: 100 + i })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend, { intervalMs: 500 })
  await bridge.publish()
  publishSnapshots = 0
  const outcome = await bridge.tick()
  assert.equal(outcome.hadCommands, true)
  assert.equal(claimBodies[0].wait_ms, 500)
  assert.ok(peakArchives >= 2, `expected parallel archive execution, peak=${peakArchives}`)
  assert.deepEqual(released.sort(), ['s1', 's2', 's3'])
  // All three archived sessions are published as exited in a single batched publish call.
  assert.equal(publishedExits.length, 1)
  assert.deepEqual(publishedExits[0].sort(), ['s1', 's2', 's3'])
  assert.equal(settled.length, 3)
  assert.ok(settled.every(entry => entry.result.value?.accepted === true))
  // Single publish pass (1 exited-batch publish + 1 empty heartbeat for 0 remaining items), not 3 per-command publishes.
  assert.equal(publishSnapshots, 2)
})

test('RuntimeBridge release command stops the native CLI process without archiving the session', async () => {
  const archived = []
  const released = []
  const settled = []
  const services = {
    sessionController: {
      list: async () => ({ items: [{ sessionId: 's-bot-main', cwd: '/repo', updatedAt: 100 }] }),
      inspect: async () => ({ events: [] }),
    },
    agents: { get: () => undefined },
    kodeAgents: { profiles: { binding: () => undefined } },
    workspaceRegistry: {
      get archivedSessionIds() { return archived },
      archiveSession: async id => { archived.push(id) },
    },
    kodeNativeFactory: { release: async id => { released.push(id) } },
  }
  const commands = [{ id: 'lifecycle.release.42', kind: 'release', session_id: 's-bot-main', payload: {} }]
  let claims = 0
  const backend = {
    call: async (path, body) => {
      if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: true } }
      if (path.endsWith('/documents/session-index')) return { revision: 0, value: { version: 1, gui: { tabs: [] } } }
      if (path.endsWith('/claim')) { claims++; return { commands: claims === 1 ? commands : [] } }
      if (path.endsWith('/settle')) { settled.push(body); return { ok: true } }
      if (path.endsWith('/publish')) return { sessions: (body.sessions ?? []).map((row, i) => ({ session_id: row.session_id, id: 100 + i })) }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend, { intervalMs: 500 })
  await bridge.publish()
  const outcome = await bridge.tick()
  assert.equal(outcome.hadCommands, true)
  assert.deepEqual(released, ['s-bot-main'])
  assert.deepEqual(archived, [], 'release must never archive the session')
  assert.equal(settled.length, 1)
  assert.equal(settled[0].result.value?.accepted, true)
})

test('claimCommands falls back cleanly when an older backend rejects wait_ms', async () => {
  const calls = []
  const backend = {
    call: async (path, body) => {
      calls.push(body)
      if ('wait_ms' in body) throw new Error('kode backend (422): unknown field `wait_ms`')
      return { commands: [] }
    },
  }
  const bridge = new RuntimeBridge({ get: () => undefined }, backend, { intervalMs: 500 })
  assert.deepEqual(await bridge.claimCommands(), [])
  assert.equal(bridge.longPoll, false)
  assert.deepEqual(await bridge.claimCommands(), [])
  assert.equal(calls.length, 3)
  assert.equal(calls[0].wait_ms, 500)
  assert.equal('wait_ms' in calls[1], false)
  assert.equal('wait_ms' in calls[2], false)
})

test('tick preserves ordering across different command kinds and isolates batch failures', async () => {
  const log = [], settled = []
  const services = {
    sessionController: {
      list: async () => ({ items: [] }),
      cancel: async ({ sessionId }) => { log.push(`interrupt:${sessionId}`); return { ok: true } },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      archiveSession: async id => {
        if (id === 'bad') throw new Error('archive failed')
        log.push(`delete:${id}`)
      },
    },
    kodeNativeFactory: { release: async () => {} },
  }
  const commands = [
    { id: 'c1', kind: 'delete', session_id: 's1', payload: {} },
    { id: 'c2', kind: 'delete', session_id: 'bad', payload: {} },
    { id: 'c3', kind: 'interrupt', session_id: 's2', payload: {} },
    { id: 'c4', kind: 'delete', session_id: 's3', payload: {} },
  ]
  const backend = {
    call: async (path, body) => {
      if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: true } }
      if (path.endsWith('/claim')) return { commands }
      if (path.endsWith('/settle')) { settled.push(body); return { ok: true } }
      if (path.endsWith('/publish')) return { sessions: [] }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend, { intervalMs: 500 })
  await bridge.publish()
  await bridge.tick()
  assert.deepEqual(log, ['delete:s1', 'interrupt:s2', 'delete:s3'])
  const byId = new Map(settled.map(row => [row.id, row.result]))
  assert.equal(byId.get('c1').value.accepted, true)
  assert.equal(byId.get('c2').error, 'archive failed')
  assert.equal(byId.get('c3').value.ok, true)
  assert.equal(byId.get('c4').value.accepted, true)
})

test('tick executes consecutive import_session commands concurrently and publishes once before settling IDs', async () => {
  const settled = [], persisted = new Set()
  let activeImports = 0, peakImports = 0, publishCalls = 0, nextId = 500
  const agent = { selectModel() {}, session: { header: { cwd: '/srv/project' }, snapshotEvents: () => [], requestHeader: () => ({ config: { model: 'm' } }) }, ctx: { sessions: { flush: async () => {} } } }
  const bindings = {}
  const services = {
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{ id: 'ws', path: '/srv/project', attachSession: async () => {} }],
      resolveByPath: async () => ({ id: 'ws', path: '/srv/project', attachSession: async () => {} }),
    },
    kodeAgents: {
      profiles: {
        list: () => [{ id: 'kode-codex', name: 'codex', type: 'codex', defaultModel: 'm' }],
        bindings,
        binding: id => bindings[id],
        bindNative: async (id, profileId, threadId) => { bindings[id] = { profile: { id: profileId, name: 'codex', type: 'codex' }, threadId } },
      },
      recordBinding() {},
    },
    kodeNativeFactory: {
      importHistory: async () => {
        activeImports++
        peakImports = Math.max(peakImports, activeImports)
        await new Promise(resolve => setTimeout(resolve, 25))
        activeImports--
      },
    },
    sessionController: {
      list: async () => ({ items: [...persisted].map(sessionId => ({ sessionId, cwd: '/srv/project', title: sessionId })) }),
      create: async req => { persisted.add(req.sessionId); return { sessionId: req.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
      inspect: async () => ({ events: [] }),
    },
    agents: { get: () => undefined },
  }
  const commands = [
    { id: 'imp-1', kind: 'import_session', payload: { backend_key: 'codex', session_id: 'thread-1', cwd: '/srv/project', title: 'One' } },
    { id: 'imp-2', kind: 'import_session', payload: { backend_key: 'codex', session_id: 'thread-2', cwd: '/srv/project', title: 'Two' } },
    { id: 'imp-3', kind: 'import_session', payload: { backend_key: 'codex', session_id: 'thread-3', cwd: '/srv/project', title: 'Three' } },
  ]
  let revision = 0, indexDoc = { version: 1, imports: {} }
  const backend = {
    call: async (path, body) => {
      if (path.endsWith('/cloud/status')) return { sync_enabled: false, binding_count: 0 }
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: { gui: true } }
      if (path.endsWith('/transcript')) return { available: true, messages: [] }
      if (path.endsWith('/documents/session-index')) {
        if (body) { indexDoc = structuredClone(body.value); revision++ }
        return { revision, value: structuredClone(indexDoc) }
      }
      if (path.endsWith('/claim')) return { commands }
      if (path.endsWith('/settle')) { settled.push(body); return { ok: true } }
      if (path.endsWith('/publish')) {
        publishCalls++
        return { sessions: (body.sessions ?? []).map(row => ({ session_id: row.session_id, id: nextId++ })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend, { intervalMs: 500 })
  await bridge.publish()
  publishCalls = 0
  await bridge.tick()
  assert.ok(peakImports >= 2, `expected parallel import_session execution, peak=${peakImports}`)
  assert.equal(settled.length, 3)
  for (const row of settled) {
    assert.ok(Number.isSafeInteger(row.result.value?.id), `expected public id in settlement: ${JSON.stringify(row)}`)
    assert.ok(row.result.value?.runtime_session_id)
  }
  // 3 newly imported sessions published once each in the single batch publishSnapshot pass (not 3 full passes).
  assert.equal(publishCalls, 3)
})

test('bot_report command prompts the bot main session even when it is currently unloaded', async () => {
  const prompted = []
  const services = {
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { followup: req => prompted.push({ ...req, sessionId }), ctx: {} } }),
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, {})
  const result = await bridge.execute({
    id: 'report-1',
    kind: 'bot_report',
    payload: { session_id: 'bot-main-1', text: '关注「企微群」完成，请汇报给用户。' },
  })
  assert.deepEqual(result, { accepted: true })
  assert.equal(prompted.length, 1)
  assert.equal(prompted[0].sessionId, 'bot-main-1')
  assert.equal(prompted[0].content[0].text, '关注「企微群」完成，请汇报给用户。')
})

test('runtime projection marks subagent launches and Kode report sources', () => {
  const [call] = projectSessionEvent({ seq: 1, type: 'tool/call', data: { callId: 'call-1', name: 'Task', arguments: '{"description":"Audit","prompt":"Audit it"}' } })
  assert.deepEqual(call.payload.subagent, { title: 'Audit', kind: 'agent', prompt: 'Audit it' })
  const [message] = projectSessionEvent({ seq: 2, type: 'user/message', data: { id: 'm', source: { kind: 'agent-message', form: 'relay', reportKind: 'watch', title: '关注 · 企业微信' }, content: [{ type: 'text', text: '已更新' }] } })
  assert.equal(message.payload.source_report_kind, 'watch')
  assert.equal(message.payload.source_title, '关注 · 企业微信')
})

test('Kode reports are queued with a report source instead of the user source', async () => {
  const followups = [], prompts = []
  const agent = { followup: input => followups.push(input), session: {}, ctx: { parallel: async () => {} } }
  const controller = { prompt: async request => { prompts.push(request); return { accepted: true } }, resolveAgent: async () => ({ agent }) }
  const bridge = new RuntimeBridge({ get: name => name === 'sessionController' ? controller : undefined }, { call: async () => ({}) })
  assert.deepEqual(await bridge.execute({ id: 'r1', kind: 'bot_report', payload: { session_id: 'session-main', text: '【关注 · X】结论', report_kind: 'watch', report_title: '关注 · X' } }), { accepted: true })
  assert.deepEqual(followups[0].source, { kind: 'agent-message', form: 'relay', reportKind: 'watch', title: '关注 · X' })
  assert.equal(followups[0].id, 'r1')
  await bridge.execute({ id: 'r2', kind: 'bot_report', payload: { session_id: 'session-main', text: 'plain' } })
  assert.equal(prompts.length, 0)
  assert.equal(followups[1].source.reportKind, 'system')
})

test('initial publishSnapshot registers all cold conversations atomically in the first publish call and updates open tabs on binding change', async () => {
  let activeInspects = 0, peakInspects = 0
  const bindings = {}
  const rows = ['s1', 's2', 's3', 's4'].map(sessionId => ({ sessionId, cwd: '/srv/project', title: sessionId, blank: false }))
  const services = {
    sessionController: {
      list: async () => ({ items: rows }),
      inspect: async id => {
        activeInspects++
        peakInspects = Math.max(peakInspects, activeInspects)
        await new Promise(resolve => setTimeout(resolve, 20))
        activeInspects--
        return { events: [{ seq: 0, type: 'user/message', data: { id: `u-${id}`, content: [{ type: 'text', text: `hello ${id}` }] } }] }
      },
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: id => bindings[id], sharedState: { desktop_ids: { 'kode-tclaude': 'tclaude' } } } },
  }
  const publications = []
  let indexDoc = { version: 1, gui: { tabs: [] } }, revision = 0
  const backend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }
      if (path.endsWith('/documents/session-index')) {
        if (body) { indexDoc = structuredClone(body.value); revision++ }
        return { revision, value: structuredClone(indexDoc) }
      }
      publications.push(body)
      return { sessions: (body.sessions ?? []).map((s, i) => ({ session_id: s.session_id, id: 200 + i })) }
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  await bridge.publish()
  assert.equal(peakInspects, 1, 'startup holds at most one automatic cold inspection')
  assert.equal(publications.length, 1, 'initial snapshot publishes all sessions in a single atomic batch')
  assert.deepEqual(publications[0].sessions.map(s => s.session_id), ['s1', 's2', 's3', 's4'])

  // A new conversation starts before its CLI thread / Agent profile binds, then binds on the next pass.
  rows.push({ sessionId: 's5', cwd: '/srv/project', title: 'New session', blank: false })
  await bridge.publish()
  assert.equal(indexDoc.gui.tabs.find(t => t.dsh_session_id === 's5')?.backend_key, 'dsh')
  assert.equal(indexDoc.gui.tabs.find(t => t.dsh_session_id === 's5')?.session_id, 's5')

  bindings.s5 = { profile: { id: 'kode-tclaude', name: 'tclaude', type: 'claude' }, threadId: 'native-thread-5' }
  rows[4] = { ...rows[4], updatedAt: 2 }
  await bridge.publish()
  assert.equal(indexDoc.gui.tabs.find(t => t.dsh_session_id === 's5')?.backend_key, 'tclaude')
  assert.equal(indexDoc.gui.tabs.find(t => t.dsh_session_id === 's5')?.session_id, 'native-thread-5')
})


test('startup publishes usable metadata and claims commands before bounded cold history replay', async () => {
  const now = Date.now()
  const rows = ['a','b','c','d','e'].map((sessionId, index) => ({ sessionId, title: sessionId, cwd: '/srv/fixture', blank: false, updatedAt: now - index }))
  rows.push({ sessionId: 'unknown-blank', cwd: '/srv/fixture', blank: false, updatedAt: now - rows.length })
  let release, entered, claimed = false
  const gate = new Promise(resolve => { release = resolve }), started = new Promise(resolve => { entered = resolve })
  const reads = [], publications = [], records = new Map()
  const services = { sessionController: { list: async () => ({items: rows}), inspect: async id => {
    reads.push(id); entered(); await gate
    return { inheritedEventCount: 0, events: id === 'unknown-blank' ? [{type:'permission/preset'}] : [{seq: 0, type:'user/message', data:{id,content:[{type:'text',text:id}]}}] }
  } }, agents: {get: () => undefined}, workspaceRegistry: {archivedSessionIds: []}, kodeAgents: {profiles: {binding: () => undefined}} }
  const backend = {call: async (path, body) => {
    if (path.includes('/sessions')) return {sessions: [...records.values()], runtimes: {}}
    if (path.endsWith('/cloud/status')) return {}
    if (path.endsWith('/claim')) { claimed = true; return {commands: []} }
    if (path.endsWith('/publish')) {
      publications.push(body)
      return {sessions: body.sessions.map(row => { const id = records.get(row.session_id)?.id ?? records.size + 1; records.set(row.session_id, {...row.dto, id, runtime:'dsh', runtime_session_id:row.session_id}); return {session_id:row.session_id,id} })}
    }
    return {}
  }}
  const bridge = new RuntimeBridge({get: key => services[key]}, backend)
  const turn = bridge.tick()
  await started
  assert.equal(claimed, true, 'command admission opens before any historical inspection resolves')
  assert.equal(bridge.initialPublishDone, true)
  assert.deepEqual(publications[0].sessions.map(row => row.session_id), ['a','b','c','d','e'])
  assert.ok(publications[0].sessions.every(row => row.events.length === 0))
  assert.equal(reads.length, 1, 'only one cold history read starts')
  bridge.startupHistoryStartedAt = performance.now() - 61_000
  release(); await turn
  assert.equal(bridge.startupHistoryStartedAt, undefined)
  assert.ok(bridge.coldQueue.size > 0, 'tracing timeout preserves pending history')
  await bridge.tick()
  assert.deepEqual(reads, ['a'], 'the next pass cannot inspect cold history before the cooldown')
  for (let i = 1; i < rows.length; i++) {
    bridge.backgroundColdNextAt = 0
    await bridge.tick()
  }
  assert.deepEqual(reads, ['a','b','c','d','e','unknown-blank'])
  assert.equal(records.has('unknown-blank'), false, 'unverified blank draft is never published')
  assert.ok(['a','b','c','d','e'].every(id => records.get(id)?.cold_stamp))
})

const historyStamp = (row, version = 4) => createHash('sha256').update(JSON.stringify([version, JSON.stringify([row, null, null])])).digest('hex').slice(0, 16)

test('runtime replay shares the title with the sidebar before a missing checkpoint becomes visible', async () => {
  const { hostDirectory } = await import('../src/workspace-directory.js')
  const row = { sessionId: 'cold', blank: false, updatedAt: 1, projections: { values: { sessionListMetadata: { blank: false } } } }
  let reads = 0, writes = 0
  const services = {
    sessionController: { list: async () => ({ items: [row] }) },
    workspaceRegistry: { archivedSessionIds: [], list: () => [] },
    kodeAgents: { profiles: { binding: () => undefined } },
    sessionQuery: { observeSession: async id => {
      reads++
      return { header: { id }, inheritedEventCount: 0, persistedEventCount: 1,
        events: [{ seq: 0, type: 'session/title', data: { title: 'Recovered' } }], [Symbol.dispose]() {} }
    } },
    sessionProjectionCache: { coldSnapshot() { writes++ } },
  }
  const ctx = { get: key => services[key] }
  const bridge = new RuntimeBridge(ctx, { call: async () => ({ sessions: [] }) })
  await bridge.publish()
  const sidebar = await hostDirectory(ctx, { deferCold: true })
  assert.equal(sidebar.sessions[0].title, 'Recovered')
  assert.equal(reads, 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes, 1)
})

test('cold replay repairs v2 and placeholder stamps, preserves real names and retries unnamed histories', async () => {
  const rows = ['v2', 'placeholder', 'prior', 'unknown', 'projected'].map(sessionId => ({
    sessionId, blank: false, updatedAt: 10,
    projections: { values: { sessionListMetadata: {}, title: sessionId === 'projected' ? 'Projected' : ' ' } },
  }))
  const records = new Map(rows.map((row, id) => [row.sessionId, {
    id, runtime: 'dsh', runtime_session_id: row.sessionId, status: 'idle',
    title: ['v2', 'prior'].includes(row.sessionId) ? 'Prior' : '未命名会话',
    cold_stamp: historyStamp(row, ['v2', 'prior'].includes(row.sessionId) ? 2 : 3),
  }]))
  const reads = []
  let recovered = false
  const ctx = {
    sessionController: {
      list: async () => ({ items: rows }),
      inspect: async id => {
        reads.push(id)
        const titles = id === 'prior' || (id === 'unknown' && !recovered) ? [] : ['First', ' Last ', '', '未命名会话']
        return { events: titles.map((title, seq) => ({ seq, type: 'session/title', data: { title } })) }
      },
    },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const backend = { call: async (path, body) => {
    if (path.includes('/sessions')) return { sessions: [...records.values()] }
    if (!path.endsWith('/publish')) return {}
    return { sessions: body.sessions.map(({ session_id, dto }) => {
      const id = records.get(session_id).id
      records.set(session_id, { ...dto, id, runtime: 'dsh', runtime_session_id: session_id })
      return { session_id, id }
    }) }
  } }
  const bridge = new RuntimeBridge(ctx, backend)
  await bridge.publish({ directoryOnly: true })
  assert.deepEqual(reads, [])
  assert.equal(records.get('prior').title, 'Prior')
  assert.equal(records.get('placeholder').cold_stamp, undefined)
  await bridge.publish()
  assert.deepEqual(reads, rows.map(row => row.sessionId))
  assert.deepEqual([...records.values()].map(row => row.title), ['Last', 'Last', 'Prior', '未命名会话', 'Projected'])
  assert.equal(records.get('unknown').cold_stamp, undefined)
  assert.equal(records.get('v2').cold_stamp, historyStamp(rows[0]))
  reads.length = 0
  await bridge.publish()
  assert.deepEqual(reads, [], 'no per-tick replay of an unnamed log')
  recovered = true
  await bridge.publish({ priorityIds: ['unknown'] })
  assert.deepEqual(reads, ['unknown'])
  assert.equal(records.get('unknown').title, 'Last')
  await new RuntimeBridge(ctx, backend).publish()
  assert.deepEqual(reads, ['unknown'], 'repaired checkpoints survive restart')
})

test('the idle closing a turn a restart cut off is marked for Kode; a manual stop and a finished turn are not', async () => {
  const reminder = '应用重启导致上一轮任务中断。请根据已有会话上下文检查当前执行结果，继续完成尚未完成的任务；已完成的操作不要重复执行。'
  const start = { seq: 0, type: 'turn/start', data: { turn: 1 } }
  const interrupted = { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }
  const logs = {
    // The Host stopped while the turn ran; a cold read closes it after the persisted events.
    cut: [start, { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'exec_command', arguments: '{}' } }, interrupted],
    manual: [start, { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }],
    failed: [start, { seq: 1, type: 'user/message', data: { source: { kind: 'system' }, content: [{ type: 'text', text: reminder }] } },
      { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'NATIVE_AGENT', message: 'Agent RPC thread/resume: no rollout found for thread id 7' } } } }],
    mended: [start, interrupted, { seq: 3, type: 'plugin:kode/restart-interrupted', data: { startSeq: 0 } }, { ...start, seq: 4, data: { turn: 2 } }, { seq: 5, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }],
  }
  const persisted = { cut: 2, manual: 2, failed: 3, mended: 6 }
  const rows = Object.keys(logs).map(sessionId => ({ sessionId, blank: false, updatedAt: 10, projections: { values: { sessionListMetadata: {}, title: sessionId } } }))
  const records = new Map(), publications = []
  const ctx = {
    sessionController: {
      list: async () => ({ items: rows }),
      inspect: async id => ({ events: logs[id], persistedEventCount: persisted[id] }),
    },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const backend = { call: async (path, body) => {
    if (path.includes('/sessions')) return { sessions: [...records.values()] }
    if (!path.endsWith('/publish')) return {}
    publications.push(body)
    return { sessions: body.sessions.map(({ session_id, dto }) => {
      const id = records.get(session_id)?.id ?? records.size + 1
      records.set(session_id, { ...dto, id, runtime: 'dsh', runtime_session_id: session_id })
      return { session_id, id }
    }) }
  } }
  await new RuntimeBridge(ctx, backend).publish()
  const idles = Object.fromEntries(rows.map(({ sessionId }) => [sessionId, publications.flatMap(body => body.sessions)
    .filter(row => row.session_id === sessionId).flatMap(row => row.events)
    .filter(event => event.kind === 'session.status' && event.payload.status === 'idle').map(event => event.payload)]))
  assert.deepEqual(idles, {
    cut: [{ status: 'idle', restart_interrupted: 'restart' }],
    manual: [{ status: 'idle' }],
    failed: [{ status: 'idle', restart_interrupted: 'resume_failed', error: 'Agent RPC thread/resume: no rollout found for thread id 7', turn_error: 'Agent RPC thread/resume: no rollout found for thread id 7' }],
    mended: [{ status: 'idle' }, { status: 'idle' }],
  })
})

test('checkpointed sessions fill missing previews without replaying history', async () => {
  const preview = { text: 'last reply', role: 'assistant', ts: 2 }
  const rows = [
    { sessionId: 'legacy', blank: false, updatedAt: 1 },
    { sessionId: 'projected', blank: false, updatedAt: 2, projections: { values: { kodeMessagePreview: preview } } },
    { sessionId: 'large', blank: false, updatedAt: 3 },
    { sessionId: 'unreadable', blank: false, updatedAt: 4 },
    { sessionId: 'maintenance', blank: false, updatedAt: 3 },
  ]
  const records = rows.map((row, index) => ({
    id: index + 1, runtime: 'dsh', runtime_session_id: row.sessionId, title: row.sessionId, cold_stamp: historyStamp(row), cold_cursor: 10, status: 'idle',
  }))
  const inspected = [], published = []
  const ctx = {
    sessionController: { list: async () => ({ items: rows }), inspect: async id => {
      inspected.push(id)
      if (id === 'unreadable') throw new Error('unreadable log')
      return { events: [{ seq: 8, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'filled on demand' }] } }] }
    } },
    sessionPersistence: { stat: async id => ({ sizeBytes: id === 'large' ? 11 * 1024 * 1024 : 1024 }) },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const bridge = new RuntimeBridge(ctx, { call: async (path, body) => {
    if (path.includes('/sessions')) return { sessions: records }
    if (path.endsWith('/publish')) published.push(...body.sessions)
    return {}
  } })
  await bridge.publish({ directoryOnly: true })
  await bridge.publish({ coldLimit: 1 })
  assert.deepEqual(inspected, [])
  assert.equal(bridge.ids.get('legacy'), 1)
  assert.equal(bridge.known.get('legacy').cold_cursor, 10)
  assert.equal(published.length, 1)
  assert.deepEqual(published[0].dto.preview, preview)
  assert.equal(published[0].dto.cold_cursor, 10)

  await bridge.publish({ coldLimit: 0, priorityIds: ['legacy'] })
  assert.deepEqual(inspected, ['legacy'])
  assert.deepEqual(published.at(-1).dto.preview, { text: 'filled on demand', role: 'user', ts: 1 })
  assert.deepEqual(published.at(-1).events, [], 'a preview refresh keeps the existing history cursor')

  for (let slot = 0; slot < 3; slot++) {
    bridge.legacyPreviewNextAt = 0
    bridge.backgroundColdNextAt = 0
    await bridge.publish({ coldLimit: 1 })
  }
  assert.deepEqual(inspected, ['legacy', 'unreadable', 'maintenance'])
  assert.deepEqual(published.map(entry => entry.session_id), ['projected', 'legacy', 'maintenance'])
  for (const row of rows.slice(2, 4)) {
    assert.equal(bridge.known.get(row.sessionId).cold_stamp, historyStamp(row))
    assert.equal(bridge.known.get(row.sessionId).cold_cursor, 10)
  }
  assert.equal(published.at(-1).dto.cold_cursor, 10)
})

test('automatic replay stats oversized logs before decode and keeps their directory entries', async () => {
  const now = Date.now()
  const rows = [
    { sessionId: 'large', blank: false, updatedAt: now },
    { sessionId: 'small', title: 'Small', blank: false, updatedAt: now - 1 },
  ]
  const inspected = [], stats = [], publications = []
  const ctx = {
    sessionController: { list: async () => ({ items: rows }) },
    sessionPersistence: { stat: async id => { stats.push(id); return { sizeBytes: id === 'large' ? 11 * 1024 * 1024 : 1024 } } },
    sessionQuery: { observeSession: async id => {
      inspected.push(id)
      return { events: [{ seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: id }] } }], [Symbol.dispose]() {} }
    } },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const bridge = new RuntimeBridge(ctx, { call: async (path, body) => {
    if (path.includes('/sessions')) return { sessions: [] }
    if (path.endsWith('/publish')) publications.push(...body.sessions)
    return {}
  } })
  await bridge.publish({ directoryOnly: true })
  for (let pass = 0; pass < 3; pass++) {
    bridge.backgroundColdNextAt = 0
    await bridge.publish({ coldLimit: 1 })
  }
  assert.deepEqual(stats, ['large', 'small'])
  assert.deepEqual(inspected, ['small'])
  const large = publications.find(entry => entry.session_id === 'large')
  assert.equal(large.dto.status, 'idle')
  assert.equal(large.dto.cold_stamp, undefined)
  assert.deepEqual(large.events, [])
  await bridge.publish({ coldLimit: 0, priorityIds: ['large'] })
  assert.deepEqual(inspected, ['small', 'large'])
  assert.equal(publications.at(-1).events[0].payload.text, 'large')
})

test('startup lease conflicts poll only status and reuse the directory when ownership becomes free', async () => {
  let scans = 0, ownerLive = true, backends = 0, claims = 0, firstPublishes = 0
  const row = { sessionId: 's', title: 'Synced', blank: false, updatedAt: 1 }
  const ctx = {
    sessionController: { list: async () => { scans++; return { items: [row] } } },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const bridge = new RuntimeBridge(ctx, { call: async (path, body) => {
    if (path.includes('runtimes_only')) return { runtimes: { dsh: ownerLive } }
    if (path.includes('/sessions?runtime=')) { backends++; return { sessions: [] } }
    if (path.endsWith('/publish')) {
      firstPublishes++
      if (ownerLive) throw new Error('Another Host already owns this runtime; stop it before reconnecting')
      return { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: 1 })) }
    }
    if (path.endsWith('/claim')) { claims++; return { commands: [] } }
    return {}
  } })
  await assert.rejects(bridge.tick(), /Another Host/)
  for (let attempt = 0; attempt < 4; attempt++) await bridge.tick()
  assert.deepEqual({ scans, backends, firstPublishes, claims }, { scans: 1, backends: 1, firstPublishes: 1, claims: 0 })
  ownerLive = false
  bridge.needsPublish = () => false
  await bridge.tick()
  assert.deepEqual({ scans, backends, firstPublishes, claims }, { scans: 1, backends: 2, firstPublishes: 2, claims: 1 })
  assert.equal(bridge.startupDirectory, null)
})

test('a failed first publication is retried before claiming, and one unreadable conversation does not block the directory', async () => {
  const rows = ['ok', 'broken'].map(sessionId => ({ sessionId, cwd: '/srv/project', title: sessionId, blank: false }))
  const services = {
    sessionController: {
      list: async () => ({ items: rows }),
      inspect: async id => {
        if (id === 'broken') throw new Error('unreadable log')
        return { events: [{ seq: 0, type: 'user/message', data: { id: `u-${id}`, content: [{ type: 'text', text: 'hi' }] } }] }
      },
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  let registered = false, failFirst = true
  const publications = []
  const backend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [], runtimes: {} }
      if (path.endsWith('/cloud/status')) return {}
      if (path.endsWith('/claim')) {
        if (!registered) throw new Error('runtime ownership changed; publish before claiming')
        return { commands: [] }
      }
      if (path.endsWith('/publish')) {
        if (failFirst) { failFirst = false; throw new Error('transient') }
        registered = true
        publications.push(body)
        return { sessions: body.sessions.map((s, i) => ({ session_id: s.session_id, id: i + 1 })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend)
  await assert.rejects(bridge.tick(), /transient/)
  await bridge.tick()
  assert.equal(bridge.initialPublishDone, true, 'the next tick republishes instead of failing on claim forever')
  assert.deepEqual(publications[0].sessions.map(s => s.session_id), ['ok', 'broken'])
  assert.ok(publications[0].sessions.every(s => s.events.length === 0), 'first publication is index-only')
  assert.ok(publications.slice(1).flatMap(p => p.sessions).every(s => s.session_id !== 'broken'), 'unreadable log is not projected')
})

test('loaded live sessions skip redundant publications and incrementally project appended events', async () => {
  const events = [
    { seq: 0, type: 'user/message', data: { id: 'u0', content: [{ type: 'text', text: 'hello' }] } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'hi' }] } } },
  ]
  const agent = {
    status: 'idle',
    session: {
      header: { cwd: '/tmp/live' },
      snapshotEvents: () => events.slice(),
    },
  }
  const services = {
    sessionController: { list: async () => ({ items: [{ sessionId: 'live-1', blank: false, running: false, title: 'Live', cwd: '/tmp/live' }] }) },
    agents: { get: id => id === 'live-1' ? agent : undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const publications = []
  const backend = {
    call: async (path, body) => {
      if (path.includes('/sessions')) return { sessions: [], runtimes: { gui: false } }
      if (path.endsWith('/publish')) {
        publications.push(body)
        return { sessions: (body.sessions ?? []).map((s, i) => ({ session_id: s.session_id, id: 500 + i })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  await bridge.publish()
  assert.equal(publications.length, 1)
  assert.equal(publications[0].sessions[0].events.length, 2)

  // Unchanged live session does not post another publish.
  await bridge.publish()
  await bridge.publish()
  assert.equal(publications.length, 1)

  // Appending a new assistant message in the same turn:step increments its index without rescanning from seq 0.
  events.push({ seq: 2, type: 'assistant/message', data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: 'part 2' }] } } })
  await bridge.publish()
  assert.equal(publications.length, 2)
  assert.equal(publications[1].sessions[0].events.length, 1)
  assert.equal(publications[1].sessions[0].events[0].payload.id, 'dsh:live-1:1:0:1')
  assert.equal(publications[1].sessions[0].dto.dsh_history_replay, undefined)

  // Rewriting a suffix can reuse both the old event count and final sequence.
  const previous = events[2]
  events[2] = { ...previous, data: { ...previous.data, message: { content: [{ type: 'text', text: 'rewritten' }] } } }
  await bridge.publish()
  const rebuilt = publications[2].sessions[0]
  assert.equal(rebuilt.dto.dsh_history_replay.cold, false)
  assert.equal(rebuilt.dto.dsh_history_replay.start, true)
  assert.equal(rebuilt.dto.dsh_history_replay.finish, true)
  assert.deepEqual(rebuilt.events.map(event => event.payload.text), ['hello', 'hi', 'rewritten'])
})

test('oversized cold sessions are byte-chunked and oversized single events are truncated under the publish limit', async () => {
  const bigChunk = 'A'.repeat(1_100_000)
  const hugeEvent = 'B'.repeat(2_500_000)
  const events = [
    { seq: 0, type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: bigChunk }] } } },
    { seq: 1, type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: bigChunk }] } } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c3', content: [{ type: 'text', text: hugeEvent }] } } },
  ]
  const services = {
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'giant', blank: false, running: false, updatedAt: 10, title: 'Giant', cwd: '/tmp/g' }] }),
      inspect: async () => ({ inheritedEventCount: 0, events }),
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const sizes = []
  const seenKeys = []
  const backend = {
    call: async (path, body) => {
      if (path.includes('/sessions')) return { sessions: [] }
      if (path.endsWith('/publish')) {
        const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
        assert.ok(bytes < 2.5 * 1024 * 1024, `publish payload ${bytes} must stay well below 8 MiB limit`)
        sizes.push(bytes)
        for (const s of body.sessions ?? []) for (const ev of s.events ?? []) seenKeys.push(ev.key)
        return { sessions: (body.sessions ?? []).map((s, i) => ({ session_id: s.session_id, id: 700 + i })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  await bridge.publish()
  assert.ok(sizes.length >= 2, 'events totaling >2 MiB must split into multiple byte-bounded chunks')
  assert.deepEqual(seenKeys, ['log:0', 'log:1', 'log:2'])
})

test('oversized cold histories replay a bounded tail and publish later appends incrementally', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-runtime-tail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'session.v4.jsonl.zstd')
  const sessionId = 'oversized-cold'
  const header = { id: sessionId, isSeeded: false }
  const event = (seq, text = `message ${seq}`) => ({
    type: 'user/message', seq, time: 1000 + seq,
    data: { id: `m-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  const frame = value => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
  await writeFile(path, Buffer.concat([
    frame({ type: 'session', version: 4, id: sessionId, createdAt: 1, isSeeded: false, delegationDepth: 0 }),
    ...Array.from({ length: 12 }, (_, seq) => frame(event(seq, `message ${seq} ${'x'.repeat(1024 * 1024)}`))),
  ]))
  let fileInfo = await fsStat(path)
  let row = { sessionId, title: 'Oversized', blank: false, running: false, updatedAt: 100, cwd: '/tmp/oversized' }
  let fullReads = 0
  const publications = []
  const services = {
    sessionController: { list: async () => ({ items: [row] }) },
    sessionPersistence: {
      stat: async () => ({
        header, sizeBytes: fileInfo.size, mtimeMs: fileInfo.mtimeMs,
        location: { kind: 'jsonl', path },
      }),
    },
    sessionQuery: {
      observeSession: async () => {
        fullReads++
        throw new Error('full history read must not run for an oversized log')
      },
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const backend = {
    call: async (request, body) => {
      if (request.includes('/sessions')) return { sessions: [] }
      if (request.endsWith('/publish')) {
        publications.push(...body.sessions)
        return { sessions: (body.sessions ?? []).map((session, index) => ({ session_id: session.session_id, id: 900 + index })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend)
  await bridge.publish()

  const firstChunks = publications.filter(entry => entry.session_id === sessionId)
  const first = firstChunks[0]
  const lastFirst = firstChunks.at(-1)
  const firstEvents = firstChunks.flatMap(entry => entry.events)
  assert.ok(first)
  assert.equal(fullReads, 0)
  assert.ok(firstChunks.length > 1, 'tail replay must span multiple publish chunks')
  const replayChunks = firstChunks.map(entry => entry.dto.dsh_history_replay)
  assert.ok(replayChunks.every(meta => meta.id === replayChunks[0].id), 'one replay id across all chunks')
  assert.ok(replayChunks.every(meta => meta.cold === true), 'every cold chunk carries the history marker')
  assert.ok(replayChunks.every(meta => meta.tail_start === replayChunks[0].tail_start), 'one tail_start across all chunks')
  assert.deepEqual(replayChunks.map(meta => meta.start), replayChunks.map((_, index) => index === 0))
  assert.deepEqual(replayChunks.map(meta => meta.finish), replayChunks.map((_, index) => index === replayChunks.length - 1))
  assert.equal(firstEvents.at(-1).key, 'log:11')
  assert.ok(Number(firstEvents[0].key.split(':')[1]) > 0, 'only the bounded tail is replayed')
  assert.equal(first.dto.dsh_history_replay.start, true)
  assert.equal(lastFirst.dto.dsh_history_replay.finish, true)
  assert.equal(first.dto.dsh_history_replay.tail_start, Number(firstEvents[0].key.split(':')[1]))
  assert.equal(lastFirst.dto.cold_cursor, 11)

  publications.length = 0
  await appendFile(path, frame(event(12, 'new tail message')))
  fileInfo = await fsStat(path)
  row = { ...row, updatedAt: 101 }
  await bridge.publish()

  const next = publications.find(entry => entry.session_id === sessionId)
  assert.ok(next)
  assert.equal(fullReads, 0)
  assert.deepEqual(next.events.map(entry => entry.key), ['log:12'])
  assert.equal(next.events[0].payload.text, 'new tail message')
  assert.equal(next.dto.dsh_history_replay.tail_start, 12)
  assert.equal(next.dto.cold_cursor, 12)
})

test('an interrupted full or tail history publish leaves no cold checkpoint and a fresh bridge completes it', async () => {
  const sessionId = 'interrupted'
  const eventCount = 129
  const events = Array.from({ length: eventCount }, (_, seq) => ({
    seq,
    type: 'user/message',
    data: { id: `u-${seq}`, content: [{ type: 'text', text: 'hello' }] },
  }))
  for (const directoryFirst of [false, true]) for (const tailReplay of [false, true]) {
    let reads = 0
    const services = {
      sessionController: {
        list: async () => ({ items: [{ sessionId, blank: false, updatedAt: Date.now(), title: 'Interrupted', cwd: '/tmp/p' }] }),
        inspect: async () => {
          reads++
          return {
            inheritedEventCount: 0,
            events,
            ...(tailReplay ? { tail: { mode: 'tail', retainedEvents: events.length }, tailStartSeq: 0 } : {}),
          }
        },
      },
      kodeAgents: { profiles: { binding: () => undefined } },
    }
    let fail = true
    let stored
    const accepted = new Set()
    const replayChunks = []
    const backend = {
      call: async (path, body) => {
        if (path.split('?')[0].endsWith('/sessions')) return { sessions: stored ? [stored] : [] }
        if (!path.endsWith('/publish')) return {}
        for (const session of body.sessions) {
          if (session.dto.dsh_history_replay) replayChunks.push(session.dto.dsh_history_replay)
          if (fail && session.events.some(event => event.key === 'log:128')) throw new Error('last chunk failed')
          stored = { ...session.dto, id: 1, runtime: 'dsh', runtime_session_id: sessionId }
          for (const event of session.events) accepted.add(event.key)
        }
        return { sessions: body.sessions.map(session => ({ id: 1, session_id: session.session_id })) }
      },
    }
    const context = { get: key => services[key], logger: { warn() {} } }
    const first = new RuntimeBridge(context, backend)
    if (directoryFirst) await first.publish({ directoryOnly: true })
    await assert.rejects(first.publish(), /last chunk failed/)
    assert.equal(accepted.size, 128)
    assert.equal(stored.cold_stamp, undefined)
    assert.equal(stored.cold_cursor, undefined)

    fail = false
    const second = new RuntimeBridge(context, backend)
    if (directoryFirst) await second.publish({ directoryOnly: true })
    await second.publish()
    assert.equal(reads, 2)
    assert.equal(accepted.size, eventCount)
    assert.equal(stored.cold_cursor, 128)
    assert.ok(stored.cold_stamp)
    assert.deepEqual(replayChunks.map(({ start, finish }) => [start, finish]), [
      [true, false], [false, true], [true, false], [false, true],
    ])
    assert.equal(replayChunks[0].id, replayChunks[1].id)
    assert.equal(replayChunks[2].id, replayChunks[3].id)
    assert.notEqual(replayChunks[0].id, replayChunks[2].id)
    assert.ok(replayChunks.every(meta => meta.tail_start === (tailReplay ? 0 : undefined)))
  }
})

test('one failing session publish does not prevent other cold sessions from stamping, and restart skips unchanged persisted cold_stamp', async () => {
  const reads = new Map()
  const rows = [
    { sessionId: 'bad', blank: false, running: false, updatedAt: 100, title: 'Bad', cwd: '/tmp/p' },
    { sessionId: 'good', blank: false, running: false, updatedAt: 100, title: 'Good', cwd: '/tmp/p' },
  ]
  const services = {
    sessionController: {
      list: async () => ({ items: rows }),
      inspect: async id => {
        reads.set(id, (reads.get(id) ?? 0) + 1)
        return { inheritedEventCount: 0, events: [{ seq: 0, time: 100, type: 'user/message', data: { id: `u-${id}`, source: { kind: 'user' }, content: [{ type: 'text', text: id }] } }] }
      },
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const stored = new Map()
  let failBad = true
  let emptyBootPublishes = 0
  const backend = {
    call: async (path, body) => {
      if (path.includes('/sessions')) return { sessions: [...stored.values()] }
      if (path.endsWith('/publish')) {
        if (!body.sessions.length) emptyBootPublishes++
        for (const s of body.sessions) {
          if (failBad && s.session_id === 'bad' && s.events.length) throw new Error('simulated 413')
          const id = stored.get(s.session_id)?.id ?? (800 + stored.size)
          stored.set(s.session_id, { ...s.dto, id, runtime: 'dsh', runtime_session_id: s.session_id })
        }
        return { sessions: body.sessions.map(s => ({ session_id: s.session_id, id: stored.get(s.session_id).id })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend)
  bridge.initialPublishDone = true
  bridge.known = new Map()
  await assert.rejects(bridge.publish(), /simulated 413/)
  assert.equal(reads.get('bad'), 1)
  assert.equal(reads.get('good'), 1)
  // Next pass: 'good' is stamped and must NOT be re-read; only 'bad' is retried.
  failBad = false
  await bridge.publish()
  assert.equal(reads.get('bad'), 2)
  assert.equal(reads.get('good'), 1, 'good session stayed stamped despite bad session failing')
  assert.deepEqual(stored.get('good').preview, { text: 'good', role: 'user', ts: 100 })

  // Fresh RuntimeBridge after restart sees persisted cold_stamp on both sessions -> 0 cold reads!
  reads.clear()
  const restarted = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend)
  await restarted.publish()
  assert.equal(reads.size, 0, 'restarted bridge must skip inspecting unchanged cold sessions')
  assert.equal(restarted.initialPublishDone, true)
  assert.deepEqual(restarted.known.get('good').preview, { text: 'good', role: 'user', ts: 100 })
  assert.equal(emptyBootPublishes, 1, 'restarted bridge still registers boot_id online with empty publish')
})

test('versioned setup-only cold sessions are cached across passes until updatedAt changes', async () => {
  let reads = 0
  let row = { sessionId: 'native:claude:empty', blank: false, running: false, updatedAt: 500, cwd: '/tmp/p' }
  const services = {
    sessionController: { list: async () => ({ items: [row] }) },
    sessionQuery: {
      observeSession: async () => {
        reads++
        return { inheritedEventCount: 0, events: [{ type: 'permission/preset' }], [Symbol.dispose]() {} }
      },
    },
    agents: { get: () => undefined },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const backend = {
    call: async (path, body) => path.includes('/sessions') ? { sessions: [] } : { sessions: [] },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)
  await bridge.publish()
  await bridge.publish()
  await bridge.publish()
  assert.equal(reads, 1)
  row = { ...row, updatedAt: 501 }
  await bridge.publish()
  assert.equal(reads, 2)
})

// Creating a conversation used to wait for a cold native CLI probe (up to its
// 45s timeout) and then for a full-directory publish over every history. Both
// belong off the caller's path: the requested model is a provisional route and
// the directory refreshes in the background.
test('create_session does not wait for a cold model probe or a full directory publish', async () => {
  const profile = { id: 'worker', name: 'Worker', type: 'cursor', defaultModel: 'slow-model' }
  const rows = [], agents = [], selections = []
  const defaultModel = { model: 'slow-model', reasoningEffort: 'high', fast: false, modelConfig: { context: '500k' } }
  const services = {
    kodeAgents: {
      profiles: { list: () => [profile], defaultModelFor: () => defaultModel, sharedState: { desktop_ids: {} }, bind: async () => {}, binding: () => ({ profile }) },
      hasRuntime: () => true, recordBinding() {},
      adapter: {
        warmModels: async () => null,
        // A cold probe that never settles: creation must not await it.
        listModels: () => new Promise(() => {}),
      },
    },
    agents: { get: id => agents.find(agent => agent.id === id) },
    workspaceRegistry: { resolveByPath: async () => ({ id: 'workspace' }) },
    sessionController: {
      create: async ({ sessionId }) => {
        const blank = createTestSession(sessionId)
        const agent = { id: sessionId, status: 'idle', session: createTestSession(sessionId, [], { ...blank.header, cwd: tmpdir() }), selectModel: route => selections.push(route), ctx: { sessions: { flush: async () => {} } } }
        agents.push(agent); rows.push({ sessionId, cwd: tmpdir(), blank: true })
        return { sessionId }
      },
      resolveAgent: async id => ({ agent: agents.find(agent => agent.id === id) }),
      list: async () => ({ items: rows }),
    },
  }
  let publishes = 0
  const backend = { call: async (path, body) => {
    if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }
    publishes++
    return { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: 100 })) }
  } }
  const bridge = new RuntimeBridge({ get: key => services[key], logger: { warn() {} } }, backend)
  // A directory pass that never finishes must not hold the command open.
  bridge.publish = () => new Promise(() => {})
  const started = Date.now()
  const result = await bridge.execute({ id: 'cold-create', kind: 'create_session', payload: { backend_key: 'dsh:worker', cwd: tmpdir() } })
  const elapsed = Date.now() - started
  assert.equal(result.id, 100)
  assert.ok(elapsed < 4000, `creation waited ${elapsed}ms for a cold probe`)
  assert.deepEqual(selections, [{ provider: 'kode-agent-worker', model: 'slow-model', reasoningEffort: 'high' }], 'the requested model is the provisional route')
  assert.deepEqual(result.model_config, { context: '500k' })
  const config = agents[0].session.snapshotEvents().find(event => event.type === 'plugin:kode/model-config')
  assert.deepEqual(config.data, { provider: 'kode-agent-worker', model: 'slow-model', modelConfig: { context: '500k' } })
  const fast = agents[0].session.snapshotEvents().find(event => event.type === 'plugin:kode/model-fast')
  assert.equal(fast.data.fast, false)
  assert.equal(publishes, 1, 'only the routing reservation is on the caller path')
})

test('stale unopened history stays index-only while recent and explicitly requested sessions hydrate', async () => {
  const now = Date.now(), rows = [
    { sessionId: 'old', updatedAt: now - 8 * 86400000 },
    { sessionId: 'recent', updatedAt: now },
    { sessionId: 'older', updatedAt: now - 20 * 86400000 },
    { sessionId: 'warm', updatedAt: now - 2 * 86400000 },
  ].map(row => ({ ...row, title: row.sessionId, cwd: '/fixture', blank: false }))
  const reads = [], records = new Map(), services = {
    sessionController: { list: async () => ({ items: rows }), inspect: async id => { reads.push(id); return { events: [{ seq: 0, type: 'user/message', data: { id, content: [{ type: 'text', text: id }] } }] } } },
    agents: { get: () => undefined }, workspaceRegistry: { archivedSessionIds: [] }, kodeAgents: { profiles: { binding: () => undefined } },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, { call: async (path, body) => {
    if (path.includes('/sessions')) return { sessions: [...records.values()] }
    if (path.endsWith('/publish')) return { sessions: body.sessions.map(row => {
      const id = records.get(row.session_id)?.id ?? records.size + 1
      records.set(row.session_id, { ...row.dto, id, runtime: 'dsh', runtime_session_id: row.session_id })
      return { session_id: row.session_id, id }
    }) }
    return {}
  } })
  await bridge.publish({ directoryOnly: true }); assert.equal(records.size, 4); assert.deepEqual(reads, [])
  await bridge.publish({ coldLimit: 2 }); assert.deepEqual(reads, ['recent'])
  await bridge.publish({ coldLimit: 0, priorityIds: ['old'] }); assert.deepEqual(reads, ['recent', 'old'])
  bridge.backgroundColdNextAt = 0
  bridge.warmColdNextAt = 0
  await bridge.publish({ coldLimit: 2 }); assert.deepEqual(reads, ['recent', 'old', 'warm'])
  bridge.backgroundColdNextAt = 0
  bridge.oldColdNextAt = 0
  await bridge.publish({ coldLimit: 2 }); assert.deepEqual(reads, ['recent', 'old', 'warm', 'older'])
})

test('background replay tails oversized zstd logs without reading their full history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-history-budget-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'session.v4.jsonl.zstd')
  const header = { type: 'session', version: 4, id: 'large', createdAt: 1, isSeeded: false, delegationDepth: 0 }
  const event = (seq, text) => ({
    type: 'user/message', seq, time: 100 + seq,
    data: { id: `large-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] },
  })
  const frame = value => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`))
  const compressed = Buffer.concat([
    frame(header),
    frame(event(0, 'a'.repeat(6 * 1024 * 1024))),
    frame(event(1, 'b'.repeat(6 * 1024 * 1024))),
  ])
  assert.ok(compressed.length < 1024 * 1024)
  await writeFile(path, compressed)

  const rows = ['large', 'small'].map((sessionId, index) => ({ sessionId, title: sessionId, cwd: root, blank: false, updatedAt: Date.now() - index }))
  const reads = [], stats = [], published = [], records = new Map()
  const services = {
    sessionController: { list: async () => ({ items: rows }) },
    sessionPersistence: { stat: async id => {
      stats.push(id)
      return id === 'large'
        ? { header: { id, isSeeded: false }, location: { kind: 'jsonl', path }, sizeBytes: compressed.length }
        : { sizeBytes: 123 }
    } },
    sessionQuery: { observeSession: async id => {
      reads.push(id)
      return { events: [{ seq: 0, type: 'user/message', data: { id, content: [{ type: 'text', text: id }] } }], [Symbol.dispose]() {} }
    } },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, { call: async (route, body) => {
    if (route.includes('/sessions')) return { sessions: [...records.values()] }
    if (!route.endsWith('/publish')) return {}
    published.push(...body.sessions)
    return { sessions: body.sessions.map(row => {
      const id = records.get(row.session_id)?.id ?? records.size + 1
      records.set(row.session_id, { ...row.dto, id, runtime: 'dsh', runtime_session_id: row.session_id })
      return { id, session_id: row.session_id }
    }) }
  } })

  await bridge.publish({ directoryOnly: true })
  assert.deepEqual(stats, [])
  await bridge.publish({ coldLimit: 1 })
  assert.deepEqual(reads, [])
  assert.deepEqual(stats, ['large'])
  assert.equal(records.get('large').cold_cursor, 1)
  assert.ok(records.get('large').cold_stamp)
  assert.equal(published.at(-1).events.at(-1).key, 'log:1')
  assert.ok(published.at(-1).dto.dsh_history_replay.tail_start > 0)
  bridge.backgroundColdNextAt = 0
  await bridge.publish({ coldLimit: 1 })
  bridge.backgroundColdNextAt = 0
  await bridge.publish({ coldLimit: 1 })
  assert.deepEqual(stats, ['large', 'small'])
  assert.deepEqual(reads, ['small'])
  assert.ok(records.get('small').cold_stamp)
})

test('runtime input unarchives an archived session before prompt and republishes busy while keeping other archived sessions hidden', async () => {
  const archived = new Set(['archived-resumed', 'archived-silent'])
  const order = [], publications = [], events = []
  const agents = new Map()
  const services = {
    agents: { get: id => agents.get(id) },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      unarchiveSession: async id => {
        order.push(`unarchive:${id}`)
        archived.delete(id)
      },
    },
    kodeAgents: { profiles: { binding: () => undefined } },
    sessionController: {
      list: async () => ({
        items: [
          { sessionId: 'archived-resumed', title: 'Resumed', cwd: '/tmp', blank: false, running: agents.get('archived-resumed')?.status === 'running' },
          { sessionId: 'archived-silent', title: 'Silent', cwd: '/tmp', blank: false, running: false },
        ],
      }),
      inspect: async id => {
        assert.notEqual(id, 'archived-silent', 'unwoken archived session must not be inspected')
        return { events }
      },
      prompt: async ({ sessionId, requestId, content }) => {
        assert.equal(archived.has(sessionId), false, 'session must be unarchived before prompt')
        order.push(`prompt:${sessionId}`)
        events.push(
          { seq: events.length, type: 'turn/start', data: {} },
          { seq: events.length + 1, type: 'user/message', data: { id: requestId, role: 'user', source: { kind: 'user' }, content } },
        )
        agents.set(sessionId, {
          id: sessionId,
          status: 'running',
          session: { header: { cwd: '/tmp' }, snapshotEvents: () => events },
        })
        return { accepted: true }
      },
    },
  }
  const backend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) {
        return {
          sessions: [
            { runtime: 'dsh', runtime_session_id: 'archived-resumed', status: 'idle' },
            { runtime: 'dsh', runtime_session_id: 'archived-silent', status: 'idle' },
          ],
        }
      }
      if (path.endsWith('/publish')) {
        publications.push(body)
        return { sessions: body.sessions.map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
      }
      return {}
    },
  }
  const bridge = new RuntimeBridge({ get: key => services[key] }, backend)

  await bridge.publish()
  assert.deepEqual(
    publications.flatMap(batch => batch.sessions).map(row => [row.session_id, row.dto.status]).sort(),
    [['archived-resumed', 'exited'], ['archived-silent', 'exited']],
  )
  publications.length = 0
  bridge.dirty = false

  await assert.rejects(
    bridge.execute({ id: 'recovery-blank', session_id: 'archived-resumed', kind: 'input', payload: { text: 'should reject', only_if_blank: true } }),
    /archived/,
  )
  assert.deepEqual(order, [])
  assert.equal(archived.has('archived-resumed'), true)
  assert.equal(bridge.dirty, false)

  const accepted = await bridge.execute({
    id: 'resume-input-1',
    session_id: 'archived-resumed',
    kind: 'input',
    payload: { text: 'Continue archived session' },
  })
  assert.deepEqual(accepted, { accepted: true, delivery: 'queued', item_id: 'resume-input-1' })
  assert.deepEqual(order, ['unarchive:archived-resumed', 'prompt:archived-resumed'])
  assert.equal(bridge.dirty, true)
  assert.deepEqual([...archived], ['archived-silent'])

  await bridge.publish()
  const rows = publications.flatMap(batch => batch.sessions)
  const resumed = rows.find(row => row.session_id === 'archived-resumed')
  assert.ok(resumed, 'resumed session must be republished after unarchive')
  assert.equal(resumed.dto.status, 'busy')
  assert.ok(resumed.events.some(event => event.kind === 'session.status' && event.payload.status === 'busy'))
  assert.ok(resumed.events.some(event => event.kind === 'message' && event.payload.text === 'Continue archived session'))
  assert.equal(rows.some(row => row.session_id === 'archived-silent'), false, 'silent archived session must stay filtered out')
})

test('five concurrent streams materialize once per window and flush final chunks', async () => {
  const bridge = new RuntimeBridge({}, {})
  let reads = 0
  for (let i = 0; i < 5; i++) {
    const parts = []
    bridge.streams.set(i, { sessionId: String(i), id: String(i), assembler: {
      push: part => parts.push(part), blocks: () => { reads++; return [{ type: 'text', text: parts.join('') }] },
    } })
    for (let revision = 1; revision <= 500; revision++) bridge.queueStream(i, { revision, chunk: '掌' })
  }
  assert.equal(reads, 0)
  bridge.flushStream(0, bridge.streams.get(0))
  await new Promise(resolve => setTimeout(resolve, 220))
  assert.equal(reads, 5)
  for (let i = 0; i < 5; i++) {
    const [row] = bridge.extra.get(String(i))
    assert.equal(row.payload.text, '掌'.repeat(500))
    assert.equal(row.key, `stream:${i}:500`)
  }
})

test('stream-only publications share one request and map unordered IDs by session', async () => {
  const bridge = new RuntimeBridge({}, {})
  const requests = [], done = []
  bridge.call = async (_, body) => {
    requests.push(body)
    return { sessions: body.sessions.map(({ session_id }, id) => ({ session_id, id })).reverse() }
  }
  const entries = Array.from({ length: 5 }, (_, i) => ({ row: { sessionId: String(i) }, dto: {}, publication: [{ key: String(i) }] }))
  await bridge.publishStreams(entries, entry => done.push(entry), assert.fail)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].sessions.length, 5)
  assert.deepEqual(done, entries)
  assert.equal(bridge.ids.get('4'), 4)
})

test('coldQueue drops sessions that become live so background backfill does not spin', async () => {
  const now = Date.now()
  const rows = [{ sessionId: 's-live', title: 'Live', blank: false, updatedAt: now }]
  const liveAgents = new Map()
  const ctx = {
    sessionController: { list: async () => ({ items: rows }) },
    agents: { get: id => liveAgents.get(id), values: () => liveAgents.values() },
    kodeAgents: { profiles: { binding: () => undefined } },
  }
  const bridge = new RuntimeBridge(ctx, {
    call: async (path, body) => {
      if (path.includes('/sessions')) return { sessions: [] }
      if (path.endsWith('/publish')) return { sessions: (body.sessions ?? []).map((s, i) => ({ session_id: s.session_id, id: i + 1 })) }
      return {}
    },
  })
  await bridge.publish({ directoryOnly: true })
  assert.equal(bridge.coldQueue.has('s-live'), true)
  // Session attaches as a live agent before cold backfill runs
  liveAgents.set('s-live', { id: 's-live', status: 'idle', session: { header: { cwd: '/tmp' }, snapshotEvents: () => [] } })
  await bridge.publish({ coldOnly: true, coldLimit: 1 })
  assert.equal(bridge.coldQueue.has('s-live'), false)
  assert.equal(bridge.hasDueColdBackfill(), false)
})

test('a live blank child is neither published incrementally nor retired by a full scan', async () => {
  let scans = 0
  const agents = new Map()
  const bridge = new RuntimeBridge({
    agents, sessionController: { list: async () => { scans++; return { items: [] } } },
    sessionQuery: { getListMetadata: () => ({ blank: true }) },
    kodeAgents: { profiles: { binding: () => undefined } },
  }, { call: async (_, body) => {
    assert.deepEqual(body?.sessions ?? [], [])
    return { sessions: [] }
  } })
  await bridge.publish()
  agents.set('new', { id: 'new', status: 'running', session: { header: {}, snapshotEvents: () => [] } })
  await bridge.publish({ dirtyOnly: true, dirtyIds: ['new'] })
  assert.equal(scans, 1)
  bridge.known.set('new', { status: 'busy' })
  await bridge.publish({ listMaxAgeMs: 0 })
  assert.equal(bridge.known.get('new').status, 'busy')
})

test('completion release waits for the same running agent to become idle', async () => {
  const agent = { id: 'child', status: 'running' }, released = []
  const bridge = new RuntimeBridge({ agents: new Map([[agent.id, agent]]),
    kodeNativeFactory: { release: id => released.push(id) } }, {})
  await bridge.execute({ kind: 'release', session_id: agent.id })
  assert.deepEqual(released, [])
  agent.status = 'idle'
  await bridge.releaseOnIdle(agent)
  await bridge.releaseOnIdle(agent)
  assert.deepEqual(released, ['child'])
})

test('only authenticated desktop prompts record Owner provenance', async t => {
  const session = createTestSession('browser-owner', [])
  const append = input => agent.session.append('user/message', input, { surfaceOp: 'append' })
  const agent = { session, followup: append, ctx: {} }
  class Controller {
    ctx = { invocation: { peer: { principal: { kind: 'owner' } } } }
    async resolveAgent() { return { agent } }
    async prompt(request) {
      append({ id: 'message-' + request.requestId, role: 'user',
        source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      return { accepted: true }
    }
  }
  const controller = new Controller()
  const bridge = new RuntimeBridge({ get: key => key === 'sessionController' ? controller : undefined }, {})
  const { isOwnerBrowserSession, installOwnerBrowserPrompt } = await import('../src/browser-agent-broker.js')
  t.after(installOwnerBrowserPrompt(controller))
  await controller.prompt({ sessionId: session.id, requestId: 'desktop', content: [{ type: 'text', text: 'Desktop' }] }, new AbortController().signal)
  assert.equal(isOwnerBrowserSession(agent, () => undefined), true)
  controller.ctx = {}
  append({ id: 'clear', role: 'user', source: { kind: 'kode-session-clear' }, content: [] })
  assert.equal(isOwnerBrowserSession(agent, () => undefined), true)
  const child = { session: { header: { origin: 'subagent', parentSession: session.id }, snapshotEvents: () => [] } }
  assert.equal(isOwnerBrowserSession(child, () => session), true)
  assert.equal(isOwnerBrowserSession(child, () => undefined), false)
  for (const text of ['watch', 'WeCom', 'mobile', 'external']) {
    agent.session = createTestSession('browser-owner', [])
    await bridge.execute({ id: text, kind: 'input', session_id: session.id, payload: { text } })
    assert.equal(isOwnerBrowserSession(agent, () => undefined), false)
  }
  agent.session = createTestSession('browser-owner', [])
  agent.ctx.sessions = { flush: async () => {} }
  await bridge.execute({ id: 'handoff', kind: 'input', session_id: session.id, payload: { text: 'recover', only_if_blank: true } })
  assert.equal(isOwnerBrowserSession(agent, () => undefined), false)
})

test('activity runtime dispatch uses stored draft and validates live plugin actions', async () => {
  const calls = []
  const runtime = new RuntimeBridge({}, {}, {
    activityHost: { sendDraft: async input => calls.push(input) },
    activityRegistry: {
      list: async () => ({ items: [{ entityKey: 'plugin:x:y', providerId: 'x', itemId: 'y',
        plugin: { actions: [{id:'send'}, {id:'reopen'}, {id:'blocked',disabled:true}] } }] }),
      act: async input => { calls.push(input); return { ok: true } },
    },
  })
  await runtime.execute({kind:'activity.send_outbound',payload:{id:'t',expected_version:7,content:'ignore'}})
  assert.deepEqual(calls[0], { id:'t',expected_version:7 })
  const act = action_id => runtime.execute({id:'event-1',kind:'activity.plugin_action',payload:{entity_key:'plugin:x:y',action_id}})
  for (const action of ['reopen','blocked','absent']) await assert.rejects(act(action))
  await act('send')
  assert.equal(calls.length,2)
  assert.equal(calls[1].requestId,'event-1')
})
