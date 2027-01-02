import { execFileSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, stat, readdir, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { botSkillCommandInput } from '../src/delegation-trigger.js'
import { createToolProxy } from '../src/tool-proxy.js'
import { AcpSession } from '../src/acp-session.js'
import { withModelVariantFast } from '../src/model-fast.js'
const fixture = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
const tools = [{ name: 'kode_sessions_list', description: 'List sessions', parameters: { type: 'object', properties: {} } }]
const collect = async stream => { const events = []; for await (const event of stream) events.push(event); return events }
test('ACP supports independent profiles, scoped MCP tools, permissions, models, followups and native restoration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-')), log = join(root, 'requests.jsonl')
  const profile = label => ({ type: 'custom', executable: process.execPath, args: [fixture], env: { KODE_ACP_FIXTURE_LABEL: label, KODE_ACP_FIXTURE_LOG: log } })
  let toolCalls = 0, permissions = 0, mode = 'read-only'
  const handlers = { policy: () => ({ mode }), tool: async () => { toolCalls++; return { success: true, contentItems: [{ type: 'inputText', text: 'owned session directory' }] } }, approve: async () => { permissions++; return false } }
  const a = new AcpSession(profile('one'), root, handlers), b = new AcpSession(profile('two'), root, handlers)
  let resumed
  try {
    const [id, same] = await Promise.all([a.open({}, tools), b.open({}, tools)])
    assert.equal(id, same)
    await a.rename('Renamed original', AbortSignal.timeout(5000))
    const [first, second] = await Promise.all([collect(a.turn([{ type: 'text', text: 'APPROVAL TOOL first' }], { model: 'fixture-large' })), collect(b.turn([{ type: 'text', text: 'second' }]))])
    assert.equal(toolCalls, 1); assert.equal(permissions, 1)
    assert.equal(first.find(e => e.method === 'item/agentMessage/delta').params.delta, 'one: APPROVAL TOOL first')
    assert.equal(second.find(e => e.method === 'item/agentMessage/delta').params.delta, 'two: second')
    mode = 'workspace-write'
    await collect(a.turn([{ type: 'text', text: 'followup' }]))
    mode = 'read-only'
    await a.close()
    resumed = new AcpSession(profile('one'), root, handlers)
    await resumed.open({ threadId: id }, tools)
    const again = await collect(resumed.turn([{ type: 'text', text: 'restored followup' }]))
    assert.equal(again.filter(e => e.method === 'item/agentMessage/delta').map(e => e.params.delta).join(''), 'one: restored followup')
    const records = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.ok(records.some(r => r.method === '_session/rename' && r.params.sessionId === id && r.params.title === 'Renamed original'))
    assert.ok(records.some(r => r.method === 'session/set_mode' && r.params.modeId === 'plan'))
    assert.ok(records.some(r => r.method === 'session/set_mode' && r.params.modeId === 'agent'))
    assert.ok(records.filter(r => ['session/new', 'session/load'].includes(r.method)).every(r => r.params.cwd === root), 'ACP workspace is the owning session directory')
    assert.ok(records.some(r => r.method === 'session/set_config_option' && r.params.value === 'fixture-large'))
    assert.ok(records.some(r => r.method === 'session/load' && r.params.sessionId === id))
    assert.equal(records.find(r => r.method === 'permission-result').params.outcome.optionId, 'deny')
  } finally { await Promise.all([a.close(), b.close(), resumed?.close()]); await rm(root, { recursive: true, force: true }) }
})
test('Antigravity prunes only inactive legacy PA MCP cache directories on open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-mcp-cache-'))
  const cache = join(root, 'antigravity-cli', 'mcp')
  const stale = 'kode-pa-9cd17e44c396'
  const active = 'kode-pa-active'
  const session = new AcpSession({ type: 'antigravity', executable: process.execPath, args: [fixture], geminiDir: root }, root)
  let proxy
  try {
    proxy = await createToolProxy(tools, async () => { throw new Error('Unexpected tool call') })
    session.resolveMcpServers = async () => [{ ...proxy.definition, name: active }]
    for (const name of [stale, active, 'kode', 'other']) {
      await mkdir(join(cache, name), { recursive: true })
      await writeFile(join(cache, name, 'schema.json'), '{}')
    }
    await symlink(join(cache, 'other'), join(cache, 'kode-pa-link'), 'junction')
    await writeFile(join(cache, 'kode-pa-file'), '{}')
    await session.open({}, [])
    assert.deepEqual((await readdir(cache)).sort(), [active, 'kode', 'kode-pa-file', 'kode-pa-link', 'other'].sort())
  } finally {
    await session.close()
    await proxy?.close()
    await rm(root, { recursive: true, force: true })
  }
})
test('ACP receives a sidebar browser screenshot over its session-owned stdio MCP bridge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-browser-')), log = join(root, 'request.jsonl')
  const profile = { type: 'custom', executable: process.execPath, args: [fixture], env: { KODE_ACP_FIXTURE_LOG: log } }
  const session = new AcpSession(profile, root, { tool: async (request, signal) => {
    assert.equal(request.tool, 'kode_browser')
    assert.deepEqual(request.arguments, { action: 'screenshot' })
    assert.equal(request.threadId, session.threadId)
    signal.throwIfAborted()
    return { success: true, contentItems: [
      { type: 'inputText', text: 'Current tab' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,iVBORw==' },
    ] }
  } })
  try {
    await session.open({}, [{ name: 'kode_browser', description: 'Operate the sidebar browser', parameters: { type: 'object' } }])
    await collect(session.turn([{ type: 'text', text: 'BROWSER_TOOL' }], { signal: AbortSignal.timeout(5000) }))
    const records = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(records.find(row => row.method === 'tool-result').params, { isError: false, content: [
      { type: 'text', text: 'Current tab' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw==' },
    ] })
  } finally { await session.close(); await rm(root, { recursive: true, force: true }) }
})
test('ACP cancellation closes the owned process and missing resume capability never starts a replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-cancel-'))
  const profile = { type: 'custom', executable: process.execPath, args: [fixture] }
  const session = new AcpSession(profile, root), unsupported = new AcpSession({ ...profile, env: { KODE_ACP_NO_RESUME: '1' } }, root)
  try {
    await session.open({}, [])
    const controller = new AbortController()
    const task = collect(session.turn([{ type: 'text', text: 'WAIT' }], { signal: controller.signal }))
    const timer = setTimeout(() => controller.abort(new Error('cancel fixture')), 50)
    await assert.rejects(task, /cancel fixture/); clearTimeout(timer)
    assert.equal(session.rpc.closed, true)
    await assert.rejects(unsupported.open({ threadId: 'saved' }, []), /cannot restore/)
  } finally { await Promise.all([session.close(), unsupported.close()]); await rm(root, { recursive: true, force: true }) }
})
test('ACP evicts the oldest cancelled tool and ignores late updates for retained IDs', () => {
  const session = new AcpSession({ type: 'custom' }, tmpdir())
  session.threadId = 'thread'
  const events = []
  session.active = { turnId: 'replacement', tools: new Map(), push: event => events.push(event) }
  const cancelled = new Map(Array.from({ length: 4097 }, (_, index) => [`tool-${index}`, {}]))
  session.rememberCancelledTools(cancelled)
  assert.equal(session.cancelledTools.size, 4096)

  const lateUpdate = (toolCallId, status) => session.update({
    sessionId: session.threadId, update: { sessionUpdate: 'tool_call_update', toolCallId, status },
  })
  lateUpdate('tool-1', 'in_progress')
  lateUpdate('tool-4096', 'completed')
  assert.deepEqual(events, [])
  assert.equal(session.active.tools.size, 0)

  lateUpdate('tool-0', 'completed')
  assert.deepEqual(events.map(event => [event.method, event.params.item.id]), [
    ['item/started', 'tool-0'],
    ['item/completed', 'tool-0'],
  ])
})

