import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import ProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as factoryPlugin from '../src/native-agent-factory.js'
import { PARK_RETRY_DELAYS_MS } from '../src/native-agent-driver.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { AgentProfiles } from '../src/agent-profiles.js'
import { projectSessionEvent } from '../src/runtime-bridge.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The same in-process Host as native-factory.test.js: a real session store and
// Agent registry around one native driver, with the Agent runtime replaced.
async function load(ctx, plugin, ...args) {
  const fiber = await ctx.plugin(plugin, ...args)
  await fiber.await?.()
  return fiber
}
async function host(adapter, profiles, parkRetryDelays = [5, 5, 5]) {
  const ctx = new Context(), stored = new Map(), writers = new Map()
  await load(ctx, SessionStore); await load(ctx, PersistedSessionDataService); await load(ctx, AgentRegistry); await load(ctx, ProjectionRegistry)
  ctx.provide('tools', { getAll: () => [], schemas: () => [], resolve: async () => ({ tools: [], schemas: [], dispose() {} }) })
  ctx.provide('agentPresets', { register: async () => () => {} })
  ctx.provide('kodeAgents', { adapter, profiles, parkRetryDelays, hasRuntime: () => true, recordBinding() {} })
  const makeHandle = (row, write) => {
    const handle = { header: row.header, inheritedEventCount: 0,
      read: async () => ({ events: [...row.events], eventState: undefined }),
      append: async events => { assert.equal(events[0]?.seq ?? row.events.length, row.events.length); row.events.push(...events) },
      flush: async () => {}, close: async () => { if (writers.get(row.header.id) === handle) writers.delete(row.header.id) },
    }
    if (write) { if (writers.has(row.header.id)) throw new Error('already owned'); writers.set(row.header.id, handle) }
    return handle
  }
  ctx.provide('sessionPersistence', {
    create: async header => { if (stored.has(header.id)) throw new Error('already exists'); const row = { header, events: [] }; stored.set(header.id, row); return makeHandle(row, true) },
    open: async id => { if (!stored.has(id)) throw new Error('not found'); return makeHandle(stored.get(id), false) },
  })
  ctx.on('session/event', (session, event) => { const row = stored.get(session.id); if (row && event.seq === row.events.length) row.events.push(event) })
  ctx.on('session/flush', async () => {})
  ctx.agents.setFactory({ createAgent() { throw new Error('official create') }, createFromData() { throw new Error('official createFromData') }, resume() { throw new Error('official resume') } })
  ctx.provide('agentLoop', {})
  const fiber = await load(ctx, factoryPlugin)
  return { ctx, stored, writers, fiber }
}
const message = (id, text = id) => ({ id, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text }] })
const options = { sessionId: 'session-parked-queue', agentOptions: { provider: 'kode-agent-fixture', model: 'fixture' }, meta: { cwd: '/tmp' } }
/** One native turn answering "ok". The first turn stays busy until `gate`
 *  resolves and ends the way a real CLI stream does when its signal aborts. */
function runtime(state) {
  return {
    async *stream(request) {
      state.turns.push(request.messages.map(row => row.id))
      state.started.resolve()
      if (state.turns.length === 1) {
        await Promise.race([state.gate.promise, new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))])
        request.signal.throwIfAborted()
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    closeSession: async () => {},
  }
}
/** Bind on every drive start so a test can fail exactly the next start. */
function profiles(fail) {
  const profile = { id: 'fixture', name: 'Fixture', type: 'codex' }
  return {
    binding: () => undefined, list: () => [profile],
    bind: async () => { if (fail()) throw new Error('EIO: Agent registry write failed'); return { profile } },
  }
}
async function until(predicate, label, timeout = 4000) {
  for (const end = Date.now() + timeout; !predicate(); assert.ok(Date.now() < end, `timed out waiting for ${label}`)) await new Promise(resolve => setTimeout(resolve, 5))
}
const drained = agent => agent.status === 'idle' && !agent.parked && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length
const userMessages = (h, agent) => h.stored.get(agent.id).events.filter(event => event.type === 'user/message').map(event => event.data.id)
const stallRecords = (h, agent) => h.stored.get(agent.id).events.filter(event => event.type === 'plugin:kode/queue-stalled')

