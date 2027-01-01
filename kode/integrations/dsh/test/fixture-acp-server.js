/** Standards-based ACP fixture using the same released SDK as the client. No inference. */
import { agent, ndJsonStream, RequestError } from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import { appendFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
// CodeBuddy's discovery transport precedes interactive ACP creation.
if (process.argv.includes('--input-format')) {
  const { createInterface } = await import('node:readline')
  const lines = createInterface({ input: process.stdin })
  lines.on('line', line => {
    const request = JSON.parse(line)
    if (request.request?.subtype === 'get_available_models') process.stdout.write(JSON.stringify({ request_id: request.request_id, availableModels: [{ modelId: 'fixture-fast', name: 'Fast fixture', isDefault: true }, { modelId: 'fixture-large', name: 'Large fixture' }] }) + '\n')
  })
  await new Promise(resolve => lines.on('close', resolve))
  process.exit(0)
}
if (process.argv.includes('--print')) {
  const args = process.argv.slice(2)
  const input = await Array.fromAsync(process.stdin)
  if (!input.join('').startsWith('SUGGEST_NAME') || !args.includes('--no-session-persistence') || args[args.indexOf('--tools') + 1] !== '' || !args[args.indexOf('--system-prompt') + 1].includes('workspace naming convention')) process.exit(1)
  process.stdout.write('Bug-Workspace Selection')
  process.exit(0)
}
const app = agent({ name: 'kode-acp-fixture' })
let sessionId = process.env.KODE_ACP_FIXTURE_UNIQUE_SESSION === '1' ? randomUUID() : 'same-native-session'
const clients = new Map(), pending = new Map()
const modes = { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }, { id: 'plan', name: 'Plan' }] }
let configOptions = [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'fixture-fast', options: [{ value: 'fixture-fast', name: 'Fast fixture' }, { value: 'fixture-large', name: 'Large fixture' }] }, { id: 'effort', category: 'thought_level', name: 'Effort', type: 'select', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }, { id: 'fast', category: 'model_config', name: 'Fast', type: 'select', currentValue: 'off', options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }] }]
const cursorFixture = process.env.KODE_ACP_FIXTURE_CURSOR
const selectOption = (id, name, currentValue, values, category = 'model_config') => ({
  id, name, category, type: 'select', currentValue, options: values.map(value => ({ value, name: value })),
})
const cursorModels = [
  { value: 'auto-smart', name: 'Auto', configOptions: [selectOption('optimize_for', 'Optimize For', 'balanced', ['balanced', 'cost'])] },
  { value: 'grok', name: 'Grok', configOptions: [
    selectOption('context', 'Context', '256k', ['256k', '500k']),
    selectOption('reasoning_effort', 'Effort', 'medium', ['medium', 'high'], 'thought_level'),
    selectOption('fast', 'Fast', 'true', ['false', 'true']),
  ] },
]
const variantModels = [
  { value: 'grok[context=256k,reasoning_effort=medium,fast=true]', name: 'Grok Fast', configOptions: [] },
  { value: 'grok[context=256k,reasoning_effort=medium,fast=false]', name: 'Grok', configOptions: [] },
]
function selectCursorModel(value) {
  const models = cursorFixture === 'variants' ? variantModels : cursorModels
  const model = models.find(row => row.value === value) ?? models[0]
  configOptions = [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model.value,
    options: models.map(({ value, name }) => ({ value, name })),
  }, ...structuredClone(model.configOptions)]
}
if (cursorFixture) selectCursorModel()
const record = async (method, params) => { if (process.env.KODE_ACP_FIXTURE_LOG) await appendFile(process.env.KODE_ACP_FIXTURE_LOG, JSON.stringify({ method, params, label: process.env.KODE_ACP_FIXTURE_LABEL }) + '\n') }
app.onRequest('initialize', async ({ params }) => { await record('initialize', params); return { protocolVersion: 1, _meta: { steering: { supported: process.env.KODE_ACP_STEERING === '1' } }, agentCapabilities: { ...(process.env.KODE_ACP_FORK_AT === '1' ? { sessionCapabilities: { fork: {}, ...(process.env.KODE_ACP_RESUME === '1' ? { resume: {} } : {}) } } : process.env.KODE_ACP_LIST === '1' ? { sessionCapabilities: { list: {} } } : {}), loadSession: process.env.KODE_ACP_NO_RESUME !== '1', promptCapabilities: { image: process.env.KODE_ACP_IMAGES === '1' } }, agentInfo: { name: 'Fixture', version: '1' }, authMethods: [] } })
if (cursorFixture === 'extension') app.onRequest('cursor/list_available_models', { parse: value => value }, async ({ params }) => {
  await record('cursor/list_available_models', params)
  return { models: cursorModels }
})
app.onRequest('session/list', async ({ params }) => {
  await record('session/list', params)
  return params.cursor ? { sessions: [{ sessionId: 'older-thread', cwd: '/srv/older', title: 'Older work' }] }
    : { sessions: [{ sessionId, cwd: '/srv/project', title: 'Current work' }], nextCursor: 'next-page' }
})
async function configureServers(params) {
  for (const spec of params.mcpServers) {
    const client = new Client({ name: 'fixture-acp-agent', version: '1' })
    await client.connect(new StdioClientTransport({ command: spec.command, args: spec.args, env: { ...process.env, ...Object.fromEntries(spec.env.map(v => [v.name, v.value])) }, stderr: 'pipe' }))
    clients.set(spec.name, client)
    await client.listTools()
  }
}
const availableCommands = [{ name: 'fixture-command', description: 'Native fixture command', input: { hint: 'message' } }, { name: 'fixture:skill', description: 'Workspace skill', input: { hint: 'task' }, _meta: { type: 'skill' } }]
const announceCommands = client => client.notify('session/update', { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands } })
app.onRequest('session/new', async ({ params, client }) => { await record('session/new', params); await configureServers(params); if(process.env.KODE_ACP_LATE_COMMANDS==='1')setTimeout(()=>void announceCommands(client),20);else await announceCommands(client); return { sessionId, modes, configOptions } })
app.onRequest('session/load', async ({ params, client }) => {
  await record('session/load', params); await configureServers(params)
  sessionId = params.sessionId
  if (process.env.KODE_ACP_REPLAY_ROWS) {
    for (const [role, id, text] of JSON.parse(process.env.KODE_ACP_REPLAY_ROWS)) {
      await client.notify('session/update', { sessionId, update: { sessionUpdate: role + '_message_chunk', messageId: id, content: { type: 'text', text } } })
    }
  } else if (process.env.KODE_ACP_FORK_AT === '1' && sessionId === 'original-thread') {
    for (const [role, id, text] of [
      ['user', 'prior-user', 'EARLIER_QUESTION'], ['agent', 'prior-assistant', 'EARLIER_ANSWER'],
      ['user', 'target-user', 'ORIGINAL_TO_EDIT'], ['agent', 'target-assistant', 'EXCLUDED_ANSWER'],
    ]) await client.notify('session/update', { sessionId, update: { sessionUpdate: role + '_message_chunk', messageId: id, content: { type: 'text', text } } })
  }
  await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAY MUST NOT REAPPEAR' } } })
  await announceCommands(client)
  return { modes, configOptions }
})
app.onRequest('session/resume', { parse: value => value }, async ({ params, client }) => {
  await record('session/resume', params)
  await configureServers(params)
  sessionId = params.sessionId
  await announceCommands(client)
  return { modes, configOptions }
})
app.onRequest('session/fork', { parse: value => value }, async ({ params, client }) => {
  await record('session/fork', params)
  const forkedId = process.env.KODE_ACP_FORK_ID ?? 'fixture-checkpoint-thread'
  if (process.env.KODE_ACP_FORK_RETURNS_STATE === '1') {
    await configureServers(params)
    sessionId = forkedId
    await announceCommands(client)
    return { sessionId: forkedId, modes, configOptions }
  }
  return { sessionId: forkedId }
})
app.onRequest('_session/rename', { parse: value => value }, async ({ params }) => { await record('_session/rename', params); return {} })
app.onRequest('session/set_mode', async ({ params }) => { await record('session/set_mode', params); modes.currentModeId = params.modeId; return {} })
app.onRequest('session/set_config_option', async ({ params }) => {
  await record('session/set_config_option', params)
  if (cursorFixture && params.configId === 'model') selectCursorModel(params.value)
  // An Agent that accepts a model and then reports running another one.
  else if (params.configId === 'model' && process.env.KODE_ACP_FIXTURE_MODEL_FALLBACK) configOptions.find(option => option.id === 'model').currentValue = process.env.KODE_ACP_FIXTURE_MODEL_FALLBACK
  else configOptions.find(option => option.id === params.configId).currentValue = params.value
  return { configOptions }
})
app.onNotification('session/cancel', async ({ params }) => { await record('session/cancel', params); pending.get(params.sessionId)?.() })
app.onRequest('_session/steering', { parse: value => value }, async ({ params, client }) => {
  await record('_session/steering', params)
  if (!pending.has(params.sessionId)) return { outcome: 'promptRequired', reason: 'noRunningTurn' }
  if (process.env.KODE_FIXTURE_DELEGATE === '1' && params.prompt[0]?.text.startsWith('验证交给合适的 agent 去做')
    && params.prompt.slice(1).some(part => part.text?.startsWith('[Kode delegation rule for this turn]'))) {
    const mcp = clients.get('kode')
    const directory = await mcp.callTool({ name: 'kode_sessions_list', arguments: { query: 'QA' } })
    const role = JSON.parse(directory.content[0].text).delegationRoles.find(row => row.id === 'functional-qa')
    if (!role) throw new Error('Fixture QA role is missing')
    await mcp.callTool({ name: 'kode_sessions_create', arguments: {
      role_id: role.id, title: 'Test-Fixture QA', task: params.prompt[0].text, idempotency_key: 'fixture-qa-steering',
    } })
  }
  await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.prompt[0].text } } })
  const finish = pending.get(params.sessionId); pending.delete(params.sessionId); finish('end_turn')
  return { outcome: 'injected' }
})
app.onRequest('session/prompt', async ({ params, client, signal }) => {
  const text = params.prompt[0]?.text ?? ''
  // Establish ownership before asynchronous logging; cancel may arrive while
  // the first prompt record is still being written.
  const waiting = text.includes('WAIT') ? new Promise(resolve => { pending.set(params.sessionId, resolve); signal.addEventListener('abort', () => resolve(), { once: true }) }) : undefined
  if (process.env.KODE_ACP_PROMPT_LOG_DELAY) await new Promise(resolve => setTimeout(resolve, Number(process.env.KODE_ACP_PROMPT_LOG_DELAY)))
  await record('session/prompt', params)
  if (text === 'ACP_MCP_WRAPPERS') {
    const notify = update => client.notify('session/update', { sessionId, update })
    const local = (tool, args, status = 'completed') => ({
      title: 'MCP Tool ' + tool, rawInput: { ServerName: 'kode', ToolName: tool, Arguments: args }, localTool: tool, status,
    })
    const entries = [
      local('kode_sessions_create', { title: 'First' }),
      local('kode_sessions_create', { title: 'Second' }, 'failed'),
      { title: 'call_mcp_tool', rawInput: { server: 'kode', name: 'call_mcp_tool', tool: 'kode_sessions_send', args: { session_id: 'peer' } }, localTool: 'kode_sessions_send' },
      { title: 'MCP Tool kode_sessions_create', rawInput: { command: 'echo hello' } },
      { title: 'MCP Tool kode_sessions_create', rawInput: { server: 'external', tool: 'kode_sessions_create' } },
      { title: 'MCP Tool kode_sessions_create' },
      { ...local('kode_sessions_create', { title: 'No callback' }, 'failed'), localTool: undefined },
      local('kode_name_session', { title: 'Fixture title' }),
      local('kode_skill_read', { skill: 'test' }),
      { ...local('kode_sessions_create', { title: 'Late input' }), lateInput: true },
      { ...local('kode_sessions_create', { title: 'Late input' }), localTool: undefined, delay: 1100 },
    ]
    for (const [index, { localTool, status = 'completed', lateInput, delay, rawInput, ...details }] of entries.entries()) {
      const toolCallId = 'mcp-wrapper-' + index
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      await notify({ sessionUpdate: 'tool_call', kind: 'execute', toolCallId, status: 'in_progress', ...details, ...(!lateInput && { rawInput }) })
      if (localTool) {
        const call = clients.get('kode').callTool({ name: localTool, arguments: rawInput.Arguments ?? rawInput.args })
        if (status === 'failed') {
          try { await call } catch (error) {
            if (!error.message.includes('Fixture handler failure after logging')) throw error
          }
        } else await call
      }
      await notify({ sessionUpdate: 'tool_call_update', toolCallId, status, ...(lateInput && { rawInput }) })
    }
  }
  if (text === 'ACP_COMPACT') await client.notify('session/update', { sessionId, update: {
    sessionUpdate: 'tool_call', toolCallId: 'compact', kind: 'think', title: 'Compact conversation', status: 'completed',
  } })
  if (text === 'NATIVE_TITLE') {
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'session_info_update', title: text } })
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'session_info_update', title: 'Workspace Selection' } })
  }
  if (text === 'ACP_SUGGEST') await clients.get('kode').callTool({ name: 'kode_name_session', arguments: { title: 'Bug-Workspace Selection' } })
  if (params.sessionId === process.env.KODE_ACP_OVERSIZED_HISTORY_SESSION) throw RequestError.internalError({}, 'Prompt is too long')
  if (text.includes('NATIVE_SUBAGENTS')) {
    const notify = update => client.notify('session/update', { sessionId, update })
    await notify({ sessionUpdate: 'subagent_spawned', subagentSessionId: 'claude-child', name: 'Verifier', task: 'Verify behavior' })
    await client.notify('session/update', { sessionId: 'claude-child', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Child-only output' } } })
    await notify({ sessionUpdate: 'subagent_state_update', subagentSessionId: 'claude-child', state: 'completed' })
    await notify({ sessionUpdate: 'session_info_update', _meta: { 'codebuddy.ai/teamUpdate': { type: 'member_status_change', members: [{ name: 'Reviewer', sessionId: 'buddy-child', status: 'running' }] } } })
    await notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Buddy-only output' }, _meta: { 'codebuddy.ai/memberEvent': 'Reviewer' } })
    await client.notify('cursor/task', { toolCallId: 'cursor-task', agentId: 'cursor-child', description: 'Explore', prompt: 'Find entry points', durationMs: 12 })
  }
  if (text === 'WAIT_PROGRESS') {
    const notify = update => client.notify('session/update', { sessionId, update })
    const usage = { sessionUpdate: 'usage_update', used: 100, size: 1000 }
    await notify({ sessionUpdate: 'tool_call', toolCallId: 'progress-tool', title: 'Fixture progress', kind: 'execute', status: 'in_progress' })
    await notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } })
    await notify(usage)
    await notify(usage)
    const reason = await waiting
    pending.delete(sessionId)
    if (reason !== 'end_turn') return { stopReason: 'cancelled' }
    await notify({ sessionUpdate: 'tool_call_update', toolCallId: 'progress-tool', status: 'completed' })
    return { stopReason: 'end_turn' }
  }
  if (text === 'New requirement $fixture') {
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'waiting-operation', status: 'in_progress' } })
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'waiting-operation', status: 'completed' } })
  }
  if (text.includes('WAIT_TOOL')) await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'waiting-operation', title: 'Pending operation', kind: 'execute', status: 'in_progress', rawInput: { command: 'waiting' } } })
  if (waiting) { const reason = await waiting; pending.delete(params.sessionId); return { stopReason: reason ?? 'cancelled' } }
  if (text === 'CURSOR_INTERACTIONS') {
    const toolCallId = 'plan\nwith\r\nlines'
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: 'Plan', kind: 'edit', status: 'pending' } })
    const decision = await client.request('cursor/create_plan', { sessionId, toolCallId, plan: 'Review this plan' })
    await record('cursor-plan', decision)
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } })
    await record('cursor-question', await client.request('cursor/ask_question', {
      sessionId, questions: [{ id: 'q', prompt: 'Choose', allowMultiple: true, options: [{ id: 'a', label: 'First' }] }],
    }))
  }
  if (text.includes('APPROVAL')) {
    const toolCall = { toolCallId: 'operation', title: 'Fixture command', kind: 'execute', rawInput: { command: 'fixture operation' }, status: 'pending' }
    await client.notify('session/update', { sessionId, update: { ...toolCall, sessionUpdate: 'tool_call' } })
    const decision = await client.request('session/request_permission', { sessionId, toolCall, options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow once' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }] })
    await record('permission-result', decision)
    await client.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'operation', status: decision.outcome.optionId === 'allow' ? 'completed' : 'failed' } })
  }
  const target = text.match(/KODE_TEST_SEND ([A-Za-z0-9_.:-]+)\/([A-Za-z0-9_.:-]+)/)
  if (text.includes('TOOL') || target) {
    const action = text.includes('PARTNER_SKILL_TOOL') ? { name: 'kode_skill_read', arguments: { skill: 'partner-skill' } }
      : text.includes('BROWSER_TOOL') ? { name: 'kode_browser', arguments: { action: 'screenshot' } }
      : target ? { name: 'kode_sessions_send', arguments: { node_id: target[1], session_id: target[2], content: 'KODE_TEST_REQUEST Confirm this native ACP message.', idempotency_key: 'native-acp-fixture-' + createHash('sha256').update(text).digest('hex').slice(0, 32) } } : { name: 'kode_sessions_list', arguments: {} }
    const result = await clients.get('kode').callTool(action)
    await record('tool-result', result)
  }
  await client.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${process.env.KODE_ACP_FIXTURE_LABEL ?? 'acp'}: ${text}` } } })
  return { stopReason: 'end_turn' }
})
const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)))
connection.closed.then(async () => { for (const client of clients.values()) await client.close() })
