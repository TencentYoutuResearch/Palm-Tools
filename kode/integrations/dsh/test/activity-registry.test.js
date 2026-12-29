import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTIVITY_CONTRACT_VERSION,
  createActivityRegistry,
  normalizeActivityItem,
} from '../src/activity-registry.js'

test('activity registry normalizes provider items and keeps card/drawer budgets independent', async () => {
  const item = normalizeActivityItem('provider-a', {
    id: 'item-1',
    schemaVersion: 99,
    title: '发布确认',
    summary: '摘要',
    scope: { kind: 'plugin', label: '插件 · 回复草稿' },
    kindLabel: '插件自定义',
    kindTone: 'teal',
    status: { value: 'needs-review', label: 'needs-review', tone: 'red' },
    createdAt: 100,
    updatedAt: 200,
    sessionId: 'session-1',
    supersedes: ['task:1', 'task:1'],
    actions: [
      { id: 'send', label: '发送', style: 'primary', scope: 'both', payload: { kind: 'reply' } },
      { id: 'save', label: '保存', style: 'secondary', scope: 'draft' },
      { id: 'bad key', label: '非法' },
    ],
    card: {
      meta: '目标群：palm-device 研发群',
      blocks: [
        { type: 'field', label: '问题', value: '今天能发布吗？' },
        { type: 'unknown', label: '未知', value: '安全降级为文本' },
        { type: 'unknown-empty' },
        ...Array.from({ length: 45 }, (_, index) => ({ type: 'text', text: `card-${index}` })),
      ],
      rationale: '确认后由插件发送',
      tags: ['发布', '#发布'],
      actions: ['send', 'missing'],
    },
    drawer: {
      title: '详情标题',
      meta: '插件 · 回复草稿',
      banner: { title: '请确认', text: '发送前核对', tone: 'warning' },
      sections: [
        { id: 'question', title: '问题', blocks: [{ type: 'text', text: '完整问题' }] },
        { id: 'draft', title: '草稿', blocks: [{ type: 'draft', value: '回复正文', editable: true, saveActionId: 'save' }] },
      ],
      footerNote: '发送后不可撤回',
      actions: ['send'],
    },
  })
  assert.equal(item.itemId, 'item-1')
  assert.equal(item.schemaVersion, 99)
  assert.equal(item.scopeKind, 'plugin')
  assert.equal(item.scopeLabel, '插件 · 回复草稿')
  assert.equal(item.kindTone, 'cyan')
  assert.deepEqual(item.status, { value: 'needs-review', label: 'needs-review', tone: 'rose' })
  assert.deepEqual(item.supersedes, ['task:1'])
  assert.equal(item.actions.length, 2)
  assert.equal(item.actions[1].style, 'outline')
  assert.equal(item.actions[1].scope, 'draft')
  assert.equal(item.card.meta, '目标群：palm-device 研发群')
  assert.equal(item.card.blocks.length, 40)
  assert.equal(item.card.blocks[1].type, 'text')
  assert.equal(item.card.blocks[1].text, '安全降级为文本')
  assert.equal(item.drawer.sections.length, 2, 'drawer blocks keep their own budget')
  assert.equal(item.drawer.sections[1].blocks[0].type, 'draft')
  assert.deepEqual(item.card.tags, ['发布'])
  assert.deepEqual(item.card.actionIds, ['send'])
  assert.deepEqual(item.drawer.actionIds, ['send'])
  assert.equal(item.drawer.banner.tone, 'amber')
})

