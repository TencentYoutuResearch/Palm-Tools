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
