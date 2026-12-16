import assert from 'node:assert/strict'
import test from 'node:test'
import { EngineClient, validateConnection } from '../engine-client.mjs'

test('successful HTTP responses surface JSON decode errors instead of returning undefined', async t => {
  const engine = new EngineClient()
  engine.connectionId = 'test'
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  for (const cause of [new SyntaxError('Invalid JSON'), new RangeError('Invalid string length')]) {
    response = { ok: true, json: async () => { throw cause } }
    await assert.rejects(engine.invoke('list_avatar_library'), { message: /list_avatar_library.*JSON/, cause })
  }
  response = new Response('unavailable', { status: 503 })
  await assert.rejects(engine.invoke('list_avatar_library'), /HTTP 503/)
  response = Response.json({ result: null })
  assert.equal(await engine.invoke('resolve_bot_notification_avatar'), null)
})

test('bootstrap accepts only an authenticated IPv4 loopback endpoint', () => {
  const token = 'a'.repeat(64)
  assert.deepEqual(validateConnection({ version: 1, origin: 'http://127.0.0.1:12345', token }), { origin: 'http://127.0.0.1:12345', token })
  for (const origin of ['http://0.0.0.0:12345', 'https://127.0.0.1:12345', 'http://example.com:12345', 'http://127.0.0.1:12345/api', 'http://user@127.0.0.1:12345']) {
    assert.throws(() => validateConnection({ version: 1, origin, token }))
  }
  assert.throws(() => validateConnection({ version: 1, origin: 'http://127.0.0.1:12345', token: 'short' }))
})

test('PTY input/control RPCs preserve FIFO ordering without blocking other sessions', async () => {
  const engine = new EngineClient(() => {}, () => {}, () => {})
  const sent = []
  let release
  engine.request = async (command, args) => {
    sent.push([command, args.id, args.bytes])
    if (args.bytes?.[0] === 1) await new Promise(resolve => { release = resolve })
    if (args.bytes?.[0] === 2) throw Error('simulated failure')
  }
  const first = engine.invoke('write_input', { id: 1, bytes: [1] })
  const second = engine.invoke('write_input', { id: 1, bytes: [2] })
  const third = engine.invoke('resize_session', { id: 1, cols: 80, rows: 24 })
  await engine.invoke('write_input', { id: 2, bytes: [3] })
  assert.deepEqual(sent, [['write_input', 1, [1]], ['write_input', 2, [3]]])
  release()
  await first
  await assert.rejects(second)
  await third
  assert.deepEqual(sent.slice(2), [['write_input', 1, [2]], ['resize_session', 1, undefined]])
  assert.equal(engine.inputQueues.size, 0)
})
