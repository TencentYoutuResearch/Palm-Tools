import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { DigestQueue, sanitize } from '../src/auto-digest.js'

const result = JSON.stringify([{ body: 'Use a lock to serialize writes.', confidence: .91, evidence: ['Concurrent fixture passed'] }])
function fixture(sample = async () => result) {
  const config = { enabled: true, backends: ['claude'], idle_minutes: 10 }
  const calls = [], logs = [], samples = []
  let seq = 0
  const queue = new DigestQueue((...args) => { samples.push(args[3]); return sample(...args) }, (_, backend, row) => logs.push(row))
  const service = {
    digestSettings: async () => config,
    digest: async input => {
      calls.push(input)
      return { reason: input.draft ? 'submitted' : 'ready' }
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

test('off creates no job, service calls, samples or metric writes', async () => {
  const f = fixture()
  f.config.enabled = false
  await f.send()
  await f.send(true)
  f.queue.close('s')
  await tick()
  assert.deepEqual([f.queue.jobs.size, f.calls.length, f.samples.length, f.logs.length], [0, 0, 0, 0])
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
  assert.equal(f.logs[0].reason, 'disabled')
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
  for (const reason of ['quota_exceeded', 'cooldown', 'disabled']) {
    const f = fixture()
    f.turn.service.digest = async () => ({ reason })
    await f.send()
    await f.send(true)
    assert.equal(f.samples.length, 0)
    assert.equal(f.logs[0].reason, reason)
  }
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