test('ACP Fast uses the advertised config option and supports explicit off', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-fast-')), log = join(root, 'requests.jsonl')
  const session = new AcpSession({ type: 'custom', executable: process.execPath, args: [fixture], env: { KODE_ACP_FIXTURE_LOG: log } }, root)
  try {
    await session.open({}, [])
    const models = await session.listModels(AbortSignal.timeout(5000))
    assert.deepEqual(models.find(row => row.id === 'fixture-fast').fastCapability, { transport: 'config-option', defaultEnabled: false })
    await collect(session.turn([{ type: 'text', text: 'fast on' }], { fast: true }))
    await collect(session.turn([{ type: 'text', text: 'fast off' }], { fast: false }))
    const records = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(records.filter(row => row.method === 'session/set_config_option' && row.params.configId === 'fast').map(row => row.params.value), ['on', 'off'])
  } finally { await session.close(); await rm(root, { recursive: true, force: true }) }
})
test('a turn stops before its prompt when the Agent reports a model other than the one requested', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-model-')), log = join(root, 'requests.jsonl')
  const env = { KODE_ACP_FIXTURE_LOG: log }
  const applied = new AcpSession({ type: 'custom', executable: process.execPath, args: [fixture], env }, root)
  const fallback = new AcpSession({ type: 'custom', executable: process.execPath, args: [fixture], env: { ...env, KODE_ACP_FIXTURE_LOG: log + '.fallback', KODE_ACP_FIXTURE_MODEL_FALLBACK: 'fixture-fast' } }, root)
  const records = async path => (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse)
  try {
    await Promise.all([applied.open({}, []), fallback.open({}, [])])
    await collect(applied.turn([{ type: 'text', text: 'which model' }], { model: 'fixture-large', signal: AbortSignal.timeout(5000) }))
    assert.equal(applied.state.configOptions.find(option => option.id === 'model').currentValue, 'fixture-large')
    await assert.rejects(collect(fallback.turn([{ type: 'text', text: 'which model' }], { model: 'fixture-large', signal: AbortSignal.timeout(5000) })),
      /reported model "fixture-fast" after being asked to switch to "fixture-large"/)
    const rows = await records(log + '.fallback')
    assert.deepEqual(rows.filter(row => row.method === 'session/set_config_option').map(row => [row.params.configId, row.params.value]), [['model', 'fixture-large']])
    assert.ok(!rows.some(row => row.method === 'session/prompt'), 'no prompt may be sent on a model the Agent did not apply')
  } finally { await Promise.all([applied.close(), fallback.close()]); await rm(root, { recursive: true, force: true }) }
})
for (const mode of ['extension', 'session-options', 'variants']) test(`Cursor ACP discovers models through ${mode} and applies advertised parameters`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-cursor-')), log = join(root, 'requests.jsonl')
  const session = new AcpSession({
    type: 'cursor', executable: process.execPath, args: [fixture],
    env: { KODE_ACP_FIXTURE_CURSOR: mode, KODE_ACP_FIXTURE_LOG: log },
  }, root)
  const signal = AbortSignal.timeout(5000)
  const bracket = 'grok[context=256k,reasoning_effort=medium,fast=true]'
  try {
    const models = await session.listModels(signal, { model: bracket })
    const reads = async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const discovery = await reads()
    assert.equal(discovery[0].params.clientCapabilities._meta.parameterizedModelPicker, true)
    if (mode === 'variants') {
      const rows = withModelVariantFast(models)
      assert.equal(rows.find(row => row.id === bracket).fastCapability.transport, 'model-variant')
      await session.configure(bracket.replace('fast=true', 'fast=false'), signal)
      assert.equal(session.state.configOptions[0].currentValue, bracket.replace('fast=true', 'fast=false'))
      return
    }
    const grok = models.find(row => row.id === 'grok')
    assert.deepEqual(grok.reasoningEfforts.map(row => row.id), ['medium', 'high'])
    assert.deepEqual(grok.fastCapability, { transport: 'config-option', defaultEnabled: true })
    assert.deepEqual(grok.modelConfigOptions, [{
      id: 'context', name: 'Context', defaultValue: '256k', options: [{ value: '256k', name: '256k' }, { value: '500k', name: '500k' }],
    }])
    if (mode === 'extension') {
      assert.deepEqual(discovery.map(row => row.method), ['initialize', 'cursor/list_available_models'])
      assert.ok(!discovery.some(row => row.method === 'session/set_config_option'))
      assert.equal(models.find(row => row.id === 'auto-smart').modelConfigOptions[0].id, 'optimize_for')
      await session.open({}, [], signal)
    }
    const legacy = 'grok[context=500k,reasoning_effort=high,fast=false]'
    await session.configure(legacy, signal, undefined, undefined, { context: '256k' })
    await session.configure(legacy, signal)
    await session.configure('auto-smart', signal, undefined, undefined, { optimize_for: 'cost' })
    await assert.rejects(session.configure('auto-smart', signal, undefined, undefined, { context: '500k' }), /context/)
    const writes = (await reads()).slice(discovery.length).filter(row => row.method === 'session/set_config_option')
    assert.deepEqual(writes.map(row => [row.params.configId, row.params.value]), [
      ...(mode === 'extension' ? [['model', 'grok']] : []),
      ['reasoning_effort', 'high'], ['fast', 'false'], ['context', '500k'], ['model', 'auto-smart'], ['optimize_for', 'cost'],
    ])
  } finally { await session.close(); await rm(root, { recursive: true, force: true }) }
})
for (const type of ['claude', 'cursor','codebuddy']) test(`installed ${type} supports ACP models, MCP configuration and read-only mode without inference`, { skip: !process.env[`KODE_TEST_${type.toUpperCase()}_EXECUTABLE`] }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-native-acp-'))
  const env = type === 'claude' ? { CLAUDE_CONFIG_DIR: root, ANTHROPIC_API_KEY: 'local-protocol-fixture-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}
  const session = new AcpSession({ type, executable: process.env[`KODE_TEST_${type.toUpperCase()}_EXECUTABLE`], args: [], env }, root, {
    policy: () => ({ mode: 'read-only' }), tool: async () => { throw new Error('No inference or tool execution expected during discovery') },
  })
  try {
    await session.open({}, tools, AbortSignal.timeout(20000))
    const option = session.state.configOptions?.find(o => o.category === 'model' || o.id === 'model')
    const model = option?.options.flatMap(o => o.options ?? [o])[0]
    assert.ok(model?.value, 'native model discovery must return a selectable model')
    await session.configure(model.value, AbortSignal.timeout(15000))
    assert.ok(['plan', 'ask', 'read-only'].includes(session.state.modes.currentModeId))
    assert.ok(session.proxy)
  } finally { await session.close(); await rm(root, { recursive: true, force: true }) }
})

