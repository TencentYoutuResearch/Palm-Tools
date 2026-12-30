import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createBrowserAgentBroker, DESKTOP_BROWSER_LEASE, OWNER_BROWSER_INPUT, isOwnerBrowserSession, registerBrowserAgentApi } from '../src/browser-agent-broker.js'
import { appendPluginRecord } from '../src/session-store-compat.js'
import { createTestSession } from './session-fixture.js'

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
  await assert.rejects(expired, { code: 'OP_TIMEOUT', status: 504 })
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
  const owner = { header: {}, snapshotEvents: () => [
    { type: OWNER_BROWSER_INPUT, data: { inputId: 'owner-input' } },
    { type: 'user/message', data: { id: 'owner-input', source: { kind: 'user' } } },
    { type: 'user/message', data: { id: 'retry', source: { kind: 'retry' }, content: [] } },
  ] }
  const external = { header: {}, snapshotEvents: () => [{
    type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text: '（chat_id=group）收到' }] },
  }] }
  const child = { header: { origin: 'subagent', parentSession: 'parent' }, snapshotEvents: () => [{ type: 'plugin:kode/bot-runtime', data: { child: true, parent: 'parent' } }] }
  const bot = { ...child, snapshotEvents: () => [{ type: 'plugin:kode/bot-runtime', data: { child: false } }] }
  assert.equal(isOwnerBrowserSession({ session: bot }, () => owner), false)
  assert.equal(isOwnerBrowserSession({ session: child }, () => owner), true)
  assert.equal(isOwnerBrowserSession({ session: child }, () => external), false)
  for (const body of ['（chat_id=）收到消息', 'kode.team/mention：消息', '普通文本']) {
    const unknown = { header: {}, snapshotEvents: () => [
      { type: 'user/message', data: { id: 'unknown', source: { kind: 'user' }, content: [{ type: 'text', text: body }] } },
    ] }
    assert.equal(isOwnerBrowserSession({ session: unknown }, () => undefined), false)
  }
  const broker = createBrowserAgentBroker({
    isTrusted: agent => isOwnerBrowserSession(agent, () => undefined),
    fallbackExecutor: { execute(id, request, { ephemeral }) { calls.push({ id, ephemeral }); return {} } },
  })
  t.after(() => broker.close())
  broker.poll(session, client, undefined, { nonBlocking: true })
  const worker = broker.poll(DESKTOP_BROWSER_LEASE, otherClient, undefined, { scope: 'background' })
  const answer = broker.call({ id: session, session: external }, snapshot)
  const { command } = await worker
  assert.equal(command.sessionId, session)
  assert.equal(command.ephemeral, true)
  assert.equal(command.targetSessionId, session)
  assert.equal(command.leaseSessionId, DESKTOP_BROWSER_LEASE)
  assert.equal(broker.result(DESKTOP_BROWSER_LEASE, otherClient, command.id, {}, undefined, otherSession, 'background'), false)
  assert.equal(broker.poll(session, client, undefined, { nonBlocking: true }).command, null)
  assert.equal(broker.result(DESKTOP_BROWSER_LEASE, otherClient, command.id, undefined, {
    code: 'AUTH_REQUIRED', url: 'https://app.example/?ticket=secret', loginHost: 'bcp.passport.woa.com',
  }), true)
  await assert.rejects(answer, { code: 'AUTH_REQUIRED', url: 'https://app.example/', loginHost: 'bcp.passport.woa.com', message: /需要登录/ })
  broker.release(DESKTOP_BROWSER_LEASE, otherClient)
  await broker.call({ id: session, session: external }, snapshot)
  await broker.call({ id: otherSession, session: owner }, snapshot)
  assert.deepEqual(calls, [{ id: session, ephemeral: true }, { id: otherSession, ephemeral: false }])
})