test('activity registry isolates provider failures, timeouts, invalid versions and duplicate items', async () => {
  const warnings = []
  const registry = createActivityRegistry({
    logger: { warn: message => warnings.push(message) },
    listTimeoutMs: 20,
    actTimeoutMs: 20,
  })
  registry.registerProvider({
    id: 'good',
    contractVersion: ACTIVITY_CONTRACT_VERSION,
    label: 'Good',
    async list() {
      return [
        { id: 'same', title: 'A' },
        { id: 'same', title: 'Duplicate' },
        { id: 'second', title: 'B', card: { blocks: [{ type: 'text', text: 'ok' }] } },
      ]
    },
    async listProcessed() {
      return [{ id: 'done', title: '已完成', resolvedAt: 500, result: { value: 'completed' } }]
    },
    async act(request) {
      if (request.actionId === 'fail') return { ok: false, code: 'blocked', error: '不能执行' }
      if (request.actionId === 'slow') return new Promise(() => {})
      return { ok: true, code: 'done', accepted: true }
    },
  })
  registry.registerProvider({
    id: 'broken',
    contractVersion: ACTIVITY_CONTRACT_VERSION,
    async list() { throw new Error('provider exploded') },
  })
  registry.registerProvider({
    id: 'hung',
    contractVersion: ACTIVITY_CONTRACT_VERSION,
    async list() { return new Promise(() => {}) },
  })
  assert.throws(
    () => registry.registerProvider({ id: 'future', contractVersion: 2, list: async () => [] }),
    error => error.code === 'unsupported_contract_version',
  )
  assert.throws(
    () => registry.registerProvider({ id: 'no-list', contractVersion: 1 }),
    error => error.code === 'invalid_provider',
  )

  const listed = await registry.list({ now: 1000 })
  assert.deepEqual(listed.items.map(item => item.entityKey), ['plugin:good:same', 'plugin:good:second'])
  assert.equal(listed.items[0].updatedAt, null)
  assert.equal(listed.items[0].blocking, false)
  assert.equal(listed.errors.length, 2)
  assert.equal(listed.errors.some(error => error.providerId === 'broken'), true)
  assert.equal(listed.errors.some(error => /timed out/.test(error.message)), true)
  assert.equal(warnings.filter(message => message.includes('broken')).length, 1)
  await registry.list()
  assert.equal(warnings.filter(message => message.includes('broken')).length, 1, 'repeat provider failures are deduplicated')

  const processed = await registry.listProcessed()
  assert.equal(processed.items.length, 1)
  assert.equal(processed.items[0].entityKey, 'plugin:good:done')
  assert.equal(processed.items[0].result.value, 'completed')

  const accepted = await registry.act({ providerId: 'good', itemId: 'second', actionId: 'ok', payload: { content: 'x' } })
  assert.deepEqual(accepted, { ok: true, code: 'done', message: '', accepted: true })
  const rejected = await registry.act({ providerId: 'good', itemId: 'second', actionId: 'fail' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'blocked')
  const timeout = await registry.act({ providerId: 'good', itemId: 'second', actionId: 'slow' })
  assert.equal(timeout.ok, false)
  assert.equal(timeout.code, 'provider_timeout')
  assert.equal((await registry.act({ providerId: 'missing', itemId: 'x', actionId: 'send' })).code, 'provider_not_found')
  assert.equal((await registry.act({ providerId: 'good', itemId: '', actionId: 'send' })).code, 'invalid_request')
  registry.dispose()
  assert.equal((await registry.act({ providerId: 'good', itemId: 'second', actionId: 'ok' })).code, 'registry_disposed')
})

test('activity registry supports providers returning { items } and idempotent replacement/disposal', async () => {
  const changes = []
  const registry = createActivityRegistry({ onChange: id => changes.push(id) })
  const disposeFirst = registry.registerProvider({
    id: 'replace',
    contractVersion: 1,
    async list() { return { items: [{ id: 'one', title: 'First' }] } },
  })
  registry.registerProvider({
    id: 'replace',
    contractVersion: 1,
    async list() { return { items: [{ id: 'two', title: 'Second' }] } },
  })
  const listed = await registry.list()
  assert.deepEqual(listed.items.map(item => item.itemId), ['two'])
  disposeFirst()
  assert.deepEqual((await registry.list()).items.map(item => item.itemId), ['two'])
  registry.notify()
  assert.equal(changes.at(-1), '')
  registry.dispose()
  assert.deepEqual(await registry.list(), { items: [], errors: [] })
})