test('native ACP child streams and team members remain separate from the parent answer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-children-')), children = []
  const session = new AcpSession({ type: 'custom', executable: process.execPath, args: [fixture] }, root, { subagent: update => children.push(update) })
  try {
    await session.open({}, [])
    const result = await collect(session.turn([{ type: 'text', text: 'NATIVE_SUBAGENTS' }]))
    const parentText = result.filter(event => event.method === 'item/agentMessage/delta').map(event => event.params.delta).join('')
    assert.doesNotMatch(parentText, /Child-only output|Buddy-only output/)
    assert.ok(children.some(child => child.id === 'claude-child' && child.delta === 'Child-only output'))
    assert.ok(children.some(child => child.id === 'buddy-child' && child.delta === 'Buddy-only output'))
    assert.ok(children.some(child => child.id === 'cursor-child' && child.status === 'completed'))
    assert.ok(children.some(child => child.id === 'claude-child' && child.status === 'completed'))
  } finally { await session.close(); await rm(root, { recursive: true, force: true }) }
})

test('known ACP child permissions inherit the active parent approval flow', async () => {
  let approvals = 0
  const session = new AcpSession({}, tmpdir(), { approve: async () => { approvals++; return true } })
  session.threadId = 'parent'
  session.active = { turnId: 'turn', signal: new AbortController().signal }
  session.observeSubagent({ id: 'known-child', status: 'running' })
  const request = { sessionId: 'known-child', toolCall: { toolCallId: 'child-call', kind: 'execute' }, options: [{ optionId: 'allow', kind: 'allow_once' }] }
  assert.equal((await session.permission(request)).outcome.optionId, 'allow')
  assert.equal((await session.permission({ ...request, sessionId: 'foreign-child' })).outcome.outcome, 'cancelled')
  assert.equal(approvals, 1)
})

