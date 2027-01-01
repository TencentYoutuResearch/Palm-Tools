import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import ProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { assistantStreamFirstTokenTime, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import * as factoryPlugin from '../src/native-agent-factory.js'
import { installNativeStartupBarrier } from '../src/native-startup.js'
import {buildHistorySeed,nativeDelta} from '../src/native-history.js'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalBashExecutor from '@deepseek-ai/dsh-bash-local'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { AgentProfiles } from '../src/agent-profiles.js'
import { mountNativeCommands } from '../src/native-commands.js'
import { pendingShellContext } from '../src/native-shell.js'
import { installQueueSteering } from '../src/queue-steering.js'
import { relayInput } from '../src/message-pages.js'
import { AcpTurnCancelledError } from '../src/acp-session.js'
import { mkdtemp, rm, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function load(ctx, plugin, ...args) {
  const fiber = await ctx.plugin(plugin, ...args)
  await fiber.await?.()
  return fiber
}
async function host(adapter, official = false, requests = false, fixture = {}) {
  const ctx = new Context(), stored = new Map(), writers = new Map()
  await load(ctx,SessionStore); await load(ctx,PersistedSessionDataService); await load(ctx,AgentRegistry); await load(ctx,ProjectionRegistry)
  ctx.provide('tools', { getAll: () => [], schemas: () => [], resolve: async () => ({ tools: [], schemas: [], dispose() {} }) })
  ctx.provide('agentPresets', { register: async () => () => {} })
  ctx.provide('kodeAgents', { adapter, profiles: fixture.profiles })
  const makeHandle = (row, write) => {
    const handle = { header: row.header, inheritedEventCount: 0,
      read: async () => { fixture.onRead?.(row.header.id); return { events: [...row.events], eventState: fixture.eventState } },
      append: async events => { assert.equal(events[0]?.seq ?? row.events.length, row.events.length); row.events.push(...events) },
      flush: async () => {}, close: async () => { if (writers.get(row.header.id) === handle) writers.delete(row.header.id) },
    }
    if (write) { if (writers.has(row.header.id)) throw new Error('already owned'); writers.set(row.header.id, handle) }
    return handle
  }
  ctx.provide('sessionPersistence', {
    create: async header => { if (stored.has(header.id)) throw new Error('already exists'); const row = { header, events: [] }; stored.set(header.id, row); return makeHandle(row, true) },
    open: async (id, access) => { fixture.onOpen?.(id); if (!stored.has(id)) throw new Error('not found'); return makeHandle(stored.get(id), access === 'write') },
  })
  ctx.on('session/event', (session, event) => { const row = stored.get(session.id); if (row && writers.has(session.id)) { assert.equal(event.seq, row.events.length); row.events.push(event) } })
  ctx.on('session/flush', async () => {})
  if (official) {
    if (requests) { await load(ctx,LlmRuntime); await load(ctx,SystemPrompt) }
    else { ctx.provide('llm', {}); ctx.provide('systemPrompt', { variable: () => () => {} }) }
    await load(ctx,AgentLoop, { agents: [], maxParallelToolCalls: 10 })
  } else {
    ctx.agents.setFactory({ createAgent() { throw new Error('official create') }, createFromData() { throw new Error('official createFromData') }, resume() { throw new Error('official resume') } })
    ctx.provide('agentLoop', {})
  }
  const fiber = await load(ctx,fixture.factoryPlugin ?? factoryPlugin)
  return { ctx, stored, writers, fiber }
}
const message = (id, text) => ({ id, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text }] })
const options = { sessionId: 'session-native-check', agentOptions: { provider: 'kode-agent-fixture', model: 'fixture' }, meta: { cwd: '/tmp' } }

test('native resume binds SessionData to the desktop projection service', async () => {
  // The npm alpha.4 package still folds projections on the array. The desktop
  // alpha.4 package delegates state reads from the array to the bound service.
  const factoryUrl = new URL('../src/native-agent-factory.js?desktop-session-data', import.meta.url)
  const realData = JSON.stringify(import.meta.resolve('@deepseek-ai/dsh-session-data'))
  const source = `
    export * from ${realData}
    import { ArraySessionData as Base } from ${realData}
    export class ArraySessionData extends Base {
      constructor(log, service) { super(log); this.service = service }
      getState(key) { return this.service.getState(this, key) }
      readonlyView() {
        return Object.assign(super.readonlyView(), { getState: key => this.getState(key) })
      }
    }
  `
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    const desktopData = specifier === '@deepseek-ai/dsh-session-data' && context.parentURL === factoryUrl.href
    return nextResolve(desktopData ? `data:text/javascript,${encodeURIComponent(source)}` : specifier, context)
  } })
  let desktopFactory
  try { desktopFactory = await import(factoryUrl) }
  finally { hooks.deregister() }

  const h = await host({ closeSession: async () => {} }, false, false, { factoryPlugin: desktopFactory })
  try {
    const first = await h.ctx.agents.create(options)
    first.agent.followup(message('before-resume', 'Persist a turn')); await first.agent.whenIdle()
    await first.dispose()
    const stateOf = h.ctx.sessionProjections.stateOf.bind(h.ctx.sessionProjections)
    const keys = []
    h.ctx.get('sessionData').getState = (data, key) => {
      keys.push(key)
      return { state: stateOf(data, key) }
    }
    h.ctx.sessionProjections.stateOf = (session, key) => session.readonlyView().getState(key)?.state
    const restored = await h.ctx.agents.resume({ resumeSessionId: options.sessionId, agentOptions: options.agentOptions })
    assert.equal(restored.agent.turn, 1)
    assert.ok(keys.includes('kodeTurnBoundary'))
    await restored.dispose()
    assert.equal(h.writers.size, 0)
  } finally { await h.ctx.fiber.dispose() }
})

test('startup skips stored bindings; legacy composition migrates only the resumed session, under one write handle', async () => {
  const binding = { profile: { type: 'codex' } }
  const bindings = { [options.sessionId]: binding, 'session-unrelated': binding }
  const calls = [], reads = []
  const profiles = { bindings, binding: id => bindings[id] }
  const h = await host({ closeSession: async () => {} }, false, false, {
    profiles, onOpen: id => calls.push(id), onRead: id => reads.push(id), eventState: 'detached',
  })
  try {
    assert.deepEqual(calls, [])
    const presetForObservation = observation => observation.projections.values.agentPreset
    const controller = { agents: { presetForObservation } }
    const dispose = factoryPlugin.installObservedNativePreset(h.ctx, controller)
    const observed = id => ({ header: { id }, projections: { values: { agentPreset: 'old-preset' } } })
    assert.equal(controller.agents.presetForObservation(observed(options.sessionId)), 'kode-native')
    assert.equal(controller.agents.presetForObservation(observed('session-standard')), 'old-preset')
    dispose(); assert.equal(controller.agents.presetForObservation, presetForObservation)

    const first = await h.ctx.agents.create(options)
    first.agent.session.append('agent-preset/selected', { agentPreset: 'old-preset' })
    await first.dispose()
    h.stored.set('session-unrelated', { header: { id: 'session-unrelated' }, events: [] })
    const previous = [...h.stored.get(options.sessionId).events]
    for (let i = 0; i < 2; i++) {
      const { agent, dispose } = await h.ctx.agents.resume({ resumeSessionId: options.sessionId, agentOptions: options.agentOptions })
      assert.equal(agent.session.snapshotEvents().findLast(event => event.type === 'agent-preset/selected').data.agentPreset, 'kode-native')
      await dispose()
    }
    const restored = h.stored.get(options.sessionId).events
    assert.deepEqual(restored.slice(0, previous.length), previous)
    assert.equal(restored.filter(event => event.type === 'agent-preset/selected' && event.data.agentPreset === 'kode-native').length, 1)
    assert.deepEqual(calls, [options.sessionId, options.sessionId])
    assert.deepEqual(reads, calls)
    assert.deepEqual(h.stored.get('session-unrelated').events, [])
  } finally { await h.fiber.dispose() }
})

for (const cancelled of [true, false]) test(`native cancellation ${cancelled ? 'interrupts quietly' : 'does not hide genuine failures'} and preserves partial output`, async () => {
  let runs = 0
  const h = await host({
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Partial answer' }
      if (++runs === 1) throw cancelled ? new AcpTurnCancelledError() : new Error('ACP transport failed')
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Partial answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    closeSession: async () => {},
  })
  const errors = []
  h.ctx.on('agent/error', payload => errors.push(payload.error))
  try {
    const { agent } = await h.ctx.agents.create(options)
    agent.followup(message('initial', 'Task')); await agent.whenIdle()
    const events = h.stored.get(agent.id).events
    assert.equal(events.at(-1).data.reason.kind, cancelled ? 'interrupted' : 'error')
    assert.equal(errors.length, cancelled ? 0 : 1)
    const answer = events.find(event => event.type === 'assistant/message')
    assert.equal(answer.data.interrupted, true)
    assert.equal(answer.data.message.content[0].text, 'Partial answer')
    assert.equal(agent.status, 'idle')
    agent.followup(message('followup', 'Continue')); await agent.whenIdle()
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    assert.equal(runs, 2)
  } finally { await h.fiber.dispose() }
})

