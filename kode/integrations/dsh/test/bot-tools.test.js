import test from 'node:test'
import assert from 'node:assert/strict'
import { botTools, draftOutbound, ownerOf } from '../src/bot-tools.js'
import { registerBotsApi } from '../src/bots-api.js'
import { isolatedHub } from './support/isolated-hub.js'

function fakeAdmin() {
  const calls = []
  const admin = {
    call: async path => {
      calls.push([path])
      if (path.endsWith('/workbench/bots')) return { bots: [{ id: 'b1', main_session: { session_id: 'main-1' } }] }
      throw Object.assign(new Error('not found'), { status: 404 })
    },
  }
  return { admin, calls }
}
const agent = (id, cwd = '/repo') => ({ id, session: { header: { cwd } } })
const tool = (admin, a, name, client, linkNativeLineage) =>
  Object.fromEntries(botTools(admin, a, client, linkNativeLineage).map(([n, , , run]) => [n, run]))[name]

test('a DSH partner can propose a Git clone and pass registration options to Bridge', async () => {
  const { admin, calls: adminCalls } = fakeAdmin()
  const sessionCalls = []
  const taskSignal = new AbortController().signal
  const taskArgs = { task_id: 'task-1', title: 'Fix login', status: 'in_progress' }
  const taskClient = {
    call: async (...request) => {
      sessionCalls.push(request)
      return {
        task_id: 'task-1',
        task: { id: 'task-1', title: 'Fix login', status: 'in_progress', kind: 'task', updated: 1 },
      }
    },
  }
  const entries = Object.fromEntries(
    botTools(admin, agent('main-1'), taskClient, async signal => { sessionCalls.push(['lineage', signal]) })
      .map(([name, description, schema, run]) => [name, { description, schema, run }]),
  )
  for (const name of ['bot_tasks_list', 'bot_task_update', 'bot_plan_propose', 'kode_progress_snapshot']) {
    assert.match(entries[name].description, /raw task-\.\.\. IDs/, name)
  }
  assert.equal(entries.bot_task_update.schema.task_id.type, 'string')
  const updated = await entries.bot_task_update.run(taskArgs, taskSignal)
  assert.deepEqual(adminCalls, [], 'bot_task_update must not call workbench/bot-tasks')
  assert.deepEqual(sessionCalls, [
    ['lineage', taskSignal],
    ['/api/v1/messaging/session-tools/call', { name: 'bot_task_update', arguments: taskArgs }, taskSignal],
  ])
  assert.equal(updated.task_id, 'task-1')
  const calls = []
  const signal = new AbortController().signal
  const args = { action: 'add', workspaces: ['/projects/example'], git_url: 'https://example.com/example.git',
    name: 'Example', register_workspace: false, reason: 'Review the project' }
  const client = { call: async (...request) => { calls.push(request); return { task: { status: 'needs_user' } } } }
  const [, , schema, run] = botTools({}, agent('main-1'), client, async signal => { calls.push(['lineage', signal]) })
    .find(([name]) => name === 'bot_workspaces_propose')
  assert.equal(schema.git_url.type, 'string')
  assert.equal(schema.name.type, 'string')
  assert.equal(schema.register_workspace.type, 'boolean')
  assert.equal(schema.register_workspace.default, true)
  assert.equal((await run(args, signal)).task.status, 'needs_user')
  assert.deepEqual(calls, [['lineage', signal], ['/api/v1/messaging/session-tools/call',
    { name: 'bot_workspaces_propose', arguments: args }, signal]])
})

test('all partner tools link lineage and use the session gate exclusively', async () => {
  const calls = []
  const signal = new AbortController().signal
  const client = { call: async (...request) => {
    calls.push(request)
    return { tasks: [{ id: 't', short_id: '0123456789', updated: 1 }] }
  } }
  const tools = botTools({}, agent('main'), client, async s => calls.push(['link', s]))
  assert.equal(tools.length, 9)
  for (const [name, , , run] of tools) {
    const args = { include_closed: true, evolution: true }
    const result = await run(args, signal)
    assert.deepEqual(calls.splice(0), [['link', signal],
      ['/api/v1/messaging/session-tools/call', { name, arguments: args }, signal]])
    if (name === 'bot_tasks_list') assert.equal(result.tasks[0].task_id, 't')
  }
})

test('owner lookup propagates a missing Bridge route without inferring ownership', async () => {
  const { admin, calls } = fakeAdmin()
  await assert.rejects(ownerOf(admin, 'main-1', '/bots/b1'), { status: 404 })
  assert.equal(calls.length, 2)
})