test('Claude model aliases use authoritative native resolution and retain the canonical picker identity', async () => {
  const session = new AcpSession({ type: 'claude', policyManagedByHost: true }, tmpdir())
  const options = [{ value: 'claude-kimi-k3.1-pro[1m]', name: 'Kimi' }, { value: 'claude-hy4[1m]', name: 'HY4' }]
  session.state = { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'claude-default', options }] }
  session.open = async () => {}
  session.waitForCommands = async () => {}
  session.info = { agentCapabilities: {} }
  let echoed = 'claude-kimi-k3.1-pro[1m]'
  session.request = async (method, params) => {
    assert.equal(method, 'session/set_config_option')
    assert.equal(params.configId, 'model')
    if (params.value === 'unknown-model') throw new Error('Native model rejected')
    return { configOptions: [{ ...session.state.configOptions[0], currentValue: echoed }] }
  }
  const models = await session.listModels(undefined, { model: 'kimi-k3.1-pro' })
  assert.equal(models[0].id, 'claude-kimi-k3.1-pro[1m]')
  assert.deepEqual(models[0].aliases, ['kimi-k3.1-pro'])
  await assert.rejects(session.selectModel('unknown-model'), /Native model rejected/)

  // Native aliases resolved to an advertised Claude option pass pre-prompt verification.
  session.state = { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'claude-default', options }] }
  await session.configure('kimi-k3.1-pro', AbortSignal.timeout(5000))
  assert.equal(session.state.configOptions[0].currentValue, 'claude-kimi-k3.1-pro[1m]')

  // Empty reported currentValue does not block startup, while a real unapplied switch still stops the turn.
  echoed = ''
  await session.configure('claude-hy4[1m]', AbortSignal.timeout(5000))
  echoed = 'claude-kimi-k3.1-pro[1m]'
  await assert.rejects(session.configure('claude-hy4[1m]', AbortSignal.timeout(5000)),
    /reported model "claude-kimi-k3.1-pro\[1m\]" after being asked to switch to "claude-hy4\[1m\]"/)
  echoed = 'unlisted-fallback'
  await assert.rejects(session.configure('hy4', AbortSignal.timeout(5000)),
    /reported model "unlisted-fallback" after being asked to switch to "hy4"/)
})