test('plugin disposal records an interrupted native tool result exactly once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-native-dispose-'))
  const h = await host({ closeSession: async () => {} })
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{
    id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath,
    args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))],
    env: { KODE_FIXTURE_NATIVE_DELAY_MS: '30000' },
  }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    agent.followup(message('initial', 'TOOL_SEQUENCE'))
    const events = h.stored.get(agent.id).events
    const command = event => event.type === 'tool/call' && JSON.parse(event.data.arguments).cmd === 'npm test'
    for (let i = 0; i < 500 && !events.some(command); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(events.some(command), 'the long native command is active')
    await h.fiber.dispose()
    const results = events.filter(event => event.type === 'tool/result' && event.data.message.toolCallId.endsWith('sequence-3'))
    assert.equal(results.length, 1)
    assert.equal(results[0].data.message.isError, true)
    assert.equal(events.at(-1).data.reason.kind, 'aborted')
    if (process.env.KODE_TEST_DSH_NODE_MODULES) {
      const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
      assert.doesNotThrow(() => assertReleasedV4Relationships({ header: h.stored.get(agent.id).header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES))
    }
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('ACP usage checkpoints persist partial text while the prompt and tool are still open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-progress-'))
  const h = await host({ closeSession: async () => {} }, true)
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{
    id: 'fixture', name: 'ACP fixture', type: 'custom', executable: process.execPath,
    args: [fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))],
    env: { KODE_ACP_STEERING: '1' },
  }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  const flushed = Promise.withResolvers()
  h.ctx.on('session/flush', session => {
    if (session.snapshotEvents().some(event => event.type === 'assistant/message' &&
      event.data.message.content.some(block => block.text === 'Partial answer'))) flushed.resolve()
  })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, agentOptions: { ...options.agentOptions, model: 'fixture-fast' }, meta: { cwd: root } })
    agent.followup(message('initial', 'WAIT_PROGRESS'))
    await Promise.race([flushed.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('ACP progress was not flushed')), 5000)
      timer.unref()
    })])
    const { header, events } = h.stored.get(agent.id)
    assert.equal(events.filter(event => event.type === 'tool/call').length, 1)
    assert.ok(!events.some(event => event.type === 'tool/result' || event.type === 'turn/end'))
    const runtime = adapter.live.get(agent.id)
    await runtime.steer([{ type: 'text', text: 'Final answer' }])
    await agent.whenIdle()
    const answers = events.filter(event => event.type === 'assistant/message')
      .flatMap(event => event.data.message.content).filter(block => block.type === 'text').map(block => block.text)
    assert.deepEqual(answers, ['Partial answer', 'Final answer'])
    assert.equal(events.filter(event => event.type === 'tool/result').length, 1)
    assert.equal(events.filter(event => event.type === 'turn/end').length, 1)
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
    assert.doesNotThrow(() => assertReleasedV4Relationships({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES))
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

for (const local of [false, true]) test(`CodeBuddy ${local ? 'user stop' : 'ACP cancelled response'} settles tools without a turn error and restores for followup`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-cancelled-')), wire = join(root, 'wire.jsonl')
  const h = await host({ closeSession: async () => {} }, true)
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'CodeBuddy fixture', type: 'codebuddy', executable: process.execPath, args: [fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))], env: { KODE_ACP_FIXTURE_LOG: wire } }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  const errors = []
  h.ctx.on('agent/error', payload => errors.push(payload.error))
  try {
    const { agent } = await h.ctx.agents.create({ ...options, agentOptions: { ...options.agentOptions, model: 'fixture-fast' }, meta: { cwd: root } })
    agent.followup(message('initial', 'WAIT_TOOL'))
    const events = h.stored.get(agent.id).events
    for (let i = 0; i < 200 && !events.some(event => event.type === 'tool/call'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(events.some(event => event.type === 'tool/call'))
    const runtime = adapter.live.get(agent.id), threadId = runtime.threadId
    if (local) agent.cancel({ kind: 'user' })
    else await runtime.connection.agent.notify('session/cancel', { sessionId: threadId })
    await agent.whenIdle()
    assert.equal(events.at(-1).data.reason.kind, local ? 'aborted' : 'interrupted')
    assert.equal(errors.length, 0)
    assert.equal(events.filter(event => event.type === 'tool/result').length, 1)
    assert.equal(events.find(event => event.type === 'tool/result').data.message.isError, true)
    assert.equal(profiles.binding(agent.id).inFlight, null)
    assert.equal(profiles.binding(agent.id).lastOutcome, 'uncertain')
    assert.equal(runtime.rpc.closed, true)
    agent.followup(message('followup', 'Continue')); await agent.whenIdle()
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    assert.equal(adapter.live.get(agent.id).threadId, threadId)
    assert.equal(errors.length, 0)
    const rows = (await readFile(wire, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(rows.filter(row => row.method === 'session/new').length, 1)
    assert.equal(rows.filter(row => row.method === 'session/load').length, 1)
    assert.equal(rows.filter(row => row.method === 'session/prompt').length, 2)
    const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
    assert.doesNotThrow(() => assertReleasedV4Relationships({ header: h.stored.get(agent.id).header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES))
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

for (const outcome of ['accepted', 'rejected', 'uncertain']) test(`Codex steering ${outcome}: original active turn and input admission stay consistent`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-steering-')), wire = join(root, 'wire.jsonl')
  const h = await host({ closeSession: async () => {} }, true)
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath, args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))], env: { KODE_FIXTURE_RPC_LOG: wire, ...(outcome === 'rejected' ? { KODE_FIXTURE_STEER_REJECT: '1' } : outcome === 'uncertain' ? { KODE_FIXTURE_STEER_DROP: '1' } : {}) } }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    agent.followup(message('initial', 'WAIT'))
    const readyBy = Date.now() + 5000
    while (!adapter.canSteer(agent.id) && Date.now() < readyBy) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(adapter.canSteer(agent.id))
    const input = message('steering-input', 'Focus on the new task')
    agent.followup({ ...input, source: { kind: 'user' } })
    assert.equal(agent.canSteerRelay(), false)
    const controller = { updateQueue() { throw new Error('Native transfer must not use remove-before-steer') } }
    const restore = installQueueSteering(h.ctx, controller)
    try { await controller.updateQueue({ sessionId: agent.id, itemId: input.id, action: { kind: 'steer' } }) }
    finally { restore() }
    await Promise.race([agent.whenIdle(), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('steering timed out')), 6000); timer.unref() })])
    const rows = (await readFile(wire, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(rows.filter(row => row.method === 'turn/steer').length, 1)
    assert.equal(rows.find(row => row.method === 'turn/steer').params.expectedTurnId, 'turn-1')
    assert.equal(rows.filter(row => row.method === 'turn/start').length, outcome === 'rejected' ? 2 : 1)
    assert.equal(h.stored.get(agent.id).events.filter(event => event.type === 'user/message' && event.data.id === 'steering-input').length, 1)
    assert.equal(agent.inbox.nextStep.length + agent.inbox.nextTurn.length, 0)
    assert.ok(profiles.binding(agent.id).seenInputs.includes('steering-input'))
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('a relay steers the active Codex turn, unless a human interaction is pending at admission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-relay-steering-')), wire = join(root, 'wire.jsonl')
  const h = await host({ closeSession: async () => {} }, true)
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath, args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))], env: { KODE_FIXTURE_RPC_LOG: wire } }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  let pending = []
  h.ctx.provide('typertGateway', { getPendingRemoteEvents: () => pending })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    const relay = id => relayInput({ id, source: { node_id: 'worker.example', session_id: 'worker' }, content: id }, id)
    assert.equal(agent.canSteerRelay(), false)
    agent.followup(message('initial', 'WAIT'))
    const readyBy = Date.now() + 5000
    while (!adapter.canSteer(agent.id) && Date.now() < readyBy) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(adapter.canSteer(agent.id))
    pending = [{ event: 'approval/request', agentId: 'another-session' }]
    assert.equal(agent.canSteerRelay(), true)
    const steer = adapter.steer
    adapter.steer = function (...args) {
      pending = [{ event: 'approval/request', agentId: agent.id }]
      return steer.apply(this, args)
    }
    agent.steer(relay('deferred'))
    await agent.steeringTask
    assert.equal(agent.canSteerRelay(), false)
    assert.deepEqual(agent.inbox.nextTurn.map(row => row.id), ['deferred'])
    assert.deepEqual(agent.inbox.nextStep, [])
    adapter.steer = steer
    pending = []
    assert.equal(agent.canSteerRelay(), true)
    const queued = { ...message('queued', 'Queued user input'), source: { kind: 'user' } }
    agent.followup(queued)
    assert.equal(agent.canSteerRelay(), false)
    agent.steer(relay('after-user'))
    await agent.steeringTask
    assert.deepEqual(agent.inbox.nextTurn.map(row => row.id), ['deferred', 'queued', 'after-user'])
    agent.inbox.remove(queued.id)
    agent.inbox.remove('after-user')
    assert.equal(agent.canSteerRelay(), true)
    agent.steer(relay('urgent'))
    await agent.whenIdle()
    const rows = (await readFile(wire, 'utf8')).trim().split('\n').map(JSON.parse)
    const requests = rows.filter(row => ['turn/start', 'turn/steer'].includes(row.method))
    assert.deepEqual(requests.map(row => row.method), ['turn/start', 'turn/steer', 'turn/start'])
    assert.match(JSON.stringify(requests[1].params), /urgent/)
    assert.match(JSON.stringify(requests[2].params), /deferred/)
    const inputs = h.stored.get(agent.id).events.filter(event => event.type === 'user/message').map(event => event.data.id)
    assert.deepEqual(inputs, ['initial', 'urgent', 'deferred'])
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