test('renderer errors preserve actionable Chinese and classify timeouts by action', async t => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true })
  t.after(() => broker.close())
  for (const [action, error, expected] of [
    ['snapshot', '页面已变化，请重新 snapshot。', { message: '页面已变化，请重新 snapshot。' }],
    ['navigate', '无法打开 https://example.test/?token=secret 请重试。', { message: '无法打开 [网址] 请重试。' }],
    ['snapshot', 'signal timed out', { code: 'OP_TIMEOUT' }],
    ['navigate', 'signal timed out', { code: 'NAV_TIMEOUT' }],
  ]) {
    const answer = broker.call({ id: session }, { action })
    const { command } = await broker.poll(session, client)
    broker.result(session, client, command.id, undefined, error)
    await assert.rejects(answer, expected)
  }
})

test('fallback deadline rejects even while the executor unwinds', async t => {
  const broker = createBrowserAgentBroker({
    commandMs: 20,
    fallbackExecutor: { execute: () => new Promise(() => {}) },
  })
  t.after(() => broker.close())
  const clock = setTimeout(() => {}, 1000)
  t.after(() => clearTimeout(clock))
  await assert.rejects(broker.call({ id: session }, snapshot), { code: 'OP_TIMEOUT' })
})

test('structured renderer errors retain only permitted navigation metadata', async t => {
  const broker = createBrowserAgentBroker({ isTrusted: () => true })
  t.after(() => broker.close())
  for (const code of ['FORBIDDEN_ORIGIN', 'INVALID_URL', 'CAPTCHA_REQUIRED', 'NAV_TIMEOUT']) {
    const answer = broker.call({ id: session }, { action: 'navigate' })
    const { command } = await broker.poll(session, client)
    const loginHost = 'login.example.test'
    assert.equal(broker.result(session, client, command.id, undefined, {
      code, loginHost, url: 'https://user:password@example.test/path?token=secret#fragment',
    }), true)
    await assert.rejects(answer, error => {
      assert.equal(error.code, code)
      assert.equal(error.url, 'https://example.test/path')
      assert.equal(error.loginHost, code === 'CAPTCHA_REQUIRED' ? loginHost : undefined)
      return true
    })
  }
})

test('aborting an already delivered command releases the background lease and rejects its late result', async t => {
  const broker = createBrowserAgentBroker({ commandMs: 30000 })
  t.after(() => broker.close())
  const cancel = new AbortController()
  const poll = () => broker.poll(DESKTOP_BROWSER_LEASE, client, undefined, { scope: 'background' })
  const first = broker.call({ id: session }, snapshot, cancel.signal)
  const { command } = await poll()
  cancel.abort()
  await assert.rejects(first, { name: 'AbortError' })
  const second = broker.call({ id: session }, snapshot)
  const next = await poll()
  assert.ok(next.command)
  assert.equal(broker.result(DESKTOP_BROWSER_LEASE, client, command.id, {}), false)
  assert.equal(broker.result(DESKTOP_BROWSER_LEASE, client, next.command.id, { ok: true }), true)
  assert.deepEqual(await second, { ok: true })
})

test('Kode child records establish a parent only when lineage and inputs validate', () => {
  const owner = { header: {}, snapshotEvents: () => [
    { type: OWNER_BROWSER_INPUT, data: { inputId: 'first' } },
    { type: 'user/message', data: { id: 'first', source: { kind: 'user' } } },
  ] }
  const external = { header: {}, snapshotEvents: () => [
    { type: 'user/message', data: { id: 'first', source: { kind: 'agent-message' } } },
  ] }
  const link = (parent, child = true) => ({ type: 'plugin:kode/bot-runtime', data: { parent, child } })
  const check = (events, header = {}) => isOwnerBrowserSession(
    { session: { header, snapshotEvents: () => events } },
    id => ({ owner, external })[id],
  )
  assert.equal(check([link('owner')]), true)
  assert.equal(check([link('external')]), false)
  assert.equal(check([link('missing')]), false)
  assert.equal(check([link('owner', false)]), false)
  assert.equal(check([link(' ')]), false)
  assert.equal(check([link('owner'), link('external')]), false)
  assert.equal(check([link('owner')], { parentSession: 'external', origin: 'subagent' }), false)
  assert.equal(check([link('owner'), { type: 'user/message', data: { id: 'unknown', source: { kind: 'user' } } }]), false)
})