test('Bridge task board and DSH tools share ownership for descendants and DTO-only sessions', {
  skip: !process.env.KODE_TEST_BACKEND_URL, timeout: 20000,
}, async () => {
  const hub = await isolatedHub('board-tool-owners')
  try {
    const prefix = '/api/v1/messaging/'
    const path = prefix + 'workbench/bots'
    const saveBot = async name => (await hub.client.call(path, {
      action: 'upsert', bot: { name, backend_key: 'claude', delegation: { enabled: false } },
    })).saved_id
    const inherited = await saveBot('Inherited board')
    const published = await saveBot('Published board')
    await hub.client.call(path, { action: 'adopt', id: inherited, session: 'adopted' })
    await hub.client.call(prefix + 'workbench/documents/session-tree', {
      expected_revision: 0, value: { links: {
        helper: { parent: 'adopted' }, grandchild: { parent: 'helper' },
        'remote-shadow': { parent: 'adopted', child_node_id: 'another-node' },
      } },
    })
    await hub.client.call(prefix + 'runtime/publish', {
      runtime: 'dsh', boot_id: 'board-fixture', sessions: ['grandchild', 'dto-only', 'unknown-bot'].map(id => ({
        session_id: id, dto: { title: id, status: 'idle', backend_key: 'codex', bot_id: id === 'unknown-bot' ? 'gone' : published },
      })),
    })
    for (const [id, expected] of [['grandchild', inherited], ['dto-only', published], ['unknown-bot', null], ['remote-shadow', null]]) {
      const registration = await hub.client.call(prefix + 'sessions', { session_id: id, runtime: 'dsh', title: id })
      const client = hub.client.forSession(registration.owner_token)
      const policy = await client.call(prefix + 'session-tools/catalog')
      assert.equal(policy.botId, expected)
      assert.equal(Boolean(policy.taskBoard), Boolean(expected))
      await assert.rejects(client.call(`${path}/owner?session_id=adopted`), { status: 403 })
      const update = tool(hub.client, agent(id), 'bot_task_update', client)
      const list = tool(hub.client, agent(id), 'bot_tasks_list', client)
      if (!expected) {
        await assert.rejects(update({ title: id, bot: inherited }), /only available in bot sessions/)
        await assert.rejects(list({}), /only available in bot sessions/)
      } else {
        const result = await update({ title: id, bot: expected === inherited ? published : inherited })
        const after = await client.call(prefix + 'session-tools/catalog')
        assert.deepEqual(after.taskBoard.openTasks.map(row => row.id), [result.task_id])
        assert.deepEqual((await list({})).tasks.map(row => row.task_id), [result.task_id])
      }
    }
    const mainReg = await hub.client.call(prefix + 'sessions', { session_id: 'main-echo', runtime: 'dsh', title: 'Main echo' })
    await hub.client.call(path, {
      action: 'set_main_session', id: published, session: { runtime: 'dsh', session_id: 'main-echo' },
    })
    const mainClient = hub.client.forSession(mainReg.owner_token)
    const mainUpdate = tool(hub.client, agent('main-echo'), 'bot_task_update', mainClient)
    const pending = await mainUpdate({ title: 'Approve rollout', status: 'needs_user', reason: '等待用户拍板' })
    const resumed = await mainUpdate({
      task_id: pending.task_id, status: 'in_progress', reason: '用户已在同轮对话确认继续',
    })
    assert.equal(resumed.status, 'in_progress')
    const inbox = await mainClient.call(prefix + 'events?after=0')
    assert.equal(
      inbox.events.some(row => JSON.stringify(row).includes('用户已同意')),
      false,
      'DSH bot_task_update must not self-echo owner approval notices into main session inbox',
    )
  } finally {
    await hub.close()
  }
})