for (const type of ['claude', 'cursor', 'codebuddy']) for (const extension of [true, false]) test(`${type} queued steering persists a replayable official inbox (${extension ? 'inject' : 'restart'})`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-factory-')), wire = join(root, 'wire.jsonl')
  const h = await host({ closeSession: async () => {} }, true)
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'Fixture', type, executable: process.execPath, args: [fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))], env: { KODE_ACP_FIXTURE_LOG: wire, KODE_ACP_STEERING: extension ? '1' : '0' } }])
  if (!extension) {
    Object.assign(h.ctx.tools, {
      getAll: undefined,
      schemas: () => [{ name: 'wait_for_abort', parameters: { type: 'object' } }],
      execute: ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    })
  }
  // Exercise each real binding and adapter route without invoking an installed CLI.
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {}, resolveProfile: async profile => ({ ...profile, type: 'custom' }) })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, agentOptions: { ...options.agentOptions, model: 'fixture-fast' }, meta: { cwd: root } })
    agent.followup(message('initial', extension ? 'WAIT' : 'WAIT_TOOL'))
    const readyBy = Date.now() + 5000
    while (!adapter.live.get(agent.id)?.active?.ready && Date.now() < readyBy) await new Promise(resolve => setTimeout(resolve, 10))
    const runtime = adapter.live.get(agent.id)
    assert.ok(runtime?.active?.ready)
    runtime.profile.type = type
    const interruptedTool = extension ? undefined : assert.rejects(
      runtime.handlers.tool({ turnId: runtime.active.turnId, callId: 'host-tool', tool: 'wait_for_abort', arguments: {} }, runtime.active.promptSignal),
      /ACP prompt interrupted by new input/,
    )
    const input = message('steered', 'New requirement $fixture')
    agent.followup(input)
    const controller = { updateQueue() { throw new Error('Unexpected upstream transfer') } }
    const dispose = installQueueSteering(h.ctx, controller)
    try { await controller.updateQueue({ sessionId: agent.id, itemId: input.id, action: { kind: 'steer' } }) }
    finally { dispose() }
    if (interruptedTool) {
      await interruptedTool
      const events = h.stored.get(agent.id).events
      const hostCallId = events.find(row => row.type === 'tool/call' && row.data.name === 'wait_for_abort').data.callId
      assert.equal(runtime.nativeCalls.has(hostCallId), false)
      assert.equal(events.filter(row => row.type === 'tool/result' && row.data.message.toolCallId === hostCallId).length, 1)
      assert.equal(events.some(row => row.type === 'turn/end'), false)
    }
    await Promise.race([agent.whenIdle(), new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('ACP steering timed out')), 5000); timer.unref() })])
    const events = h.stored.get(agent.id).events
    assert.equal(events.filter(row => row.type === 'user/message' && row.data.id === input.id).length, 1)
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    if (!extension) {
      const calls = events.filter(row => row.type === 'tool/call')
      assert.equal(calls.length, 2, 'late updates cannot reopen the cancelled tool')
      const hostCallId = calls.find(row => row.data.name === 'wait_for_abort').data.callId
      const results = events.filter(row => row.type === 'tool/result')
      assert.equal(results.length, 2)
      const hostResults = results.filter(row => row.data.message.toolCallId === hostCallId)
      assert.equal(hostResults.length, 1)
      assert.match(hostResults[0].data.message.content[0].text, /Native operation interrupted/)
      assert.ok(results.every(row => row.data.message.isError))
      assert.equal(runtime.nativeCalls.size, 0)
    }
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0)
    const inbox = h.ctx.sessionProjections.stateOf(agent.session, 'inbox')
    assert.deepEqual(inbox.queues ?? inbox, { 'next-turn': [], 'next-step': [] })
    if (inbox.queues) assert.deepEqual(inbox.claim, { pending: [], interrupted: [] })
    const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
    assert.doesNotThrow(() => assertReleasedV4Relationships({ header: h.stored.get(agent.id).header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES))
    const rows = (await readFile(wire, 'utf8')).trim().split('\n').map(JSON.parse)
    const restarted = type === 'codebuddy' && !extension
    assert.equal(rows.filter(row => row.method === 'session/new').length, 1)
    assert.equal(rows.filter(row => row.method === 'session/load').length, restarted ? 1 : 0)
    assert.equal(rows.filter(row => row.method === 'session/prompt').length, extension ? 1 : 2)
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('native commentary and final answer remain separate durable messages around tool activity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-native-messages-'))
  const h = await host({ closeSession: async () => {} })
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath, args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))] }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    agent.followup(message('multi-message', 'MULTI_MESSAGE')); await agent.whenIdle()
    const events = h.stored.get(options.sessionId).events
    const answers = events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('')).filter(Boolean)
    assert.deepEqual(answers, ['Inspecting the workspace.', 'Final answer.'])
    assert.ok(events.some(event => event.type === 'tool/result'))
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    if (process.env.KODE_TEST_DSH_NODE_MODULES) {
      const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
      assert.doesNotThrow(() => assertReleasedV4Relationships({ header: h.stored.get(options.sessionId).header, inheritedEventCount: 0, events }, KNOWN_SESSION_EVENT_TYPES))
    }
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('native setup appends only after store entry and creation publication, on create and resume', async () => {
  const h = await host({ closeSession: async () => {} })
  const announced = new Set()
  h.ctx.on('session/created', session => { announced.add(session.id) })
  let calls = 0
  const setup = async (_scope, driver) => {
    assert.equal(h.ctx.sessions.get(driver.id), driver.session)
    assert.ok(announced.has(driver.id), 'session/created must finish before setup writes')
    driver.session.append('agent-preset/selected', { agentPreset: 'kode-native' })
    calls++
  }
  try {
    const first = await h.ctx.agents.create({ ...options, setup }); await first.dispose()
    announced.clear()
    const second = await h.ctx.agents.resume({ resumeSessionId: options.sessionId, agentOptions: options.agentOptions, setup })
    const events = h.stored.get(options.sessionId).events
    assert.equal(calls, 2)
    assert.equal(events.filter(event => event.type === 'agent-preset/selected').length, 2)
    assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index))
    await second.dispose()
  } finally { await h.fiber.dispose() }
})

