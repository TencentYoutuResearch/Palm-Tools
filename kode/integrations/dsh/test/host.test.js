import { validate } from '../../../contracts/validate.mjs'
/** Test the host against a real Rust backend: KODE_TEST_BACKEND_URL / KODE_TEST_TOKEN_FILE. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { apply } from '../src/host.js'
import { compactSessionCatalog, filterSessionDirectory } from '../src/session-search.js'
import { BackendClient } from '../src/backend-client.js'
import { deliveryInputId } from '../src/delivery-tracker.js'
import { RuntimeBridge } from '../src/runtime-bridge.js'
const url = process.env.KODE_TEST_BACKEND_URL
const tokenFile = process.env.KODE_TEST_TOKEN_FILE

async function waitFor(predicate, label) {
  const deadline = performance.now() + 4000
  while (!await predicate()) {
    assert.ok(performance.now() < deadline, label)
    await delay(5)
  }
}

test('dsh host registers scoped tools, persists inbox before receipt and delivers replies', { skip: !url || !tokenFile }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-host-'))
  const listeners = new Map(), disposers = [], tools = new Map(), received = [], events = []
  const originalCall = BackendClient.prototype.call
  let releaseRecovery
  let flushed = false
  let assignedAddress
  let localCreates = 0
  let roles = [{ id: 'fixture-review', name: 'Review', description: 'Review changes', profileId: 'fixture', agent: 'Fixture' }]
  const id = `dsh-test-${randomUUID()}`
  const agent = { id, session: { header: { title: 'Implementation session' }, snapshotEvents: offset => events.filter(event => event.seq >= offset) }, followup: message => { received.push(message); events.push({ seq: events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: received.length - 1, removedCount: 0, inserted: [message] } }) }, ctx: {
    get: () => undefined,
    tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    parallel: async () => { flushed = true },
  } }
  // This fixture models an agent that cannot retract accepted inputs.
  const ctx = { agents: { list: () => [agent], get: target => target === id ? agent : undefined },
    logger: { warn() {} }, on: (event, callback) => { listeners.set(event, callback); return () => listeners.delete(event) },
    effect: callback => { const dispose = callback(); disposers.push(dispose) }, inject() {},
    get: name => name === 'kodeSessionCreator' ? { catalog: async () => roles, create: async ({ title }) => { localCreates++; return { title, address: assignedAddress } } } : undefined,
  }
  try {
    await apply(ctx, { url, tokenFile, stateFile: join(root, 'state.json'), pollMs: 20, resumeInactive: false })
    const browser = tools.get('kode_browser')
    assert.equal(browser.parameters.properties.action.type, 'string')
    await assert.rejects(browser.execute({ action: 'snapshot' }, { agent }), /在 DSH 前台打开当前会话/)
    await assert.rejects(browser.execute({ action: 'snapshot' }, { agent: {} }), /another conversation/)
    const admin = new BackendClient(url, (await readFile(tokenFile, 'utf8')).trim())
    const creationSchema = tools.get('kode_sessions_create').parameters
    assert.match(creationSchema.properties.role_id.description, /fixture-review/)
    assert.equal(creationSchema.properties.reasoning_effort.type, 'string')
    assert.equal(creationSchema.properties.model.type, 'string')
    assert.ok(!creationSchema.required.includes('model'))
    assert.match(creationSchema.properties.title.description, /20–32 columns/)
    assert.match(creationSchema.properties.title.description, /kode_sessions_list/)
    const directory = await tools.get('kode_sessions_list').execute({}, { agent })
    assert.deepEqual(directory.delegationRoles, roles)
    const catalog = await tools.get('kode_sessions_list').execute({ view: 'catalog' }, { agent })
    assert.deepEqual(validate('sessions-list-catalog', catalog), { ok: true, errors: [] })
    roles = []
    assert.deepEqual((await tools.get('kode_sessions_list').execute({}, { agent })).delegationRoles, [])
    const own = directory.sessions.find(s => s.address.session_id === id)
    assert.equal(own.runtime, 'dsh')
    assert.equal(own.title, 'Implementation session')
    assert.equal(directory.sessionNaming.maxWords, 8)
    assert.match(directory.sessionNaming.prompt, /Feat.*Bug.*MR/)
    const namingPath = '/api/v1/messaging/integrations'
    const customPrompt = '用中文概括任务。\n评审名称以 Review- 开头。'
    try {
      await admin.call(namingPath, { session_naming_prompt: ` ${customPrompt} ` })
      await assert.rejects(admin.call(namingPath, { session_naming_prompt: '规'.repeat(2001) }), /2000/)
      const fresh = await tools.get('kode_sessions_list').execute({}, { agent })
      assert.deepEqual(fresh.sessionNaming, { ...directory.sessionNaming, prompt: customPrompt })
    } finally {
      await admin.call(namingPath, { session_naming_prompt: '' })
    }
    assert.deepEqual((await tools.get('kode_sessions_list').execute({}, { agent })).sessionNaming, directory.sessionNaming)
    agent.session.header.title = 'Renamed implementation session'
    const renamedUntil = Date.now() + 3000
    while (true) {
      const updated = await tools.get('kode_sessions_list').execute({}, { agent })
      if (updated.sessions.find(s => s.address.session_id === id)?.title === 'Renamed implementation session') break
      assert.ok(Date.now() < renamedUntil, 'title updates must reach the shared directory')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const other = await admin.call('/api/v1/messaging/sessions', { session_id: `peer-${randomUUID()}`, title: 'Reviewer', runtime: 'external' })
    const peer = admin.forSession(other.owner_token)
    assignedAddress = other.session.address
    const create = tools.get('kode_sessions_create')
    const taskRequest = { title: 'Fix the task', intent: 'bug', task: 'Review', task_id: 'task-missing', idempotency_key: randomUUID() }
    let paCaller = false
    let supportsTaskId = false
    let bridgeAttempts = 0
    BackendClient.prototype.call = async function (path, body, signal) {
      if (paCaller && path.includes('/session-tools/catalog')) return { isPaCaller: true, delegationRoles: [{ id: 'worker' }] }
      if (paCaller && path.endsWith('/session-tools')) return { tools: [{ name: 'kode_sessions_create', inputSchema: { properties: { role_id: {} } } }] }
      if (paCaller && path.endsWith('/session-tools/call')) throw new Error('PA bridge denied worker')
      if (path.endsWith('/session-tools')) {
        return { tools: [{ name: 'kode_sessions_create', inputSchema: {
          properties: supportsTaskId ? { task_id: { type: 'string' } } : {},
        } }] }
      }
      if (path.endsWith('/session-tools/call') && body?.name === 'kode_sessions_create') {
        bridgeAttempts++
        assert.equal(body.caller_session, id)
        assert.equal(body.arguments.runtime, 'dsh')
        assert.equal(body.arguments.intent, 'bug')
        assert.equal(body.arguments.task_id, taskRequest.task_id)
        assert.equal(body.arguments.idempotency_key, taskRequest.idempotency_key)
        throw Object.assign(new Error('task not found'), { status: 404 })
      }
      return originalCall.call(this, path, body, signal)
    }
    try {
      await assert.rejects(create.execute(taskRequest, { agent }), /Update the shared Kode backend/)
      supportsTaskId = true
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(create.execute(taskRequest, { agent }), /task not found/)
      }
      assert.equal(bridgeAttempts, 2)
      paCaller = true
      for (const target of [{ agent: 'raw' }, { role_id: 'worker' }]) {
        await assert.rejects(create.execute({ title: 'Review', task: 'Review', idempotency_key: randomUUID(), ...target }, { agent }), /PA bridge denied worker/)
      }
      paCaller = false
      assert.equal(localCreates, 0)
    } finally {
      BackendClient.prototype.call = originalCall
    }
    const assignment = { title: `Feat-${'𐐀'.repeat(90)}`, task: 'Review the fixture', idempotency_key: randomUUID() }
    const created = await create.execute(assignment, { agent })
    assert.equal(created.assignment.title, `Feat-${'𐐀'.repeat(75)}`)
    assert.equal(created.assignment.content, assignment.task)
    assert.equal((await create.execute(assignment, { agent })).assignment.id, created.assignment.id)
    const claimed = await peer.call(`/api/v1/messaging/sessions/${assignedAddress.session_id}/claim`, {})
    assert.equal(claimed.messages.length, 1)
    assert.equal(claimed.messages[0].title, created.assignment.title)
    const message = await peer.call('/api/v1/messaging/messages', { target: own.address, content: 'Please review the fixture', idempotency_key: randomUUID() })
    const deadline = Date.now() + 4000
    let settled
    do {
      settled = await admin.call(`/api/v1/messaging/messages/${message.id}`)
      if (settled.status === 'accepted') break
      await new Promise(resolve => setTimeout(resolve, 20))
    } while (Date.now() < deadline)
    assert.equal(settled.status, 'accepted')
    assert.equal(flushed, true)
    assert.equal(received.length, 1)
    assert.match(received[0].content[0].text, /Please review/)
    await assert.rejects(tools.get('kode_sessions_cancel_input').execute({ message_id: message.id }, { agent }), /foreign session/)
    let recoveryBlocked = false
    BackendClient.prototype.call = async function (path, body, signal) {
      if (path.startsWith(`/api/v1/messaging/sessions/${id}/deliveries`)) {
        recoveryBlocked = true
        await new Promise(resolve => { releaseRecovery = resolve })
      }
      return originalCall.call(this, path, body, signal)
    }
    const recoveryUntil = Date.now() + 3000
    while (!recoveryBlocked) {
      assert.ok(Date.now() < recoveryUntil)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await peer.call(`/api/v1/messaging/messages/${message.id}/cancellation`, {})
    let cancellation
    const cancelUntil = Date.now() + 3000
    do {
      cancellation = await tools.get('kode_sessions_cancellation_status').execute({ message_id: message.id }, { agent })
      if (cancellation.cancellation?.state !== 'requested') break
      await new Promise(resolve => setTimeout(resolve, 20))
    } while (Date.now() < cancelUntil)
    assert.equal(cancellation.cancellation.state, 'cancel_unconfirmed')
    assert.equal(cancellation.cancellation.reason, 'runtime_unsupported')
    assert.equal(received.length, 1)
    BackendClient.prototype.call = originalCall
    releaseRecovery()
    const reply = await tools.get('kode_sessions_send').execute({ ...other.session.address, content: 'Review completed', idempotency_key: randomUUID(), in_reply_to: message.id }, { agent })
    assert.deepEqual(validate('sessions-send', reply), { ok: true, errors: [] })
    assert.equal(reply.message.source.session_id, id)
    assert.equal(reply.message.in_reply_to, message.id)
    const cursor = (await tools.get('kode_sessions_read').execute({ after: 0 }, { agent })).cursor
    const completed = await peer.call('/api/v1/messaging/messages', { target: own.address, content: 'Final peer result', idempotency_key: randomUUID(), in_reply_to: reply.message.id })
    const readUntil = Date.now() + 3000
    while (true) {
      const result = await tools.get('kode_sessions_read').execute({ after: cursor }, { agent })
      if (result.events.some(event => event.message.id === completed.id)) break
      assert.ok(Date.now() < readUntil)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.ok(!received.some(input => input.content[0].text.includes('Final peer result')), 'a reply read in this turn must not queue a duplicate automatic turn')
    await assert.rejects(tools.get('kode_sessions_send').execute({}, { agent: {} }), /foreign agent/)
    const longText = '🦊中a'.repeat(5000)
    const large = await peer.call('/api/v1/messaging/messages', { target: own.address, content: longText, in_reply_to: reply.message.id, idempotency_key: randomUUID() })
    let pageCursor = 0, preview
    for (let attempt = 0; attempt < 30 && !preview; attempt++) {
      const page = await tools.get('kode_sessions_read').execute({ after: pageCursor }, { agent })
      preview = page.events.find(e => e.message.id === large.id)?.message
      pageCursor = page.cursor
    }
    assert.equal(preview.content_truncated, true)
    let restored = preview.content, next = preview.continuation.offset
    while (next !== null) {
      const page = await tools.get('kode_sessions_message_read').execute({ message_id: large.id, offset: next }, { agent })
      restored += page.content; next = page.next
    }
    assert.equal(restored, longText)
    const inboxUntil = Date.now() + 3000
    while (!received.some(row => row.content[0].text.includes(large.id))) {
      assert.ok(Date.now() < inboxUntil); await new Promise(resolve => setTimeout(resolve, 20))
    }
    const relayed = received.find(row => row.content[0].text.includes(large.id)).content[0].text
    assert.ok(relayed.includes('Message preview'))
    assert.ok(Buffer.byteLength(JSON.stringify(received.find(row => row.content[0].text.includes(large.id)))) <= 8192)
    assert.ok(Number(/offset=(\d+);/.exec(relayed)[1]) < 4096)
    assert.ok(!relayed.includes(longText))
    const tokenState = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
    assert.ok(tokenState[id])
  } finally {
    BackendClient.prototype.call = originalCall
    releaseRecovery?.()
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('queued messages resume only previously registered dsh sessions through the native controller', { skip: !url || !tokenFile }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-wake-'))
  const disposers = [], listeners = new Map(), received = [], tools = new Map(), registrations = new Map(), events = []
  const admin = new BackendClient(url, (await readFile(tokenFile, 'utf8')).trim())
  const id = `cold-${randomUUID()}`, otherId = `unowned-${randomUUID()}`
  const own = await admin.call('/api/v1/messaging/sessions', { session_id: id, title: 'Cold dsh', runtime: 'dsh' })
  const peer = await admin.call('/api/v1/messaging/sessions', { session_id: otherId, title: 'Another host', runtime: 'dsh' })
  await admin.forSession(own.owner_token).call(`/api/v1/messaging/sessions/${id}/offline`, {})
  await writeFile(join(root, 'state.json'), JSON.stringify({ [id]: own.owner_token }))
  const message = await admin.forSession(peer.owner_token).call('/api/v1/messaging/messages', {
    target: own.session.address, content: 'Wake up the persisted conversation', idempotency_key: randomUUID(),
  })
  let resumes = 0, flushed = 0, current
  const agent = { id, session: { header: {}, snapshotEvents: offset => events.filter(event => event.seq >= offset) }, followup: message => { received.push(message); events.push({ seq: events.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: received.length - 1, removedCount: 0, inserted: [message] } }) }, ctx: {
    tools: { register: tool => { tools.set(tool.name, tool); registrations.set(tool.name, (registrations.get(tool.name) ?? 0) + 1); return () => tools.delete(tool.name) } },
    parallel: async () => { flushed++ },
  } }
  const controller = { resolveAgent: async target => {
    assert.equal(target, id, 'never resume sessions merely discovered in a peer directory')
    resumes++
    current = agent
    await listeners.get('agent/created')({ agent })
    return { agent }
  } }
  const controllerReadyAt = Date.now() + 80
  const ctx = {
    agents: { list: () => [], get: target => target === id ? current : undefined },
    get: name => name === 'sessionController' && Date.now() >= controllerReadyAt ? controller : undefined,
    logger: { warn() {} }, on: (event, callback) => { listeners.set(event, callback); return () => listeners.delete(event) },
    effect: callback => disposers.push(callback()),
  }
  try {
    await apply(ctx, { url, tokenFile, stateFile: join(root, 'state.json'), pollMs: 20, resumePollMs: 20 })
    const deadline = Date.now() + 4000
    let settled
    do {
      settled = await admin.call(`/api/v1/messaging/messages/${message.id}`)
      if (settled.status === 'accepted') break
      await new Promise(resolve => setTimeout(resolve, 20))
    } while (Date.now() < deadline)
    assert.equal(settled.status, 'accepted')
    assert.equal(resumes, 1)
    assert.equal(received.length, 1)
    assert.ok(flushed >= 1)
    assert.ok(tools.has('kode_sessions_send')); assert.ok(tools.has('memory_search'))
    assert.ok([...registrations.values()].every(count => count === 1), 'created event and resolve continuation share one installation')
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('incoming session messages steer a ready native turn without losing durable delivery evidence', { skip: !url || !tokenFile }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-relay-steering-'))
  const admin = new BackendClient(url, (await readFile(tokenFile, 'utf8')).trim())
  const id = `steered-${randomUUID()}`
  const disposers = [], events = [], submitted = [], tools = new Map()
  const flushStarted = Promise.withResolvers(), releaseFlush = Promise.withResolvers()
  const readStarted = Promise.withResolvers(), releaseRead = Promise.withResolvers(), waitAbort = new AbortController()
  const originalCall = BackendClient.prototype.call
  let waiting
  const queues = { 'next-turn': [], 'next-step': [] }
  const append = (type, data) => { const seq = events.length; events.push({ seq, type, data }); return seq }
  const splice = (target, start, removedCount, inserted) => {
    queues[target].splice(start, removedCount, ...inserted)
    append('agent/inbox/spliced', { target, start, removedCount, inserted })
  }
  const enqueue = (target, message) => {
    submitted.push({ target, message })
    splice(target, queues[target].length, 0, [message])
  }
  let steeringReady = true, flushes = 0
  const agent = {
    id, isKodeNativeAgent: true, status: 'running',
    session: { header: {}, snapshotEvents: offset => events.filter(event => event.seq >= offset) },
    canSteerRelay() { return this.status === 'running' && steeringReady },
    steer: message => enqueue('next-step', message),
    followup: message => enqueue('next-turn', message),
    inbox: { remove: id => {
      for (const [target, messages] of Object.entries(queues)) {
        const index = messages.findIndex(message => message.id === id)
        if (index !== -1) { splice(target, index, 1, []); return }
      }
    } },
    ctx: {
      tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      async parallel(event, session) {
        assert.equal(event, 'session/flush')
        assert.equal(session, agent.session)
        if (++flushes !== 1) return
        flushStarted.resolve()
        await releaseFlush.promise
      },
    },
  }
  const ctx = {
    agents: { list: () => [agent], get: target => target === id ? agent : undefined },
    logger: { warn() {} }, on() { return () => {} }, inject() {},
    effect: callback => { disposers.push(callback()) },
  }
  const endpoint = message => `/api/v1/messaging/messages/${message.id}`
  const delivery = async message => (await admin.call(`${endpoint(message)}/delivery`)).delivery
  async function until(read, match) {
    const deadline = Date.now() + 4000
    do {
      const value = await read()
      if (match(value)) return value
      await new Promise(resolve => setTimeout(resolve, 20))
    } while (Date.now() < deadline)
    assert.fail('timed out waiting for delivery evidence')
  }
  const waitForGate = (gate, label) => Promise.race([
    gate.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label)), 4000).unref()),
  ])
  try {
    await apply(ctx, { url, tokenFile, stateFile: join(root, 'state.json'), pollMs: 20 })
    const own = (await admin.call('/api/v1/messaging/sessions')).sessions.find(row => row.address.session_id === id)
    const other = await admin.call('/api/v1/messaging/sessions', { session_id: `peer-${randomUUID()}`, title: 'Reviewer', runtime: 'external' })
    const peer = admin.forSession(other.owner_token)
    const send = (content, title, interrupt) => peer.call('/api/v1/messaging/messages', { target: own.address, content, title, interrupt, idempotency_key: randomUUID() })

    const active = await send('Adjust the running work using this review', 'Review feedback', true)
    await waitForGate(flushStarted, 'runtime never flushed queued message')
    const expectedId = deliveryInputId(active.id)
    const pending = await delivery(active)
    assert.equal(pending.phase, 'prepared', 'do not confirm the receipt while inbox persistence is blocked')
    assert.equal(pending.input_id, expectedId)
    assert.notEqual((await admin.call(endpoint(active))).status, 'accepted')
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].target, 'next-step')
    assert.equal(submitted[0].message.id, expectedId)
    assert.match(submitted[0].message.content[0].text, /\[Kode message title: "Review feedback"\]\nAdjust the running work/)
    releaseFlush.resolve()

    await until(() => admin.call(endpoint(active)), row => row.status === 'accepted')
    assert.equal((await delivery(active)).phase, 'queued')
    splice('next-step', 0, 1, [])
    const consumedSeq = append('user/message', submitted[0].message)
    const consumed = await until(() => delivery(active), row => row?.phase === 'consumed')
    assert.equal(consumed.input_id, expectedId)
    assert.equal(consumed.event_seq, consumedSeq)

    for (const [status, ready, content, interrupt] of [
      ['idle', true, 'Start a later turn'],
      ['running', true, 'Do not interrupt active work', false],
      ['running', false, 'Queue when mid-turn admission is unavailable'],
    ]) {
      agent.status = status
      steeringReady = ready
      const message = await send(content, undefined, interrupt)
      await until(() => admin.call(endpoint(message)), row => row.status === 'accepted')
      const evidence = await delivery(message)
      assert.equal(evidence.phase, 'queued')
      assert.equal(evidence.input_id, deliveryInputId(message.id))
      assert.equal(submitted.at(-1).target, 'next-turn')
      assert.equal(submitted.at(-1).message.id, evidence.input_id)
    }
    assert.equal(submitted.length, 4, 'one runtime input per message even after delivery recovery')

    agent.status = 'running'
    steeringReady = true
    const requested = await tools.get('kode_sessions_send').execute({
      ...other.session.address, title: 'Code review', content: 'Review the code', idempotency_key: randomUUID(),
    }, { agent })
    assert.equal(requested.message.title, 'Code review')
    const { cursor } = await tools.get('kode_sessions_read').execute({ after: 0 }, { agent })
    BackendClient.prototype.call = async function (path, body, signal) {
      if (path === `/api/v1/messaging/events?after=${cursor}`) {
        readStarted.resolve()
        await releaseRead.promise
      }
      return originalCall.call(this, path, body, signal)
    }
    waiting = tools.get('kode_sessions_wait').execute({ after: cursor, timeout_seconds: 4 }, { agent, signal: waitAbort.signal })
    void waiting.catch(() => {})
    await waitForGate(readStarted, 'agent did not begin waiting for replies')
    const reply = await peer.call('/api/v1/messaging/messages', {
      target: own.address, title: 'Review result', content: 'Review completed', in_reply_to: requested.message.id, idempotency_key: randomUUID(),
    })
    await until(() => admin.call(endpoint(reply)), row => row.status === 'accepted')
    const replyId = deliveryInputId(reply.id)
    assert.equal(submitted.at(-1).message.id, replyId)
    assert.equal(submitted.at(-1).target, 'next-turn', 'do not steer and interrupt the waiting Agent')
    assert.ok(queues['next-turn'].some(message => message.id === replyId))
    releaseRead.resolve()
    const read = await waiting
    const receivedReply = read.events.find(row => row.message.id === reply.id)?.message
    assert.equal(receivedReply?.content, 'Review completed')
    assert.equal(receivedReply?.title, 'Review result')
    assert.ok(!queues['next-turn'].some(message => message.id === replyId), 'the full reply returned by wait must not start a duplicate turn')
    assert.equal(submitted.filter(row => row.message.id === replyId).length, 1)
  } finally {
    BackendClient.prototype.call = originalCall
    releaseFlush.resolve()
    waitAbort.abort()
    releaseRead.resolve()
    await waiting?.catch(() => {})
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('agent/created messaging registration failure logs a warning without vetoing agent resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-host-veto-'))
  const listeners = new Map(), disposers = [], warnings = []
  const originalCall = BackendClient.prototype.call
  const tokenPath = join(root, 'token')
  await writeFile(tokenPath, 'test-admin-token')
  BackendClient.prototype.call = async function(path, body) {
    if (path === '/api/v1/messaging/node') return { node_id: 'node-test' }
    if (path === '/api/v1/messaging/sessions' && body) throw new Error('kode backend (400): session already has an owner; supply its owner_token')
    return {}
  }
  const ctx = {
    agents: { list: () => [], get: () => undefined },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    on: (event, callback) => {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {}
    },
    effect: callback => { disposers.push(callback()) },
    inject() {},
    get: () => undefined,
  }
  try {
    await apply(ctx, { url: 'http://127.0.0.1:1', tokenFile: tokenPath, stateFile: join(root, 'state.json'), resumeInactive: false, agentRuntime: false })
    const agent = { id: 'owned-by-other', isKodeNativeAgent: true, session: { header: { title: 'Test' }, snapshotEvents: () => [] }, ctx: { tools: { register: () => () => {} } } }
    for (const fn of listeners.get('agent/created') ?? []) await fn({ agent })
    assert.ok(warnings.some(line => line.includes('owned-by-other') && line.includes('owner_token')))
  } finally {
    BackendClient.prototype.call = originalCall
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('wakeInactive unarchives an archived session before resolveAgent/install and republishes busy without waking silent archived sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-wake-unarchive-'))
  const disposers = [], listeners = new Map(), order = [], published = [], events = []
  const originalCall = BackendClient.prototype.call
  const tokenPath = join(root, 'token')
  const statePath = join(root, 'state.json')
  const wokenId = 'archived-woken', silentId = 'archived-silent'
  await writeFile(tokenPath, 'test-admin-token')
  await writeFile(statePath, JSON.stringify({ [wokenId]: 'tok-woken', [silentId]: 'tok-silent' }))

  const archived = new Set([wokenId, silentId])
  let pendingMessage = {
    id: 'msg-wake-1',
    source: { node_id: 'node-test', session_id: 'parent' },
    target: { node_id: 'node-test', session_id: wokenId },
    content: 'Resume archived work',
    title: 'Resume',
    in_reply_to: null,
    interrupt: true,
  }
  const receipts = []
  let currentAgent

  BackendClient.prototype.call = async function (path, body) {
    if (path === '/api/v1/messaging/node') return { node_id: 'node-test' }
    if (path === `/api/v1/messaging/sessions/${wokenId}/pending`) return { pending: Boolean(pendingMessage) }
    if (path === `/api/v1/messaging/sessions/${silentId}/pending`) return { pending: false }
    if (path === '/api/v1/messaging/sessions' && body) {
      order.push(`register:${body.session_id}`)
      return { owner_token: `tok-${body.session_id}`, session: { address: { node_id: 'node-test', session_id: body.session_id }, title: body.title } }
    }
    if (path.startsWith(`/api/v1/messaging/sessions/${wokenId}/claim`)) {
      if (!pendingMessage) return { messages: [] }
      const msg = pendingMessage
      pendingMessage = null
      return { messages: [msg] }
    }
    if (path === '/api/v1/messaging/messages/msg-wake-1' && body) {
      receipts.push(body)
      return {}
    }
    if (path.endsWith('/offline') || path.endsWith('/session-tools') || path.endsWith('/title')) return {}
    return {}
  }

  const agent = {
    id: wokenId,
    isKodeNativeAgent: true,
    status: 'idle',
    session: {
      header: { title: 'Woken archived session', cwd: root },
      snapshotEvents: (offset = 0) => events.filter(event => event.seq >= offset),
    },
    followup: input => {
      order.push(`followup:${wokenId}`)
      agent.status = 'running'
      events.push(
        { seq: events.length, type: 'turn/start', data: {} },
        { seq: events.length + 1, type: 'user/message', data: input },
      )
    },
    ctx: {
      tools: { register: () => () => {} },
      parallel: async () => {},
    },
  }

  const services = {
    agents: { list: () => (currentAgent ? [currentAgent] : []), get: id => (id === wokenId ? currentAgent : undefined) },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      unarchiveSession: async id => {
        order.push(`unarchive:${id}`)
        archived.delete(id)
      },
    },
    kodeAgents: { profiles: { binding: () => undefined } },
    sessionController: {
      list: async () => ({
        items: [
          { sessionId: wokenId, title: 'Woken archived session', cwd: root, blank: false, running: currentAgent?.status === 'running' },
          { sessionId: silentId, title: 'Silent archived session', cwd: root, blank: false, running: false },
        ],
      }),
      inspect: async id => {
        assert.notEqual(id, silentId, 'silent archived session must never be inspected')
        return { events }
      },
      resolveAgent: async id => {
        assert.equal(id, wokenId, 'silent archived session must never be resolved')
        assert.equal(archived.has(id), false, 'session must be unarchived before resolveAgent')
        order.push(`resolveAgent:${id}`)
        currentAgent = agent
        return { agent }
      },
    },
  }
  const bridgeBackend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) {
        return {
          sessions: [
            { runtime: 'dsh', runtime_session_id: wokenId, status: 'idle' },
            { runtime: 'dsh', runtime_session_id: silentId, status: 'idle' },
          ],
        }
      }
      if (path.endsWith('/publish')) {
        published.push(body)
        return { sessions: body.sessions.map((row, idx) => ({ session_id: row.session_id, id: idx + 1 })) }
      }
      return {}
    },
  }
  const ctx = {
    agents: services.agents,
    logger: { warn() {} },
    on: (event, callback) => { listeners.set(event, callback); return () => listeners.delete(event) },
    effect: callback => { disposers.push(callback()) },
    inject() {},
    get: name => services[name],
  }
  const bridge = new RuntimeBridge(ctx, bridgeBackend)
  services.kodeRuntimeBridge = bridge

  try {
    await bridge.publish()
    assert.deepEqual(
      published.flatMap(batch => batch.sessions).map(row => [row.session_id, row.dto.status]).sort(),
      [[silentId, 'exited'], [wokenId, 'exited']],
    )
    published.length = 0
    bridge.dirty = false

    await apply(ctx, {
      url: 'http://127.0.0.1:1',
      tokenFile: tokenPath,
      stateFile: statePath,
      pollMs: 10,
      resumePollMs: 10,
      agentRuntime: false,
      runtimeBridge: false,
      wecomBridge: false,
      tapdBridge: false,
    })

    const deadline = Date.now() + 4000
    while (receipts.length === 0) {
      assert.ok(Date.now() < deadline, 'timed out waiting for woken archived session to accept message')
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    assert.equal(receipts[0].status, 'accepted')
    assert.deepEqual(order.slice(0, 4), [
      `unarchive:${wokenId}`,
      `resolveAgent:${wokenId}`,
      `register:${wokenId}`,
      `followup:${wokenId}`,
    ])
    assert.equal(bridge.dirty, true, 'unarchiving must mark runtime bridge dirty')
    assert.deepEqual([...archived], [silentId], 'silent archived session must stay archived')

    await bridge.publish()
    const republished = published.flatMap(batch => batch.sessions)
    const wokenRow = republished.find(row => row.session_id === wokenId)
    assert.ok(wokenRow, 'woken session must be republished after unarchive')
    assert.equal(wokenRow.dto.status, 'busy')
    assert.ok(wokenRow.events.some(event => event.kind === 'session.status' && event.payload.status === 'busy'))
    assert.ok(wokenRow.events.some(event => event.kind === 'message' && event.payload.text.includes('Resume archived work')))
    assert.equal(republished.some(row => row.session_id === silentId), false, 'silent archived session must remain filtered out')
  } finally {
    BackendClient.prototype.call = originalCall
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('inactive wake bounds probes, backs off empty and failed checks, and prioritizes newly received messages', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-wake-budget-'))
  const tokenPath = join(root, 'token'), statePath = join(root, 'state.json')
  const initial = Object.fromEntries(['cold', 'temporary', 'compat', 'stale', 'deleted', ...Array.from({ length: 50 }, (_, i) => `history-${i}`)].map(id => [id, `token-${id}`]))
  await writeFile(tokenPath, 'admin')
  await writeFile(statePath, JSON.stringify(initial))
  const disposers = [], counts = new Map(), resolved = []
  let concurrent = 0, peak = 0, backgroundBlocked = false, notify, agent
  const background = Promise.withResolvers()
  const controller = { resolveAgent: async id => {
    resolved.push(id)
    agent = { id, session: { header: {} }, ctx: { tools: { register: () => () => {} } } }
    return { agent }
  } }
  t.mock.method(BackendClient.prototype, 'call', async function (path, body, signal) {
    if (path.endsWith('/node')) return { node_id: 'local', event_cursor: 42 }
    if (path.includes('/events?')) {
      if (path.includes('after=42&')) return new Promise(resolve => {
        notify = resolve
        signal.addEventListener('abort', () => resolve(null), { once: true })
      })
      await delay(30, null, { signal })
      return { cursor: 43, events: [] }
    }
    if (path.endsWith('/sessions') && body) {
      assert.equal(body.owner_token, initial.cold)
      return { owner_token: 'new-cold-token', session: { title: body.title } }
    }
    if (path.endsWith('/claim')) return { messages: [] }
    const match = /\/sessions\/([^/]+)\/pending$/.exec(path)
    if (!match) return {}
    const [, id] = match
    counts.set(id, (counts.get(id) ?? 0) + 1)
    const attempt = counts.get(id)
    peak = Math.max(peak, ++concurrent)
    try {
      if (backgroundBlocked && /^history-4[6-9]$/.test(id)) await background.promise
      await delay(3)
      if (id === 'stale') throw Object.assign(new Error('kode backend (401): unauthorized'), { status: 401 })
      if (id === 'deleted') throw Object.assign(new Error('kode backend (404): unknown session'), { status: 404 })
      if (id === 'temporary') throw Object.assign(new Error('backend unavailable'), { status: 503 })
      if (id === 'compat') throw Object.assign(new Error('Kode backend is missing pending (HTTP 404)'), { status: 404 })
      return { pending: id === 'cold' && attempt === 3 }
    } finally { concurrent-- }
  })
  const ctx = {
    agents: { list: () => [], get: id => agent?.id === id ? agent : undefined },
    get: name => name === 'sessionController' ? controller : undefined,
    logger: { warn() {} }, on: () => () => {}, effect: callback => disposers.push(callback()),
  }
  try {
    await apply(ctx, { url: 'http://127.0.0.1:1', tokenFile: tokenPath, stateFile: statePath,
      resumePollMs: 20, agentRuntime: false, wecomBridge: false, tapdBridge: false })
    await waitFor(() => counts.size === 48 && concurrent === 0, 'first poll batch did not stop at its budget')
    assert.equal(peak, 3)
    await waitFor(() => counts.size === Object.keys(initial).length && concurrent === 0, 'backlog did not finish its first sweep')
    for (const id of ['cold', 'temporary', 'compat']) assert.equal(counts.get(id), 1)
    backgroundBlocked = true
    t.mock.timers.setTime(100_020)
    await waitFor(() => ['cold', 'temporary', 'compat', 'history-0'].every(id => counts.get(id) === 2) && concurrent === 0, 'first retry tier did not run')
    await waitFor(() => ['history-46', 'history-47', 'history-48'].every(id => counts.get(id) === 2), 'background workers did not occupy their slots')
    assert.equal(concurrent, 3)
    for (const id of ['cold', 'temporary', 'compat']) assert.equal(counts.get(id), 2)
    notify({ cursor: 43, latest_seq: 43, events: [
      { message: { status: 'received', target: { node_id: 'other', session_id: 'compat' } } },
      { message: { status: 'received', target: { node_id: 'local', session_id: 'cold' } } },
    ] })
    await waitFor(() => resolved.length === 1, 'new message did not bypass the background queue')
    assert.deepEqual(resolved, ['cold'])
    assert.equal(peak, 4)
    await waitFor(async () => (JSON.parse(await readFile(statePath, 'utf8'))).cold === 'new-cold-token', 'resumed token was not saved')
    const persisted = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(persisted, Object.fromEntries(Object.entries({ ...initial, cold: 'new-cold-token' }).filter(([id]) => id !== 'stale' && id !== 'deleted')))
    background.resolve()
    await waitFor(() => counts.get('history-49') === 2 && concurrent === 0, 'background retries did not drain')
    t.mock.timers.setTime(100_119)
    await delay(45)
    assert.equal(counts.get('temporary'), 2)
    assert.equal(counts.get('compat'), 2)
    t.mock.timers.setTime(100_120)
    await waitFor(() => counts.get('temporary') === 3 && counts.get('compat') === 3, 'second retry tier did not run')
  } finally {
    background.resolve()
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('reply reads suppress recently consumed replies with a bounded FIFO', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-read-replies-'))
  const tokenPath = join(root, 'token')
  await writeFile(tokenPath, 'admin')
  const disposers = [], tools = new Map(), delivered = [], receipts = []
  const claim = Promise.withResolvers()
  const reply = id => ({ id: `reply-${id}`, content: 'Reply', status: 'received', in_reply_to: 'assignment',
    source: { node_id: 'local', session_id: 'child' }, target: { node_id: 'local', session_id: 'parent' } })
  const agent = {
    id: 'parent', session: { header: {} }, followup: input => delivered.push(input),
    ctx: { tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } }, parallel: async () => {} },
  }
  t.mock.method(BackendClient.prototype, 'call', async function (path, body) {
    if (path.endsWith('/node')) return { node_id: 'local' }
    if (path.endsWith('/sessions')) return { owner_token: 'owner', session: { title: body.title } }
    if (path.includes('/integrations?')) return { messaging_enabled: true }
    if (path.endsWith('/claim')) return { messages: await claim.promise.then(rows => rows.splice(0)) }
    if (path.includes('/events?')) {
      const seq = Number(new URL(path, 'http://localhost').searchParams.get('after')) + 1
      return { events: [{ seq, message: reply(seq) }] }
    }
    if (path.includes('/messages/')) receipts.push({ id: path.split('/').at(-1), ...body })
    return {}
  })
  const ctx = {
    agents: { list: () => [agent], get: () => agent }, logger: { warn() {} },
    on: () => () => {}, effect: callback => disposers.push(callback()),
  }
  try {
    await apply(ctx, { url: 'http://127.0.0.1:1', tokenFile: tokenPath, stateFile: join(root, 'state.json'),
      pollMs: 10, resumeInactive: false, agentRuntime: false, wecomBridge: false, tapdBridge: false })
    for (let after = 0; after <= 1024; after++) {
      const page = await tools.get('kode_sessions_read').execute({ after }, { agent })
      assert.equal(page.cursor, after + 1)
    }
    claim.resolve([reply(1), reply(1025)])
    await waitFor(() => receipts.length === 2, 'replies were not acknowledged')
    assert.deepEqual(receipts.map(row => [row.id, row.status]), [['reply-1', 'accepted'], ['reply-1025', 'accepted']])
    assert.equal(delivered.length, 1)
    assert.match(delivered[0].content[0].text, /message reply-1 from/)
  } finally {
    claim.resolve([])
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('pump unarchives an in-memory archived session before steer/followup and keeps idle archived sessions untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-pump-unarchive-'))
  const disposers = [], order = [], published = [], events = []
  const originalCall = BackendClient.prototype.call
  const tokenPath = join(root, 'token')
  const statePath = join(root, 'state.json')
  const id = 'inmem-archived'
  await writeFile(tokenPath, 'test-admin-token')

  const archived = new Set([id])
  let claimPolls = 0
  let queuedMessage = null
  const receipts = []

  BackendClient.prototype.call = async function (path, body) {
    if (path === '/api/v1/messaging/node') return { node_id: 'node-test' }
    if (path === '/api/v1/messaging/sessions' && body) {
      return { owner_token: 'tok-inmem', session: { address: { node_id: 'node-test', session_id: id }, title: 'In-memory archived' } }
    }
    if (path.startsWith(`/api/v1/messaging/sessions/${id}/claim`)) {
      claimPolls++
      if (!queuedMessage) return { messages: [] }
      const msg = queuedMessage
      queuedMessage = null
      return { messages: [msg] }
    }
    if (path === '/api/v1/messaging/messages/msg-pump-1' && body) {
      receipts.push(body)
      return {}
    }
    if (path.endsWith('/offline') || path.endsWith('/session-tools') || path.endsWith('/title')) return {}
    return {}
  }

  const agent = {
    id,
    isKodeNativeAgent: true,
    status: 'idle',
    session: {
      header: { title: 'In-memory archived', cwd: root },
      snapshotEvents: (offset = 0) => events.filter(event => event.seq >= offset),
    },
    canSteerRelay: () => false,
    followup: input => {
      order.push(`followup:${id}`)
      agent.status = 'running'
      events.push(
        { seq: events.length, type: 'turn/start', data: {} },
        { seq: events.length + 1, type: 'user/message', data: input },
      )
    },
    ctx: {
      tools: { register: () => () => {} },
      parallel: async () => {},
    },
  }

  const services = {
    agents: { list: () => [agent], get: target => (target === id ? agent : undefined) },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      unarchiveSession: async target => {
        order.push(`unarchive:${target}`)
        archived.delete(target)
      },
    },
    kodeAgents: { profiles: { binding: () => undefined } },
    sessionController: {
      list: async () => ({ items: [{ sessionId: id, title: 'In-memory archived', cwd: root, blank: false, running: agent.status === 'running' }] }),
    },
  }
  const bridgeBackend = {
    call: async (path, body) => {
      if (path.split('?')[0].endsWith('/sessions')) return { sessions: [{ runtime: 'dsh', runtime_session_id: id, status: 'idle' }] }
      if (path.endsWith('/publish')) {
        published.push(body)
        return { sessions: body.sessions.map(row => ({ session_id: row.session_id, id: 1 })) }
      }
      return {}
    },
  }
  const ctx = {
    agents: services.agents,
    logger: { warn() {} },
    on: () => () => {},
    effect: callback => { disposers.push(callback()) },
    inject() {},
    get: name => services[name],
  }
  const bridge = new RuntimeBridge(ctx, bridgeBackend)
  services.kodeRuntimeBridge = bridge

  try {
    await bridge.publish()
    published.length = 0
    bridge.dirty = false

    await apply(ctx, {
      url: 'http://127.0.0.1:1',
      tokenFile: tokenPath,
      stateFile: statePath,
      pollMs: 10,
      resumeInactive: false,
      agentRuntime: false,
      runtimeBridge: false,
      wecomBridge: false,
      tapdBridge: false,
    })

    const idleDeadline = Date.now() + 2000
    while (claimPolls < 2) {
      assert.ok(Date.now() < idleDeadline)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(archived.has(id), true, 'empty claim polls must not unarchive an archived session')
    assert.deepEqual(order, [])
    assert.equal(bridge.dirty, false)

    queuedMessage = {
      id: 'msg-pump-1',
      source: { node_id: 'node-test', session_id: 'parent' },
      target: { node_id: 'node-test', session_id: id },
      content: 'Continue in-memory archived session',
      title: 'Followup',
      in_reply_to: null,
      interrupt: true,
    }
    const deadline = Date.now() + 4000
    while (receipts.length === 0) {
      assert.ok(Date.now() < deadline, 'timed out waiting for pump to deliver to archived session')
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    assert.equal(receipts[0].status, 'accepted')
    assert.deepEqual(order, [`unarchive:${id}`, `followup:${id}`])
    assert.equal(archived.has(id), false)
    assert.equal(bridge.dirty, true)

    await bridge.publish()
    const row = published.flatMap(batch => batch.sessions).find(item => item.session_id === id)
    assert.ok(row, 'session unarchived during pump must be republished')
    assert.equal(row.dto.status, 'busy')
    assert.ok(row.events.some(event => event.kind === 'message' && event.payload.text.includes('Continue in-memory archived session')))
  } finally {
    BackendClient.prototype.call = originalCall
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('memory MCP tools really call the backend memory/tool endpoint', { skip: !url || !tokenFile }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-memory-tools-'))
  const disposers = [], listeners = new Map(), tools = new Map()
  const id = `dsh-memory-${randomUUID()}`
  const agent = { id, session: { header: {}, snapshotEvents: () => [] }, followup() {}, ctx: {
    tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    parallel: async () => {},
  } }
  const ctx = {
    agents: { list: () => [agent], get: target => target === id ? agent : undefined },
    logger: { warn() {} },
    on: (event, callback) => { listeners.set(event, callback); return () => listeners.delete(event) },
    effect: callback => { disposers.push(callback()) },
    get: () => undefined,
    inject() {},
  }
  try {
    await apply(ctx, { url, tokenFile, stateFile: join(root, 'state.json'), pollMs: 20, resumeInactive: false })
    for (const name of ['memory_search', 'memory_read', 'memory_list_recent', 'memory_propose', 'memory_budget_status']) {
      assert.ok(tools.has(name), `${name} must be registered`)
    }
    // PR #162 把 memoryClient/session/seen 留在 linkNativeLineage 里,工具回调
    // 会抛 "ReferenceError: session is not defined" 而不是到达 backend。
    const searched = await tools.get('memory_search').execute({ query: 'kode-memory-host-regression', top_k: 3 }, { agent })
    assert.ok(Array.isArray(searched?.hits), 'memory_search must reach /memory/tool')
    const budget = await tools.get('memory_budget_status').execute({}, { agent })
    assert.equal(typeof budget.energy, 'number')
    const recent = await tools.get('memory_list_recent').execute({ limit: 3 }, { agent })
    assert.ok(Array.isArray(recent?.hits))
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('kodeMessagingTools.ensure recovers from transient startup session-registration failure and handles replaced agent instances', async () => {
  const { createServer } = await import('node:http')
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-host-recover-'))
  const stubTokenFile = join(root, 'token')
  await writeFile(stubTokenFile, 'stub-token', 'utf8')
  let sessionPostAttempts = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/api/v1/messaging/node') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ node_id: 'node-recover' }))
        return
      }
      if (req.url === '/api/v1/messaging/sessions' && req.method === 'POST') {
        sessionPostAttempts++
        if (sessionPostAttempts === 1) {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'backend warming up' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ owner_token: 'sess-tok-' + sessionPostAttempts, session: { title: 'Recovered' } }))
        return
      }
      if (req.url === '/api/v1/messaging/session-tools') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tools: [] }))
        return
      }
      if (req.url?.includes('/events')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ events: [], cursor: 0 }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({}))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const stubUrl = `http://127.0.0.1:${server.address().port}`
  const listeners = new Map(), disposers = [], services = new Map(), warnings = []
  const makeAgent = (id) => {
    const tools = new Map()
    const a = {
      id,
      isKodeNativeAgent: true,
      session: { header: { title: 'Test' }, snapshotEvents: () => [] },
      followup() {},
      ctx: {
        tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
        parallel: async () => {},
      },
      _tools: tools,
    }
    return a
  }
  const agent1 = makeAgent('sess-recover')
  let currentAgent = agent1
  const ctx = {
    agents: { list: () => [currentAgent], get: target => target === currentAgent.id ? currentAgent : undefined },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    on: (event, callback) => { listeners.set(event, callback); return () => listeners.delete(event) },
    effect: callback => { disposers.push(callback()) },
    provide: (name, value) => services.set(name, value),
    get: name => services.get(name),
    inject() {},
  }
  try {
    await apply(ctx, { url: stubUrl, tokenFile: stubTokenFile, stateFile: join(root, 'state.json'), pollMs: 50, resumeInactive: false, wecomBridge: false, tapdBridge: false })
    assert.equal(sessionPostAttempts, 1)
    assert.equal(agent1._tools.has('kode_sessions_list'), false, 'initial 503 left agent1 without tools')
    assert.ok(warnings.length >= 1)

    const ensure = services.get('kodeMessagingTools')?.ensure
    assert.equal(typeof ensure, 'function')
    await ensure(agent1)
    assert.equal(sessionPostAttempts, 2)
    assert.equal(agent1._tools.has('kode_sessions_list'), true, 'ensure immediately recovers tools after transient 503')

    const agent2 = makeAgent('sess-recover')
    currentAgent = agent2
    await ensure(agent2)
    assert.equal(sessionPostAttempts, 3)
    assert.equal(agent2._tools.has('kode_sessions_list'), true, 'replacing an agent instance installs tools on the new instance')
    assert.equal(agent1._tools.has('kode_sessions_list'), false, 'stale agent1 tools are disposed when superseded')
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})

test('directory filters session presence and workspace before reporting its limit', () => {
  const directory = { sessions: [
    { title: 'Review', online: true, cwd: '/srv/code/repo-one', workspace_name: 'Workbench' },
    { title: 'Review second', online: true, cwd: '/srv/code/repo-one/nested', workspace_name: 'Workbench' },
    { title: 'Review stale', online: false, cwd: '/srv/code/repo-one' },
    { title: '', online: true, cwd: '/srv/code/repo-one' },
    { title: 'Review unrelated', online: true, cwd: '/srv/code/repo-two' },
  ] }
  assert.equal(filterSessionDirectory(directory, {}), directory)
  for (const workspace of ['Workbench', '/srv/code/repo-one/']) {
    assert.deepEqual(filterSessionDirectory(directory, { query: 'Review', active_only: true, limit: 1, workspace }), {
      sessions: directory.sessions.slice(0, 1), total: 2, truncated: true,
    })
  }
})

test('catalog retains complete entries within a 10KB response', () => {
  const catalog = {
    hosts: [{ name: 'Local', workspaces: [{ name: 'Workspace', path: '/srv/repo' }] }],
    delegationRoles: [{ id: 'review', description: 'Inspect changes' }],
    agentConfigurations: [{ name: 'Codex', type: 'codex' }],
    sessionNaming: { maxWords: 4, prompt: 'Name the session' },
  }
  assert.deepEqual(compactSessionCatalog(catalog), catalog)
  const large = { ...catalog, delegationRoles: Array.from({ length: 200 }, (_, i) => ({
    id: `role-${i}`, description: '检查变更'.repeat(40),
  })) }
  const compact = compactSessionCatalog(large)
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 10_000)
  assert.equal(compact.catalogTruncated, true)
  assert.equal(compact.sessions, undefined)
  assert.deepEqual(compact.delegationRoles, large.delegationRoles.slice(0, compact.delegationRoles.length))
})

test('wakeInactive reaches 15-minute long-tail backoff ceiling and agent/disposed starts conservatively without resetting higher tiers', async t => {
  let now = 200_000
  t.mock.timers.enable({ apis: ['Date'], now })
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-wake-longtail-'))
  const tokenPath = join(root, 'token'), statePath = join(root, 'state.json')
  await writeFile(tokenPath, 'admin')
  await writeFile(statePath, JSON.stringify({
    'cold-long': 'tok-cold-long',
    'cold-preserve': 'tok-cold-preserve',
  }))
  const disposers = [], listeners = new Map(), counts = new Map()
  const liveAgents = new Map()
  const makeAgent = id => ({
    id,
    isKodeNativeAgent: true,
    disposed: false,
    session: { header: { title: id }, snapshotEvents: () => [] },
    followup() {},
    ctx: { tools: { register: () => () => {} }, parallel: async () => {} },
  })
  const liveTab = makeAgent('live-tab')
  liveAgents.set(liveTab.id, liveTab)

  let midDisposeAgent = null
  t.mock.method(BackendClient.prototype, 'call', async function (path, body, signal) {
    if (path.endsWith('/node')) return { node_id: 'local' }
    if (path.endsWith('/sessions') && body) {
      if (midDisposeAgent && body.session_id === midDisposeAgent.id) {
        midDisposeAgent.disposed = true
        liveAgents.delete(midDisposeAgent.id)
      }
      return { owner_token: `tok-${body.session_id}`, session: { title: body.title } }
    }
    if (path.endsWith('/claim')) return { messages: [] }
    if (path.endsWith('/offline') || path.endsWith('/session-tools') || path.endsWith('/title')) return {}
    const match = /\/sessions\/([^/]+)\/pending$/.exec(path)
    if (match) {
      const [, id] = match
      counts.set(id, (counts.get(id) ?? 0) + 1)
      return { pending: false }
    }
    if (path.includes('/events?')) {
      await delay(30, null, { signal })
      return { cursor: 0, events: [] }
    }
    return {}
  })

  const controller = {
    list: async () => ({
      items: ['cold-long', 'cold-preserve', 'live-tab', 'mid-disposed'].map(sessionId => ({ sessionId })),
    }),
    resolveAgent: async id => ({ agent: makeAgent(id) }),
  }
  const services = {
    sessionController: controller,
    workspaceRegistry: { archivedSessionIds: [] },
  }
  const ctx = {
    agents: { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) },
    get: name => services[name],
    logger: { warn() {} },
    on: (event, callback) => {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {}
    },
    effect: callback => disposers.push(callback()),
  }

  try {
    await apply(ctx, {
      url: 'http://127.0.0.1:1',
      tokenFile: tokenPath,
      stateFile: statePath,
      pollMs: 20,
      resumePollMs: 20,
      agentRuntime: false,
      runtimeBridge: false,
      wecomBridge: false,
      tapdBridge: false,
    })

    // Initial tier 0 probe runs immediately for both cold sessions, not for live-tab.
    await waitFor(() => counts.get('cold-long') === 1 && counts.get('cold-preserve') === 1, 'initial cold sweep did not complete')
    await delay(5)
    assert.equal(counts.get('live-tab'), undefined)

    // Step through tiers [1, 5, 15, 60, 180, 450] * 20ms -> [20, 100, 300, 1200, 3600, 9000].
    const steps = [20, 100, 300, 1200, 3600, 9000]
    for (let i = 0; i < steps.length; i++) {
      const delta = steps[i]
      t.mock.timers.setTime(now + delta - 1)
      await delay(35)
      assert.equal(counts.get('cold-long'), i + 1, `cold-long probed early before tier ${i + 1}`)
      now += delta
      t.mock.timers.setTime(now)
      await waitFor(() => counts.get('cold-long') === i + 2 && counts.get('cold-preserve') === i + 2, `tier ${i + 1} did not fire at +${delta}ms`)
      await delay(5)
    }

    // Disposing an active tab at `now` starts at DISPOSED_INACTIVE_TIER (5x = 100ms, 10s at 2000ms), never tier 0/1 (0-2s).
    liveTab.disposed = true
    liveAgents.delete(liveTab.id)
    for (const fn of listeners.get('agent/disposed') ?? []) fn({ agent: liveTab })

    // Also fire agent/disposed for a stale/uninstalled instance of cold-preserve while it sits at tier 6 (now + 9000ms).
    for (const fn of listeners.get('agent/disposed') ?? []) fn({ agent: makeAgent('cold-preserve') })

    // Also trigger agent/created for an agent that disposes mid-install (line 395 path).
    midDisposeAgent = makeAgent('mid-disposed')
    liveAgents.set(midDisposeAgent.id, midDisposeAgent)
    for (const fn of listeners.get('agent/created') ?? []) await fn({ agent: midDisposeAgent })

    // At +25ms (> tier 0 and tier 1 = 20ms, < tier 2 = 100ms): neither live-tab, mid-disposed, nor cold-preserve may probe!
    t.mock.timers.setTime(now + 25)
    await delay(40)
    assert.equal(counts.get('live-tab'), undefined, 'agent/disposed must not reset to tier 0/1 (2s)')
    assert.equal(counts.get('mid-disposed'), undefined, 'mid-install disposed agent must not land in tier 0/1 (2s)')
    assert.equal(counts.get('cold-preserve'), 7, 'agent/disposed must preserve existing higher backoff tier')

    // At +100ms (5x resumePollMs = tier 2): live-tab and mid-disposed run their first conservative background probe,
    // while cold-preserve still waits for its tier 6 (+9000ms) deadline.
    t.mock.timers.setTime(now + 100)
    await waitFor(() => counts.get('live-tab') === 1 && counts.get('mid-disposed') === 1, 'disposed agents did not probe at tier 2')
    assert.equal(counts.get('cold-preserve'), 7, 'cold-preserve higher backoff tier was unexpectedly downgraded')

    // Ceiling holds right up to +8999ms, then fires at +9000ms (450x resumePollMs = 15 minutes at 2000ms default).
    t.mock.timers.setTime(now + 8999)
    await delay(35)
    assert.equal(counts.get('cold-long'), 7, 'long-tail ceiling must hold at 450x resumePollMs')
    assert.equal(counts.get('cold-preserve'), 7, 'cold-preserve ceiling must hold at 450x resumePollMs')

    now += 9000
    t.mock.timers.setTime(now)
    await waitFor(() => counts.get('cold-long') === 8 && counts.get('cold-preserve') === 8, 'ceiling repeat probe did not fire at +9000ms')
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})

test('wakeInactive demotes and prunes confirmed ghost/invalid tokens while preserving resumable archived sessions', async t => {
  let now = 500_000
  t.mock.timers.enable({ apis: ['Date'], now })
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-wake-ghosts-'))
  const tokenPath = join(root, 'token'), statePath = join(root, 'state.json')
  const initialTokens = {
    'known-cold': 'tok-known',
    'archived-listed': 'tok-arch-listed',
    'archived-only': 'tok-arch-only',
    'forbidden': 'tok-forbidden',
    'ghost-empty': 'tok-ghost-empty',
    'ghost-pending-missing': 'tok-ghost-missing',
  }
  await writeFile(tokenPath, 'admin')
  await writeFile(statePath, JSON.stringify(initialTokens))

  const disposers = [], counts = new Map(), unarchived = [], resolved = []
  const archived = new Set(['archived-listed', 'archived-only'])
  const liveAgents = new Map()
  let wakeArchivedOnly = false

  t.mock.method(BackendClient.prototype, 'call', async function (path, body) {
    if (path.endsWith('/node')) return { node_id: 'local' }
    if (path.endsWith('/sessions') && body) {
      return { owner_token: `resumed-${body.session_id}`, session: { title: body.title } }
    }
    if (path.endsWith('/claim')) return { messages: [] }
    if (path.endsWith('/offline') || path.endsWith('/session-tools') || path.endsWith('/title')) return {}
    const match = /\/sessions\/([^/]+)\/pending$/.exec(path)
    if (!match) return {}
    const [, id] = match
    counts.set(id, (counts.get(id) ?? 0) + 1)
    if (id === 'forbidden') throw Object.assign(new Error('kode backend (403): foreign session'), { status: 403 })
    if (id === 'ghost-pending-missing') return { pending: 1 }
    if (id === 'archived-only' && wakeArchivedOnly) return { pending: 1 }
    return { pending: false }
  })

  const controller = {
    list: async () => ({
      // Intentionally omit 'archived-only' from controller.list to verify workspaceRegistry.archivedSessionIds
      // independently protects archived sessions from orphan classification/pruning.
      items: [{ sessionId: 'known-cold' }, { sessionId: 'archived-listed' }],
    }),
    resolveAgent: async id => {
      resolved.push(id)
      if (id === 'ghost-pending-missing') {
        return { error: Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' }) }
      }
      const agent = {
        id,
        isKodeNativeAgent: true,
        session: { header: { title: id }, snapshotEvents: () => [] },
        followup() {},
        ctx: { tools: { register: () => () => {} }, parallel: async () => {} },
      }
      liveAgents.set(id, agent)
      return { agent }
    },
  }
  const services = {
    sessionController: controller,
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      unarchiveSession: async id => {
        unarchived.push(id)
        archived.delete(id)
      },
    },
  }
  const ctx = {
    agents: { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) },
    get: name => services[name],
    logger: { warn() {} },
    on: () => () => {},
    effect: callback => disposers.push(callback()),
  }

  try {
    await apply(ctx, {
      url: 'http://127.0.0.1:1',
      tokenFile: tokenPath,
      stateFile: statePath,
      pollMs: 20,
      resumePollMs: 20,
      agentRuntime: false,
      runtimeBridge: false,
      wecomBridge: false,
      tapdBridge: false,
    })

    // Sweep 1 probes all 6 tokens once.
    await waitFor(() => Object.keys(initialTokens).every(id => counts.get(id) === 1), 'initial sweep did not probe all tokens')

    // 'forbidden' (403) and 'ghost-pending-missing' (resolveAgent session/not-found + unlisted) prune immediately.
    await waitFor(async () => {
      const saved = JSON.parse(await readFile(statePath, 'utf8'))
      return !('forbidden' in saved) && !('ghost-pending-missing' in saved)
    }, 'definitive invalid and missing-session tokens were not pruned on first sweep')
    assert.deepEqual(resolved, ['ghost-pending-missing'])

    // 'ghost-empty' returned HTTP 200 { pending: false }, so Strike 1 demotes it directly to ORPHAN_INACTIVE_TIER
    // (900 * 20ms = 18_000ms, i.e., 30 minutes at 2000ms), skipping intermediate tiers.
    for (const step of [20, 120, 420, 1620, 5220, 17_999]) {
      t.mock.timers.setTime(now + step)
      await delay(30)
      assert.equal(counts.get('ghost-empty'), 1, `ghost-empty must stay in 30m orphan tier at +${step}ms`)
    }
    assert.ok((counts.get('archived-listed') ?? 0) >= 4, 'archived-listed continues normal backoff')
    assert.ok((counts.get('archived-only') ?? 0) >= 4, 'archived-only continues normal backoff')

    // At +18_000ms (ORPHAN_INACTIVE_TIER): Strike 2 runs against a fresh directory snapshot and prunes 'ghost-empty',
    // while both archived sessions and 'known-cold' remain intact in state.json.
    now += 18_000
    t.mock.timers.setTime(now)
    await waitFor(() => counts.get('ghost-empty') === 2, 'ghost-empty second orphan verification probe did not run')
    await waitFor(async () => !('ghost-empty' in JSON.parse(await readFile(statePath, 'utf8'))), 'confirmed ghost-empty token was not pruned')

    const afterPrune = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(afterPrune, {
      'known-cold': 'tok-known',
      'archived-listed': 'tok-arch-listed',
      'archived-only': 'tok-arch-only',
    })

    // Even after another full 30-minute orphan cycle, archived sessions stay retained and remain resumable on wake!
    wakeArchivedOnly = true
    now += 18_000
    t.mock.timers.setTime(now)
    await waitFor(() => liveAgents.has('archived-only'), 'archived-only session did not wake when pending message arrived')
    assert.deepEqual(unarchived, ['archived-only'])
    await waitFor(async () => JSON.parse(await readFile(statePath, 'utf8'))['archived-only'] === 'resumed-archived-only', 'woken archived session token was not updated')
    const finalTokens = JSON.parse(await readFile(statePath, 'utf8'))
    assert.deepEqual(finalTokens, {
      'known-cold': 'tok-known',
      'archived-listed': 'tok-arch-listed',
      'archived-only': 'resumed-archived-only',
    })
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})