test('a bot keeps its own task board and links the conversation doing a task', async () => {
  const { admin, calls: adminCalls } = fakeAdmin()
  const events = []
  let nextResponse
  const client = {
    call: async (...request) => {
      events.push(['call', ...request])
      return nextResponse
    },
  }
  const [, , schema, update] = botTools(admin, agent('main-1'), client, async signal => {
    events.push(['lineage', signal])
  }).find(([name]) => name === 'bot_task_update')

  for (const field of [
    'task_id', 'id', 'title', 'detail', 'status', 'reason', 'due', 'due_hours',
    'link_session', 'link_node_id', 'depends_on', 'trace_id', 'parent_task_id', 'unlink_session',
  ]) {
    assert.ok(Object.hasOwn(schema, field), `missing schema property: ${field}`)
  }

  const signal = new AbortController().signal
  const dueMs = Date.UTC(2026, 11, 1, 10, 0, 0)
  const updatedMs = Date.UTC(2026, 11, 1, 9, 0, 0)
  const fullDetail = 'd'.repeat(450)
  const fullArgs = {
    task_id: 'task-1',
    title: 'Fix login',
    status: 'waiting',
    detail: fullDetail,
    reason: 'CI 排队',
    due: '2026-12-01',
    due_hours: 12,
    link_session: 'session-helper-9',
    link_node_id: 'node-2',
    depends_on: ['task-0'],
    trace_id: 'trace-42',
    parent_task_id: 'plan-1',
    unlink_session: false,
  }
  nextResponse = {
    task_id: 'task-1',
    task: {
      id: 'task-1',
      short_id: '0123456789',
      bot: 'b1',
      kind: 'task',
      title: 'Fix login',
      status: 'waiting',
      reason: 'CI 排队',
      detail: fullDetail,
      due: dueMs,
      session_uuid: 'session-helper-9',
      updated: updatedMs,
    },
  }
  const compacted = await update(fullArgs, signal)
  assert.deepEqual(compacted, {
    task_id: 'task-1',
    short_id: '0123456789',
    title: 'Fix login',
    status: 'waiting',
    reason: 'CI 排队',
    detail: 'd'.repeat(400),
    due: new Date(dueMs).toISOString(),
    session_id: 'session-helper-9',
    kind: 'task',
    updated: new Date(updatedMs).toISOString(),
  })
  assert.deepEqual(events, [
    ['lineage', signal],
    ['call', '/api/v1/messaging/session-tools/call', { name: 'bot_task_update', arguments: fullArgs }, signal],
  ])
  assert.equal(adminCalls.some(([path]) => path.includes('/workbench/bot-tasks')), false)

  // Compatibility with supply_evidence responses (no `task` wrapper) and optional linkNativeLineage.
  events.length = 0
  const evidenceArgs = { task_id: 'task-1', status: 'needs_user', detail: 'PR Ready', reason: '请审阅 PR' }
  const supplyEvidence = {
    task_id: 'task-1',
    updated: false,
    action: 'supply_evidence',
    missing: ['GitHub PR URL'],
  }
  nextResponse = supplyEvidence
  const withoutLineage = tool(admin, agent('main-1'), 'bot_task_update', client)
  assert.deepEqual(await withoutLineage(evidenceArgs, signal), supplyEvidence)
  assert.deepEqual(events, [
    ['call', '/api/v1/messaging/session-tools/call', { name: 'bot_task_update', arguments: evidenceArgs }, signal],
  ])
  assert.equal(adminCalls.length, 0, 'bot_task_update never hits admin endpoints')
})

test('a WeCom draft uses the caller session and preserves attachments', async () => {
  const calls = []
  const client = { call: async (...args) => { calls.push(args); return { task: { id: 'd' } } } }
  const args = { chat_id: 'g', attachments: ['/tmp/report.pdf'] }
  assert.equal(await draftOutbound(client, args, undefined, null), null)
  const result = await draftOutbound(client, args, undefined, { outbound: 'draft', id: 'b' })
  assert.equal(result.draft_id, 'd')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], '/api/v1/messaging/session-tools/call')
  assert.equal(calls[0][1].name, 'bot_outbound_draft')
  assert.equal(calls[0][1].arguments.bot, undefined)
  assert.deepEqual(calls[0][1].arguments.payload.attachments, args.attachments)
})