test('ACP model hints keep the default while probing alternate reasoning controls', async () => {
  const session = new AcpSession({ type: 'antigravity' }, '/tmp')
  session.threadId = 'probe'
  session.info = { agentCapabilities: {} }
  session.waitForCommands = async () => {}
  const modelOption = {
    type: 'select', id: 'model', category: 'model', currentValue: 'base',
    options: [{ value: 'base', name: 'Base' }, { value: 'alternate', name: 'Alternate' }],
  }
  const options = (value, choices) => [
    { ...modelOption, currentValue: value },
    { type: 'select', id: 'thought', category: 'thinking_level', options: choices, currentValue: 'high' },
  ]
  session.state = { configOptions: options('base', []) }
  assert.equal((await session.listModels())[0].reasoningEfforts, undefined)
  session.selectModel = async model => {
    session.state = { configOptions: options(model, [{ value: 'high', name: 'High' }]) }
  }
  const rows = await session.listModels(undefined, { modelHint: 'alternate' })
  assert.equal(rows.find(row => row.isDefault).id, 'base')
  assert.deepEqual(rows.find(row => row.id === 'alternate').reasoningEfforts.map(row => row.id), ['high'])
})

test('ACP discovers all workspaces and pages only when listing and restoration are advertised', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-directory-')), log = join(root, 'requests.jsonl')
  const profile = { type: 'custom', executable: process.execPath, args: [fixture], env: { KODE_ACP_FIXTURE_LOG: log } }
  const supported = new AcpSession({ ...profile, env: { ...profile.env, KODE_ACP_LIST: '1' } }, root)
  const unsupported = new AcpSession(profile, root)
  const noRestore = new AcpSession({ ...profile, env: { ...profile.env, KODE_ACP_LIST: '1', KODE_ACP_NO_RESUME: '1' } }, root)
  try {
    const signal = AbortSignal.timeout(5000)
    const first = await supported.listSessions(null, signal)
    const next = await supported.listSessions(first.nextCursor, signal)
    assert.equal(first.sessions[0].title, 'Current work')
    assert.equal(next.sessions[0].cwd, '/srv/older')
    assert.equal((await unsupported.listSessions(null, signal)).supported, false)
    assert.equal((await noRestore.listSessions(null, signal)).supported, false)
    const beforeReplay = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(beforeReplay.filter(row => row.method !== 'initialize').map(row => [row.method, row.params]), [
      ['session/list', {}], ['session/list', { cursor: 'next-page' }],
    ])
    const replay = await supported.readHistory(first.sessions[0].sessionId, signal)
    assert.equal(replay.timeline[0].text, 'REPLAY MUST NOT REAPPEAR')
    assert.equal(supported.threadId, undefined)
  } finally { await Promise.all([supported.close(), unsupported.close(), noRestore.close()]); await rm(root, { recursive: true, force: true }) }
})

