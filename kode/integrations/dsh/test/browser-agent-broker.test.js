import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createBrowserAgentBroker, isOwnerBrowserSession, registerBrowserAgentApi } from '../src/browser-agent-broker.js'

const session = 'session-first'
const otherSession = 'session-second'
const client = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const otherClient = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
const snapshot = { action: 'snapshot' }

test('a browser command is delivered only to the client watching its own session', async t => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true })
  t.after(() => broker.close())
  const first = broker.poll(session, client)
  const second = broker.poll(otherSession, otherClient)
  assert.throws(() => broker.poll(session, otherClient), { status: 409 })
  assert.throws(() => broker.poll('session-third', client), { status: 409 })
  const result = broker.call({ id: session }, snapshot)
  const { command } = await first
  assert.deepEqual(command.request, snapshot)
  assert.ok(command.expiresAt > Date.now())
  const queued = broker.call({ id: session }, snapshot)
  assert.equal(broker.result(otherSession, otherClient, command.id, { title: 'other session' }), false)
  assert.equal(broker.result(session, otherClient, command.id, { title: 'other client' }), false)
  assert.equal(broker.result(session, client, command.id, { title: 'browser page' }), true)
  assert.deepEqual(await result, { title: 'browser page' })
  assert.equal(broker.result(session, client, command.id, {}), false)
  const next = await broker.poll(session, client)
  assert.equal(broker.result(session, client, next.command.id, { next: true }), true)
  assert.deepEqual(await queued, { next: true })
  broker.release(otherSession, otherClient)
  assert.deepEqual(await second, { command: null })
})

test('disconnect, release, cancellation and deadline clean up commands without replay', async t => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true, pollMs: 8, commandMs: 30, graceMs: 200 })
  t.after(() => broker.close())
  const connection = new AbortController()
  const poll = broker.poll(session, client, connection.signal)
  connection.abort()
  assert.deepEqual(await poll, { command: null })
  await assert.rejects(broker.call({ id: session }, snapshot), { code: 'NO_HOST_BROWSER' })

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
  await broker.poll(session, client)
  broker.release(session, client)
  await assert.rejects(pending, { status: 409 })
  await assert.rejects(broker.call({ id: session }, snapshot), { code: 'NO_HOST_BROWSER' })
})

test('the HTTP bridge admits only DSH owner requests and routes a complete round trip', async t => {
  let handle
  const broker = createBrowserAgentBroker({ isTrusted: () => true, pollMs: 100 })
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
  await assert.rejects(broker.call({ id: session }, snapshot), { code: 'NO_HOST_BROWSER' })
})

test('external WeCom relay bypasses the foreground and uses isolated background routes', async t => {
  const calls = []
  const owner = { header: {}, snapshotEvents: () => [{ type: 'user/message', data: { source: { kind: 'user' } } }] }
  const external = { header: {}, snapshotEvents: () => [{
    type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text: '（chat_id=group）收到' }] },
  }] }
  const child = { header: { origin: 'subagent', parentSession: 'parent' }, snapshotEvents: () => [] }
  assert.equal(isOwnerBrowserSession({ session: child }, () => owner), true)
  assert.equal(isOwnerBrowserSession({ session: child }, () => external), false)
  const broker = createBrowserAgentBroker({
    isTrusted: agent => isOwnerBrowserSession(agent, () => undefined),
    fallbackExecutor: { execute(id, request, { ephemeral }) { calls.push({ id, ephemeral }); return {} } },
  })
  t.after(() => broker.close())
  broker.poll(session, client, undefined, { nonBlocking: true })
  const worker = broker.poll('worker', otherClient, undefined, { scope: 'background' })
  const answer = broker.call({ id: session, session: external }, snapshot)
  const { command } = await worker
  assert.equal(command.sessionId, session)
  assert.equal(command.ephemeral, true)
  assert.equal(broker.poll(session, client, undefined, { nonBlocking: true }).command, null)
  assert.equal(broker.result('worker', otherClient, command.id, undefined, {
    code: 'AUTH_REQUIRED', url: 'https://app.example/?ticket=secret', loginHost: 'bcp.passport.woa.com',
  }), true)
  await assert.rejects(answer, { code: 'AUTH_REQUIRED', url: 'https://app.example/', loginHost: 'bcp.passport.woa.com', message: /需要登录/ })
  broker.release('worker', otherClient)
  await broker.call({ id: session, session: external }, snapshot)
  await broker.call({ id: otherSession, session: owner }, snapshot)
  assert.deepEqual(calls, [{ id: session, ephemeral: true }, { id: otherSession, ephemeral: false }])
})
