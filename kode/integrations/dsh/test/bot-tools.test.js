import test from 'node:test'
import assert from 'node:assert/strict'
import { botTools, draftOutbound, ownerOf, scheduleSpec } from '../src/bot-tools.js'
import { registerBotsApi } from '../src/bots-api.js'
import { isolatedHub } from './support/isolated-hub.js'

function fakeAdmin({ outbound, owners = {} } = {}) {
  const calls = [], tasks = [], watches = []
  const roster = {
    bots: [
      { id: 'b1', name: 'Kit', main_session: { runtime: 'dsh', session_id: 'main-1' }, outbound },
      { id: 'b2', name: 'Rex' },
    ],
    adopted: { 'helper-1': 'b2' },
    homes: { b1: '/bots/b1', b2: '/bots/b2' },
  }
  const admin = {
    call: async (path, body) => {
      calls.push([path, body])
      if (path.endsWith('/workbench/bots')) return roster
      if (path.startsWith('/api/v1/messaging/workbench/bots/owner?')) {
        const id = new URL(`http://x${path}`).searchParams.get('session_id')
        if (Object.hasOwn(owners, id)) return { bot_id: owners[id] }
        throw Object.assign(new Error('not found'), { status: 404 })
      }
      if (path.includes('/workbench/watches')) {
        if (body?.action === 'upsert') { const id = body.id ?? `watch-${watches.length + 1}`; watches.push({ id, bot: body.bot, enabled: body.enabled, spec: body.spec }); return { watches, saved: id } }
        if (body?.action === 'delete') return { watches }
        return { watches, runs: [{ bot: 'b2', session_uuid: 'run-1' }] }
      }
      if (path.includes('/workbench/bot-tasks')) {
        if (body?.action === 'upsert') {
          const task = { id: body.task.id ?? `task-${tasks.length + 1}`, kind: 'task', status: 'planned', reason: '', detail: '', updated: 1, ...body.task }
          tasks.push(task); return { task }
        }
        return { tasks }
      }
      if (path.includes('/workbench/progress')) return { since: Number(new URL(`http://x${path}`).searchParams.get('since')), path }
      throw new Error(`unexpected ${path}`)
    },
  }
  return { admin, calls, tasks, watches }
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

test('a session belongs to the bot whose main, filed, run or own folder it is', async () => {
  const { admin } = fakeAdmin()
  assert.equal((await ownerOf(admin, 'main-1', '/repo')).bot.id, 'b1')
  assert.equal((await ownerOf(admin, 'helper-1', '/repo')).bot.id, 'b2', 'filed under a bot')
  assert.equal((await ownerOf(admin, 'run-1', '/repo')).bot.id, 'b2', 'a watch run')
  assert.equal((await ownerOf(admin, 'side', '/bots/b1/assets')).bot.id, 'b1', 'its own folder')
  assert.equal((await ownerOf(admin, 'stranger', '/bots/b10')).bot, undefined)
  await assert.rejects(tool(admin, agent('stranger'), 'bot_tasks_list')({}), /不属于任何伙伴/)
})

test('bot task tools prefer the Bridge owner and never let tool args select a bot', async () => {
  const { admin, calls, tasks } = fakeAdmin({ owners: { 'grandchild-1': 'b2', 'dto-only': 'b2', removed: 'gone', unowned: null } })
  const steps = [{ title: 'Verify' }]
  for (const id of ['grandchild-1', 'dto-only']) {
    await tool(admin, agent(id, '/bots/b1/assets'), 'bot_plan_propose')({ title: id, steps, bot: 'b1' })
    assert.equal(calls.at(-1)[1].task.bot, 'b2')
  }
  for (const id of ['removed', 'unowned']) {
    await assert.rejects(tool(admin, agent(id, '/bots/b1/assets'), 'bot_plan_propose')({ title: 'No write', steps }), /不属于任何伙伴/)
  }
  const unavailable = { call: (...args) => args[0].includes('/bots/owner?')
    ? Promise.reject(Object.assign(new Error('unavailable'), { status: 503 }))
    : admin.call(...args) }
  await assert.rejects(tool(unavailable, agent('main-1'), 'bot_plan_propose')({ title: 'No write', steps }), /unavailable/)
  await tool(admin, agent('main-1'), 'bot_plan_propose')({ title: 'Legacy main', steps })
  assert.deepEqual(tasks.map(row => row.bot), ['b2', 'b2', 'b1'])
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
        await assert.rejects(list({}), /不属于任何伙伴/)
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
  const { admin, calls: adminCalls, tasks } = fakeAdmin()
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

  tasks.push(
    { id: 't-open', short_id: '0123456789', bot: 'b1', title: 'open', status: 'in_progress', kind: 'task', updated: 1 },
    { id: 't-closed', bot: 'b1', title: 'old', status: 'done', closed: 5, kind: 'task', updated: 1 },
  )
  const listed = await tool(admin, agent('main-1'), 'bot_tasks_list')({})
  assert.ok(listed.tasks.some(row => row.task_id === 't-open' && row.short_id === '0123456789'))
  assert.ok(listed.tasks.every(row => row.status !== 'done'))
  assert.ok((await tool(admin, agent('main-1'), 'bot_tasks_list')({ include_closed: true })).tasks.some(row => row.task_id === 't-closed'))
})

test('plans wait for the user and schedules become time-triggered watches', async () => {
  const { admin, calls, watches } = fakeAdmin()
  const plan = await tool(admin, agent('main-1'), 'bot_plan_propose')({ title: 'Ship v2', summary: 'why', steps: [{ title: 'Migrate' }, { title: ' ' }, { title: 'Docs', detail: 'README' }] })
  const task = calls.at(-1)[1].task
  assert.equal(task.kind, 'plan'); assert.equal(task.status, 'needs_user')
  assert.deepEqual(task.payload.steps, [{ title: 'Migrate' }, { title: 'Docs', detail: 'README' }])
  assert.equal(plan.status, 'waiting_for_user')
  await assert.rejects(tool(admin, agent('main-1'), 'bot_plan_propose')({ title: 'x', steps: [] }), /至少/)

  const saved = await tool(admin, agent('main-1'), 'bot_schedule_upsert')({ name: '站会', cron: '0 9 * * 1-5', instructions: '写站会', wecom_chat_id: 'g1' })
  assert.equal(saved.schedule_id, 'watch-1')
  assert.deepEqual(watches[0].spec.on, { topic: 'schedule', match: { cron: '0 9 * * 1-5' } })
  assert.equal(watches[0].spec.policy.post_to_wecom, 'g1')
  assert.equal(watches[0].spec.policy.permission, 'plan', 'routines are read-only unless asked')
  const listed = await tool(admin, agent('main-1'), 'bot_schedules_list')({})
  assert.deepEqual(listed.schedules.map(row => [row.schedule_id, row.cron, row.wecom_chat_id]), [['watch-1', '0 9 * * 1-5', 'g1']])
  await assert.rejects(tool(admin, agent('main-1'), 'bot_schedule_delete')({ schedule_id: 'watch-404' }), /找不到/)
  assert.throws(() => scheduleSpec({ name: '', cron: '0 9 * * *', instructions: 'x' }), /名字/)
})

test('the progress snapshot is bounded and scoped to the bot', async () => {
  const { admin } = fakeAdmin()
  const before = Date.now()
  const snap = await tool(admin, agent('main-1'), 'kode_progress_snapshot')({ since_hours: 9999, workspace: '/repo' })
  assert.ok(snap.since >= before - 336 * 3_600_000 - 1000 && snap.since <= before - 336 * 3_600_000 + 1000)
  assert.match(snap.path, /bot=b1/)
  assert.match(snap.path, /workspace=%2Frepo/)
})

test('a bot that drafts outbound messages leaves WeCom sends for the user', async () => {
  const drafting = fakeAdmin({ outbound: 'draft' })
  const draft = await draftOutbound(drafting.admin, agent('main-1'), { chat_id: 'g1', content: '周报已更新\n详情见文档' }, undefined)
  assert.equal(draft.drafted, true)
  const task = drafting.calls.at(-1)[1].task
  assert.equal(task.kind, 'outbound'); assert.equal(task.status, 'needs_user')
  assert.deepEqual(task.payload, { channel: 'wecom', chat_id: 'g1', content: '周报已更新\n详情见文档', format: 'markdown' })
  const fileDraft = await draftOutbound(drafting.admin, agent('main-1'), { chat_id: 'g1', content: '', attachments: ['/tmp/report.pdf'] }, undefined)
  assert.equal(fileDraft.drafted, true)
  const fileTask = drafting.calls.at(-1)[1].task
  assert.deepEqual(fileTask.payload, { channel: 'wecom', chat_id: 'g1', content: '', format: 'markdown', attachments: ['/tmp/report.pdf'] })
  assert.match(fileTask.title, /1 个附件/)
  assert.equal(await draftOutbound(fakeAdmin().admin, agent('main-1'), { chat_id: 'g1', content: 'x' }), null, 'direct bots send as before')
  assert.equal(await draftOutbound(drafting.admin, agent('stranger'), { chat_id: 'g1', content: 'x' }), null, 'ordinary sessions send as before')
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

  const admin = { call: async path => {
    if (path.includes('/bots/owner?')) throw Object.assign(new Error('not found'), { status: 404 })
    return roster
  } }
  const boundMainAgent = {
    id: 'dsh-bound-main',
    session: { header: { cwd: '/elsewhere' } },
    ctx: { get: key => (key === 'kodeAgents' ? runtime : undefined) },
  }
  assert.equal((await ownerOf(admin, 'dsh-bound-main', '/elsewhere', undefined, ['uuid-tui-main'])).bot.id, 'b1')
  assert.equal((await ownerOf(admin, 'dsh-imported-worker', '/elsewhere')).bot.id, 'b1')
  // Verify bot_tasks_list works for the imported TUI main session inside DSH
  const adminWithTasks = {
    call: async path => (path.endsWith('/bot-tasks?bot=b1') ? { tasks: [] } : admin.call(path)),
  }
  const listRes = await tool(adminWithTasks, boundMainAgent, 'bot_tasks_list')({})
  assert.equal(listRes.bot, 'Kit')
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
  assert.equal(scheduleSpec({ name: 'Inspection', instructions: 'Check coverage', evolution: true }).policy.evolution, true)
})
