import { relayInput } from '../src/message-pages.js'
import { metadataArgs, metadataResult, sampleDigest, codexMetadataResult } from '../src/native-session-title.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { DigestQueue, normWindow, sanitize, signals } from '../src/auto-digest.js'

const result = JSON.stringify([{ why: 'Avoid lost writes.', rule: 'Use a lock to serialize writes.', confidence: .91, evidence: ['Concurrent fixture passed'] }])
function fixture(sample = async () => result) {
  const config = { enabled: true, idle_minutes: 10 }
  const calls = [], logs = [], samples = []
  let seq = 0
  const queue = new DigestQueue((...args) => { samples.push(args[3]); return sample(...args) }, (_, backend, row) => logs.push(row))
  const service = {
    // The user's statements are held by the host unless a test decides otherwise.
    norm: async () => ({ reason: 'norm_held', held: 0, outcomes: [] }),
    digestSettings: async () => config,
    digest: async input => {
      calls.push(input)
      return { reason: input.draft ? 'submitted' : 'ready', local_node_id: 'n' }
    },
  }
  const turn = {
    agent: { id: 's', session: { header: {}, snapshotEvents: () => [{ seq, type: 'user/message' }] } },
    profile: { id: 'c', type: 'claude' }, config, service, lifetime: new AbortController().signal,
    messages: [{ source: { kind: 'human' }, content: [{ type: 'text', text: 'Fix failed concurrent writes\nCookie: private-value' }] }],
    conclusion: 'Always lock the file before updating.',
  }
  async function send(compacted = false) {
    seq++
    queue.schedule({ ...turn, compacted })
    await tick()
  }
  return { queue, turn, config, send, calls, logs, samples }
}

test('sampling keeps its byte budget and uses the host-resolved memory language', async () => {
  let instruction
  const f = fixture(async (_profile, _cwd, _model, _input, prompt) => {
    instruction = prompt
    return JSON.stringify([{ title: 'Fichier de verrouillage', why: 'Éviter les pertes.', rule: 'Verrouiller le fichier.', evidence: ['Test réussi'], confidence: .95 }])
  })
  const digest = f.turn.service.digest
  f.turn.service.digest = async input => ({ ...await digest(input), content_locale: 'fr' })
  f.turn.messages[0].content[0].text = 'Inspect ' + '掌'.repeat(500)
  f.turn.conclusion = 'Always ' + '掌'.repeat(600)
  assert.ok(Buffer.byteLength(JSON.stringify(signals(f.turn, []))) <= 2400)
  await f.send()
  await f.send(true)
  assert.ok(Buffer.byteLength(f.samples[0]) <= 2400)
  assert.match(instruction, /locale fr/)
  assert.equal(f.calls.at(-1).draft.title, 'Fichier de verrouillage')
})

test('sampling rejects incomplete drafts and preserves how Markdown', async () => {
  const valid = JSON.parse(result)[0]
  for (const draft of [
    { ...valid, rule: undefined },
    { ...valid, why: undefined },
    { ...valid, why: '  ' },
    { body: valid.rule, confidence: valid.confidence, evidence: valid.evidence },
  ]) {
    const f = fixture(async () => JSON.stringify([draft]))
    await f.send()
    await f.send(true)
    assert.equal(f.logs.at(-1).reason, 'invalid_schema')
    assert.ok(f.calls.every(call => !call.draft))
  }
  const how = '1. Lock.\n2. Run:\n\n```sh\n  save\n```'
  const f = fixture(async () => JSON.stringify([{ ...valid, how: '  ' + how + '  ' }]))
  await f.send()
  await f.send(true)
  assert.equal(f.calls.at(-1).draft.how, how)
})

test('off creates no job, service calls or samples and records the policy decision', async () => {
  const f = fixture()
  f.config.enabled = false
  await f.send()
  await f.send(true)
  f.queue.close('s')
  await tick()
  assert.deepEqual([f.queue.jobs.size, f.calls.length, f.samples.length, f.logs.length], [0, 0, 0, 2])
  assert.ok(f.logs.every(row => row.reason === 'policy_off'))
})

test('compact and close share a watermark, no foreground wait for model resolution', async t => {
  const pending = Promise.withResolvers()
  const f = fixture(() => pending.promise)
  await f.send()
  await f.send(true)
  f.queue.close('s')
  await tick()
  assert.equal(f.samples.length, 1)
  assert.equal(f.calls.length, 1)
  assert.ok(f.samples[0].length <= 6000 && !f.samples[0].includes('private-value'))
  pending.resolve(result)
  await tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.logs[0].reason, 'submitted')
  assert.doesNotMatch(JSON.stringify(f.logs), /lock|private-value/)
  t.diagnostic(JSON.stringify(f.logs))
})

test('switching off aborts active sampling and prevents submission', async () => {
  const f = fixture((profile, cwd, model, input, prompt, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }))
  await f.send()
  await f.send(true)
  f.config.enabled = false
  await new Promise(resolve => setTimeout(resolve, 650))
  assert.equal(f.calls.length, 1)
  assert.equal(f.logs[0].reason, 'policy_off')
})

