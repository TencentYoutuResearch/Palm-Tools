import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentRuntimeAdapter, profileRoute } from '../src/agent-runtime.js'
import { AgentProfiles } from '../src/agent-profiles.js'
import { firstTaskTitle } from '../src/native-session-title.js'

function conversation(cwd, text) {
  const message = { id: 'input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
  const events = [{ seq: 0, type: 'user/message', data: message }]
  const titles = { get: () => events.findLast(event => event.type === 'session/title')?.data }
  const session = {
    header: { cwd }, snapshotEvents: () => events,
    append: (type, data) => { events.push({ seq: events.length, type, data }) },
  }
  const agent = { id: 'manual', session, ctx: {
    get: key => key === 'sessionTitle' ? titles : undefined,
    sessions: { flush: async () => {} }, parallel: async () => {},
  } }
  return { agent, titles, message }
}

for (const [type, text, expected] of [
  ['codex', 'Fix workspace selection', 'Bug-Workspace Selection'],
  ['claude', 'NATIVE_TITLE', 'Workspace Selection'],
  ['codebuddy', 'SUGGEST_NAME', 'Bug-Workspace Selection'],
  ['custom', 'ACP_SUGGEST', 'Bug-Workspace Selection'],
  ['cursor', 'Check workspace title', 'Current work'],
]) test(`manually created ${type} session consumes an AI title through its native protocol`, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'kode-session-title-')), log = join(cwd, 'wire.jsonl')
  const fixture = fileURLToPath(new URL(type === 'codex' ? './fixture-codex-server.js' : './fixture-acp-server.js', import.meta.url))
  const profile = { id: 'fixture', name: 'Fixture', type, ...(type === 'custom' ? { protocol: 'acp' } : {}), executable: process.execPath, args: [fixture], env: { KODE_FIXTURE_RPC_LOG: log, KODE_ACP_FIXTURE_LOG: log, KODE_ACP_LIST: type === 'cursor' ? '1' : '0' } }
  const profiles = await new AgentProfiles(join(cwd, 'agents.json')).open([profile])
  const { agent, titles, message } = conversation(cwd, text)
  const adapter = new AgentRuntimeAdapter({ agents: { get: () => agent }, logger: console, sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } }) } }, profiles, {
    recordNative() {}, resolveProfile: async profile => type === 'codex' ? profile : { ...profile, type: 'custom' },
    integrationSettings: async () => type === 'claude' ? {} : { session_naming_prompt: 'Use the workspace naming convention.' },
  })
  try {
    for await (const _chunk of adapter.stream({ provider: profileRoute(profile.id), model: type === 'codex' ? 'fixture' : 'fixture-fast', sessionId: agent.id, tools: [], messages: [message] })) {}
    await adapter.live.get(agent.id)?.titleGeneration
    assert.equal(titles.get().title, expected)
    assert.deepEqual(titles.get().messageSeqs, [0])
    const wire = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    if (type === 'codex') {
      const sample = wire.find(record => record.method === 'thread/sample').params
      assert.equal(sample.expectedTurnId, 'turn-1')
      assert.equal(sample.disableMcp, true)
      assert.match(sample.prompt, /workspace naming convention/)
      assert.equal(wire.filter(record => record.method === 'turn/start').length, 1)
    } else if (type === 'custom') {
      assert.match(wire.find(record => record.method === 'session/prompt').params.prompt.at(-1).text, /workspace naming convention/)
    }
  } finally { await adapter.close(); await rm(cwd, { recursive: true, force: true }) }
})

test('manual rename wins during generation, including a repeated suggestion', async () => {
  const { agent, message, titles } = conversation('/tmp', 'Review workspace selection')
  const route = { provider: 'kode-agent-x', model: 'fixture' }
  agent.session.append('session/title', { title: 'Review workspace', source: { kind: 'fallback' } })
  const work = firstTaskTitle(agent, [message], route)
  agent.session.append('session/title', { title: 'My title', source: { kind: 'user' } })
  await work.save('Bug-Workspace Selection', true)
  assert.equal(titles.get().title, 'My title')
  assert.equal(firstTaskTitle(agent, [message], route), undefined)
})