test('the bots API proxies task actions and sends an approved draft once', async () => {
  let handler
  const calls = [], sent = []
  const draft = { id: 'task-d', bot: 'bot-x', kind: 'outbound', status: 'needs_user', payload: { channel: 'wecom', chat_id: 'g1', content: 'old', format: 'markdown' } }
  const fileDraft = { id: 'task-f', bot: 'bot-x', kind: 'outbound', status: 'needs_user', payload: { channel: 'wecom', chat_id: 'g1', content: '', format: 'markdown', attachments: ['/tmp/report.pdf'] } }
  const drafts = [draft, fileDraft]
  const backend = { call: async (path, body) => {
    calls.push([path, body])
    if (path.endsWith('/bot-tasks') && !body) return { tasks: drafts }
    if (body?.action === 'upsert' && body.task?.status === 'done') {
      const row = drafts.find(item => item.id === body.task.id)
      if (row) row.status = 'done'
    }
    return { task: body?.task ?? null }
  } }
  const wecom = { sendMessage: async args => { sent.push(args); return { ok: true } } }
  registerBotsApi({ get: () => undefined, connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, webServer: { register: route => { handler = route.handler } } }, backend, { wecom })
  const post = async body => { const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }; await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify(body) } }, res); return res }
  await post({ action: 'task_approve', id: 'plan-1', note: 'ok' })
  assert.deepEqual(calls.at(-1), ['/api/v1/messaging/workbench/bot-tasks', { id: 'plan-1', note: 'ok', action: 'approve' }])
  const res = await post({ action: 'outbox_send', id: 'task-d', content: '改过的内容' })
  assert.deepEqual(res.body, { sent: true })
  assert.deepEqual(sent, [{ chat_id: 'g1', content: '改过的内容', format: 'markdown', owner_bot_id: 'bot-x' }], 'sent as the drafting 伙伴\'s WeCom bot')
  assert.equal(calls.at(-1)[1].task.status, 'done')
  assert.equal(calls.at(-1)[1].task.payload.content, '改过的内容')
  assert.equal((await post({ action: 'outbox_send', id: 'task-d' })).body.error, '这条草稿已经处理过了')
  assert.equal(sent.length, 1)
  const fileRes = await post({ action: 'outbox_send', id: 'task-f' })
  assert.deepEqual(fileRes.body, { sent: true })
  assert.deepEqual(sent.at(-1), { chat_id: 'g1', content: '', format: 'markdown', owner_bot_id: 'bot-x', attachments: ['/tmp/report.pdf'] })
})

test('tui-originated bot main sessions and adopted subtasks are recognized seamlessly in dsh', async () => {
  const { botsView } = await import('../src/bots-api.js')
  const roster = {
    bots: [
      { id: 'b1', name: 'Kit', backend_key: 'claude', main_session: { runtime: 'gui', session_id: 'uuid-tui-main' } },
    ],
    adopted: { 'uuid-tui-worker': 'b1' },
    main_aliases: { b1: ['uuid-tui-main', 'dsh-imported-main'] },
    adopted_aliases: { 'uuid-tui-worker': 'b1', 'dsh-imported-worker': 'b1' },
    homes: { b1: '/bots/b1' },
  }
  const runtime = {
    profiles: { list: () => [], sharedState: {} },
    hasRuntime: () => true,
    bindings: new Map([
      ['dsh-bound-main', { threadId: 'uuid-tui-main' }],
      ['dsh-bound-worker', { threadId: 'uuid-tui-worker' }],
    ]),
  }
  const view = botsView(roster, {
    runtime,
    sessions: [
      { sessionId: 'dsh-bound-main', title: 'Kit Main', updatedAt: 20 },
      { sessionId: 'dsh-bound-worker', title: 'Worker Subtask', updatedAt: 10 },
    ],
    archived: new Set(),
    workspaces: [],
  })
  assert.equal(view.bots[0].main_session_id, 'dsh-bound-main')
  assert.deepEqual(
    view.bots[0].sessions.map(s => [s.id, s.kind, s.adopted]),
    [
      ['dsh-bound-main', 'main', false],
      ['dsh-bound-worker', 'subtask', true],
    ],
  )

})

test('partner proposals forward evidence using the session-scoped Bridge tool', async () => {
  const calls = []
  const signal = new AbortController().signal
  const args = { title: 'Review coverage', proposal: {
    category: 'test_gap',
    evidence: [{ kind: 'test', ref: 'test/example.test.js', summary: 'A branch has no coverage' }],
    impact: 'Cover the regression',
    plan: [{ title: 'Add coverage' }],
    risk: 'low',
    cost: { tokens_est: 200, duration_min: 5, needs_worktree: true },
    dedup_key: 'example-branch',
  } }
  const client = { call: async (...request) => { calls.push(request); return { task_id: 'proposal-1' } } }
  const [, , , run] = botTools({}, agent('main-1'), client, async signal => { calls.push(['lineage', signal]) })
    .find(([name]) => name === 'bot_proposal_create')
  assert.equal((await run(args, signal)).task_id, 'proposal-1')
  assert.deepEqual(calls, [['lineage', signal], ['/api/v1/messaging/session-tools/call',
    { name: 'bot_proposal_create', arguments: args }, signal]])
})