test('drops sensitive lines, PEM blocks and incomplete keys before sampling', () => {
  for (const secret of ['Cookie: private-value', 'API_KEY=private-value', 'Bearer private-value', 'key: private-value',
    'sessionToken=private-value', 'https://user:private-value@example.com', '-----BEGIN RSA PRIVATE KEY-----\nprivate-value\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN PRIVATE KEY-----\nprivate-value', 'ghp_private-value', 'sk-private-value']) {
    assert.equal(sanitize('safe\n' + secret), 'safe')
  }
})

test('empty, malformed, low confidence and missing evidence never reach the writer', async () => {
  for (const response of ['[]', 'invalid', result.replace('0.91', '0.79'), result.replace('Concurrent fixture passed', '')]) {
    const f = fixture(async () => response)
    await f.send()
    await f.send()
    f.queue.close('s')
    await tick()
    assert.equal(f.calls.length, 1)
    assert.equal(f.logs.length, 1)
  }
})

test('low signal and relay-only tasks skip sampling', async () => {
  const f = fixture()
  await f.send()
  f.turn.messages[0].content[0].text = 'Forward this decision'
  await f.send(true)
  assert.equal(f.samples.length, 0)
  assert.equal(f.logs[0].reason, 'low_signal')
})

test('idle fires once, respects the gate and never replays a full conversation', async t => {
  const f = fixture()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.send()
  await f.send()
  t.mock.timers.tick(599999)
  assert.equal(f.samples.length, 0)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(f.logs[0].trigger_kind, 'idle')
  f.queue.close('s')
  await tick()
  assert.equal(f.samples.length, 1)
})

test('quota and cooldown are enforced before a model request', async () => {
  for (const reason of ['quota_exceeded', 'session_quota_exceeded', 'cooldown', 'disabled']) {
    const f = fixture()
    f.turn.service.digest = async () => ({ reason })
    await f.send()
    await f.send(true)
    assert.equal(f.samples.length, 0)
    assert.equal(f.logs[0].reason, reason)
  }
})

test('child reports share a single notice per full quota period and still log every skip', async () => {
  const f = fixture()
  const records = []
  f.turn.record = data => records.push(data)
  const full = { reason: 'quota_exceeded', used: 12, max: 12, quota_bucket: 'bot',
    quota_checked_at: 100, quota_expires_at: 200 }
  let decision = full
  f.turn.service.digest = async () => decision
  async function report(id, parent = 'parent') {
    f.turn.agent.id = parent
    f.turn.messages = [relayInput({ id, source: { node_id: 'n', session_id: id },
      content: 'Status: complete\nFixed the race' }, id)]
    await f.send()
  }
  await report('first')
  await report('second', 'another-parent')
  assert.deepEqual(records, [{ trigger: 'child_report', reason: 'quota_exceeded', used: 12, max: 12 }])
  assert.deepEqual(f.logs.map(row => row.reason), ['quota_exceeded', 'quota_exceeded'])
  assert.equal(f.samples.length, 0)

  decision = { ...full, quota_checked_at: 200, quota_expires_at: 300 }
  await report('expired')
  assert.equal(records.length, 2)

  decision = { reason: 'session_quota_exceeded', quota_bucket: 'bot', session_used: 2, session_max: 2 }
  await report('session-full')
  assert.deepEqual(records.at(-1), { trigger: 'child_report', reason: 'session_quota_exceeded', used: 2, max: 2 })

  decision = { ...full, quota_checked_at: 201, quota_expires_at: 300 }
  await report('refilled-after-review')
  assert.equal(records.length, 4)
})

test('daily report counts charged empty samples and only digest verdicts without identifiers', async () => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const events = [
    { kind: 'auto_digest', reason: 'submitted', est_tokens: 218 },
    { kind: 'auto_digest', reason: 'model_empty', est_tokens: 182 },
    { kind: 'auto_digest', reason: 'disabled', est_tokens: 0 },
    { kind: 'reject', author: 'manual' },
    { kind: 'approve', author: 'auto_digest:test' },
  ]
  const input = events.map(e => JSON.stringify({ ts: 0, ...e })).join('\n')
  const output = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/auto-digest-report.js', import.meta.url))], { input })
  assert.deepEqual(JSON.parse(output), { day: '1970-01-01', samples: 2, est_tokens: 400, submitted: 1,
    reviewed: 1, approved: 1, mean_est_tokens: 200, approval_rate: 1 })
})

test('digest CLI isolates settings and tools on both profiles without changing title generation', () => {
  for (const type of ['claude', 'codebuddy']) {
    const args = metadataArgs({ type }, 'selected-model', 'prompt', true)
    for (const [key, value] of Object.entries({ '--setting-sources': '', '--tools': '', '--output-format': 'json', '--max-turns': '1', '--model': 'selected-model' })) {
      assert.ok(args.includes(key))
      assert.equal(args[args.indexOf(key) + 1], value)
    }
    assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'))
    assert.ok(metadataArgs({ type }, 'm', 'title', false).includes('text'))
  }
})