test('native factory persists actual Agent turns without assembling a dsh system prompt and resumes once', async () => {
  const inputs = []
  const h = await host({ async *stream(request) { inputs.push(request.messages.map(m => m.id)); yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text: 'Native reply' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Native reply' } }; yield { type: 'finish', reason: { kind: 'stop' } } }, closeSession: async () => {} })
  let prompts = 0, scopedToolReads = 0
  h.ctx.tools.schemas = scope => { assert.equal(scope.id, options.sessionId); scopedToolReads++; return [] }
  h.ctx.on('system-prompt/assemble', () => { prompts++; throw new Error('Native Agent must own its prompt') })
  const first = await h.ctx.agents.create(options)
  first.agent.followup(message('one', 'hello')); await first.agent.whenIdle()
  const log = h.stored.get(options.sessionId).events
  assert.ok(log.some(e => e.type === 'assistant/message' && e.data.message.content.some(c => c.text === 'Native reply')))
  const answer = log.find(e => e.type === 'assistant/message')
  assert.equal(typeof assistantStreamFirstTokenTime(answer.data.stream), 'number')
  assert.ok(expandAssistantStream(answer.data.stream).some(row => row.chunk.type === 'text-delta'))
  assert.ok(log.some(e => e.type === 'turn/end' && e.data.reason.kind === 'completed'))
  assert.equal(prompts, 0)
  assert.equal(scopedToolReads, 1)
  assert.ok(!log.some(e => e.type === 'system/message' || e.type === 'developer/message'))
  await first.dispose()
  assert.equal(h.writers.size, 0)
  const second = await h.ctx.agents.resume({ resumeSessionId: options.sessionId, agentOptions: options.agentOptions })
  second.agent.followup(message('two', 'again')); await second.agent.whenIdle()
  assert.deepEqual(inputs, [['one'], ['two']])
  await h.fiber.dispose()
  assert.equal(h.ctx.agents.list().length, 0)
  assert.equal(h.ctx.sessions.list().length, 0)
  assert.equal(h.writers.size, 0)
})

test('a driver attached before historical import allocates fresh monotone turn numbers',async()=>{
  const h=await host({async *stream(){yield{type:'block-start',index:0,blockType:'text'};yield{type:'text-delta',index:0,text:'New answer'};yield{type:'block-end',index:0,block:{type:'text',text:'New answer'}};yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  const handle=await h.ctx.agents.create(options),session=handle.agent.session
  for(let turn=1;turn<=3;turn++){
    session.append('turn/start',{turn});session.append('step/start',{turn,step:1})
    session.append('user/message',message(`historical-${turn}`,'Old request'),{surfaceOp:'append'})
    session.append('assistant/message',{turn,step:1,message:{id:`answer-${turn}`,role:'assistant',source:{kind:'model',...options.agentOptions},content:[{type:'text',text:'Old answer'}]},stream:[]},{surfaceOp:'append'})
    session.append('step/end',{turn,step:1});session.append('turn/end',{turn,reason:{kind:'completed'}})
  }
  handle.agent.followup(message('new-request','Continue'));await handle.agent.whenIdle()
  assert.deepEqual(h.stored.get(options.sessionId).events.filter(e=>e.type==='turn/start').map(e=>e.data.turn),[1,2,3,4])
  assert.equal(h.stored.get(options.sessionId).events.at(-1).data.reason.kind,'completed')
  await h.fiber.dispose()
})

test('native model selection is session-local and does not persist or reload global defaults',async()=>{
  const models=[],globalDefault={provider:'kode-agent-fixture',model:'fixture'}
  const h=await host({async *stream(request){models.push(request.model);yield{type:'block-start',index:0,blockType:'text'};yield{type:'text-delta',index:0,text:'Done'};yield{type:'block-end',index:0,block:{type:'text',text:'Done'}};yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  h.ctx.provide('agentDefaultModel',{currentSelection:()=>globalDefault,saveSelection:async()=>{throw new Error('Global default must remain unchanged')}})
  const handle=await h.ctx.agents.create(options)
  const selected=handle.agent.selectModel({provider:'kode-agent-fixture',model:'another-model'})
  assert.equal(selected.selected.model,'another-model');assert.equal(globalDefault.model,'fixture')
  handle.agent.followup(message('model-test','Hello'));await handle.agent.whenIdle()
  assert.deepEqual(models,['another-model']);assert.ok(h.stored.get(options.sessionId).events.some(event=>event.type==='model/selection'&&event.data.model==='another-model'))
  await h.fiber.dispose()
})

test('a native route change reaches the Agent as a switch notice, and only a route change does',async()=>{
  const requests=[]
  const h=await host({async *stream(request){requests.push(request);yield{type:'block-start',index:0,blockType:'text'};yield{type:'text-delta',index:0,text:'Done'};yield{type:'block-end',index:0,block:{type:'text',text:'Done'}};yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  const handle=await h.ctx.agents.create(options)
  const ask=async id=>{handle.agent.followup(message(id,'Which model are you?'));await handle.agent.whenIdle()}
  await ask('first-request')
  await ask('same-model')
  handle.agent.selectModel({provider:'kode-agent-fixture',model:'another-model'})
  await ask('switched-model')
  // A pinned effort changes the request header, not the model that answers.
  handle.agent.selectModel({provider:'kode-agent-fixture',model:'another-model',reasoningEffort:'high'})
  await ask('effort-only')
  assert.deepEqual(requests.map(request=>request.modelSwitch),[undefined,undefined,{from:'fixture',to:'another-model'},undefined])
  await handle.dispose()
  // The restored driver compares against the request header already on disk.
  const restored=await h.ctx.agents.resume({resumeSessionId:options.sessionId,agentOptions:{provider:'kode-agent-fixture',model:'another-model',reasoningEffort:'high'}})
  const askRestored=async id=>{restored.agent.followup(message(id,'And now?'));await restored.agent.whenIdle()}
  await askRestored('restored-same-model')
  restored.agent.selectModel({provider:'kode-agent-other',model:'other-model'})
  await askRestored('switched-agent')
  assert.deepEqual(requests.slice(4).map(request=>request.modelSwitch),[undefined,{from:'kode-agent-fixture/another-model',to:'kode-agent-other/other-model'}])
  // The notice belongs to the native protocol; the dsh transcript keeps only what the user wrote.
  const users=h.stored.get(options.sessionId).events.filter(event=>event.type==='user/message')
  assert.deepEqual(users.map(event=>event.data.id),['first-request','same-model','switched-model','effort-only','restored-same-model','switched-agent'])
  assert.ok(!users.some(event=>JSON.stringify(event.data).includes('model changed')))
  await h.fiber.dispose()
})

test('! commands use the shipped workspace shell without inference and persist context for the next native prompt',async()=>{
  const root=await mkdtemp(join(tmpdir(),'kode-human-shell-')),log=join(root,'wire.jsonl')
  const h=await host({closeSession:async()=>{}})
  const processes=await load(h.ctx,Subprocess),shell=await load(h.ctx,LocalBashExecutor)
  const profiles=await new AgentProfiles(join(root,'profiles.json')).open([{id:'fixture',name:'Fixture',type:'codex',executable:process.execPath,args:[fileURLToPath(new URL('./fixture-codex-server.js',import.meta.url))],env:{KODE_FIXTURE_RPC_LOG:log}}])
  const adapter=new AgentRuntimeAdapter(h.ctx,profiles,{recordNative:()=>{}})
  Object.assign(h.ctx.kodeAgents,{profiles,adapter,recordBinding:()=>{}})
  try{
    const handle=await h.ctx.agents.create({...options,meta:{cwd:root}}),agent=handle.agent
    agent.followup(message('user-shell','!pwd'));await agent.whenIdle()
    const rows=h.stored.get(options.sessionId).events
    assert.equal(rows.findLast(row=>row.type==='turn/end').data.reason.kind,'completed')
    assert.ok(rows.find(row=>row.type==='tool/result').data.message.content[0].text.includes(await realpath(root)))
    assert.equal(adapter.live.size,0,'! must not start a native model process')
    assert.equal(pendingShellContext(agent.session).length,1)
    agent.followup(message('followup','Summarize that result'));await agent.whenIdle()
    const wire=(await readFile(log,'utf8')).trim().split('\n').map(JSON.parse),turns=wire.filter(row=>row.method==='turn/start')
    assert.equal(turns.length,1);assert.match(turns[0].params.input[0].text,/用户在工作区[\s\S]*执行了终端命令：[\s\S]*pwd/)
    assert.equal(turns[0].params.input.at(-1).text,'Summarize that result');assert.equal(pendingShellContext(agent.session).length,0)
  }finally{await h.fiber.dispose();await adapter.close();await shell.dispose();await processes.dispose();await rm(root,{recursive:true,force:true})}
})

test('native slash definitions shadow harness commands only for their Agent and unload with it',async()=>{
  const received=[],h=await host({async *stream(request){received.push(request);yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  const commands=await load(h.ctx,CommandRuntime)
  const global=h.ctx.commands.register({name:'compact',description:'Harness compaction',handler:()=>({kind:'success',text:'global'})})
  const {agent}=await h.ctx.agents.create(options)
  const service={commandOwners:new Map(),adapter:{capabilities:async()=>({commands:[{name:'compact',description:'Native compact'},{name:'team:review',description:'Project skill',kind:'skill',input:{hint:'task'}}],modes:[]}),listModels:async()=>[{id:'next-model',name:'Friendly model'}]}}
  try{
    await mountNativeCommands(agent,service,{id:'fixture',name:'Company Codex',type:'codex',executable:'codex',args:[],env:{}})
    assert.equal(h.ctx.commands.list(agent).find(row=>row.name==='compact').description,'Native compact')
    const selected=await h.ctx.commands.execute(agent,'/model Friendly model',[],new AbortController().signal)
    assert.equal(selected.result.kind,'success');assert.equal(agent.options.model,'next-model')
    await h.ctx.commands.execute(agent,'/team-review inspect',[],new AbortController().signal);await agent.whenIdle()
    assert.equal(received[0].messages[0].content[0].text,'$team:review inspect')
    assert.ok(h.ctx.commands.list(agent).some(row=>row.name==='resume'))
    service.adapter.capabilities=async()=>({commands:[{name:'context',description:'Claude context'}],modes:[]})
    await mountNativeCommands(agent,service,{id:'claude-profile',name:'Claude Code',type:'claude',executable:'claude',args:[],env:{}})
    assert.ok(h.ctx.commands.list(agent).some(row=>row.name==='context'))
    assert.ok(h.ctx.commands.list(agent).some(row=>row.name==='resume'))
    assert.ok(!h.ctx.commands.list(agent).some(row=>row.name==='team-review'))
    assert.equal(h.ctx.commands.list(agent).find(row=>row.name==='compact').description,'Harness compaction')
    const other={id:'other'};assert.equal(h.ctx.commands.list(other).find(row=>row.name==='compact').description,'Harness compaction')
    await h.fiber.dispose();assert.equal(h.ctx.commands.list(agent).find(row=>row.name==='compact').description,'Harness compaction')
  }finally{await h.fiber.dispose();global();await commands.dispose()}
})

test('repeated capability reports publish only changes to the scoped command catalog', async () => {
  const h = await host({ closeSession: async () => {} })
  const commands = await load(h.ctx, CommandRuntime)
  const { agent } = await h.ctx.agents.create(options)
  const first = [{ name: 'format', description: 'Format', input: { hint: 'file' } }, { name: 'review', description: 'Review' }]
  const service = { commandOwners: new Map(), adapter: { capabilities: async () => ({ commands: first, modes: [] }) } }
  let changes = 0
  h.ctx.on('commands/change', () => { changes++ })
  try {
    await mountNativeCommands(agent, service, { id: 'fixture', name: 'Fixture', type: 'claude', executable: 'claude' })
    assert.equal(changes, h.ctx.commands.list(agent).length, 'initial discovery adds each command only once')
    const owner = service.commandOwners.get(agent.id)
    changes = 0
    owner.update(structuredClone(first).reverse())
    assert.equal(changes, 0, 'equivalent capabilities, including a different order, need no broadcast')
    const execute = name => h.ctx.commands.execute(agent, name, [], new AbortController().signal)
    assert.match((await execute('/help')).result.text, /\/review[^\n]*\n\/format/)
    owner.update([{ ...first[0], input: { hint: 'path' } }, { name: 'fix', description: 'Fix' }])
    assert.equal(changes, 4, 'one replacement, one removal, one addition')
    const rows = h.ctx.commands.list(agent)
    assert.equal(rows.find(row => row.name === 'format').input.hint, 'path')
    assert.equal(rows.some(row => row.name === 'review'), false)
    assert.ok(rows.some(row => row.name === 'fix'))
    await owner.dispose()
    assert.equal(h.ctx.commands.list(agent).length, 0)
  } finally {
    await h.fiber.dispose()
    await commands.dispose()
  }
})

test('history import is seeded with native timestamps before its driver is published',async()=>{
  const h=await host({async *stream(){yield{type:'block-start',index:0,blockType:'text'};yield{type:'text-delta',index:0,text:'New answer'};yield{type:'block-end',index:0,block:{type:'text',text:'New answer'}};yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  const time=Date.parse('2026-01-01T00:00:00Z'),seed=buildHistorySeed({timeline:[{kind:'turn_start',time},{kind:'text',role:'user',text:'Old question',time:time+1000},{kind:'text',role:'agent',text:'Old answer',time:time+20000},{kind:'turn_end',reason:'completed',time:time+30000}]},options.agentOptions)
  await h.ctx.kodeNativeFactory.importHistory(options.sessionId,seed,'/tmp',options.agentOptions)
  const agent=h.ctx.agents.get(options.sessionId);agent.followup(message('next','Continue'));await agent.whenIdle()
  const rows=h.stored.get(options.sessionId).events
  assert.equal(rows.find(e=>e.type==='turn/end').time-rows.find(e=>e.type==='turn/start').time,30000)
  assert.deepEqual(rows.filter(e=>e.type==='turn/start').map(e=>e.data.turn),[1,2])
  await h.fiber.dispose()
})

test('a takeover appends only the turns run in a terminal to the same conversation, which keeps working', async () => {
  const h=await host({async *stream(){yield{type:'block-start',index:0,blockType:'text'};yield{type:'text-delta',index:0,text:'dsh answer'};yield{type:'block-end',index:0,block:{type:'text',text:'dsh answer'}};yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  const time=Date.parse('2026-01-01T00:00:00Z')
  const first=[{kind:'turn_start',time},{kind:'text',role:'user',text:'Old question',time:time+1000},{kind:'text',role:'agent',text:'Old answer',time:time+2000},{kind:'turn_end',reason:'completed',time:time+3000}]
  await h.ctx.kodeNativeFactory.importHistory(options.sessionId,buildHistorySeed({timeline:first},options.agentOptions),'/tmp',options.agentOptions)
  const agent=h.ctx.agents.get(options.sessionId);agent.followup(message('in-dsh','Asked in dsh'));await agent.whenIdle()
  // The CLI log holds every turn: imported, driven by dsh, then run in a terminal.
  const later=Date.now()+60000
  const native=[...first,{kind:'turn_start',time:later-120000},{kind:'text',role:'user',text:'Asked in dsh',time:later-119000},{kind:'turn_end',reason:'completed',time:later-118000},{kind:'turn_start',time:later},{kind:'text',role:'user',text:'Asked in terminal',time:later+1000},{kind:'text',role:'agent',text:'Terminal answer',time:later+2000},{kind:'turn_end',reason:'completed',time:later+3000}]
  const added=await h.ctx.kodeNativeFactory.appendHistory(options.sessionId,events=>{const delta=nativeDelta(native,events);return buildHistorySeed({timeline:delta.rows},options.agentOptions,{firstTurn:delta.lastTurn+1})})
  assert.ok(added>0)
  const rows=h.stored.get(options.sessionId).events
  assert.deepEqual(rows.filter(e=>e.type==='turn/start').map(e=>e.data.turn),[1,2,3])
  assert.deepEqual(rows.filter(e=>e.type==='user/message').map(e=>e.data.content[0].text),['Old question','Asked in dsh','Asked in terminal'])
  assert.deepEqual(rows.map(e=>e.seq),rows.map((_,index)=>index))
  const ids=rows.filter(e=>e.data?.message?.id).map(e=>e.data.message.id);assert.equal(new Set(ids).size,ids.length)
  const reopened=(await h.ctx.agents.resume({resumeSessionId:options.sessionId,agentOptions:options.agentOptions})).agent
  reopened.followup(message('after','Back in dsh'));await reopened.whenIdle()
  assert.deepEqual(h.stored.get(options.sessionId).events.filter(e=>e.type==='turn/start').map(e=>e.data.turn),[1,2,3,4])
  await h.fiber.dispose()
})

test('refreshing history leaves an attached Agent alone while its CLI runs a turn by itself', async () => {
  const h=await host({async *stream(){yield{type:'block-start',index:0,blockType:'text'};yield{type:'text-delta',index:0,text:'dsh answer'};yield{type:'block-end',index:0,block:{type:'text',text:'dsh answer'}};yield{type:'finish',reason:{kind:'stop'}}},closeSession:async()=>{}})
  const time=Date.parse('2026-01-01T00:00:00Z')
  const first=[{kind:'text',role:'user',text:'Old question',time:time+1000},{kind:'text',role:'agent',text:'Old answer',time:time+2000}]
  await h.ctx.kodeNativeFactory.importHistory(options.sessionId,buildHistorySeed({timeline:first},options.agentOptions),'/tmp',options.agentOptions)
  const agent=h.ctx.agents.get(options.sessionId);agent.followup(message('in-dsh','Asked in dsh'));await agent.whenIdle()
  // dsh saw its turn end; the CLI then answered a finished background task on its own.
  const later=Date.now()+60000
  const native=[...first,{kind:'text',role:'user',text:'Asked in dsh',time:later-119000},{kind:'text',role:'agent',text:'dsh answer',time:later-118000},
    {kind:'text',role:'user',text:'<task-notification>done</task-notification>',time:later},{kind:'tool_call',call_id:'log',name:'Bash',arguments:{},time:later+1000},{kind:'tool_result',call_id:'log',text:'exit 0',time:later+2000},
    {kind:'text',role:'agent',text:'Installed. Running the tests:',time:later+3000},{kind:'tool_call',call_id:'test',name:'Bash',arguments:{},time:later+4000},{kind:'tool_result',call_id:'test',text:'2 failed',time:later+5000}]
  const refresh=timeline=>h.ctx.kodeNativeFactory.appendHistory(options.sessionId,events=>{const delta=nativeDelta(timeline,events);return delta&&buildHistorySeed({timeline:delta.rows},options.agentOptions,{firstTurn:delta.lastTurn+1})})
  assert.equal(await refresh(native),0)
  assert.equal(h.ctx.agents.get(options.sessionId),agent,'the Agent driving the CLI stays attached')
  assert.equal(agent.disposed,false)
  assert.ok(await refresh([...native,{kind:'text',role:'agent',text:'Two tests fail before any change.',time:later+6000}])>0,'the finished turn arrives on a later refresh')
  assert.deepEqual(h.stored.get(options.sessionId).events.filter(e=>e.type==='user/message').map(e=>e.data.content[0].text),['Old question','Asked in dsh','<task-notification>done</task-notification>'])
  await h.fiber.dispose()
})

test('unplugging a native runtime cancels and drains a live Agent before releasing storage', async () => {
  let started, ended = false
  const running = new Promise(resolve => { started = resolve })
  const h = await host({ async *stream({ signal }) { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); ended = true; signal.throwIfAborted() }, closeSession: async () => {} })
  const handle = await h.ctx.agents.create(options)
  handle.agent.followup(message('cancel', 'work')); await running
  await h.fiber.dispose()
  assert.equal(ended, true)
  assert.equal(h.writers.size, 0)
  assert.equal(h.ctx.agents.list().length, 0)
  assert.equal(h.stored.get(options.sessionId).events.at(-1).data.reason.kind, 'aborted')
})

test('parallel native commands remain in an open canonical step across reasoning and commentary', async()=>{
 const root=await mkdtemp(join(tmpdir(),'kode-overlap-')),h=await host({closeSession:async()=>{}})
 const profiles=await new AgentProfiles(join(root,'agents.json')).open([{id:'fixture',name:'Fixture',type:'codex',executable:process.execPath,args:[fileURLToPath(new URL('./fixture-codex-server.js',import.meta.url))]}])
 const adapter=new AgentRuntimeAdapter(h.ctx,profiles,{recordNative(){}});Object.assign(h.ctx.kodeAgents,{profiles,adapter,recordBinding(){}})
 try{
  const {agent}=await h.ctx.agents.create({...options,meta:{cwd:root}})
  agent.followup(message('overlap','OVERLAPPING_NATIVE'));await agent.whenIdle()
  const events=h.stored.get(agent.id).events,pending=new Map()
  for(const e of events){if(e.type==='tool/call')pending.set(e.data.callId,e.data.step);if(e.type==='tool/result'){assert.equal(e.data.step,pending.get(e.data.message.toolCallId));pending.delete(e.data.message.toolCallId)}if(e.type==='step/end')assert.equal(pending.size,0)}
  assert.equal(events.filter(e=>e.type==='tool/result').length,2);assert.equal(events.at(-1).data.reason.kind,'completed')
  if(process.env.KODE_TEST_DSH_NODE_MODULES){const {assertReleasedV4Relationships}=await import('@deepseek-ai/dsh-session-format-v3-to-v4');assert.doesNotThrow(()=>assertReleasedV4Relationships({header:h.stored.get(agent.id).header,events,inheritedEventCount:0},KNOWN_SESSION_EVENT_TYPES))}
 }finally{await h.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true})}
})

test('native goals wake idle dsh turns without injecting or replaying user prompts',async()=>{
 const root=await mkdtemp(join(tmpdir(),'kode-native-goal-')),wire=join(root,'wire.jsonl')
 const h=await host({closeSession:async()=>{}})
 const profiles=await new AgentProfiles(join(root,'profiles.json')).open([{id:'fixture',name:'Fixture',type:'codex',executable:process.execPath,args:[fileURLToPath(new URL('./fixture-codex-server.js',import.meta.url))],env:{KODE_FIXTURE_RPC_LOG:wire,KODE_FIXTURE_GOAL_AUTO:'1'}}])
 const adapter=new AgentRuntimeAdapter(h.ctx,profiles,{recordNative(){}})
 Object.assign(h.ctx.kodeAgents,{profiles,adapter,recordBinding(){}})
 try{
  const {agent}=await h.ctx.agents.create({...options,meta:{cwd:root}})
  agent.followup(message('goal-input','/goal Verify continuation'))
  for(let i=0;i<150;i++){
   if(h.stored.get(agent.id).events.filter(e=>e.type==='turn/end').length>=2)break
   await new Promise(r=>setTimeout(r,10))
  }
  await agent.whenIdle()
  const events=h.stored.get(agent.id).events
  assert.equal(events.filter(e=>e.type==='turn/end').length,2)
  assert.equal(events.filter(e=>e.type==='user/message').length,1)
  assert.ok(events.filter(e=>e.type==='turn/end').every(e=>e.data.reason.kind==='completed'))
  const answers=events.filter(e=>e.type==='assistant/message').flatMap(e=>e.data.message.content).filter(b=>b.type==='text').map(b=>b.text).join('\n')
  assert.match(answers,/Native goal 1/);assert.match(answers,/Native goal 2/)
  const rows=(await readFile(wire,'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(rows.filter(r=>r.method==='turn/start').length,0)
  assert.equal(rows.filter(r=>r.method==='thread/goal/set').length,1)
  if(process.env.KODE_TEST_DSH_NODE_MODULES){
   const {assertReleasedV4Relationships}=await import('@deepseek-ai/dsh-session-format-v3-to-v4')
   assert.doesNotThrow(()=>assertReleasedV4Relationships({header:h.stored.get(agent.id).header,inheritedEventCount:0,events},KNOWN_SESSION_EVENT_TYPES))
  }
 }finally{await h.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true})}
})

test('goal pause reaches the live native thread while a turn is running',async()=>{
 const root=await mkdtemp(join(tmpdir(),'kode-live-goal-control-'))
 const h=await host({closeSession:async()=>{}})
 const profiles=await new AgentProfiles(join(root,'profiles.json')).open([{id:'fixture',name:'Fixture',type:'codex',executable:process.execPath,args:[fileURLToPath(new URL('./fixture-codex-server.js',import.meta.url))]}])
 const adapter=new AgentRuntimeAdapter(h.ctx,profiles,{recordNative(){}})
 Object.assign(h.ctx.kodeAgents,{profiles,adapter,recordBinding(){}})
 try{
  const {agent}=await h.ctx.agents.create({...options,meta:{cwd:root}})
  agent.followup(message('initial','WAIT'))
  for(let i=0;i<100&&!adapter.canSteer(agent.id);i++)await new Promise(r=>setTimeout(r,10))
  assert.ok(adapter.canSteer(agent.id))
  await adapter.controlGoal(agent,'Finish checks',AbortSignal.timeout(5000))
  assert.match(await adapter.controlGoal(agent,'pause',AbortSignal.timeout(5000)),/已暂停/)
  assert.equal(agent.status,'running');assert.equal(agent.inbox.nextTurn.length,0)
  assert.match(await adapter.controlGoal(agent,'',AbortSignal.timeout(5000)),/已暂停/)
  agent.steer(message('finish','Finish now'));await agent.whenIdle()
  assert.equal(h.stored.get(agent.id).events.filter(e=>e.type==='turn/start').length,1)
 }finally{await h.fiber.dispose();await adapter.close();await rm(root,{recursive:true,force:true})}
})


test('third-party history takes precedence over an old native preset on restore', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  try {
    const route = { provider: 'deepseek-official', model: 'test-model' }
    const qq = await h.ctx.agents.create({ sessionId: 'qq-isolated', agentOptions: route })
    assert.equal(qq.agent.options.provider, route.provider)
    assert.equal(qq.agent.assertSteeringAvailable, undefined)
    assert.equal(typeof qq.agent.followup, 'function')
    const native = await h.ctx.agents.create({...options, sessionId:'kode-isolated'})
    assert.equal(typeof native.agent.assertSteeringAvailable, 'function')
    assert.equal(h.ctx.agents.get('qq-isolated'), qq.agent)
    qq.agent.session.append('model/selection', route)
    await native.dispose(); await qq.dispose()
    // An old QQ session may still carry the formerly global kode-native preset.
    const stored = h.stored.get('qq-isolated')
    stored.header = { ...stored.header, agentPreset: 'kode-native' }
    const resumed = await h.ctx.agents.resume({resumeSessionId:'qq-isolated', agentOptions:route})
    assert.equal(resumed.agent.assertSteeringAvailable, undefined)
    await resumed.dispose()
  } finally { await h.ctx.fiber.dispose() }
})

test('native preset creation and cold restore take precedence over desktop model defaults', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  try {
    const sessionId = 'native-preset-with-default'
    const meta = { agentPreset: 'kode-native', cwd: '/tmp' }
    const created = await h.ctx.agents.create({ sessionId, meta, agentOptions: { provider: 'deepseek-official' } })
    assert.equal(created.agent.isKodeNativeAgent, true)
    await created.dispose()

    const restore = { resumeSessionId: sessionId, agentOptions: { provider: 'deepseek-official', model: 'desktop-default' } }
    const resumed = await h.ctx.agents.resume(restore)
    assert.equal(resumed.agent.isKodeNativeAgent, true)
    await resumed.dispose()
    const configured = await h.ctx.agentLoop.resumeWith(h.ctx, restore)
    assert.equal(configured.agent.isKodeNativeAgent, true)
    await configured.dispose()
  } finally { await h.ctx.fiber.dispose() }
})


test('explicit Kode selection promotes only its blank official session without changing other sessions', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  try {
    const removed = []
    h.ctx.on('session/disposed', session => h.ctx.emit('api-session/removed', session.id))
    h.ctx.on('api-session/removed', id => removed.push(id))
    const official = await h.ctx.agents.create({sessionId:'blank-ui',agentOptions:{provider:'deepseek-official',model:'test'}})
    const thirdParty = await h.ctx.agents.create({sessionId:'third-party',agentOptions:{provider:'deepseek-official',model:'test'}})
    const selection={provider:'kode-agent-fixture',model:'fixture'}
    const promoted=await h.ctx.kodeNativeFactory.promote(official.agent,selection)
    assert.equal(promoted.id,official.agent.id)
    assert.equal(typeof promoted.selectModel,'function')
    assert.equal(h.ctx.agents.get(promoted.id),promoted)
    assert.equal(h.ctx.agents.get(thirdParty.agent.id),thirdParty.agent)
    assert.deepEqual(removed, [], 'promotion must not relay api-session/removed and orphan client projection stores')
    await thirdParty.dispose()
    assert.deepEqual(removed, ['third-party'], 'ordinary disposal still relays api-session/removed')
  } finally { await h.ctx.fiber.dispose() }
})

test('editing a queued native message sets outcome canceled so official inbox projection records no stale claim', async () => {
  const h = await host({ closeSession: async () => {}, async *stream() { await new Promise(() => {}) } }, true)
  try {
    const handle = await h.ctx.agents.create({ sessionId: 'queue-edit-claim', agentOptions: { provider: 'kode-agent-fixture', model: 'fixture' } })
    const agent = handle.agent
    const msg = { id: 'queued-1', role: 'user', source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: 'before' }] }
    agent.inbox.append('next-turn', msg)
    assert.equal(agent.inbox.hasPending, true)
    assert.equal(agent.inbox.replace('queued-1', { ...msg, content: [{ type: 'text', text: 'after' }] }), true)
    const splice = agent.session.snapshotEvents().at(-1)
    assert.equal(splice.type, 'agent/inbox/spliced')
    assert.equal(splice.data.outcome, 'canceled')
    const officialInbox = h.ctx.sessionProjections.stateOf(agent.session, 'inbox')
    assert.deepEqual(officialInbox.claim.pending, [])
    assert.equal(officialInbox.queues['next-turn'][0].content[0].text, 'after')
    await handle.dispose()
  } finally { await h.ctx.fiber.dispose() }
})

test('unloading Kode restores the official factory without disposing third-party sessions', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  try {
    const options = {agentOptions:{provider:'deepseek-official',model:'test'}}
    const qq = await h.ctx.agents.create({...options,sessionId:'qq-before-unload'})
    await h.fiber.dispose()
    assert.equal(h.ctx.agents.get(qq.agent.id),qq.agent)
    const next = await h.ctx.agents.create({...options,sessionId:'qq-after-unload'})
    assert.equal(next.agent.assertSteeringAvailable,undefined)
    await next.dispose(); await qq.dispose()
  } finally { await h.ctx.fiber.dispose() }
})

test('cold native restore uses durable model ownership instead of caller defaults', async () => {
  const routes = []
  const h = await host({ async *stream(request) { routes.push(request.provider); yield { type: 'finish', reason: { kind: 'stop' } } }, closeSession: async () => {} }, true)
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'cold-native-owner' })
    first.agent.followup(message('before-restart', 'First turn')); await first.agent.whenIdle(); await first.dispose()
    const resumed = await h.ctx.agents.resume({ resumeSessionId: 'cold-native-owner', agentOptions: { provider: 'deepseek-official', model: 'fallback', reasoningEffort: 'high' } })
    assert.equal(resumed.agent.isKodeNativeAgent, true)
    assert.equal(resumed.agent.options.reasoningEffort, undefined, 'caller defaults cannot add effort to a saved native model')
    resumed.agent.followup(message('after-restart', 'Continue the same conversation')); await resumed.agent.whenIdle()
    assert.equal(h.stored.get(resumed.agent.id).events.at(-1).data.reason.kind, 'completed', JSON.stringify(h.stored.get(resumed.agent.id).events.at(-1)))
    assert.deepEqual(routes, [options.agentOptions.provider, options.agentOptions.provider])
    assert.equal(h.stored.get(resumed.agent.id).events.at(-1).data.reason.kind, 'completed')
    await resumed.dispose()
  } finally { await h.ctx.fiber.dispose() }
})

test('cold third-party restore is not captured by a Kode caller default', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  try {
    const route = { provider: 'deepseek-official', model: 'test-model' }
    const first = await h.ctx.agents.create({ sessionId: 'cold-official-owner', agentOptions: route })
    first.agent.session.append('model/selection', route)
    await first.dispose()
    const resumed = await h.ctx.agents.resume({ resumeSessionId: 'cold-official-owner', agentOptions: options.agentOptions })
    assert.notEqual(resumed.agent.isKodeNativeAgent, true)
    assert.equal(resumed.agent.assertSteeringAvailable, undefined)
    await resumed.dispose()
  } finally { await h.ctx.fiber.dispose() }
})


test('unloading and reloading Kode never falls through to an official loop for native history', async () => {
  const h = await host({ async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }, closeSession: async () => {} }, true)
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'native-reload-barrier' })
    first.agent.followup(message('first', 'Native turn')); await first.agent.whenIdle(); await first.dispose()
    const eventCount = h.stored.get(first.agent.id).events.length
    await h.fiber.dispose()
    await assert.rejects(h.ctx.agents.resume({ resumeSessionId: first.agent.id, agentOptions: { provider: 'deepseek-official', model: 'fallback' } }), /保护历史/)
    await assert.rejects(h.ctx.agents.create({ ...options, sessionId: 'native-during-reload' }), /保护历史/)
    assert.equal(h.stored.get(first.agent.id).events.length, eventCount)
    const other = await h.ctx.agents.create({ sessionId: 'official-during-reload', agentOptions: { provider: 'deepseek-official', model: 'fixture' } })
    other.agent.session.append('model/selection', { provider: 'deepseek-official', model: 'fixture' }); await other.dispose()
    const restoredOther = await h.ctx.agents.resume({ resumeSessionId: 'official-during-reload', agentOptions: options.agentOptions }); await restoredOther.dispose()
    const reloaded = await load(h.ctx,factoryPlugin)
    const resumed = await h.ctx.agents.resume({ resumeSessionId: first.agent.id, agentOptions: { provider: 'deepseek-official', model: 'fallback' } })
    assert.equal(resumed.agent.isKodeNativeAgent, true)
    resumed.agent.followup(message('next', 'Continue')); await resumed.agent.whenIdle()
    assert.equal(h.stored.get(first.agent.id).events.some(event => event.type === 'system/message'), false)
    await resumed.dispose(); await reloaded.dispose()
  } finally { await h.ctx.fiber.dispose() }
})


test('configured resumeWith routes native history to the native driver', async () => {
  const h = await host({ closeSession: async () => {} }, true, true)
  const adapter = new AgentRuntimeAdapter(h.ctx, { list: () => [{ id: 'fixture', name: 'Fixture', type: 'codex' }], bindings: {} })
  const unregister = h.ctx.llm.registerAdapter(['kode-agent-fixture'], adapter)
  let streams = 0
  adapter.stream = async function* () { streams++; yield { type: 'finish', reason: { kind: 'stop' } } }
  h.ctx.kodeAgents.adapter = adapter
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'direct-official-restore' })
    first.agent.session.append('user/message', message('historical', 'Native history'), { surfaceOp: 'append' })
    await first.dispose()
    // Configured AgentLoop restores can enter resumeWith directly, bypassing
    // createAgent/resume wrappers. Exercise the released loop's actual path.
    const restored = await h.ctx.agentLoop.resumeWith(h.ctx, h.ctx.sessionPersistence, { resumeSessionId: first.agent.id, agentOptions: options.agentOptions })
    assert.equal(restored.agent.isKodeNativeAgent, true)
    restored.agent.followup(message('followup', 'Continue'))
    await restored.agent.whenIdle()
    const events = h.stored.get(first.agent.id).events
    assert.equal(events.some(event => event.type === 'system/message'), false)
    assert.equal(streams, 1)
    assert.equal(events.findLast(event => event.type === 'turn/end').data.reason.kind, 'completed')
    const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
    assert.doesNotThrow(() => assertReleasedV4Relationships({ header: h.stored.get(first.agent.id).header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES))
    await restored.dispose()
  } finally { unregister(); await adapter.close(); await h.ctx.fiber.dispose() }
})

test('configured resumeWith retains its native barrier across plugin reloads', async () => {
  const h = await host({ async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }, closeSession: async () => {} }, true)
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'configured-reload' })
    first.agent.followup(message('first', 'Native turn')); await first.agent.whenIdle(); await first.dispose()
    const count = h.stored.get(first.agent.id).events.length
    const restore = { resumeSessionId: first.agent.id, agentOptions: { provider: 'deepseek-official', model: 'fallback' } }
    await h.fiber.dispose()
    await assert.rejects(h.ctx.agentLoop.resumeWith(h.ctx, restore), /保护历史/)
    assert.equal(h.stored.get(first.agent.id).events.length, count)
    const other = await h.ctx.agents.create({ sessionId: 'configured-official', agentOptions: restore.agentOptions })
    other.agent.session.append('model/selection', restore.agentOptions); await other.dispose()
    const official = await h.ctx.agentLoop.resumeWith(h.ctx, { resumeSessionId: other.agent.id, agentOptions: options.agentOptions })
    assert.notEqual(official.agent.isKodeNativeAgent, true)
    await official.dispose()
    const reloaded = await load(h.ctx,factoryPlugin)
    const resumed = await h.ctx.agentLoop.resumeWith(h.ctx, restore)
    assert.equal(resumed.agent.isKodeNativeAgent, true)
    resumed.agent.followup(message('next', 'Continue')); await resumed.agent.whenIdle()
    assert.equal(h.stored.get(first.agent.id).events.at(-1).data.reason.kind, 'completed')
    await resumed.dispose(); await reloaded.dispose()
  } finally { await h.ctx.fiber.dispose() }
})