test('long model-generated titles retain complete words and the configured prefix', async () => {
  const { agent, message, titles } = conversation('/tmp', 'Explain how workspace inheritance works')
  await firstTaskTitle(agent, [message], { provider: 'kode-agent-x', model: 'fixture' })
    .save('Feat-Workspace Folder Selection Behavior', true)
  assert.equal(titles.get().title, 'Feat-Workspace Folder Selection Behavior')
})

test('official DSH factory titles its first human turn with its selected provider and no tools', async () => {
  const { installHarnessTitles } = await import('../src/harness-session-title.js')
  const { agent, titles, message } = conversation('/tmp', 'Retain my workspace')
  const session = agent.session
  session.id = agent.id
  session.eventAt = seq => session.snapshotEvents()[seq]
  session.requestHeader = () => ({ config: { provider: 'official', model: 'reasoner' } })
  const listeners = {}, requests = []
  const saved = Promise.withResolvers()
  agent.ctx.sessions.flush = async () => saved.resolve()
  const dispose = installHarnessTitles({
    agents: { get: () => agent }, on: (name, listen) => { listeners[name] = listen },
    llm: { async *stream(options) { requests.push(options); yield { type: 'text-delta', text: 'Feat-Workspace Selection' } } },
    logger: console,
  }, { call: async () => ({ session_naming_prompt: 'Use the host rule.' }) })
  try {
    // A command-only first turn must not suppress the first real task's name.
    const events = session.snapshotEvents()
    const firstTask = events.pop()
    events.push({ seq: 0, type: 'user/message', data: { ...message, id: 'help', content: [{ type: 'text', text: '/help' }] } })
    const finish = turn => listeners['session/event'](session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    finish(1)
    events.push({ ...firstTask, seq: 1 })
    finish(2)
    await saved.promise
    finish(3)
    assert.equal(requests.length, 1)
    assert.equal(titles.get().title, 'Feat-Workspace Selection')
    assert.equal(requests[0].provider, 'official')
    assert.equal(requests[0].model, 'reasoner')
    assert.equal(requests[0].tools, undefined)
    assert.equal(requests[0].purpose, 'session-title')
    assert.match(requests[0].system, /host rule/)
    assert.equal(requests[0].messages[0].content[0].text, 'Retain my workspace')
  } finally { await dispose() }
})

test('bundled DSH ACP uses its selected provider/model pair for auxiliary titles', async () => {
  const { apply } = await import('../src/dsh-conversation.js')
  const cleanup = [], calls = []
  let spec
  await apply({
    effect: setup => cleanup.push(setup()),
    kodeAgents: { registerRuntime: (_type, runtime) => { spec = runtime; return async () => {} }, adapter: { closeType: async () => {} } },
    agentDefaultModel: { currentSelection: () => ({ provider: 'a', model: 'default-a' }) },
    loader: { entries: () => [] },
    llm: { listProviders: () => [{ id: 'a' }, { id: 'b' }], listModels: async () => [{ id: 'default-a' }],
      async *stream(options) { calls.push(options); yield { type: 'text-delta', text: 'Workspace Naming' } } },
  })
  try {
    const profile = await spec.nativeProfile({ id: 'builtin-dsh' })
    assert.equal(await profile.sampleHarnessTitle('["b","model-b"]', 'Request', 'Name it', new AbortController().signal), 'Workspace Naming')
    assert.equal(calls[0].provider, 'b')
    assert.equal(calls[0].model, 'model-b')
  } finally { for (const dispose of cleanup.reverse()) await dispose() }
})

test('closing an official DSH session cancels in-flight title generation before it can publish', async () => {
  const { installHarnessTitles } = await import('../src/harness-session-title.js')
  const { agent, titles } = conversation('/tmp', 'Retain my workspace')
  const session = agent.session
  session.id = agent.id
  session.requestHeader = () => ({ config: { provider: 'official', model: 'reasoner' } })
  const listeners = {}, started = Promise.withResolvers()
  const dispose = installHarnessTitles({
    agents: { get: () => agent }, on: (name, handler) => { listeners[name] = handler },
    llm: { async *stream({ signal }) {
      started.resolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      yield { type: 'text-delta', text: 'Late Title' }
    } }, logger: console,
  }, { call: async () => ({}) })
  listeners['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await started.promise
  listeners['session/disposed'](session)
  await dispose()
  assert.equal(titles.get(), undefined)
})
