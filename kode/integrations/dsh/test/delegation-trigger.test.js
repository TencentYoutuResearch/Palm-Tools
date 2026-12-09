/** Test a policy edit against an already-open native connection and the real session backend. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { isolatedHub } from './support/isolated-hub.js'
import { AgentProfiles, profileRoute } from '../src/agent-profiles.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { apply } from '../src/host.js'
import { registerIntegrationApi } from '../src/integration-api.js'
import { installSessionCreator } from '../src/session-create.js'

for (const type of ['codex', 'custom']) test(`${type} reads saved delegation rules without reopening its CLI and does not reapply them to a peer assignment`, {
  skip: !process.env.KODE_TEST_BACKEND_URL, timeout: 25_000,
}, async () => {
  const hub = await isolatedHub(`delegation-trigger-${type}`), log = join(hub.root, 'wire.jsonl')
  const integrations = '/api/v1/messaging/integrations'
  const agents = new Map(), listeners = new Map(), cleanup = [], services = {}
  const agentScope = agent => ({
    get: () => undefined, parallel: async () => {}, sessions: { flush: async () => {} },
    tools: {
      register(tool) { agent.tools.set(tool.name, tool); return () => agent.tools.delete(tool.name) },
      async execute(exec) {
        try {
          const value = await agent.tools.get(exec.name).execute(exec.arguments, exec)
          return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false }
        } catch (error) {
          return { content: [{ type: 'text', text: error.message }], isError: true }
        }
      },
    },
  })
  const makeAgent = (id, title) => {
    const events = [], inbox = []
    const agent = { id, inbox, events, tools: new Map(),
      session: { header: { cwd: hub.root, title }, snapshotEvents: (offset = 0) => events.slice(offset),
        append: (eventType, data) => events.push({ seq: events.length, type: eventType, data }) },
      followup(message) {
        agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: inbox.length, removedCount: 0, inserted: [message] })
        inbox.push(message)
      },
      selectModel(selection) { this.selection = selection },
    }
    agent.ctx = agentScope(agent)
    agents.set(id, agent)
    return agent
  }
  const owner = makeAgent('main', 'Existing session'), ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    effect: callback => cleanup.push(callback()),
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name).delete(listener)
    },
    get: key => services[key], provide: (key, value) => { services[key] = value },
    logger: console, sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } }) },
  }
  let adapter
  try {
    const fixture = fileURLToPath(new URL(type === 'codex' ? './fixture-codex-server.js' : './fixture-acp-server.js', import.meta.url))
    const model = type === 'codex' ? 'fixture' : 'fixture-fast'
    const profiles = await new AgentProfiles(join(hub.root, 'profiles.json')).open([{
      id: 'trigger-fixture', name: 'Fixture', type, executable: process.execPath, args: [fixture],
      env: { KODE_FIXTURE_RPC_LOG: log, KODE_ACP_FIXTURE_LOG: log, KODE_FIXTURE_DELEGATE: '1' },
    }])
    adapter = new AgentRuntimeAdapter(ctx, profiles, {
      recordNative() {}, integrationSettings: signal => hub.client.call(integrations, undefined, signal),
    })
    services.kodeAgents = { profiles, hasRuntime: () => true, recordBinding() {},
      // Keep the fixture's real model/effort scan, but avoid native Fast
      // metadata in a test double for the session controller.
      adapter: { listModels: async (...args) => (await adapter.listModels(...args)).map(({ fastCapability, ...row }) => row) },
    }
    services.workspaceRegistry = { list: () => [{ id: 'work', title: 'Fixture workspace', path: hub.root }] }
    services.sessionController = {
      async create({ sessionId }) {
        const agent = makeAgent(sessionId)
        for (const listener of listeners.get('agent/created')) await listener({ agent })
        return { sessionId }
      },
      resolveAgent: async id => ({ agent: agents.get(id) }),
      rename: async ({ sessionId, title }) => { agents.get(sessionId).session.header.title = title },
    }
    await hub.client.call('/api/v1/messaging/workbench/documents/delegation-roles', {
      expected_revision: 0, value: { version: 1, roles: [
        { id: 'bug-analysis-fix', enabled: true, name: 'Bug 分析与修复', description: '分析或修复 Bug', profileId: 'trigger-fixture', model, reasoningEffort: 'high' },
      ] },
    })
    installSessionCreator(ctx, hub.client, hub.node)
    await apply(ctx, { url: hub.url, tokenFile: join(hub.root, 'admin.token'), stateFile: join(hub.root, 'tokens.json'),
      pollMs: 20, agentRuntime: false, resumeInactive: false, wecomBridge: false, tapdBridge: false })
    const run = async (agent, message) => {
      const tools = [...agent.tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
      for await (const _chunk of adapter.stream({ sessionId: agent.id, provider: profileRoute('trigger-fixture'),
        model, signal: AbortSignal.timeout(8000), messages: [message], tools })) {}
    }
    const human = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    await run(owner, human('first', '分析这个 Bug'))
    const runtime = adapter.live.get(owner.id)
    const child = [...agents.values()].find(agent => agent !== owner)
    if (type === 'codex') {
      assert.ok(child, 'the fixture must select a live role and use the actual creation tool')
      assert.deepEqual(child.selection, { provider: profileRoute('trigger-fixture'), model, reasoningEffort: 'high' })
      const result = owner.events.findLast(event => event.type === 'tool/result')
      assert.equal(result.data.message.isError, false, result.data.message.content[0].text)
      const created = JSON.parse(result.data.message.content[0].text)
      assert.equal(created.role_id, 'bug-analysis-fix')
      assert.equal(created.address.session_id, child.id)
      const until = Date.now() + 5000
      while ((await hub.client.call(`/api/v1/messaging/messages/${created.assignment.id}`)).status !== 'accepted') {
        assert.ok(Date.now() < until, 'the child must durably receive the assignment')
        await delay(20)
      }
      assert.equal(child.inbox.length, 1)
      assert.match(child.inbox[0].content[0].text, /without delegating the same work again/)
      await run(child, child.inbox[0])
      assert.ok(!child.events.some(event => event.type === 'tool/call'))
    }

    // Save through the browser endpoint; observe the change in the same native thread.
    let handler
    registerIntegrationApi({
      webServer: { register: route => { handler = route.handler } },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    }, hub.client)
    const prompt = '功能验收先委派给 QA。简单追问直接回答。'
    const req = Readable.from([JSON.stringify({ action: 'configure', settings: { delegation_trigger_prompt: prompt } })])
    req.method = 'POST'
    const res = { setHeader() {}, end() {} }
    await handler(req, res)
    assert.equal(res.statusCode, 200)
    await run(owner, human('second', '为什么会这样？'))
    assert.equal(adapter.live.get(owner.id), runtime)
    const directory = await owner.tools.get('kode_sessions_list').execute({}, { agent: owner })
    assert.equal(directory.delegationTrigger.prompt, prompt)

    // A pre-upgrade Codex thread must also get today's rule on its first turn
    // after resuming, with the current tool schemas available through MCP.
    if (type === 'codex') {
      await adapter.closeSession(owner.id)
      await profiles.patchBinding(owner.id, { nativeToolSchema: 'pre-upgrade-schema' })
      await run(owner, human('third', '请验证功能'))
      const resumed = adapter.live.get(owner.id)
      assert.equal(resumed.threadId, runtime.threadId)
      assert.ok(resumed.proxy, 'resuming an old tool schema must expose the current tools')
    }

    const lines = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const turns = lines.filter(row => ['turn/start', 'session/prompt'].includes(row.method))
    const inputs = turns.map(row => row.params.input ?? row.params.prompt)
    assert.match(inputs[0].at(-1).text, /分析这个 Bug.*bug analysis and repair/s)
    for (const input of inputs.slice(child ? 2 : 1)) {
      assert.ok(input.at(-1).text.includes(prompt))
      assert.doesNotMatch(input.at(-1).text, /analyze this bug/)
    }
    if (child) assert.equal(inputs[1].length, 1, 'a worker relay must contain no turn trigger')
  } finally {
    await adapter?.close()
    try { for (const dispose of cleanup.reverse()) await dispose?.() }
    finally { await hub.close() }
  }
})
