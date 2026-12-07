import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createBrowserAgentBroker, registerBrowserAgentApi } from '../src/browser-agent-broker.js'

const session = 'session-first'
const otherSession = 'session-second'
const client = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const otherClient = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const snapshot = { action: 'snapshot' }

test('a browser command is delivered only to the client watching its own session', async t => {
  const broker = createBrowserAgentBroker()
  t.after(() => broker.close())
  const first = broker.poll(session, client)
  const second = broker.poll(otherSession, otherClient)
  assert.throws(() => broker.poll(session, otherClient), { status: 409 })
  assert.throws(() => broker.poll('session-third', client), { status: 409 })
  const result = broker.call({ id: session }, snapshot)
  const { command } = await first
  assert.deepEqual(command.request, snapshot)
  assert.ok(command.expiresAt > Date.now())
  assert.throws(() => broker.call({ id: session }, snapshot), { status: 409 })
  assert.equal(broker.result(otherSession, otherClient, command.id, { title: 'other session' }), false)
  assert.equal(broker.result(session, otherClient, command.id, { title: 'other client' }), false)
  assert.equal(broker.result(session, client, command.id, { title: 'browser page' }), true)
  assert.deepEqual(await result, { title: 'browser page' })
  assert.equal(broker.result(session, client, command.id, {}), false)
  broker.release(otherSession, otherClient)
  assert.deepEqual(await second, { command: null })
})

test('disconnect, release, cancellation and deadline clean up commands without replay', async t => {
  const broker = createBrowserAgentBroker({ pollMs: 8, commandMs: 30, graceMs: 200 })
  t.after(() => broker.close())
  const connection = new AbortController()
  const poll = broker.poll(session, client, connection.signal)
  connection.abort()
  assert.deepEqual(await poll, { command: null })
  assert.throws(() => broker.call({ id: session }, snapshot), { status: 409 })

  assert.deepEqual(await broker.poll(session, client), { command: null })
  const action = new AbortController()
  const cancelled = broker.call({ id: session }, snapshot, action.signal)
  action.abort(new Error('turn stopped'))
  await assert.rejects(cancelled, /turn stopped/)
  assert.deepEqual(await broker.poll(session, client), { command: null })

  const expired = broker.call({ id: session }, snapshot)
  const { command } = await broker.poll(session, client)
  await assert.rejects(expired, { status: 504 })
  assert.equal(broker.result(session, client, command.id, {}), false)
  const pending = broker.call({ id: session }, snapshot)
  broker.release(session, client)
  await assert.rejects(pending, { status: 409 })
  assert.throws(() => broker.call({ id: session }, snapshot), { status: 409 })
})

test('the HTTP bridge admits only DSH owner requests and routes a complete round trip', async t => {
  let handle
  const broker = createBrowserAgentBroker({ pollMs: 100 })
  let watching
  const listener = new Promise(resolve => { watching = resolve })
  const serve = { ...broker, poll(...args) { const reply = broker.poll(...args); watching(); return reply } }
  registerBrowserAgentApi({
    webServer: { register(route) { assert.equal(route.path, '/api/kode/browser-agent'); handle = route.handler; return () => {} } },
    connection: { admit: req => ({ peer: { principal: { kind: req.headers.authorization === 'Bearer test-owner' ? 'owner' : 'agent' } } }) },
  }, serve)
  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  t.after(() => { broker.close(); server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/api/kode/browser-agent`
  const post = (value, headers) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-kode-browser-agent': '1', authorization: 'Bearer test-owner', ...headers },
    body: JSON.stringify({ sessionId: session, clientId: client, ...value }),
  })
  assert.equal((await post({ action: 'poll' }, { authorization: 'Bearer untrusted' })).status, 403)
  assert.equal((await post({ action: 'poll' }, { 'x-kode-browser-agent': '0' })).status, 403)
  assert.equal((await post({ action: 'poll' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post({ action: 'poll', sessionId: '../foreign' })).status, 400)
  const receiver = post({ action: 'poll' })
  await listener
  const answer = broker.call({ id: session }, snapshot)
  const { command } = await (await receiver).json()
  assert.equal((await post({ action: 'result', id: command.id, clientId: otherClient, result: {} })).status, 409)
  assert.equal((await post({ action: 'result', id: command.id, result: {}, error: 'both' })).status, 400)
  assert.equal((await post({ action: 'result', id: command.id, result: { title: 'DSH browser' } })).status, 200)
  assert.deepEqual(await answer, { title: 'DSH browser' })
  assert.equal((await post({ action: 'release' })).status, 200)
  assert.throws(() => broker.call({ id: session }, snapshot), { status: 409 })
})
