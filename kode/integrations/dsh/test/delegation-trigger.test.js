/** Test a policy edit against an already-open native connection and the real session backend. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createTestSession } from './session-fixture.js'
import { isolatedHub } from './support/isolated-hub.js'
import { profileRoute } from '../src/agent-profiles.js'
import { BackendAgentProfiles } from '../src/backend-state.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { apply } from '../src/host.js'
import { registerIntegrationApi } from '../src/integration-api.js'
import { relayInput } from '../src/message-pages.js'
import { installSessionCreator } from '../src/session-create.js'

for (const type of ['codex', 'antigravity']) test(`${type} reads saved delegation rules on user turns and steering without applying them to peer messages`, {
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
    const inbox = []
    const session = createTestSession(id, [], { ...createTestSession(id).header, cwd: hub.root, ...(title ? { title } : {}) })
    const agent = { id, inbox, turn: 0, get events() { return session.snapshotEvents() }, tools: new Map(), session,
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
    logger: console, sessionProjections: { stateOf: session => ({ lastTurn: agents.get(session.id).turn, lastStepBoundary: { kind: 'start', step: 1 } }) },
  }
  let adapter
  try {
    const fixture = fileURLToPath(new URL(type === 'codex' ? './fixture-codex-server.js' : './fixture-acp-server.js', import.meta.url))
    const model = type === 'codex' ? 'fixture' : 'fixture-fast'
    const profiles = await new BackendAgentProfiles(hub.client, join(hub.root, 'profiles.json')).open()
    const profile = await profiles.save({
      name: 'Fixture', type, executable: process.execPath, args: [fixture],
      env: { KODE_FIXTURE_RPC_LOG: log, KODE_ACP_FIXTURE_LOG: log, KODE_FIXTURE_DELEGATE: '1', KODE_ACP_STEERING: '1' },
    })
    adapter = new AgentRuntimeAdapter(ctx, profiles, {
      recordNative() {}, integrationSettings: signal => hub.client.call(integrations, undefined, signal),
    })
    services.kodeAgents = { profiles, hasRuntime: () => true, recordBinding() {},
      // Keep the fixture's real model/effort scan, but avoid native Fast
      // metadata in a test double for the session controller.
      adapter: { listModels: async (...args) => (await adapter.listModels(...args)).map(({ fastCapability, ...row }) => row) },
    }
    const workspace = { id: 'work', title: 'Fixture workspace', path: hub.root, attachSession: async () => {} }
    services.workspaceRegistry = { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined }
    services.sessionController = {
      async create({ sessionId }) {
        const agent = makeAgent(sessionId)
        for (const listener of listeners.get('agent/created')) await listener({ agent })
        return { sessionId }
      },
      resolveAgent: async id => ({ agent: agents.get(id) }),
      rename: async ({ sessionId, title }) => {
        agents.get(sessionId).session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      },
    }
    await hub.client.call('/api/v1/messaging/workbench/documents/delegation-roles', {
      expected_revision: 0, value: { version: 1, roles: [
        { id: 'bug-analysis-fix', enabled: true, name: 'Bug 分析与修复', description: '分析或修复 Bug', profileId: profile.id, model, reasoningEffort: 'high' },
        { id: 'functional-qa', enabled: true, name: '功能验证（QA）', description: '独立验证功能', profileId: profile.id, model, reasoningEffort: 'high' },
      ] },
    })
    installSessionCreator(ctx, hub.client, hub.node)
    await apply(ctx, { url: hub.url, tokenFile: join(hub.root, 'admin.token'), stateFile: join(hub.root, 'tokens.json'),
      pollMs: 20, agentRuntime: false, resumeInactive: false, wecomBridge: false, tapdBridge: false })
    const run = async (agent, message) => {
      const tools = [...agent.tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
      const turn = ++agent.turn
      const queued = agent.inbox.indexOf(message)
      if (queued >= 0) {
        agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: queued, removedCount: 1, inserted: [] })
        agent.inbox.splice(queued, 1)
      }
      agent.session.append('turn/start', { turn })
      agent.session.append('step/start', { turn, step: 1 })
      agent.session.append('user/message', message, { surfaceOp: 'append' })
      for await (const _chunk of adapter.stream({ sessionId: agent.id, provider: profileRoute(profile.id),
        model, signal: AbortSignal.timeout(8000), messages: [message], tools })) {}
      agent.session.append('step/end', { turn, step: 1 })
      agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const human = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    // Default scope ("partners") keeps plain top-level sessions quiet while still listing roles for manual delegation.
    const defaultDirectory = await owner.tools.get('kode_sessions_list').execute({}, { agent: owner })
    assert.equal(defaultDirectory.delegationAutoScope, 'partners')
    assert.equal(defaultDirectory.delegationAutoTrigger, false)
    assert.equal(defaultDirectory.delegationTrigger, undefined)
    assert.equal(defaultDirectory.delegationRoles.length, 2)
    await run(owner, human('plain-quiet', '帮我看一下当前目录结构'))
    const quietTurns = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
      .filter(row => ['turn/start', 'session/prompt'].includes(row.method))
    assert.equal(quietTurns.length, 1)
    assert.ok(!(quietTurns[0].params.input ?? quietTurns[0].params.prompt).some(part => part.text?.includes('[Kode delegation rule for this turn]')))

    // Opt plain sessions into automatic delegation ("all") to verify live rule updates and steering.
    await hub.client.call(integrations, { delegation_auto_scope: 'all' })
    await run(owner, human('first', '分析这个 Bug'))
    const runtime = adapter.live.get(owner.id)
    const child = [...agents.values()].find(agent => agent !== owner)
    if (type === 'codex') {
      assert.ok(child, 'the fixture must select a live role and use the actual creation tool')
      assert.deepEqual(child.selection, { provider: profileRoute(profile.id), model, reasoningEffort: 'high' })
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
    // Turn 0 ran under default "partners" scope with no delegation trigger injected; Turn 1 ran under "all".
    assert.ok(!inputs[0].some(part => part.text?.includes('[Kode delegation rule for this turn]')))
    assert.match(inputs[1].at(-1).text, /分析这个 Bug.*bug analysis and repair/s)
    for (const input of inputs.slice(child ? 3 : 2)) {
      assert.ok(input.at(-1).text.includes(prompt))
      assert.doesNotMatch(input.at(-1).text, /analyze this bug/)
    }
    if (child) {
      const workerInput = inputs[2].filter(part => !part.text?.startsWith('<kode-memory>\n'))
      assert.equal(workerInput.length, 1, 'a worker relay must contain no turn trigger')
      assert.match(workerInput[0].text, /without delegating the same work again/)
    }

    const relay = (id, content) => relayInput({ id, content, source: { node_id: 'peer.example', session_id: 'reviewer' } }, id)
    const currentRule = '功能验证交给适合的 Kode 会话，交接时附上测试用例。'
    async function steerDuringAssignment(message, beforeSteer) {
      const active = run(owner, relay('assignment-' + message.id, 'WAIT. 做完实现后把验证交回原会话。'))
      try {
        const until = Date.now() + 5000
        while (!adapter.canSteer(owner.id)) {
          assert.ok(Date.now() < until, 'the native turn must accept a new instruction')
          await delay(10)
        }
        await beforeSteer?.()
        const outcome = await adapter.steer(owner, message, AbortSignal.timeout(3000), {
          admit: () => true, accepted: () => owner.session.append('user/message', message, { surfaceOp: 'append' }),
        })
        assert.equal(outcome.status, 'accepted', outcome.error?.message)
      } finally { await active }
    }

    const correction = human('user-steering', '验证交给合适的 agent 去做，先准备测试用例。')
    await steerDuringAssignment(correction, () => hub.client.call(integrations, { delegation_trigger_prompt: currentRule }))
    await steerDuringAssignment(relay('peer-steering', '这里是原会话补充的验证范围。'))

    const steers = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
      .filter(row => ['turn/steer', '_session/steering'].includes(row.method))
      .map(row => row.params.input ?? row.params.prompt)
    assert.equal(steers.length, 2)
    assert.equal(steers[0][0].text, correction.content[0].text)
    assert.ok(steers[0].at(-1).text.includes(currentRule), 'a user correction must get the current saved rule')
    assert.match(steers[0].at(-1).text, /kode_sessions_create/)
    assert.doesNotMatch(steers[0].at(-1).text, /功能验收先委派给 QA/)
    assert.equal(steers[1].length, 1, 'a peer correction must not activate delegation')
    assert.deepEqual(owner.events.find(event => event.type === 'user/message' && event.data.id === correction.id)?.data.content, correction.content)
    if (type === 'antigravity') {
      const result = owner.events.findLast(event => event.type === 'tool/result')
      assert.equal(result?.data.message.isError, false, result?.data.message.content[0].text)
      const created = JSON.parse(result.data.message.content[0].text)
      assert.equal(created.role_id, 'functional-qa')
      const qa = agents.get(created.address.session_id)
      assert.deepEqual(qa?.selection, { provider: profileRoute(profile.id), model, reasoningEffort: 'high' })
      const until = Date.now() + 5000
      while (!qa.inbox.length) {
        assert.ok(Date.now() < until, 'the QA session must receive the requested handoff')
        await delay(20)
      }
      assert.equal(qa.inbox.length, 1)
      assert.ok(qa.inbox[0].content[0].text.includes(correction.content[0].text))
    }
  } finally {
    await adapter?.close()
    try { for (const dispose of cleanup.reverse()) await dispose?.() }
    finally { await hub.close() }
  }
})