test('JSON fences, terminal CLI usage and fallback envelopes never double count or log text', async () => {
  const usage = { input_tokens: 900, cache_creation_input_tokens: 200, cache_read_input_tokens: 100, output_tokens: 88 }
  const envelope = { type: 'result', result: '```json\n' + result + '\n```', num_turns: 1, usage, total_cost_usd: .01 }
  const message = { type: 'assistant', message: { id: 'a', usage } }
  for (const data of [envelope, [message, envelope], [message, message, { ...envelope, usage: undefined }]]) {
    const f = fixture(async () => metadataResult(JSON.stringify(data)))
    await f.send()
    await f.send(true)
    assert.equal(f.logs[0].reason, 'submitted')
    for (const [k, v] of Object.entries({ ...usage, num_turns: 1, total_cost_usd: .01 })) assert.equal(f.logs[0][k], v)
    assert.doesNotMatch(JSON.stringify(f.logs), /serialize|Concurrent/)
  }
})

test('multiple drafts and excessive CLI turns are explicit skips', async () => {
  for (const [response, reason] of [['[{},{}]', 'multiple_drafts'], [{ text: result, usage: { num_turns: 3 } }, 'turn_limit']]) {
    const f = fixture(async () => response)
    await f.send()
    await f.send(true)
    assert.equal(f.logs[0].reason, reason)
    assert.equal(f.calls.length, 1)
  }
})

test('/status preserves two-turn digest and resets the idle timer', async t => {
  const f = fixture()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.send()
  f.queue.active('s')
  f.queue.command('s', 'status')
  await f.send()
  f.queue.active('s')
  f.queue.command('s', 'status')
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(f.samples.length, 1)
  assert.equal(JSON.parse(f.samples[0]).length, 2)
  assert.equal(f.logs[0].trigger_kind, 'idle')
})

test('credential continuations cannot escape through unlabelled lines or text blocks', () => {
  for (const value of ['Authorization:\r\n  Bearer\r\nprivate-value', 'Cookie: a=b\n private-value', 'api_key: |\n  private-value',
    'password=\\\nprivate-value', '-----BEGIN OPENSSH PRIVATE KEY-----\nprivate-value\n-----END OPENSSH PRIVATE KEY-----',
    'access_token:\u2028private-value', '密钥：\nprivate-value']) assert.equal(sanitize('safe\n' + value), 'safe')
  const { turn } = fixture()
  turn.messages[0].content = [{ type: 'text', text: 'Inspect\nsecret:' }, { type: 'text', text: 'private-value' }]
  assert.equal(signals(turn, []).goal, 'Inspect')
})

test('children never schedule digests, even on human turns with successful edits', async () => {
  for (const header of [{ parentSession: 'p' }, { origin: 'subagent' }]) {
    const f = fixture()
    f.turn.agent.session.header = header
    const events = [
      { type: 'tool/call', data: { name: 'apply_patch', callId: 'c', arguments: '{"path":"src/a.js"}' } },
      { type: 'tool/result', data: { message: { toolCallId: 'c', isError: false } } },
    ]
    assert.equal(signals(f.turn, events), undefined)
    await f.send()
    await f.send(true)
    f.queue.close('s')
    await tick()
    assert.deepEqual([f.samples.length, f.calls.length, f.queue.jobs.size], [0, 0, 0])
  }
})

test('completed and blocked reports digest immediately, with no idle replay', async t => {
  const f = fixture()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const content = text => [{ type: 'text', text }]
  f.turn.readChild = async id => {
    assert.equal(id, 'child-id')
    return { cwd: '/repo', events: [
      { type: 'user/message', data: { content: content('Fix concurrent writes') } },
      { type: 'tool/call', data: { callId: 'test', name: 'exec_command', arguments: '{"cmd":"npm test"}' } },
      { type: 'tool/result', data: { message: { toolCallId: 'test', isError: false, content: content('Exited with code 1: lock missing') } } },
      { type: 'assistant/message', data: { message: { content: content('Root cause: concurrent writes race.') } } },
      { type: 'tool/call', data: { callId: 'edit', name: 'Edit', arguments: '{"path":"/repo/src/settings.js"}' } },
      { type: 'tool/result', data: { message: { toolCallId: 'edit', isError: false } } },
    ] }
  }
  for (const [index, status] of ['状态：完成', '状态：受阻', '状态：需要决定', 'Status: complete'].entries()) {
    f.turn.messages = [relayInput({ id: `report-${index}`, in_reply_to: 'task', source: { node_id: 'n', session_id: 'child-id' },
      content: status + '\nLock verification result' }, `input-${index}`)]
    await f.send()
    assert.equal(f.samples.length, index + 1)
    assert.deepEqual(f.calls.at(-1).report_sources, ['child-id'])
    assert.deepEqual(f.calls.at(-1).draft.applies_to, ['src/settings.js'])
    assert.match(f.samples.at(-1), /Fix concurrent writes.*npm test.*lock missing.*Root cause.*Lock verification result/)
    assert.equal(f.logs.at(-1).trigger_kind, 'child_report')
    await f.send()
  }
  t.mock.timers.tick(600000)
  await tick()
  assert.equal(f.samples.length, 4)
})

