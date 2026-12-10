import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { KodeApiError, KodeExtension, parseSse } from '../src/index.js'

async function* bytes(...parts) {
  for (const part of parts) yield new TextEncoder().encode(part)
}

test('parser joins split frames, multi-line data and CRLF, and skips comments', async () => {
  const frames = []
  for await (const frame of parseSse(bytes(': keep-alive\n\n', 'id: 3\r\nevent: x\r\ndata: {"a":', '1}\r\n\r\n', 'data: one\ndata: two\n\n'))) frames.push(frame)
  assert.deepEqual(frames, [{ id: '3', event: 'x', data: '{"a":1}' }, { data: 'one\ntwo' }])
})

test('events resume after a dropped stream from the last delivered cursor', async () => {
  const requests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    requests.push({ after: url.searchParams.get('after'), kinds: url.searchParams.get('kinds'), auth: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const next = Number(url.searchParams.get('after')) + 1
    res.end(`id: ${next}\ndata: ${JSON.stringify({ seq: next, kind: 'session.turn_completed' })}\n\n`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new KodeExtension({ api: `http://127.0.0.1:${server.address().port}/api/ext/v1/`, token: 'kext_test' })
  const controller = new AbortController()
  const seen = []
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args)
  try {
    for await (const event of client.events({ after: 10, kinds: ['session.turn_completed'], signal: controller.signal })) {
      seen.push(event.seq)
      if (seen.length === 2) controller.abort()
    }
  } catch (error) {
    assert.equal(error.name, 'AbortError')
  } finally {
    globalThis.setTimeout = originalSetTimeout
    server.close()
  }
  assert.deepEqual(seen, [11, 12])
  assert.deepEqual(requests.slice(0, 2).map(r => r.after), ['10', '11'])
  assert.equal(requests[0].kinds, 'session.turn_completed')
  assert.equal(requests[0].auth, 'Bearer kext_test')
})

test('authorization failures surface instead of retrying forever', async () => {
  const server = createServer((_req, res) => { res.writeHead(401); res.end('{"error":"unauthorized"}') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new KodeExtension({ api: `http://127.0.0.1:${server.address().port}/api/ext/v1`, token: 'kext_bad' })
  try {
    await assert.rejects(async () => { for await (const _ of client.events()) { /* none */ } }, error => error instanceof KodeApiError && error.status === 401)
    await assert.rejects(client.hello(), error => error instanceof KodeApiError && error.message === 'unauthorized')
  } finally {
    server.close()
  }
})

test('stream.heartbeat and stream.missed control frames update floor and filter stale events', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/api/ext/v1/schema') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ title: 'ProtocolCatalog', definitions: {} }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      `id: 5\nevent: stream.heartbeat\ndata: ${JSON.stringify({ seq: 5, ts: 1000 })}\n\n` +
      `id: 10\nevent: stream.missed\ndata: ${JSON.stringify({ missed_count: 4, snapshot_seq: 10, reason: 'broadcast_lagged' })}\n\n` +
      `id: 9\nevent: session.turn_completed\ndata: ${JSON.stringify({ seq: 9, kind: 'session.turn_completed' })}\n\n` +
      `id: 11\nevent: session.turn_completed\ndata: ${JSON.stringify({ seq: 11, kind: 'session.turn_completed' })}\n\n`,
    )
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new KodeExtension({ api: `http://127.0.0.1:${server.address().port}/api/ext/v1`, token: 'kext_test' })
  const schema = await client.schema()
  assert.equal(schema.title, 'ProtocolCatalog')

  const heartbeats = []
  const missed = []
  const delivered = []
  const controller = new AbortController()
  try {
    for await (const event of client.events({
      after: 0,
      signal: controller.signal,
      onHeartbeat: hb => heartbeats.push(hb),
      onMissed: m => missed.push(m),
    })) {
      delivered.push(event.seq)
      controller.abort()
    }
  } catch (error) {
    assert.equal(error.name, 'AbortError')
  } finally {
    server.close()
  }
  assert.deepEqual(heartbeats, [{ seq: 5, ts: 1000 }])
  assert.equal(missed.length, 1)
  assert.equal(missed[0].snapshot_seq, 10)
  assert.deepEqual(delivered, [11])
})

const sseFrame = (id, event, data) => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`

test('hello() and schema() expose the canonical kode.json/v1 ProtocolHello fields', async () => {
  const hello = {
    protocol: 'kode.json/v1', protocol_generation: 1, protocol_version: 1,
    node_id: 'node-1', server_kind: 'rust-bridge', server_version: '0.1.0',
    features: ['stream.heartbeat', 'stream.missed', 'stream.seq_history', 'protocol_schema'],
    capabilities: ['sessions.read'], event_cursor: 42,
    api_version: 1, extension_id: 'demo', runtimes: { gui: true },
  }
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url === '/api/ext/v1/hello' ? hello : { title: 'ProtocolCatalog', definitions: {} }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const client = new KodeExtension({ api: `http://127.0.0.1:${server.address().port}/api/ext/v1/`, token: 'kext_test' })
    const value = await client.hello()
    assert.equal(value.protocol, 'kode.json/v1')
    assert.equal(value.protocol_version, 1)
    assert.equal(value.protocol_generation, 1)
    assert.equal(value.server_kind, 'rust-bridge')
    assert.equal(value.server_version, '0.1.0')
    assert.equal(value.node_id, 'node-1')
    assert.equal(value.event_cursor, 42)
    assert.deepEqual(value.capabilities, ['sessions.read'])
    assert.ok(value.features.includes('stream.seq_history'))
    assert.equal(value.api_version, 1)
    assert.equal(value.extension_id, 'demo')
    assert.equal(value.runtimes.gui, true)
    assert.equal((await client.schema()).title, 'ProtocolCatalog')
    assert.deepEqual(requests.map(row => row.path), ['/api/ext/v1/hello', '/api/ext/v1/schema'])
    assert.equal(requests[0].auth, 'Bearer kext_test')
  } finally {
    server.close()
  }
})