test('verified owner input can navigate through its own foreground lease', async t => {
  const request = { action: 'navigate', url: 'https://app.example/' }
  const agent = { id: session, session: { header: {}, snapshotEvents: () => [
    { type: OWNER_BROWSER_INPUT, data: { inputId: 'verified' } },
    { type: 'user/message', data: { id: 'verified', source: { kind: 'user' } } },
  ] } }
  const broker = createBrowserAgentBroker({
    isTrusted: target => isOwnerBrowserSession(target, () => undefined),
    fallbackExecutor: { execute(_id, _request, { ephemeral }) { return { ephemeral } } },
  })
  t.after(() => broker.close())
  assert.deepEqual(await broker.call(agent, request), { ephemeral: false, visibility: 'background' })
  const receiver = broker.poll(session, client)
  const answer = broker.call(agent, request)
  const { command } = await receiver
  assert.deepEqual(command.request, request)
  assert.equal(command.ephemeral, false)
  assert.equal(broker.result(session, client, command.id, { url: request.url }), true)
  assert.deepEqual(await answer, { url: request.url, visibility: 'foreground' })
  broker.release(session, client)
  assert.deepEqual(await broker.call(agent, request), { ephemeral: false, visibility: 'background' })
})

test('a foreground lease never overrides external provenance, including queued input and ancestors', async t => {
  const input = source => ({ id: 'external', source })
  const ownerInput = { type: 'user/message', data: { id: 'owner', source: { kind: 'user', principal: { kind: 'owner' } } } }
  const local = (events, header = {}) => ({ header, snapshotEvents: () => [ownerInput, ...events] })
  const external = [
    local([], { origin: 'wecom' }),
    ...['[Session message from peer]', '[Kode message title: example]', '（chat_id=group）收到'].map(text =>
      local([{ type: 'user/message', data: { ...input({ kind: 'user' }), content: [{ type: 'text', text }] } }])),
    ...['watch.old-run', 'unknown-rpc'].map(rpcId =>
      local([{ type: 'user/message', data: input({ kind: 'user', rpcId }) }])),
    local([], { source: 'kode-watch' }),
    local([{ type: 'user/message', data: input({ kind: 'wecom' }) }]),
    local([{ type: 'user/message', data: input({ kind: 'kode-watch' }) }]),
    local([{ type: 'user/message', data: input({ kind: 'user', rpcId: 'watch.old-run.in' }) }]),
    local([{ type: 'user/message', data: {
      ...input({ kind: 'user' }), content: [{ type: 'text', text: '[WeCom reply] {}' }],
    } }]),
    local([{ type: 'agent/inbox/spliced', data: { inserted: [input({ kind: 'agent-message', form: 'relay' })] } }]),
    local([{ type: 'plugin:kode/browser-external-input', data: { kind: 'watch' } }]),
    local([{ type: 'plugin:kode/bot-runtime', data: { child: false } }]),
    local([], { parentSession: 'external', origin: 'subagent' }),
  ]
  const broker = createBrowserAgentBroker({
    isTrusted: agent => isOwnerBrowserSession(agent, () => external[0]),
    fallbackExecutor: { execute(_id, _request, { ephemeral }) { return { ephemeral } } },
    commandMs: 100,
  })
  t.after(() => broker.close())
  broker.poll(session, client, undefined, { nonBlocking: true })
  for (const record of external) {
    const agent = { id: session, session: record }
    assert.equal(isOwnerBrowserSession(agent, () => external[0], { foreground: true }), false)
    assert.deepEqual(await broker.call(agent, snapshot), { ephemeral: true })
    assert.equal(broker.poll(session, client, undefined, { nonBlocking: true }).command, null)
  }
})