test('a failed turn flush no longer strands the inputs queued behind it', async () => {
  const state = { turns: [], started: Promise.withResolvers(), gate: Promise.withResolvers(), failFlush: true }
  const h = await host(runtime(state), profiles(() => false))
  // Only the first turn-end flush fails, as a full or busy disk would.
  h.ctx.on('session/flush', async () => { if (state.failFlush) { state.failFlush = false; throw new Error('EIO: Session log write failed') } })
  try {
    const errors = []
    const { agent } = await h.ctx.agents.create(options)
    h.ctx.on('agent/error', ({ agent: owner, error }) => { if (owner === agent) errors.push(error.message) })
    agent.followup(message('one')); await state.started.promise
    // Sent while the session is busy; nothing else arrives afterwards.
    for (const id of ['two', 'three', 'four']) agent.followup(message(id))
    assert.deepEqual(userMessages(h, agent), ['one'])
    state.gate.resolve()
    await until(() => drained(agent), 'the queued inputs to drain')
    assert.deepEqual(userMessages(h, agent), ['one', 'two', 'three', 'four'])
    assert.deepEqual(state.turns, [['one'], ['two'], ['three'], ['four']])
    assert.deepEqual(errors, ['EIO: Session log write failed'])
    assert.equal(stallRecords(h, agent).length, 0, 'a recovered queue is not a stall')
    assert.equal(h.stored.get(agent.id).events.filter(event => event.type === 'turn/end' && event.data.reason.kind === 'completed').length, 4)
  } finally { await h.fiber.dispose() }
  assert.equal(h.writers.size, 0)
})

test('an interrupted session whose next start fails still drains its queue without new input', async () => {
  const state = { turns: [], started: Promise.withResolvers(), gate: Promise.withResolvers(), failBind: false }
  const h = await host(runtime(state), profiles(() => state.failBind), [200, 200, 200])
  try {
    const { agent } = await h.ctx.agents.create(options)
    agent.followup(message('one')); await state.started.promise
    for (const id of ['two', 'three', 'four']) agent.followup(message(id))
    // Stop the running turn, keeping queued work, and let its restart fail once.
    state.failBind = true
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    await until(() => agent.parked, 'the failed restart to park the queue')
    assert.equal(agent.status, 'idle')
    assert.deepEqual(agent.inbox.nextTurn.map(row => row.id), ['two', 'three', 'four'])
    assert.deepEqual(userMessages(h, agent), ['one'])
    state.failBind = false
    await until(() => drained(agent), 'the parked queue to resume')
    assert.deepEqual(userMessages(h, agent), ['one', 'two', 'three', 'four'])
    assert.deepEqual(h.stored.get(agent.id).events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['aborted', 'completed', 'completed', 'completed'])
    assert.equal(agent.stalled, undefined)
    assert.equal(stallRecords(h, agent).length, 0)
  } finally { await h.fiber.dispose() }
})

test('a queue that keeps failing to start is reported stalled, keeps its input and is not retried forever', async () => {
  const state = { turns: [], started: Promise.withResolvers(), gate: Promise.withResolvers() }
  const h = await host(runtime(state), profiles(() => true))
  try {
    const errors = []
    const { agent } = await h.ctx.agents.create(options)
    h.ctx.on('agent/error', ({ agent: owner, error }) => { if (owner === agent) errors.push(error.message) })
    for (const id of ['one', 'two', 'three']) agent.followup(message(id))
    await until(() => agent.stalled && agent.stalled.retryAt === undefined, 'the retry budget to be spent')
    // Bounded: one initial attempt plus one per backoff slot, then no timer.
    assert.equal(agent.stalled.attempts, 4)
    assert.equal(agent.parkTimer, undefined)
    assert.equal(state.turns.length, 0, 'a failed start never reaches the Agent')
    assert.equal(agent.status, 'idle')
    // Visible: the stall is durable and reported once, after the first error.
    assert.equal(stallRecords(h, agent).length, 1)
    assert.deepEqual({ ...stallRecords(h, agent)[0].data, since: 0 }, { attempts: 4, since: 0, queued: ['one', 'two', 'three'], error: 'EIO: Agent registry write failed' })
    assert.equal(errors.length, 2)
    assert.match(errors[1], /连续 4 次无法启动（EIO: Agent registry write failed）。3 条排队输入已保留/)
    // Nothing is consumed or discarded while stalled.
    assert.deepEqual(userMessages(h, agent), [])
    assert.deepEqual(agent.inbox.nextTurn.map(row => row.id), ['one', 'two', 'three'])
    // A nudge is one attempt, never a renewed budget or a second report.
    assert.equal(agent.resumeStalled(), true)
    await until(() => agent.parked && agent.status === 'idle', 'the nudged queue to park again')
    assert.equal(agent.stalled.attempts, 5)
    assert.equal(agent.parkTimer, undefined)
    assert.equal(stallRecords(h, agent).length, 1)
    // Recovery clears the stall and drains every queued input exactly once.
    h.ctx.kodeAgents.profiles = profiles(() => false)
    state.gate.resolve()
    assert.equal(agent.resumeStalled(), true)
    await until(() => drained(agent), 'the repaired queue to drain')
    assert.deepEqual(userMessages(h, agent), ['one', 'two', 'three'])
    assert.deepEqual(state.turns, [['one'], ['two'], ['three']])
    assert.equal(agent.stalled, undefined)
    assert.equal(agent.resumeStalled(), false)
  } finally { await h.fiber.dispose() }
  assert.equal(h.writers.size, 0)
})