test('includeControl reports a pruned-floor stream.missed, filters stale seqs and resumes from the heartbeat watermark', async () => {
  const missed = { missed_count: 9, snapshot_seq: 10, reason: 'retention_pruned', active_sessions: [1, 2], snapshot: { sessions: [] } }
  const requests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    requests.push(url.searchParams.get('after'))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (requests.length === 1) {
      res.end(
        sseFrame(10, 'stream.missed', missed) +
        // Late events at or below snapshot_seq must be discarded by the floor.
        sseFrame(9, 'session.turn_completed', { seq: 9, kind: 'session.turn_completed', session_id: 1, payload: {}, ts: 900 }) +
        sseFrame(10, 'session.created', { seq: 10, kind: 'session.created', session_id: 1, payload: {}, ts: 1000 }) +
        sseFrame(11, 'session.turn_completed', { seq: 11, kind: 'session.turn_completed', session_id: 1, payload: {}, ts: 1100 }) +
        sseFrame(12, 'stream.heartbeat', { seq: 12, ts: 2000 }),
      )
    } else {
      res.end(sseFrame(13, 'session.turn_completed', { seq: 13, kind: 'session.turn_completed', session_id: 1, payload: {}, ts: 1300 }))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new KodeExtension({ api: `http://127.0.0.1:${server.address().port}/api/ext/v1`, token: 'kext_test' })
  const controller = new AbortController()
  const seen = [], heartbeats = [], missedPayloads = []
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, _ms, ...args) => originalSetTimeout(fn, 0, ...args)
  try {
    for await (const event of client.events({
      after: 1, includeControl: true, signal: controller.signal,
      onHeartbeat: hb => heartbeats.push(hb), onMissed: m => missedPayloads.push(m),
    })) {
      seen.push(`${event.kind ?? 'event'}:${event.seq}`)
      if (seen.length === 4) controller.abort()
    }
  } catch (error) {
    assert.equal(error.name, 'AbortError')
  } finally {
    globalThis.setTimeout = originalSetTimeout
    server.close()
  }
  assert.deepEqual(seen, ['stream.missed:10', 'session.turn_completed:11', 'stream.heartbeat:12', 'session.turn_completed:13'])
  assert.deepEqual(missedPayloads, [missed])
  assert.equal(missedPayloads[0].reason, 'retention_pruned')
  assert.deepEqual(missedPayloads[0].active_sessions, [1, 2])
  assert.deepEqual(missedPayloads[0].snapshot, { sessions: [] })
  assert.deepEqual(heartbeats, [{ seq: 12, ts: 2000 }])
  assert.deepEqual(requests.slice(0, 2), ['1', '12'])
})