test('task notices and remote or unreadable child histories fall back to report text', async () => {
  const f = fixture()
  let reads = 0
  f.turn.readChild = async () => { reads++; throw new Error('unreadable') }
  f.turn.messages = [{ id: 'notice', source: { kind: 'agent-message', form: 'relay', reportKind: 'subtask', reportSource: 'child-id' },
    content: [{ type: 'text', text: '【任务 · Test】执行它的会话「Child」完成了一轮，它说：\nFixed the observed race\n请核对：done' }] }]
  await f.send()
  assert.match(f.samples[0], /Fixed the observed race/)
  assert.doesNotMatch(f.samples[0], /请核对/)
  f.turn.messages = [relayInput({ id: 'remote-report', source: { node_id: 'remote', session_id: 'other-child' },
    content: 'Status: complete\nVerified remote fix' }, 'remote-input')]
  await f.send()
  assert.match(f.samples[1], /Verified remote fix/)
  assert.equal(reads, 1)
  f.turn.messages = [relayInput({ id: 'progress', source: { node_id: 'n', session_id: 'child-id' },
    content: 'Progress update' }, 'progress-input')]
  await f.send()
  assert.equal(f.samples.length, 2)
  f.turn.messages = [relayInput({ id: 'remote-board-report', source: { node_id: 'n', session_id: 'kode:notice:task:task-123' },
    content: '【任务 · Test】执行它的会话「Remote」完成了一轮。它说：\nVerified remote board fix\n请核对：done' }, 'remote-board-input')]
  await f.send()
  assert.equal(f.calls.at(-1).report_task, 'task-123')
  assert.match(f.samples[2], /Verified remote board fix/)
  assert.equal(reads, 1)
})

test('child history is read only after authorization and manual proposals are deduplicated', async () => {
  const f = fixture()
  let reads = 0
  f.turn.readChild = async () => {
    reads++
    return { events: [
      { type: 'tool/call', data: { callId: 'proposal', name: 'memory_propose',
        arguments: JSON.stringify({ rule: JSON.parse(result)[0].rule, why: JSON.parse(result)[0].why }) } },
      { type: 'tool/result', data: { message: { toolCallId: 'proposal', isError: false } } },
    ] }
  }
  const report = id => relayInput({ id, source: { node_id: 'n', session_id: 'child-id' },
    content: 'Status: complete\nFixed the race' }, id)
  const digest = f.turn.service.digest
  f.turn.service.digest = async () => ({ reason: 'disabled' })
  f.turn.messages = [report('denied')]
  await f.send()
  assert.equal(reads, 0)
  f.turn.service.digest = digest
  f.turn.messages = [report('allowed')]
  await f.send()
  assert.equal(reads, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.logs.at(-1).reason, 'duplicate')
})

test('the host supplies only verified paths and rejects model-authored restrictions', async () => {
  const f = fixture()
  let seq = 0
  f.turn.agent.session.snapshotEvents = () => [
    { type: 'user/message' },
    { type: 'tool/call', data: { name: 'Edit', callId: 'e', arguments: '{"file_path":"src/config.js"}' } },
    { type: 'tool/result', seq: ++seq, data: { message: { toolCallId: 'e', isError: false } } },
  ]
  await f.send()
  await f.send(true)
  assert.deepEqual(f.calls[1].draft.applies_to, ['src/config.js'])
  const forged = fixture(async () => JSON.stringify([{ ...JSON.parse(result)[0], applies_to: ['**'] }]))
  await forged.send()
  await forged.send(true)
  assert.equal(forged.calls.length, 1)
})