test('bypassing native routing still rejects ordinary system prompt admission', async () => {
  const h = await host({ closeSession: async () => {} }, true, true)
  const adapter = new AgentRuntimeAdapter(h.ctx, { list: () => [{ id: 'fixture', name: 'Fixture', type: 'codex' }], bindings: {} })
  const unregister = h.ctx.llm.registerAdapter(['kode-agent-fixture'], adapter)
  adapter.stream = async function* () { throw new Error('Ordinary loop must not reach native stream') }
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'unrouted-restore' })
    first.agent.session.append('user/message', message('historical', 'Native history'), { surfaceOp: 'append' })
    await first.dispose()
    const loop = h.ctx.agents.requireFactory().target
    const original = loop[Symbol.for('kode.native-factory.upstream')].resumeWith
    const restored = await original.call(loop, h.ctx, { resumeSessionId: first.agent.id, agentOptions: options.agentOptions })
    restored.agent.followup(message('next', 'Continue')); await restored.agent.whenIdle()
    const events = h.stored.get(first.agent.id).events
    assert.equal(events.some(event => event.type === 'system/message'), false)
    assert.match(events.at(-1).data.reason.error.message, /写入系统提示前停止/)
    await restored.dispose()
  } finally { unregister(); await adapter.close(); await h.ctx.fiber.dispose() }
})