test('three inputs queued behind a busy real Agent turn are all processed after a failed flush, with no further input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-parked-queue-'))
  const h = await host({ closeSession: async () => {} })
  // A real Agent profile, registry binding and ACP stream; each turn answers
  // after a delay so the session is busy while the three inputs arrive.
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{
    id: 'fixture', name: 'Fixture', type: 'codex', executable: process.execPath,
    args: [fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))],
    env: { KODE_FIXTURE_USER_ECHO: '1', KODE_FIXTURE_NATIVE_DELAY_MS: '600' },
  }])
  const adapter = new AgentRuntimeAdapter(h.ctx, profiles, { recordNative() {} })
  Object.assign(h.ctx.kodeAgents, { profiles, adapter, recordBinding() {}, parkRetryDelays: [50] })
  let failFlush = true
  h.ctx.on('session/flush', async session => {
    // Fail the flush that closes a turn, after its input was already consumed.
    if (failFlush && session.snapshotEvents().at(-1)?.type === 'turn/end') { failFlush = false; throw new Error('EIO: Session log write failed') }
  })
  try {
    const { agent } = await h.ctx.agents.create({ ...options, meta: { cwd: root } })
    const content = id => [{ type: 'text', text: `request ${id}` }]
    agent.followup({ ...message('one'), content: content('one') })
    await until(() => adapter.busy.has(agent.id), 'the first turn to reach the Agent')
    for (const id of ['two', 'three', 'four']) agent.followup({ ...message(id), content: content(id) })
    assert.deepEqual(agent.inbox.nextTurn.map(row => row.id), ['two', 'three', 'four'])
    assert.equal(failFlush, true)
    // Nothing else is sent from here on.
    await until(() => drained(agent), 'the three queued inputs to be processed', 20_000)
    const events = h.stored.get(agent.id).events
    const processed = events.flatMap(event => projectSessionEvent(event)).filter(event => event.kind === 'message' && event.payload.role === 'user')
    assert.deepEqual(processed.map(event => event.payload.id), ['one', 'two', 'three', 'four'])
    assert.deepEqual(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind), ['completed', 'completed', 'completed', 'completed'])
    const answers = events.filter(event => event.type === 'assistant/message').flatMap(event => event.data.message.content).map(block => block.text)
    assert.deepEqual(answers, ['fixture: request one', 'fixture: request two', 'fixture: request three', 'fixture: request four'])
    assert.equal(stallRecords(h, agent).length, 0)
    assert.equal(failFlush, false, 'the failure was injected exactly once')
  } finally { await h.fiber.dispose(); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('the default retry budget is finite, grows and ends within minutes', () => {
  assert.ok(PARK_RETRY_DELAYS_MS.length >= 3 && PARK_RETRY_DELAYS_MS.length <= 8)
  assert.deepEqual(PARK_RETRY_DELAYS_MS, [...PARK_RETRY_DELAYS_MS].sort((a, b) => a - b))
  assert.ok(PARK_RETRY_DELAYS_MS.at(-1) <= 10 * 60_000)
  assert.ok(PARK_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) <= 15 * 60_000)
})