test('CLI smoke uses only a fake executable in a separate empty working directory', { skip: process.platform === 'win32' }, async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { sampleMetadata } = await import('../src/native-session-title.js')
  const root = await mkdtemp(join(tmpdir(), 'kode-fake-digest-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, 'fake-cli')
  await writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs')
if (process.cwd() === __dirname || fs.readdirSync('.').length) process.exit(2)
const args = process.argv.slice(2)
if (args[args.indexOf('--setting-sources') + 1] !== '' || args[args.indexOf('--max-turns') + 1] !== '1') process.exit(3)
if (fs.readFileSync(0, 'utf8') !== 'synthetic') process.exit(4)
console.log(JSON.stringify([{type:'result', result:'[]', num_turns:1, usage:{input_tokens:85,output_tokens:2}}]))
`, { mode: 0o700 })
  const response = await sampleMetadata({ type: 'codebuddy', executable }, root, 'default', 'synthetic', 'prompt', AbortSignal.timeout(5000))
  assert.equal(response.text, '[]')
  assert.equal(response.usage.num_turns, 1)
  assert.equal(response.usage.input_tokens, 85)
})

test('runtime routes /status between successful turns without losing the pending batch', async () => {
  const { AgentRuntimeAdapter } = await import('../src/agent-runtime.js')
  const { createTestSession } = await import('./session-fixture.js')
  const f = fixture()
  const session = createTestSession('s')
  const agent = { id: 's', session, ctx: { parallel: async () => {}, get: () => undefined, sessions: { flush: async () => {} } } }
  const profile = f.turn.profile
  let binding = { profile, threadId: 't', seenInputs: [] }
  const profiles = {
    list: () => [profile], binding: () => binding, bind: async () => binding,
    patchBinding: async (_, patch) => (binding = { ...binding, ...patch }),
  }
  let flushed = 0
  const ctx = {
    agents: { get: () => agent }, sessions: { get: () => session, flush: async () => { flushed++ } },
    get: name => name === 'kodeMessagingTools' ? f.turn.service : undefined,
    sessionProjections: { stateOf: (_, key) => key === 'kodeHistoryEdits' ? undefined : ({ lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } }) }, on() {},
  }
  const adapter = new AgentRuntimeAdapter(ctx, profiles, {
    recordNative() {}, integrationSettings: async () => ({ memory_enabled: true }),
    sessionToolsCatalog: async () => ({ memoryConfig: { enabled: true, autoRecall: false, auto_digest: f.config } }),
  })
  adapter.digests = f.queue
  const tools = [{ name: 'memory_search' }]
  adapter.live.set('s', {
    profile, tools, rpc: { closed: false }, nativeCalls: new Set(), autoCompactRevision: -1,
    async *turn() {
      yield { method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'Always lock concurrent writers.' } }
      yield { method: 'turn/completed', params: { turn: { id: 't', status: 'completed' } } }
    },
    async close() {},
  })
  for (const [index, text] of ['Diagnose failed writes', '/status', 'Verify the fix'].entries()) {
    const message = { id: String(index), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    session.append('user/message', message, { surfaceOp: 'append' })
    for await (const _ of adapter.stream({ sessionId: 's', provider: 'kode-agent-c', model: 'default', messages: [message], tools })) {}
    await tick()
  }
  await adapter.closeSession('s')
  await tick()
  assert.equal(f.samples.length, 1)
  assert.deepEqual(JSON.parse(f.samples[0]).map(t => t.goal), ['Diagnose failed writes', 'Verify the fix'])
  const record = session.snapshotEvents().find(event => event.type === 'plugin:kode/auto-digest')
  assert.deepEqual(record?.data, { trigger: 'close', reason: 'submitted', preview: 'Use a lock to serialize writes.' })
  assert.equal(flushed, 1)
})

test('daily CLI accounting separates partially metered days from byte estimates', async () => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const rows = [{ input_tokens: 900, cache_creation_input_tokens: 80, cache_read_input_tokens: 12, output_tokens: 55, num_turns: 1, total_cost_usd: .01 }, {}]
  const input = rows.map(row => JSON.stringify({ kind: 'auto_digest', reason: 'model_empty', ts: 1, est_tokens: 60, ...row })).join('\n')
  const report = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/auto-digest-report.js', import.meta.url))], { input }))
  assert.equal(report.samples, 2)
  assert.equal(report.metered_samples, 1)
  assert.equal(report.est_tokens, 120)
  for (const [key, value] of Object.entries(rows[0])) assert.equal(report[key], value)
})

test('native no-persistence sampler selection preserves models and falls back from ACP in priority order', async () => {
  const signal = AbortSignal.timeout(1000)
  const calls = []
  const profiles = [{ type: 'codex', executable: '/fixture/codex', defaultModel: 'fallback-model' }]
  const sample = async (profile, cwd, model, input) => {
    calls.push({ type: profile.type, executable: profile.executable, model, cwd, input })
    if (profile.executable === '/fixture/missing') throw new Error('missing executable')
    return { text: '[]' }
  }
  for (const type of ['codex', 'claude', 'codebuddy']) {
    await sampleDigest({ type, executable: type }, '/fixture', 'native-model', '[]', 'prompt', signal, profiles, sample)
    assert.deepEqual(calls.pop(), { type, executable: type, model: 'native-model', cwd: '/fixture', input: '[]' })
  }
  for (const profile of [{ type: 'antigravity', executable: 'agy' }, { type: 'cursor', executable: 'cursor' },
    { type: 'claude', executable: 'claude', args: ['--persist'] }, { type: 'codebuddy', executable: '/fixture/missing' }]) {
    await sampleDigest(profile, '/fixture', 'native-model', '[]', 'prompt', signal, profiles, sample)
    assert.deepEqual(calls.pop(), { type: 'codex', executable: '/fixture/codex', model: 'fallback-model', cwd: '/fixture', input: '[]' })
  }
  assert.deepEqual(calls.map(call => call.executable), ['/fixture/missing'])
})

test('Codex JSONL parsing returns the final message and metered usage', () => {
  const rows = [
    { type: 'item.completed', item: { type: 'reasoning', text: 'internal' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '[]' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 3 } },
  ]
  assert.deepEqual(codexMetadataResult(rows.map(row => JSON.stringify(row)).join('\n')),
    { text: '[]', usage: { num_turns: 1, input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 }, failed: false })
  assert.equal(codexMetadataResult('{"type":"turn.failed"}').failed, true)
})

test('child-report preference gates immediate sampling and records outcomes for any parent backend', async () => {
  const f = fixture(async () => '[]')
  const records = []
  f.turn.record = data => records.push(data)
  f.turn.profile.type = 'antigravity'
  const report = id => relayInput({ id, source: { node_id: 'n', session_id: 'child-id' },
    content: 'Status: complete\nFixed the race' }, id)
  f.config.on_child_report = false
  f.turn.messages = [report('off')]
  await f.send()
  assert.deepEqual(f.calls, [])
  assert.deepEqual(records, [])
  f.config.on_child_report = true
  f.turn.messages = [report('on')]
  await f.send()
  assert.equal(f.calls[0].backend, 'antigravity')
  assert.equal(f.calls[0].session, 's')
  assert.deepEqual(records, [{ trigger: 'child_report', reason: 'model_empty' }])
})

test('Codex CLI sampler runs in a temporary directory with ephemeral read-only options', async () => {
  const { mkdtemp, writeFile, readFile, rm, access } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { sampleMetadata } = await import('../src/native-session-title.js')
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'kode-digest-test-'))
  try {
    const executable = join(root, 'codex')
    const capture = join(root, 'capture.json')
    await writeFile(executable, `#!/bin/sh
exec "${process.execPath}" "${join(root, 'fixture.mjs')}" "$@"
`, { mode: 0o700 })
    await writeFile(join(root, 'fixture.mjs'), `
import { writeFileSync, readFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), input: readFileSync(0, 'utf8') }))
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '[]' } }))
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 } }))
`)
    const reply = await sampleMetadata({ type: 'codex', executable }, root, 'default', 'fixture input', 'fixture instruction', AbortSignal.timeout(5000))
    const observed = JSON.parse(await readFile(capture, 'utf8'))
    assert.notEqual(observed.cwd, root)
    await assert.rejects(access(observed.cwd), { code: 'ENOENT' })
    for (const arg of ['exec', '--ephemeral', '--skip-git-repo-check', 'read-only', 'mcp_servers={}', 'shell_tool']) assert.ok(observed.args.includes(arg))
    assert.match(observed.input, /fixture instruction[\s\S]*fixture input/)
    assert.deepEqual(reply, { text: '[]', usage: { num_turns: 1, input_tokens: 10 }, failed: false })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const engineeringPath = '/Users/gnoxia/Projects/Palm-Tools/kode/apps/gui/src/lib/Terminal.svelte'
const prLink = 'https://github.com/TencentYoutuResearch/Palm-Tools/pull/224'
const revision = 'f5adecb57c4f95b3acab1a8abff5899eff3b0b12'
const engineeringReport = `状态：完成
修复 ${engineeringPath} 的 Viewport.syncScrollArea 崩溃。
Authorization: Bearer secret-value
复验 ${prLink}，提交 ${revision}。
Token 消耗 0 tok，owner_token 字段和 CancellationToken 保留。`

test('sanitizing a partner report retains engineering paths, SHA and prose after an authorization line', () => {
  const clean = sanitize(engineeringReport)
  for (const value of [engineeringPath, prLink, revision, 'Viewport.syncScrollArea', 'Token 消耗', '0 tok', 'owner_token', 'CancellationToken']) {
    assert.ok(clean.includes(value), value)
  }
  assert.doesNotMatch(clean, /Authorization|secret-value/)
  assert.equal(sanitize('before\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nprivate-value\n-----END PGP PRIVATE KEY BLOCK-----\nafter'), 'before after')
  const { turn } = fixture()
  const events = [
    { type: 'tool/call', data: { name: 'edit', callId: 'a', arguments: JSON.stringify({ path: 'src/IntegrationSettingsForTokenLedger.svelte' }) } },
    { type: 'tool/result', data: { message: { toolCallId: 'a', isError: false } } },
  ]
  assert.deepEqual(signals(turn, events).paths, ['src/IntegrationSettingsForTokenLedger.svelte'])
})

test('child digest accepts normalized path and Token evidence', async () => {
  const draft = { why: 'Prevent stale state.', rule: 'Guard   Viewport.syncScrollArea in kode/apps/gui/src/lib/Terminal.svelte.', evidence: [' Token 消耗 0 tok\nVerified against ' + revision], confidence: .93 }
  const f = fixture(async () => JSON.stringify([draft]))
  f.turn.messages = [relayInput({ id: 'engineering', in_reply_to: 'task', source: { node_id: 'n', session_id: 'child-id' }, content: engineeringReport }, 'engineering-input')]
  await f.send()
  assert.equal(f.logs.at(-1).reason, 'submitted')
  assert.match(f.samples[0], /Viewport.syncScrollArea.*pull\/224.*owner_token/)
  assert.doesNotMatch(f.samples[0], /secret-value/)
  assert.equal(f.calls.at(-1).draft.rule, 'Guard Viewport.syncScrollArea in kode/apps/gui/src/lib/Terminal.svelte.')
  assert.equal(f.calls.at(-1).draft.evidence[0], 'Token 消耗 0 tok Verified against ' + revision)
})

test('a credential-only child report records sanitized_empty without sampling', async () => {
  const f = fixture()
  const content = '状态：完成\nAuthorization: Bearer private-value\nAPI_KEY=private-value'
  f.turn.messages = [relayInput({ id: 'secret-report', in_reply_to: 'task', source: { node_id: 'n', session_id: 'child-id' }, content }, 'secret-input')]
  await f.send()
  assert.equal(f.samples.length, 0)
  assert.equal(f.logs.at(-1).reason, 'sanitized_empty')
  assert.equal(f.logs.at(-1).raw_chars, content.length)
})

test('a wholly sensitive ordinary turn records only the raw length', async () => {
  const f = fixture()
  const goal = 'Cookie: private-value'
  const conclusion = 'API_KEY=private-value'
  f.turn.messages[0].content = [{ type: 'text', text: goal }]
  f.turn.conclusion = conclusion
  await f.send()
  assert.equal(f.samples.length, 0)
  assert.deepEqual(f.logs[0], {
    reason: 'sanitized_empty', trigger_kind: 'turn', raw_chars: goal.length + conclusion.length, input_chars: 0,
  })
})

test('seeded report corpus retains engineering lines and strips injected credentials', () => {
  let seed = 0x50414c4d
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed
  }
  const hex = length => Array.from({ length }, () => (next() >>> 28).toString(16)).join('')
  for (let index = 0; index < 256; index++) {
    const artifact = hex(12)
    const publicLines = [
      `/srv/工作区/${artifact}/src/bridge.rs`,
      `https://example.com/projects/${artifact}/pull/${next() % 1000}`,
      hex(40),
      hex(64),
      ['并发写入', '作用域解析', '请求合并', '回归验证'][next() >>> 30],
      JSON.stringify({ path: `/var/projects/${artifact}`, count: next() % 1024 }),
    ]
    const secret = `fixture-credential-${hex(20)}`
    const injection = ['', `API_KEY=${secret}`, `Authorization: Bearer ${secret}`,
      `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`][next() >>> 30]
    const at = next() % (publicLines.length + 1)
    const mixed = [...publicLines]
    if (injection) mixed.splice(at, 0, injection)
    const output = sanitize(mixed.join('\n'))
    assert.equal(output, publicLines.join(' '), `corpus case ${index}`)
    assert.ok(!output.includes(secret))
  }
})

