import assert from 'node:assert/strict'
import test from 'node:test'
import { createKodeBotTasks } from '../src/bot-tasks-bridge.js'

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function fakeAdmin() {
  const tasks = []
  const notified = []
  const bots = [
    { id: 'partner-secretary', name: '企微秘书', avatar: 'secretary.png' },
    { id: 'partner-review', name: '评审伙伴' },
  ]
  return {
    tasks,
    notified,
    async call(path, body) {
      if (path.endsWith('/workbench/bots')) return { bots: clone(bots) }
      if (path.endsWith('/workbench/bot-tasks') && body === undefined) return { tasks: clone(tasks) }
      if (path.endsWith('/workbench/notify-main')) {
        if (!body?.owner_partner_id || !body?.text) throw new Error('owner_partner_id and text are required')
        if (!bots.some(bot => bot.id === body.owner_partner_id)) throw new Error('unknown ownerPartnerId')
        notified.push(clone(body))
        return { ok: true, delivery: 'session-message', owner_partner_id: body.owner_partner_id }
      }
      if (!path.endsWith('/workbench/bot-tasks') || body?.action !== 'upsert') throw new Error(`unexpected call ${path}`)
      const input = body.task ?? {}
      if (!input.id) {
        if (!input.bot) throw new Error('new task must specify partner')
        if (!bots.some(bot => bot.id === input.bot)) throw new Error('unknown partner')
        const now = Date.now()
        const task = {
          id: `task-${tasks.length + 1}`,
          bot: input.bot,
          kind: input.kind ?? 'task',
          title: input.title ?? '',
          detail: input.detail ?? '',
          status: input.status ?? 'planned',
          reason: input.reason ?? '',
          payload: clone(input.payload ?? {}),
          session_id: null,
          session_uuid: null,
          due: input.due ?? null,
          nudged: 0,
          last_activity: now,
          created: now,
          updated: now,
          closed: ['done', 'cancelled'].includes(input.status) ? now : null,
        }
        tasks.push(task)
        return { task: clone(task) }
      }
      const task = tasks.find(row => row.id === input.id)
      if (!task) throw new Error('task not found')
      if (input.bot && input.bot !== task.bot) throw new Error('task cannot move')
      for (const key of ['kind', 'title', 'detail', 'status', 'reason', 'due']) {
        if (input[key] !== undefined) task[key] = input[key]
      }
      if (input.payload !== undefined) task.payload = clone(input.payload)
      task.updated = Date.now()
      task.closed = ['done', 'cancelled'].includes(task.status) ? task.updated : null
      return { task: clone(task) }
    },
  }
}

test('kodeBotTasks scopes writes to one source and requires a real owner partner', async () => {
  const admin = fakeAdmin()
  const bridge = createKodeBotTasks(admin, {
    resolveOwnerPartner: async agent => agent.partnerId,
  })
  const wecom = bridge.forSource('wecom-chat')

  await assert.rejects(
    wecom.upsert({ title: 'reply draft', kind: 'plan', status: 'needs_user' }),
    /ownerPartnerId is required/,
  )
  await assert.rejects(
    wecom.upsert({ ownerPartnerId: 'missing', title: 'reply draft' }),
    /unknown ownerPartnerId/,
  )

  const created = await wecom.upsert({
    ownerPartnerId: 'partner-secretary',
    sourceName: '企微消息',
    externalId: 'draft-1',
    threadId: 'chat-1',
    kind: 'plan',
    status: 'needs_user',
    title: '企微回复草稿 · 测试群',
    detail: '建议回复',
    payload: { steps: [{ title: '发送回复', detail: '建议回复' }], wecomChat: { draftId: 'draft-1' } },
  })
  assert.equal(created.created, true)
  assert.equal(created.task.bot, 'partner-secretary')
  assert.equal(created.task.payload.origin.source, 'wecom-chat')
  assert.equal(created.task.payload.origin.sourceName, '企微消息')
  assert.equal(created.task.payload.origin.externalId, 'draft-1')
  assert.equal(created.task.payload.steps[0].title, '发送回复')

  const updated = await wecom.upsert({
    ownerPartnerId: 'partner-secretary',
    externalId: 'draft-1',
    title: '企微回复草稿 · 测试群',
    detail: '更新后的建议回复',
    payload: { steps: [{ title: '发送回复', detail: '更新后的建议回复' }] },
  })
  assert.equal(updated.created, false)
  assert.equal(updated.task.id, created.task.id)
  assert.equal(updated.task.detail, '更新后的建议回复')
  assert.equal(updated.task.payload.origin.externalId, 'draft-1')
  assert.equal(updated.task.payload.wecomChat.draftId, 'draft-1')
  assert.equal(admin.tasks.length, 1)

  const tapd = bridge.forSource('tapd')
  assert.equal(await tapd.get(created.task.id), null)
  await assert.rejects(() => tapd.update(created.task.id, { title: 'cross-source' }), /task not found/)
})

