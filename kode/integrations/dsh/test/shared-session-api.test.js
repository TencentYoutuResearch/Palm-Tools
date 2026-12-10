import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerSharedSessionApi } from '../src/shared-session-api.js'
test('owner shared-session deltas forward the cursor and bounded wait, never admit a guest', async () => {
  const calls = [], backend = { call: async (...args) => { calls.push(args); return { events: [] } } }
  const route = registerSharedSessionApi({ webServer: { register: route => route } }, backend)
  const get = async (url, kind = 'owner') => {
    const res = Object.assign(new EventEmitter(), { setHeader() {}, end(value) { this.value = JSON.parse(value) } })
    await route.handler({ method: 'GET', url }, res, { principal: { kind } })
    return res
  }
  assert.equal((await get('/api/kode/shared-session?id=42&from=123&wait_ms=10000')).statusCode, 200)
  assert.equal(calls[0][0], '/api/v1/messaging/runtime/history?id=42&from=123&wait_ms=10000')
  assert.equal((await get('/api/kode/shared-session?id=42&wait_ms=10001')).statusCode, 400)
  assert.equal((await get('/api/kode/shared-session?id=42&from=-1')).statusCode, 400)
  assert.equal((await get('/api/kode/shared-session?id=42', 'guest')).statusCode, 403)
  assert.equal(calls.length, 1)
})

test('owner shared-session forwards an exclusive after_seq cursor only when supplied', async () => {
  const calls = [], backend = { call: async (...args) => { calls.push(args); return { events: [] } } }
  const route = registerSharedSessionApi({ webServer: { register: route => route } }, backend)
  const get = async url => {
    const res = Object.assign(new EventEmitter(), { setHeader() {}, end(value) { this.value = JSON.parse(value) } })
    await route.handler({ method: 'GET', url }, res, { principal: { kind: 'owner' } })
    return res
  }
  assert.equal((await get('/api/kode/shared-session?id=42&from=123&wait_ms=10000&after_seq=77')).statusCode, 200)
  assert.equal(calls[0][0], '/api/v1/messaging/runtime/history?id=42&from=123&wait_ms=10000&after_seq=77')
  assert.equal((await get('/api/kode/shared-session?id=42&after_seq=0')).statusCode, 200)
  assert.equal(calls[1][0], '/api/v1/messaging/runtime/history?id=42&after_seq=0')
  // Legacy URL stays byte-for-byte identical when the new cursor is absent.
  assert.equal((await get('/api/kode/shared-session?id=42')).statusCode, 200)
  assert.equal(calls[2][0], '/api/v1/messaging/runtime/history?id=42')
  assert.equal((await get('/api/kode/shared-session?id=42&from=5&wait_ms=200')).statusCode, 200)
  assert.equal(calls[3][0], '/api/v1/messaging/runtime/history?id=42&from=5&wait_ms=200')
  assert.equal(calls.length, 4)
})

test('owner shared-session rejects unsafe or negative after_seq cursors', async () => {
  const calls = [], backend = { call: async (...args) => { calls.push(args); return { events: [] } } }
  const route = registerSharedSessionApi({ webServer: { register: route => route } }, backend)
  const get = async url => {
    const res = Object.assign(new EventEmitter(), { setHeader() {}, end(value) { this.value = JSON.parse(value) } })
    await route.handler({ method: 'GET', url }, res, { principal: { kind: 'owner' } })
    return res
  }
  for (const value of ['-1', 'abc', '1.5', '9007199254740992', '', ' ']) {
    const res = await get(`/api/kode/shared-session?id=42&after_seq=${encodeURIComponent(value)}`)
    assert.equal(res.statusCode, 400, `after_seq=${value} must be rejected`)
    assert.deepEqual(res.value, { error: 'Invalid history seq cursor' })
  }
  assert.equal(calls.length, 0)
})