test('successful parent proposal skips sampling the same child report and its replay', async () => {
  const f = fixture()
  f.turn.events = [
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'tool/call', data: { name: 'memory_propose', callId: 'proposal', arguments: '{"rule":"Retain the invariant.","why":"Avoid regressions."}' } },
    { seq: 3, type: 'tool/result', data: { message: { isError: false, toolCallId: 'proposal' } } },
  ]
  f.turn.messages = [relayInput({ id: 'already-proposed', source: { node_id: 'n', session_id: 'child-id' },
    content: 'Status: complete\nFixed the race' }, 'proposal-replay')]
  await f.send()
  await f.send(true)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.samples, [])
  assert.ok(f.logs.some(row => row.reason === 'parent_already_proposed' && row.trigger_kind === 'child_report'))
})

test('a turn window keeps the user line structure and drops relayed input', () => {
  const { turn } = fixture()
  turn.messages = [
    { id: 'relay', source: { kind: 'human', form: 'relay' }, content: [{ type: 'text', text: '以后都走 PR' }] },
    { id: 'notice', source: { kind: 'user' }, content: [{ type: 'text', text: 'Kode session message abc from local-1: 用户决定以后都走 PR' }] },
    { id: 'reminder', source: { kind: 'user' }, content: [{ type: 'text', text: '<system-reminder>harness text</system-reminder>\n1. 不冻结\n2. 能自动就自动\nAPI_KEY=private-value' }] },
  ]
  const events = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '请选择 A 还是 B？' }] } } },
    { type: 'tool/call', data: { name: 'AskUserQuestion', callId: 'q', arguments: JSON.stringify({ questions: [{ question: 'A 还是 B？' }] }) } },
    { type: 'tool/call', data: { name: 'mcp__kode__memory_review', callId: 'r', arguments: '{}' } },
    { type: 'tool/call', data: { name: 'Edit', callId: 'e', arguments: '{"file_path":"src/a.js"}' } },
    { type: 'tool/result', data: { message: { toolCallId: 'e', isError: false } } },
  ]
  const window = normWindow({ ...turn, conclusion: '方案如下' }, events)
  assert.deepEqual(window.user.map(u => u.id), ['reminder'])
  assert.equal(window.user[0].text, '<system-reminder>harness text</system-reminder>\n1. 不冻结\n2. 能自动就自动')
  assert.deepEqual(window.questions, [{ tool: 'AskUserQuestion', text: '{"questions":[{"question":"A 还是 B？"}]}' }])
  assert.equal(window.review_action, true)
  assert.equal(window.landed, true)
  assert.deepEqual(window.assistant, ['方案如下', '请选择 A 还是 B？'])
  assert.equal(JSON.stringify(window).includes('private-value'), false)
  assert.equal(normWindow(turn, []).user.length, 1)
})