test('historical edits survive disk restore in the original native session', async () => {
  const { HistoryEditor } = await import('../src/history-edit.js')
  const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
  const requests = []
  const h = await host({
    async *stream(options) {
      requests.push(options.messages)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Replacement answer' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Replacement answer' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, closeSession: async () => {},
  })
  try {
    h.ctx.provide('sessionController', { resolveAgent: async id => ({ agent: h.ctx.agents.get(id) }) })
    const seed = buildHistorySeed({ timeline: [
      { kind: 'text', role: 'user', text: 'Prior question' }, { kind: 'text', role: 'agent', text: 'Prior answer' },
      { kind: 'text', role: 'user', text: 'Replace me' }, { kind: 'text', role: 'agent', text: 'Future answer' },
    ] }, options.agentOptions)
    const opened = await h.ctx.agents.create({ ...options, seed })
    const { agent: source } = opened
    const seq = seed.find(event => event.type === 'user/message' && event.data.content[0].text === 'Replace me').seq
    const edit = { sessionId: source.id, seq, text: 'Replacement', requestId: 'native-edit-request' }
    assert.deepEqual(await new HistoryEditor(h.ctx).edit(edit), { sessionId: source.id })
    await source.whenIdle()
    assert.equal(h.stored.size, 1)
    assert.equal(requests.length, 1)
    assert.equal(requests[0][0].content[0].text, 'Replacement')
    await opened.dispose()
    const stored = h.stored.get(source.id)
    assert.doesNotThrow(() => assertReleasedV4Relationships({ header: stored.header, events: stored.events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES))
    const restored = await h.ctx.agents.resume({ resumeSessionId: source.id, agentOptions: options.agentOptions })
    await new HistoryEditor(h.ctx).edit(edit)
    assert.deepEqual(restored.agent.session.deriveMessages().map(message => message.content[0].text),
      ['Prior question', 'Prior answer', 'Replacement', 'Replacement answer'])
    assert.equal(restored.agent.session.header.cwd, source.session.header.cwd)
    assert.equal(requests.length, 1)
    await restored.dispose()
  } finally { await h.fiber.dispose() }
})

for (const mode of ['cold', 'loaded', 'crash-loaded']) test(`restart recovery continues ${mode} native history exactly once`, async () => {
  const { RestartResume } = await import('../src/restart-resume.js')
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-native-'))
  let started, runs = 0
  const ready = new Promise(resolve => { started = resolve })
  const h = await host({ async *stream({ signal }) {
    if (++runs === 1) { started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); signal.throwIfAborted() }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Continued after restart' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Continued after restart' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, closeSession: async () => {} })
  const backend = { call: async () => ({ auto_resume_interrupted: true }) }
  const file = join(root, 'restart.json'), initial = new RestartResume(h.ctx, backend, file)
  await initial.load()
  const subscription = h.ctx.on('agent/status', ({ agent }) => initial.status(agent))
  try {
    const first = await h.ctx.agents.create(options)
    first.agent.followup(message('restart-task', 'Finish this task')); await ready
    await first.dispose(); await initial.saving
    assert.equal(initial.records[options.sessionId], true)
    subscription()
    if (mode === 'crash-loaded') h.stored.get(options.sessionId).events.pop()
    h.ctx.provide('sessionController', {
      inspect: async id => ({ events: h.stored.get(id).events }),
      resolveAgent: id => h.ctx.agents.resume({ resumeSessionId: id, agentOptions: options.agentOptions }),
    })
    if (mode !== 'cold') await h.ctx.agents.resume({ resumeSessionId: options.sessionId, agentOptions: options.agentOptions })
    const recovery = new RestartResume(h.ctx, backend, file); await recovery.load()
    await recovery.recover(new AbortController().signal)
    const agent = h.ctx.agents.get(options.sessionId); await agent.whenIdle()
    assert.equal(runs, 2); assert.equal(agent.options.model, options.agentOptions.model)
    const events = h.stored.get(agent.id).events
    assert.equal(events.filter(event => event.type === 'user/message' && event.data.id === 'restart-task').length, 1)
    assert.equal(events.filter(event => event.type === 'turn/start').length, 2)
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    await recovery.recover(new AbortController().signal); assert.equal(runs, 2)
  } finally { subscription(); await h.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})


test('early startup barrier rolls back an ordinary native restore before input or prompt admission', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  installNativeStartupBarrier(h.ctx)
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'early-startup' })
    first.agent.session.append('user/message', message('history', 'Retain my native task'), { surfaceOp: 'append' })
    await first.dispose()
    const count = h.stored.get(first.agent.id).events.length
    const loop = h.ctx.agents.requireFactory().target
    const original = loop[Symbol.for('kode.native-factory.upstream')].resumeWith
    await assert.rejects(original.call(loop, h.ctx, { resumeSessionId: first.agent.id, agentOptions: options.agentOptions }), /阻止普通 dsh/)
    assert.equal(h.ctx.agents.get(first.agent.id), undefined)
    assert.equal(h.writers.has(first.agent.id), false)
    // Released loops may seal an imported seed while opening the log.
    assert.ok(h.stored.get(first.agent.id).events.slice(count).every(event => event.type === 'session/end-seed'))
    assert.equal(h.stored.get(first.agent.id).events.filter(event => event.type === 'user/message').length, 1)
    const restored = await h.ctx.agents.resume({ resumeSessionId: first.agent.id, agentOptions: options.agentOptions })
    assert.equal(restored.agent.isKodeNativeAgent, true)
    await restored.dispose()
  } finally { await h.ctx.fiber.dispose() }
})