test('the CLI handoff accepts only the active trusted foreground command and falls back when CLI is unavailable', async t => {
  const calls = []
  const broker = createBrowserAgentBroker({
    isTrusted: agent => agent.trusted,
    browserUse: async (...args) => { calls.push(args) },
  })
  t.after(() => broker.close())
  const request = { action: 'type', text: 'hello' }
  const endpoint = { wsUrl: 'ws://127.0.0.1:4444/capability', targetId: 'one' }
  const poll = broker.poll(session, client)
  const result = broker.call({ id: session, trusted: true }, request)
  const { command } = await poll
  assert.equal(command.browserUse, true)
  assert.equal(await broker.useBrowserCli(session, otherClient, command.id, endpoint), undefined)
  assert.equal(await broker.useBrowserCli(session, client, command.id, endpoint), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][2].wsUrl, endpoint.wsUrl)
  assert.equal(broker.result(session, client, command.id, { ok: true }), true)
  assert.deepEqual(await result, { ok: true })
  assert.equal(calls[0][2].signal.aborted, true)

  const background = broker.poll(DESKTOP_BROWSER_LEASE, otherClient, undefined, { scope: 'background' })
  const ephemeral = broker.call({ id: session, trusted: false }, request)
  const isolated = (await background).command
  assert.equal(isolated.ephemeral, true)
  assert.equal(isolated.browserUse, undefined)
  assert.equal(await broker.useBrowserCli(session, client, isolated.id, endpoint), undefined)
  assert.equal(await broker.useBrowserCli(DESKTOP_BROWSER_LEASE, otherClient, isolated.id, endpoint), undefined)
  assert.equal(calls.length, 1)
  assert.equal(broker.result(DESKTOP_BROWSER_LEASE, otherClient, isolated.id, { ok: true }), true)
  assert.deepEqual(await ephemeral, { ok: true })
})