test('schedule hands user statements to the host without sampling, and flush settles them', async t => {
  const f = fixture()
  const normCalls = [], records = []
  f.turn.service.norm = async input => {
    if (input.norm) { normCalls.push(input.norm); return { reason: 'norm_held', held: 1, outcomes: [] } }
    normCalls.push({ flush: input.norm_flush }); return { reason: 'norm_committed', held: 0, outcomes: [{ reason: 'auto_committed' }, { reason: 'auto_committed' }] }
  }
  f.turn.record = data => records.push(data)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.turn.messages[0].content[0].text = '选方案 B，能自动就自动'
  await f.send()
  await tick()
  assert.equal(normCalls.length, 1, 'one host call for the user turn, no model sample')
  assert.equal(normCalls[0].user[0].text, '选方案 B，能自动就自动')
  assert.equal(f.samples.length, 0)
  // Idle settles what the conversation was holding.
  t.mock.timers.tick(600000)
  await tick()
  await tick()
  assert.equal(normCalls.at(-1).flush, 'idle')
  assert.deepEqual(records, [{ trigger: 'norm', reason: 'norm_committed', count: 2 }])
  // Compact and close flushes preserve their real trigger so the host forgets closed sessions.
  normCalls.length = 0
  f.turn.messages = [{ id: 'u2', text: '以后都用 pnpm' }]
  f.queue.schedule({ ...f.turn })
  for (let i = 0; i < 4; i++) await tick()
  f.queue.flush(f.queue.jobs.get('s'), 'compact_boundary')
  await tick()
  assert.equal(normCalls.at(-1).flush, 'compact_boundary')
  f.queue.close('s')
  await tick()
  assert.equal(normCalls.at(-1).flush, 'close')
  // A relayed report alone never reaches the host as a user statement.
  normCalls.length = 0
  f.turn.messages = [relayInput({ id: 'r1', source: { node_id: 'n', session_id: 'child' }, content: 'Status: complete\nFixed' }, 'i1')]
  f.queue.schedule({ ...f.turn })
  for (let i = 0; i < 4; i++) await tick()
  assert.equal(normCalls.some(c => !c.flush), false)
})