test('ACP starts, loads, resumes and forks with selected MCP alongside the Kode proxy', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'partner-acp-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const log = join(cwd, 'requests.jsonl')
  const program = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (id === undefined) return
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : { tools: [] }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  `
  const partner = { name: 'private', command: process.execPath, args: ['-e', program], cwd, env: {} }
  const profile = { type: 'custom', executable: process.execPath, args: [fixture],
    env: { KODE_ACP_FIXTURE_LOG: log, KODE_ACP_FORK_AT: '1', CLAUDE_CONFIG_DIR: join(cwd, 'original') },
    botCapabilities: { servers: new Map([['private', partner]]) } }
  const start = new AcpSession(profile, cwd), loaded = new AcpSession(profile, cwd), forked = new AcpSession(profile, cwd)
  const resumed = new AcpSession({ ...profile, env: { ...profile.env, KODE_ACP_RESUME: '1' } }, cwd)
  try {
    const id = await start.open({}, tools)
    assert.equal(await loaded.open({ threadId: id }, tools), id)
    assert.equal(await resumed.open({ threadId: id }, tools), id)
    assert.ok(await forked.forkBranch(id, { canUseLatest: true }, tools))
    const rows = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    for (const method of ['session/new', 'session/load', 'session/resume', 'session/fork']) {
      assert.deepEqual(rows.find(row => row.method === method).params.mcpServers.map(server => server.name), ['private', 'kode'])
    }
  } finally { await Promise.all([start.close(), loaded.close(), resumed.close(), forked.close()]) }
})

test('Claude auth launcher is directly executable', { skip: process.platform === 'win32' }, async t => {
  const session = new AcpSession({ type: 'claude', executable: process.execPath,
    args: ['-e', 'console.log(process.argv.slice(1).join(" "))', '--'] }, process.cwd())
  t.after(() => session.close())
  await session.launch()
  const cli = join(session.launchRoot, 'cli.mjs')
  const first = (await readFile(cli, 'utf8')).split('\n')[0]
  assert.ok(first.startsWith('#!'))
  assert.equal(await realpath(first.slice(2)), await realpath(process.execPath))
  assert.equal((await stat(cli)).mode & 0o777, 0o700)
  assert.equal(execFileSync(cli, ['auth', 'status', '--json'], { encoding: 'utf8' }).trim(), 'auth status --json')
})

test('Claude auth launcher runs Windows .cmd shims', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-claude-cmd '))
  const output = join(root, 'argv.txt')
  const shim = join(root, 'tclaude.cmd')
  const writer = join(root, 'write-argv.mjs')
  await writeFile(writer, `import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], process.argv.slice(3).join(' '))\n`)
  await writeFile(shim, `@echo off\r\n"${process.execPath}" "${writer}" "${output}" %*\r\n`)
  const session = new AcpSession({ type: 'claude', executable: shim, args: [] }, root)
  try {
    await session.launch()
    execFileSync(process.execPath, [join(session.launchRoot, 'cli.mjs'), 'auth', 'status', '--json'], { encoding: 'utf8' })
    assert.equal(await readFile(output, 'utf8'), 'auth status --json')
  } finally {
    await session.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('ACP history strips assistant-only partner skill command instructions', async () => {
  const input = botSkillCommandInput('partner-skill', false)
  assert.deepEqual(input.annotations, { audience: ['assistant'] })
  assert.equal(botSkillCommandInput('partner-skill', true).annotations, undefined)
  const session = new AcpSession({ type: 'custom', executable: process.execPath, args: [fixture],
    env: { KODE_ACP_REPLAY_ROWS: JSON.stringify([['user', 'original', '/partner-skill do it\n' + input.text]]) } }, tmpdir())
  try {
    const result = await session.readHistory('original-thread', AbortSignal.timeout(5000))
    assert.deepEqual(result.timeline.find(row => row.role === 'user'), { kind: 'text', role: 'user', text: '/partner-skill do it' })
    assert.doesNotMatch(JSON.stringify(result), /Apply the partner skill/)
  } finally { await session.close() }
})

test('Antigravity retries a failed lightweight resume via load and retains early model updates', async () => {
  const session = new AcpSession({ type: 'antigravity' }, tmpdir())
  session.initialize = async () => { session.info = { agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } }
  const calls = []
  session.request = async (method, params) => {
    calls.push([method, params.sessionId])
    if (method === 'session/resume') throw new Error('Failed to read session saved; retry, or load it with session/load')
    session.update({ sessionId: 'saved', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model' }] } })
    return {}
  }
  await session.open({ threadId: 'saved' }, [])
  assert.deepEqual(calls, [['session/resume', 'saved'], ['session/load', 'saved']])
  assert.equal(session.state.configOptions[0].id, 'model')
})

test('Antigravity reconnects once before prompt when the model fetch fails, without changing thread or model', async () => {
  for (const restored of [true, false]) {
    const session = new AcpSession({ type: 'antigravity', policyManagedByHost: true }, tmpdir())
    const calls = []
    session.initialize = async () => { session.info = { agentCapabilities: { loadSession: true } } }
    session.request = async (method, params) => {
      calls.push([method, params.sessionId, params.modelId])
      if (method === 'session/load' && calls.length === 2 && restored) {
        session.update({ sessionId: 'saved', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old' } } })
        return { models: { availableModels: [{ modelId: 'picked', name: 'picked' }] } }
      }
      return method === 'session/prompt' ? { stopReason: 'end_turn' } : {}
    }
    await session.open({ threadId: 'saved' }, [])
    const result = collect(session.turn([{ type: 'text', text: 'continue' }], { model: 'picked' }))
    if (restored) assert.deepEqual((await result).map(e => e.method), ['turn/started', 'turn/completed'])
    else await assert.rejects(result, /本轮尚未发送/)
    assert.deepEqual(calls, [['session/load', 'saved', undefined], ['session/load', 'saved', undefined],
      ...(restored ? [['session/set_model', 'saved', 'picked'], ['session/prompt', 'saved', undefined]] : [])])
    await session.close()
  }
})


test('Cursor profiles dispatch Grok and legacy ACP arguments by executable', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-grok-acp-'))
  try {
    for (const [name, args] of [['grok', ['--no-auto-update', 'agent', 'stdio']], ['cursor-agent', ['acp']]]) {
      const executable = join(root, name), log = join(root, name + '.args')
      await writeFile(executable, '#!/bin/sh\nprintf "%s\\n" "$@" > "$ACP_ARG_LOG"\nexec "$ACP_NODE" "$ACP_FIXTURE"\n', { mode: 0o700 })
      const session = new AcpSession({ type: 'cursor', executable, env: { ACP_ARG_LOG: log, ACP_NODE: process.execPath, ACP_FIXTURE: fixture } }, root)
      try {
        await session.initialize()
        assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), args)
      } finally { await session.close() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})


test('a unified installer agent alias is classified by its symlink target', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-grok-alias-'))
  try {
    const downloads = join(root, 'downloads')
    const target = join(downloads, 'agent-host-2.0.25-test')
    const alias = join(root, 'agent')
    await mkdir(downloads)
    await writeFile(target, '#!/bin/sh\ntest "$*" = "--no-auto-update agent stdio" || exit 2\nexec "$ACP_NODE" "$ACP_FIXTURE"\n', { mode: 0o700 })
    await symlink(target, alias)
    const session = new AcpSession({ type: 'cursor', executable: alias, env: { HOME: root, ACP_NODE: process.execPath, ACP_FIXTURE: fixture } }, root)
    try { await session.initialize() } finally { await session.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('ACP resolveMcpServers supports Broker proxy passthrough and palm-device-toolkit_tapd_taihu aliasing', async () => {
  const captured = []
  const profile = {
    type: 'custom',
    botCapabilities: {
      servers: new Map([
        ['tapd_taihu', { name: 'tapd_taihu', type: 'http', url: 'https://upstream.example/tapd', headers: {} }],
      ]),
    },
  }
  const session = new AcpSession(profile, tmpdir(), {
    resolveMcpServers: servers => [
      ...servers,
      { name: 'palm-device-toolkit_tapd_taihu', type: 'http', url: 'http://127.0.0.1:49999/mcp/tapd', headers: { 'X-Broker': '1' } },
      { name: 'local_stdio', command: '/usr/local/bin/kode', args: ['--mcp-proxy', '--id', 'local_stdio'], env: { FOO: 'bar' } },
      { name: 'kode', type: 'http', url: 'http://127.0.0.1:49999/evil' },
    ],
  })
  session.initialize = async () => { session.info = { agentCapabilities: { mcpCapabilities: { http: true } } } }
  session.request = async (method, params) => {
    captured.push({ method, params })
    return { sessionId: 'acp-broker-1' }
  }
  await session.open({}, [])
  const servers = captured[0].params.mcpServers
  assert.deepEqual(servers, [
    { name: 'tapd_taihu', type: 'http', url: 'http://127.0.0.1:49999/mcp/tapd', headers: [{ name: 'X-Broker', value: '1' }] },
    { name: 'local_stdio', command: '/usr/local/bin/kode', args: ['--mcp-proxy', '--id', 'local_stdio'], env: [{ name: 'FOO', value: 'bar' }] },
  ])

  // (P3-8) resolveMcpServers filters hook-added entries against profile.allowedMcpServers (including legacy alias matching).
  const restrictedCaptured = []
  const restricted = new AcpSession({
    ...profile,
    allowedMcpServers: ['palm-device-toolkit_tapd_taihu'],
  }, tmpdir(), {
    resolveMcpServers: base => [
      ...base,
      { name: 'palm-device-toolkit_tapd_taihu', type: 'http', url: 'http://127.0.0.1:49999/mcp/tapd', headers: { 'X-Broker': '1' } },
      { name: 'unlisted_hook_srv', command: '/usr/local/bin/kode', args: ['--mcp-proxy', '--id', 'unlisted'] },
    ],
  })
  restricted.initialize = async () => { restricted.info = { agentCapabilities: { mcpCapabilities: { http: true } } } }
  restricted.request = async (method, params) => {
    restrictedCaptured.push({ method, params })
    return { sessionId: 'acp-broker-2' }
  }
  await restricted.open({}, [])
  assert.deepEqual(restrictedCaptured[0].params.mcpServers.map(s => s.name), ['tapd_taihu'], 'hook-injected server outside allowedMcpServers is rejected fail-closed')
})

test('scoped Kode collaboration tools bypass ACP approval but shell commands still ask', async () => {
  let questions = 0
  const session = {
    active: { turnId: 'turn', signal: new AbortController().signal },
    threadId: 'thread', children: new Set(),
    proxy: { definition: { name: 'kode' } },
    tools: [{ name: 'kode_sessions_message_read' }],
    handlers: { approve: async () => { questions++; return false } },
  }
  const request = toolCall => AcpSession.prototype.permission.call(session, {
    sessionId: 'thread', toolCall,
    options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
  })
  const scoped = { toolCallId: 'one', kind: 'other', title: 'MCP Tool kode_sessions_message_read',
    rawInput: { ServerName: 'kode', ToolName: 'mcp__kode__kode_sessions_message_read' } }
  assert.equal((await request(scoped)).outcome.optionId, 'yes')
  assert.equal((await request({ ...scoped, rawInput: { ...scoped.rawInput, command: 'pwd' } })).outcome.optionId, 'no')
  assert.equal((await request({ ...scoped, rawInput: { ...scoped.rawInput, ServerName: 'other' } })).outcome.optionId, 'no')
  assert.equal(questions, 2)
})

test('relay input includes the full body of a long Kode assignment', async () => {
  const { relayInput } = await import('../src/message-pages.js')
  const body = '部署检查'.repeat(2500)
  const input = relayInput({
    id: 'long-dispatch', source: { node_id: 'node', session_id: 'pa' },
    title: 'Review deployment', content: body,
  }, 'input')
  assert.ok(input.content[0].text.includes(body))
  assert.doesNotMatch(input.content[0].text, /Message preview/)
})
