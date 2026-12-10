/** P0.3 cross-end three-cursor ledger (`news / seen / noted`) on the DSH Host. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { advanceSessionCursor, getSessionCursor, registerSharedSessionApi } from '../src/shared-session-api.js'

const cursorState = {
  node_id: 'node-1', session_id: '42', news: 12, seen: 7, noted: 5,
  unread: 5, unnoted: 7, retention_floor: 5,
}

/** Records backend.call(path, body, signal) like BackendClient does. */
function backendWith(result) {
  const calls = []
  return { calls, call: async (...args) => { calls.push(args); return result ?? cursorState } }
}

function loggerWithDebug() {
  const debug = []
  return { debug, logger: { debug: (...args) => debug.push(args) } }
}

function harness(backend, logger) {
  const route = registerSharedSessionApi({ webServer: { register: r => r }, logger }, backend)
  const res = () => Object.assign(new EventEmitter(), { setHeader() {}, end(value) { this.value = JSON.parse(value) } })
  return {
    get: async (url, kind = 'owner') => {
      const response = res()
      await route.handler({ method: 'GET', url, headers: {} }, response, { principal: { kind } })
      return response
    },
    post: async (input, kind = 'owner') => {
      const response = res()
      const req = {
        method: 'POST', url: '/api/kode/shared-session', headers: { 'content-type': 'application/json' },
        async *[Symbol.asyncIterator]() { yield JSON.stringify(input) },
      }
      await route.handler(req, response, { principal: { kind } })
      return response
    },
  }
}

test('getSessionCursor issues a GET (undefined body) to the shared cursor endpoint', async () => {
  const backend = backendWith()
  const state = await getSessionCursor('42', backend)
  assert.deepEqual(state, cursorState)
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0][0], '/api/v1/messaging/sessions/42/cursor')
  assert.equal(backend.calls[0][1], undefined, 'BackendClient.call treats an undefined body as GET')
})

test('advanceSessionCursor posts only the supplied seq cursors, verbatim', async () => {
  const backend = backendWith()
  const { debug, logger } = loggerWithDebug()
  await advanceSessionCursor('42', { seen: 9007199254740000, noted: 3 }, backend, logger)
  assert.deepEqual(backend.calls[0], [
    '/api/v1/messaging/sessions/42/cursor', { seen: 9007199254740000, noted: 3 },
  ])
  await advanceSessionCursor('42', { seen: 0 }, backend, logger)
  assert.deepEqual(backend.calls[1][1], { seen: 0 }, 'seq 0 is a valid monotonic floor')
  await advanceSessionCursor('42', { noted: 8 }, backend, logger)
  assert.deepEqual(backend.calls[2][1], { noted: 8 })
  assert.equal(debug.length, 0, 'a healthy Host never logs the legacy fallback')
})

test('session ids are encoded into the path segment and never smuggle a query', async () => {
  const backend = backendWith()
  await getSessionCursor('session/a b?x=1', backend)
  assert.equal(backend.calls[0][0], '/api/v1/messaging/sessions/session%2Fa%20b%3Fx%3D1/cursor')
  await getSessionCursor(42, backend)
  assert.equal(backend.calls[1][0], '/api/v1/messaging/sessions/42/cursor')
  await assert.rejects(getSessionCursor('', backend), /Session identity required/)
})

test('advanceSessionCursor rejects missing or unsafe seq cursors before any request', async () => {
  const backend = backendWith()
  await assert.rejects(advanceSessionCursor('42', {}, backend), /at least one of seen or noted/)
  for (const value of [-1, 1.5, '7', 9007199254740992, null]) {
    await assert.rejects(advanceSessionCursor('42', { seen: value }, backend), /Invalid seen cursor/)
    await assert.rejects(advanceSessionCursor('42', { noted: value }, backend), /Invalid noted cursor/)
  }
  assert.equal(backend.calls.length, 0)
})

test('404 on an old Host silently degrades to null with a debug observation marker', async () => {
  const { debug, logger } = loggerWithDebug()
  const missing = { call: async () => { throw Object.assign(new Error('HTTP 404'), { status: 404 }) } }
  assert.equal(await getSessionCursor('42', missing, logger), null)
  assert.equal(await advanceSessionCursor('42', { seen: 7 }, missing, logger), null)
  assert.equal(debug.length, 2)
  assert.ok(debug.every(row => String(row[0]).includes('legacy_fallback = "dsh.cursor.unavailable"')))
})

test('non-404 backend errors keep propagating', async () => {
  const failing = { call: async () => { throw Object.assign(new Error('kode backend (403)'), { status: 403 }) } }
  await assert.rejects(getSessionCursor('42', failing), /403/)
  await assert.rejects(advanceSessionCursor('42', { noted: 1 }, failing), /403/)
})

test('owner-only shared-session route exposes GET cursor and POST cursor advance', async () => {
  const backend = backendWith()
  const { debug, logger } = loggerWithDebug()
  const route = harness(backend, logger)
  const read = await route.get('/api/kode/shared-session?cursor=42')
  assert.equal(read.statusCode, 200)
  assert.deepEqual(read.value, cursorState)
  assert.equal(backend.calls[0][0], '/api/v1/messaging/sessions/42/cursor')
  assert.equal(backend.calls[0][1], undefined)

  const advanced = await route.post({ kind: 'cursor', session_id: '42', seen: 11, noted: 9 })
  assert.equal(advanced.statusCode, 200)
  assert.deepEqual(advanced.value, cursorState)
  assert.deepEqual(backend.calls[1][1], { seen: 11, noted: 9 })

  assert.equal((await route.get('/api/kode/shared-session?cursor=42', 'guest')).statusCode, 403)
  assert.equal((await route.post({ kind: 'cursor', session_id: '42', seen: 11 }, 'guest')).statusCode, 403)
  const invalid = await route.post({ kind: 'cursor', session_id: '42' })
  assert.equal(invalid.statusCode, 400)
  assert.deepEqual(invalid.value, { error: 'at least one of seen or noted is required' })
  assert.equal(backend.calls.length, 2, 'guest calls and invalid input never touch the backend')
  assert.equal(debug.length, 0)
})

test('legacy 404 on the owner route answers 200 null instead of blocking the UI', async () => {
  const missing = { call: async () => { throw Object.assign(new Error('HTTP 404'), { status: 404 }) } }
  const { debug, logger } = loggerWithDebug()
  const route = harness(missing, logger)
  assert.equal((await route.get('/api/kode/shared-session?cursor=42')).value, null)
  assert.equal((await route.post({ kind: 'cursor', session_id: '42', noted: 4 })).value, null)
  assert.ok(debug.every(row => String(row[0]).includes('legacy_fallback = "dsh.cursor.unavailable"')))
})

test('existing after_seq history forwarding is unchanged by the cursor branches', async () => {
  const backend = backendWith({ events: [] })
  const route = harness(backend)
  assert.equal((await route.get('/api/kode/shared-session?id=42&from=5&wait_ms=200&after_seq=77')).statusCode, 200)
  assert.equal(backend.calls[0][0], '/api/v1/messaging/runtime/history?id=42&from=5&wait_ms=200&after_seq=77')
})