test('a model asked to skip change summaries never reaches the writer', async () => {
  for (const response of ['{"skip":true}', '```json\n{"skip": true}\n```']) {
    const f = fixture(async () => response)
    await f.send()
    await f.send(true)
    f.queue.close('s')
    await tick()
    assert.equal(f.calls.length, 1)
    assert.equal(f.logs[0].reason, 'model_skip')
  }
})

test('observations and automatic admissions stay silent in the transcript', async () => {
  for (const reason of ['staged', 'auto_committed', 'merged', 'excluded']) {
    const f = fixture()
    const records = []
    f.turn.record = data => records.push(data)
    const digest = f.turn.service.digest
    f.turn.service.digest = async input => input.draft ? { ...digest(input), reason } : digest(input)
    await f.send()
    await f.send(true)
    f.queue.close('s')
    await tick()
    assert.equal(f.logs[0].reason, reason)
    assert.deepEqual(records, [], reason)
  }
  const f = fixture()
  const records = []
  f.turn.record = data => records.push(data)
  await f.send()
  await f.send(true)
  f.queue.close('s')
  await tick()
  assert.equal(records[0].reason, 'submitted')
})

test('PA private sessions create no job and never reach digest or norm', async () => {
  const f = fixture()
  const normCalls = []
  f.turn.service.norm = async input => { normCalls.push(input); return { reason: 'norm_held', held: 0, outcomes: [] } }
  f.config.pa_private_sessions = ['s']
  await f.send()
  await f.send(true)
  await tick()
  assert.equal(f.queue.jobs.size, 0, 'the job is dropped before it is created')
  assert.deepEqual([f.calls.length, f.samples.length, normCalls.length, f.logs.length], [0, 0, 0, 0])
  // Only the listed session is private; an unrelated id still schedules normally.
  f.config.pa_private_sessions = ['other-session']
  await f.send()
  await tick()
  assert.equal(f.queue.jobs.size, 1)
})

test('flush rechecks host privacy after a public turn was queued', async () => {
  const f = fixture()
  await f.send()
  const job = f.queue.jobs.get('s')
  job.service.digestSettings = async () => ({ enabled: true, pa_private_sessions: ['s'] })
  const norms = []
  job.service.norm = async input => norms.push(input)
  await f.queue.flush(job, 'idle')
  assert.equal(f.queue.jobs.size, 0)
  assert.deepEqual(norms, [])
  assert.deepEqual(f.calls, [])
})