test('kodeBotTasks preserves closed tasks, supports resolve, and verifies agent ownership', async () => {
  const admin = fakeAdmin()
  const bridge = createKodeBotTasks(admin, {
    resolveOwnerPartner: async agent => agent.partnerId,
  })
  const wecom = bridge.forSource('wecom-chat')
  const { task } = await wecom.upsert({
    ownerPartnerId: 'partner-secretary',
    externalId: 'draft-2',
    kind: 'plan',
    status: 'needs_user',
    title: '回复客户群',
    payload: { steps: [{ title: '发送回复' }] },
  })
  const resolved = await wecom.resolve(task.id, { status: 'done', reason: '已发送' })
  assert.equal(resolved.task.status, 'done')

  const duplicate = await wecom.upsert({
    ownerPartnerId: 'partner-secretary',
    externalId: 'draft-2',
    status: 'needs_user',
    title: '不应重新打开',
  })
  assert.equal(duplicate.unchanged, true)
  assert.equal(duplicate.task.status, 'done')

  const ownerScope = bridge.forAgent({ partnerId: 'partner-secretary' })
  const otherScope = bridge.forAgent({ partnerId: 'partner-review' })
  assert.equal((await ownerScope.get(task.id))?.id, task.id)
  assert.equal(await otherScope.get(task.id), null)
  assert.equal(await ownerScope.ownerPartnerId(), 'partner-secretary')
  const step = {
    id: 'task-step',
    bot: 'partner-secretary',
    kind: 'task',
    title: '发送企微回复',
    status: 'planned',
    closed: null,
  }
  admin.tasks.push(step)
  const updatedStep = await ownerScope.update(step.id, { status: 'done', reason: '已发送' })
  assert.equal(updatedStep.task.status, 'done')
  await assert.rejects(() => otherScope.update(step.id, { status: 'done' }), /not found/)

  const partners = await bridge.listPartners()
  assert.deepEqual(partners.map(row => row.id), ['partner-secretary', 'partner-review'])
  assert.equal(partners[0].name, '企微秘书')
})

test('kodeBotTasks.notifyMain sends a keyed task prompt to the partner main conversation', async () => {
  const admin = fakeAdmin()
  const bridge = createKodeBotTasks(admin)

  assert.equal((await bridge.notifyMain({ ownerPartnerId: '', text: '处理消息' })).code, 'owner_partner_required')
  assert.equal((await bridge.notifyMain({ ownerPartnerId: 'partner-secretary', text: '   ' })).code, 'text_required')
  assert.equal((await bridge.notifyMain({ ownerPartnerId: 'partner-secretary', text: '处理消息', key: 'bad key' })).code, 'invalid_key')

  const result = await bridge.notifyMain({
    ownerPartnerId: 'partner-secretary',
    text: '请处理企微群消息',
    title: '企微自动处理任务',
    key: 'wecom-chat.auto.uat_123',
    taskId: 'uat_123',
    partnerTaskId: 'task-1',
  })
  assert.equal(result.ok, true)
  assert.equal(result.delivery, 'session-message')
  assert.deepEqual(admin.notified, [{
    owner_partner_id: 'partner-secretary',
    text: '请处理企微群消息',
    key: 'wecom-chat.auto.uat_123',
    task_id: 'uat_123',
    partner_task_id: 'task-1',
  }])

  const fallback = await bridge.notifyMain({
    ownerPartnerId: 'partner-review',
    text: '没有显式 key 时按 taskId 生成幂等键',
    taskId: 'uat_456',
  })
  assert.equal(fallback.ok, true)
  assert.equal(admin.notified.at(-1).key, 'notify-main.uat_456')
  assert.equal(admin.notified.at(-1).title, undefined)
})