test('native admission waits for delayed factory initialization without creating an ordinary driver', async () => {
  const h = await host({ closeSession: async () => {} }, true)
  installNativeStartupBarrier(h.ctx)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  try {
    const first = await h.ctx.agents.create({ ...options, sessionId: 'delayed-startup' })
    await first.dispose(); await h.fiber.dispose()
    h.ctx.agentPresets.register = async () => { entered.resolve(); await release.promise; return () => {} }
    const loading = load(h.ctx, factoryPlugin)
    await entered.promise
    let admitted = false
    const restoring = h.ctx.agents.resume({ resumeSessionId: first.agent.id, agentOptions: options.agentOptions }).then(result => { admitted = true; return result })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(admitted, false)
    assert.equal(h.ctx.agents.get(first.agent.id), undefined)
    assert.equal(h.writers.has(first.agent.id), false)
    release.resolve(); await loading
    const restored = await restoring
    assert.equal(restored.agent.isKodeNativeAgent, true)
    await restored.dispose()
  } finally { release.resolve(); await h.ctx.fiber.dispose() }
})

test('native completion reaches the root notification carrier only after its durable turn settles', async () => {
  const { registerSessionNotifications } = await import('../src/session-notifications.js')
  const { EventEmitter } = await import('node:events')
  const h = await host({ async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }, closeSession: async () => {} }, true)
  let route
  h.ctx.provide('webServer', { register(value) { route = value; return () => {} } })
  h.ctx.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
  const dispose = registerSessionNotifications(h.ctx)
  const chunks = [], res = new EventEmitter()
  res.writeHead = () => {}; res.write = value => { chunks.push(value); return true }; res.end = () => res.emit('close')
  route.handler({ method: 'GET', headers: {} }, res)
  try {
    const { agent } = await h.ctx.agents.create({ ...options, sessionId: 'native-completion-notification' })
    agent.followup(message('work', 'Complete a fixture task')); await agent.whenIdle()
    // Named events (capabilities, directory wake-ups) are not notices.
    const notices = chunks.filter(chunk => !chunk.startsWith('event: ')).flatMap(chunk => chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))))
    assert.equal(notices.length, 1)
    assert.equal(notices[0].kind, 'completed')
    assert.equal(notices[0].sessionId, agent.id)
    assert.equal(h.stored.get(agent.id).events.at(-1).data.reason.kind, 'completed')
  } finally { dispose(); await h.ctx.fiber.dispose() }
})