test('auth-resume wakes trusted owner child sessions idempotently, preserves owner trust, and fails closed on untrusted sessions', async t => {
  const ownerSession = createTestSession('partner-main', [])
  appendPluginRecord(ownerSession, OWNER_BROWSER_INPUT, { inputId: 'initial-owner' })
  ownerSession.append('user/message', {
    id: 'initial-owner',
    role: 'user',
    source: { kind: 'user', rpcId: 'initial-owner' },
    content: [{ type: 'text', text: 'start' }],
  }, { surfaceOp: 'append' })

  const childBase = createTestSession('child-trusted', [])
  const childSession = createTestSession('child-trusted', [], {
    ...childBase.header,
    origin: 'subagent',
    parentSession: 'partner-main',
  })
  appendPluginRecord(childSession, 'plugin:kode/bot-runtime', {
    child: true,
    parent: 'partner-main',
    botId: 'bot-kit',
  })

  const untrustedSession = createTestSession('child-untrusted', [])
  untrustedSession.append('user/message', {
    id: 'wecom-1',
    role: 'user',
    source: { kind: 'agent-message', form: 'relay' },
    content: [{ type: 'text', text: 'external message' }],
  }, { surfaceOp: 'append' })
  const agents = new Map([
    ['child-trusted', { id: 'child-trusted', session: childSession }],
    ['child-untrusted', { id: 'child-untrusted', session: untrustedSession }],
  ])
  const sessions = new Map([['partner-main', ownerSession], ['child-trusted', childSession], ['child-untrusted', untrustedSession]])
  let failNextPrompt = false
  const prompted = []
  const sessionController = {
    async resolveAgent(id) {
      const agent = agents.get(id)
      return agent ? { agent } : { error: { message: '会话不存在' } }
    },
    async prompt(request) {
      prompted.push(request)
      if (failNextPrompt) {
        failNextPrompt = false
        throw new Error('temporary failure')
      }
      const target = sessions.get(request.sessionId)
      target.append('user/message', {
        id: `msg-${request.requestId}`,
        role: 'user',
        source: { kind: 'user', rpcId: request.requestId },
        content: request.content,
      }, { surfaceOp: 'append' })
      return { accepted: true }
    },
  }
  const broker = createBrowserAgentBroker({
    isTrusted: agent => isOwnerBrowserSession(agent, id => sessions.get(id)),
  })
  let handle
  registerBrowserAgentApi({
    get: name => name === 'sessionController' ? sessionController : undefined,
    webServer: { register(route) { handle = route.handler; return () => {} } },
    connection: { admit: req => ({ peer: { principal: { kind: req.headers.authorization === 'Bearer test-owner' ? 'owner' : 'agent' } } }) },
  }, broker)
  const server = createServer(handle)
  server.listen(0, '127.0.0.1')
  t.after(() => { broker.close(); server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/api/kode/browser-agent`
  const post = (body, headers = {}) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-kode-browser-agent': '1', authorization: 'Bearer test-owner', ...headers },
    body: JSON.stringify(body),
  })

  // 1. Untrusted/ephemeral session is rejected 403 fail-closed without recording OWNER_BROWSER_INPUT
  const denied = await post({
    action: 'auth-resume',
    sessionId: 'partner-main',
    targetSessionId: 'child-untrusted',
    idempotencyKey: 'partner-auth:child-untrusted:1',
    code: 'AUTH_REQUIRED',
    loginHost: 'sso.example.com',
  })
  assert.equal(denied.status, 403)
  assert.equal(prompted.length, 0)
  assert.equal(untrustedSession.snapshotEvents().some(e => e.type === OWNER_BROWSER_INPUT), false)

  // 2. Non-owner caller is rejected 403
  assert.equal((await post({
    action: 'auth-resume',
    sessionId: 'partner-main',
    targetSessionId: 'child-trusted',
    idempotencyKey: 'partner-auth:child-trusted:1',
  }, { authorization: 'Bearer guest' })).status, 403)

  // 3. Invalid idempotencyKey is rejected 400
  assert.equal((await post({
    action: 'auth-resume',
    sessionId: 'partner-main',
    targetSessionId: 'child-trusted',
    idempotencyKey: 'bad',
  })).status, 400)

  // 4. Prompt failure returns 502 and allows clean retry with the SAME idempotencyKey
  failNextPrompt = true
  const failed = await post({
    action: 'auth-resume',
    sessionId: 'partner-main',
    targetSessionId: 'child-trusted',
    idempotencyKey: 'partner-auth:child-trusted:retryable',
    code: 'AUTH_REQUIRED',
    loginHost: 'sso.example.com',
  })
  assert.equal(failed.status, 502)
  assert.equal(prompted.length, 1)

  const retried = await post({
    action: 'auth-resume',
    sessionId: 'partner-main',
    targetSessionId: 'child-trusted',
    idempotencyKey: 'partner-auth:child-trusted:retryable',
    code: 'AUTH_REQUIRED',
    loginHost: 'sso.example.com',
  })
  assert.equal(retried.status, 200)
  assert.deepEqual(await retried.json(), { ok: true, deduplicated: false })
  assert.equal(prompted.length, 2)
  assert.match(prompted[1].content[0].text, /sso\.example\.com.*登录授权/)
  // Crucially, the woken child session remains a trusted owner browser session!
  assert.equal(await broker.isTrusted(agents.get('child-trusted')), true)

  // 5. Repeated request with same idempotencyKey deduplicates without re-prompting
  const dup = await post({
    action: 'auth-resume',
    sessionId: 'partner-main',
    targetSessionId: 'child-trusted',
    idempotencyKey: 'partner-auth:child-trusted:retryable',
    code: 'AUTH_REQUIRED',
    loginHost: 'sso.example.com',
  })
  assert.equal(dup.status, 200)
  assert.deepEqual(await dup.json(), { ok: true, deduplicated: true })
  assert.equal(prompted.length, 2)
})