test('image prompt admission uses the native current model, keeps attachments, and rejects text-only models accurately', async () => {
  const { SessionCommandController } = await import(process.env.KODE_TEST_SESSION_COMMANDS ?? new URL('../node_modules/@deepseek-ai/dsh-api-session-controller/lib/types/commands.js', import.meta.url).href)
  const received = [], checked = []
  const h = await host({ async *stream(request) { received.push(request.messages); yield { type: 'finish', reason: { kind: 'stop' } } }, closeSession: async () => {} })
  try {
    const { agent } = await h.ctx.agents.create(options)
    const ref = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 10, width: 1, height: 1 }
    let allowImages = true, commits = 0
    const controller = new SessionCommandController({
      agents: h.ctx.agents,
      llm: { resolveModelInfo: async (provider, model) => { checked.push({ provider, model }); return { inputModalities: allowImages ? ['text', 'image'] : ['text'] } } },
      attachments: { admitPromptContent: async content => content.map(part => part.type === 'image' ? { type: 'image', attachment: ref } : part) },
      fileUploads: { resolve: () => ({ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }), bindPrompt: () => ({ commit() { commits++ }, [Symbol.dispose]() {} }) },
    }, { resolveAgent: async () => ({ agent }), serializeImageAdmission: (_agent, run) => run(), selectionFor: agent => ({ current: agent.model.current() }) })
    assert.deepEqual(agent.model.current(), options.agentOptions)
    agent.model.select({ provider: 'kode-agent-fixture', model: 'vision' })
    assert.equal(agent.model.current().model, 'vision')
    const request = { sessionId: agent.id, requestId: 'image-admission', mode: 'queue', content: [{ type: 'text', text: 'Describe' }, { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }] }
    assert.deepEqual(await controller.prompt(request, { kind: 'user', rpcId: request.requestId }), { accepted: true })
    await agent.whenIdle()
    assert.equal(commits, 1); assert.equal(received.length, 1)
    assert.deepEqual(checked[0], { provider: 'kode-agent-fixture', model: 'vision' })
    assert.equal(received[0][0].content[1].attachment.attachmentId, ref.attachmentId)
    // Uploaded-image receipts were added by 0.2.2; the older dev dependency
    // treats receipts as files. Exercise the new form against Desktop's API.
    if (process.env.KODE_TEST_SESSION_COMMANDS) {
      assert.deepEqual(await controller.prompt({ ...request, requestId: 'image-receipt', content: [{ type: 'file', receiptId: 'uploaded-image' }] }, { kind: 'user', rpcId: 'image-receipt' }), { accepted: true })
      await agent.whenIdle()
      assert.equal(received.length, 2)
      assert.equal(received[1][0].content[0].attachment.attachmentId, ref.attachmentId)
    }
    // A running Agent can still queue an image; admission is not inference.
    agent.maintenance = true
    agent.setStatus('running')
    assert.deepEqual(await controller.prompt({ ...request, requestId: 'image-queued' }, { kind: 'user', rpcId: 'image-queued' }), { accepted: true })
    assert.equal(agent.inbox.nextTurn.length, 1)
    agent.inbox.clear(); agent.setStatus('idle'); agent.maintenance = false
    allowImages = false
    await assert.rejects(controller.prompt({ ...request, requestId: 'image-denied' }, { kind: 'user', rpcId: 'image-denied' }), error => {
      assert.match(error.message, /does not support image input/); return true
    })
    assert.equal(commits, process.env.KODE_TEST_SESSION_COMMANDS ? 3 : 2)
  } finally { await h.ctx.fiber.dispose() }
})

test('scoped cancellation removes only its queued input and recovers a lost response', async () => {
  const h = await host({ closeSession: async () => {} })
  try {
    const { agent } = await h.ctx.agents.create(options)
    agent.inject(message('withdraw', 'queued'))
    agent.inject(message('keep', 'unrelated'))
    assert.deepEqual(await agent.cancelInput('withdraw'), { state: 'queued_removed' })
    assert.deepEqual(await agent.cancelInput('withdraw'), { state: 'queued_removed' })
    assert.deepEqual(agent.inbox.nextStep.map(m => m.id), ['keep'])
    assert.equal((await agent.cancelInput('unknown')).state, 'cancel_unconfirmed')
    assert.equal(h.stored.get(agent.id).events.filter(e => e.type === 'user/message').length, 0)
  } finally { await h.fiber.dispose() }
})

test('scoped cancellation does not abort a shared turn', async () => {
  let started, release, signal
  const running = new Promise(resolve => { started = resolve })
  const done = new Promise(resolve => { release = resolve })
  const h = await host({ async *stream(input) { signal = input.signal; started(); await done }, closeSession: async () => {} })
  try {
    const { agent } = await h.ctx.agents.create(options)
    agent.inject(message('other', 'already queued steering'))
    agent.followup(message('target', 'work'))
    await running
    assert.deepEqual(await agent.cancelInput('target'), { state: 'cancel_unconfirmed', reason: 'shared_turn' })
    assert.equal(signal.aborted, false)
    release(); await agent.whenIdle()
  } finally { release(); await h.fiber.dispose() }
})

test('scoped active cancellation requests stop without claiming confirmed termination', async () => {
  let started, calls = 0
  const running = new Promise(resolve => { started = resolve })
  const h = await host({ async *stream({ signal }) {
    calls++
    if (calls > 1) return
    started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); signal.throwIfAborted()
  }, closeSession: async () => {} })
  try {
    const { agent } = await h.ctx.agents.create(options)
    agent.followup(message('target', 'work')); await running
    agent.followup(message('other', 'next task'))
    assert.deepEqual(await agent.cancelInput('unknown'), { state: 'cancel_unconfirmed', reason: 'input_not_active_or_queued' })
    const flush = agent.ctx.sessions.flush
    let failOnce = true
    agent.ctx.sessions.flush = async (...args) => { if (failOnce) { failOnce = false; throw new Error('fixture cancellation flush failed') }; return flush.call(agent.ctx.sessions, ...args) }
    try { await assert.rejects(agent.cancelInput('target'), /cancellation flush failed/) }
    finally { agent.ctx.sessions.flush = flush }
    assert.deepEqual(await agent.cancelInput('target'), { state: 'cancel_unconfirmed', reason: 'stop_requested' })
    await agent.whenIdle()
    assert.equal(calls, 2, 'unrelated queued input still executes')
    assert.deepEqual(await agent.cancelInput('target'), { state: 'cancel_unconfirmed', reason: 'stop_requested' })
    assert.equal(h.stored.get(agent.id).events.filter(e => e.type === 'plugin:kode/input-cancellation').length, 1)
    assert.deepEqual(h.stored.get(agent.id).events.filter(e => e.type === 'user/message').map(e => e.data.id), ['target', 'other'])
  } finally { await h.fiber.dispose() }
})

test('queue cancellation cannot acknowledge failed persistence and retries from log evidence', async () => {
  const h = await host({ closeSession: async () => {} })
  try {
    const { agent } = await h.ctx.agents.create(options)
    agent.inject(message('withdraw', 'queued'))
    const original = agent.ctx.sessions.flush
    agent.ctx.sessions.flush = async () => { throw new Error('fixture disk unavailable') }
    try { await assert.rejects(agent.cancelInput('withdraw'), /disk unavailable/) }
    finally { agent.ctx.sessions.flush = original }
    assert.deepEqual(await agent.cancelInput('withdraw'), { state: 'queued_removed' })
    assert.equal(agent.inbox.nextStep.length, 0)
  } finally { await h.fiber.dispose() }
})

test('native child observations persist balanced read-only cards without fake DSH sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-native-children-'))
  const h = await host({ closeSession: async () => {} })
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath, args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))] }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    agent.followup(message('children', 'NATIVE_SUBAGENTS')); await agent.whenIdle()
    const events = h.stored.get(agent.id).events
    assert.ok(!events.some(event => event.type === 'subagent/catalog'))
    assert.ok(events.some(event => event.type === 'plugin:kode/subagent-update' && event.data.id === 'codex-child'))
    assert.equal(h.ctx.sessionProjections.stateOf(agent.session, 'kodeNativeSubagents')['codex-child'].status, 'completed')
    assert.ok(events.some(event => event.type === 'tool/call' && event.data.name === 'subagent_native'))
    assert.equal(events.at(-1).data.reason.kind, 'completed')
    if (process.env.KODE_TEST_DSH_NODE_MODULES) {
      const { assertReleasedV4Relationships } = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
      assertReleasedV4Relationships({ header: h.stored.get(agent.id).header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
    }
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('native resume preserves original error when synchronous preload disposer runs on failure', async () => {
  const h = await host({ closeSession: async () => {} })
  try {
    const { agent, dispose } = await h.ctx.agents.create(options)
    await dispose()
    const veto = h.ctx.on('agent/created', async () => { throw new Error('boom from listener') })
    try {
      await assert.rejects(
        () => h.ctx.agents.resume({ resumeSessionId: agent.id, agentOptions: options.agentOptions }),
        /boom from listener/,
      )
    } finally { veto() }
  } finally { await h.fiber.dispose() }
})

test('native adapter omits streaming token deltas from persisted native-event records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-native-delta-filter-'))
  const h = await host({ closeSession: async () => {} })
  const recorded = []
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath, args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))] }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative: (_session, data) => recorded.push(data.event?.method) })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {} })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    agent.followup(message('deltas', 'hello')); await agent.whenIdle()
    assert.ok(recorded.includes('turn/started'), 'turn lifecycle events stay persisted')
    assert.ok(recorded.includes('turn/completed'), 'turn completion stays persisted')
    assert.ok(!recorded.includes('item/agentMessage/delta'), 'agentMessage deltas must not bloat durable logs')
    assert.ok(!recorded.includes('item/reasoning/summaryTextDelta'), 'reasoning summary deltas must not bloat durable logs')
    assert.ok(!recorded.includes('item/reasoning/textDelta'), 'reasoning text deltas must not bloat durable logs')
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})
