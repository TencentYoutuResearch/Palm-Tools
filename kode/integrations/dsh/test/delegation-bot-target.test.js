import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validate } from '../../../contracts/validate.mjs'
import { apply, annotateSessionCreateTimeout } from '../src/host.js'
import { compactSessionCatalog, sessionListParameters, summarizeBotDelegation } from '../src/session-search.js'
import { requestedBotTarget, requestedRoleId, roleCatalogSummary } from '../src/session-create.js'

test('requestedBotTarget, requestedRoleId and roleCatalogSummary handle bot targets and reject conflicts', () => {
  assert.deepEqual(requestedBotTarget({ bot_id: 'bot_design_01' }), {
    botId: 'bot_design_01',
    botSessionMode: 'child',
  })
  assert.deepEqual(requestedBotTarget({ bot_id: 'bot_design_01', bot_session_mode: 'main' }), {
    botId: 'bot_design_01',
    botSessionMode: 'main',
  })
  assert.equal(requestedBotTarget({ role_id: 'design-review' }), undefined)
  assert.throws(() => requestedBotTarget({ bot_id: 'bot_1', role_id: 'r1' }), /cannot be combined/)
  assert.throws(() => requestedRoleId({ bot_id: 'bot_1', role_id: 'r1' }), /cannot be combined/)
  assert.throws(() => requestedBotTarget({ bot_id: 'bot_1', model: 'gpt-5' }), /without agent, model/)
  assert.throws(() => requestedBotTarget({ bot_id: 'bot_1', bot_session_mode: 'queue' }), /child.*main/)

  const summary = roleCatalogSummary([
    { id: 'design-review', name: 'UI 走查', description: '检查对比度', target_kind: 'bot', bot_id: 'bot_design_01', bot_name: '小艺（设计）', bot_session_mode: 'child', bot_status: 'available' },
  ])
  assert.match(summary, /"target_kind":"bot"/)
  assert.match(summary, /"bot_id":"bot_design_01"/)
  assert.match(summary, /"bot_status":"available"/)
})

test('compactSessionCatalog preserves bots summary and bot-targeted delegationRoles under contract schema', () => {
  const catalog = {
    hosts: [{ name: '此计算机', kind: 'local', workspaces: [] }],
    workspaces: [],
    agentConfigurations: [{ name: 'Claude Code', type: 'claude' }],
    bots: [
      { id: 'bot_design_01', name: '小艺（设计）', backend_key: 'claude', model: 'claude-sonnet-4-6', has_main_session: true, status: 'available' },
    ],
    delegationRoles: [
      { id: 'design-review', name: 'UI 走查', description: '输出双色截图', target_kind: 'bot', bot_id: 'bot_design_01', bot_name: '小艺（设计）', bot_session_mode: 'child', bot_status: 'available' },
      { id: 'core-impl', name: '架构实现', description: '核心重构', target_kind: 'agent', profileId: 'builtin-codex', agent: 'Codex' },
    ],
    sessionNaming: { maxWords: 4, prompt: 'Intent-Detail' },
  }
  assert.deepEqual(validate('sessions-list-catalog', catalog), { ok: true, errors: [] })
  const large = {
    ...catalog,
    workspaces: Array.from({ length: 120 }, (_, i) => ({ id: `ws-${i}`, title: `Workspace ${i}`, path: `/example/workspace-${'x'.repeat(80)}-${i}` })),
  }
  const compact = compactSessionCatalog(large)
  assert.equal(compact.catalogTruncated, true)
  assert.equal(compact.bots.length, 1)
  assert.equal(compact.delegationRoles.length, 2)
  assert.deepEqual(validate('sessions-list-catalog', compact), { ok: true, errors: [] })
})

test('host kode_sessions_list(view=catalog) and kode_sessions_create route bot role_id/bot_id to child and main and surface errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bot-delegate-'))
  const tokenFile = join(root, 'admin.token')
  await writeFile(tokenFile, 'admin-secret')

  const calls = []
  const sessionListUrls = []
  let mockError = null
  const botsRosterPayload = {
    bots: [
      {
        id: 'bot_arch_00',
        name: '主架构师',
        backend_key: 'claude',
        delegation: {
          enabled: true,
          triggerPrompt: '优先拆派前端走查',
          roles: [
            { id: 'design-child', enabled: true },
            { id: 'disabled-role', enabled: false },
          ],
        },
      },
      {
        id: 'bot_design_01',
        name: '小艺（设计）',
        backend_key: 'claude',
        delegation: null,
      },
    ],
  }
  const catalogPayload = {
    botId: 'bot_arch_00',
    delegationEnabled: true,
    workspaces: [{ id: 'ws-1', title: 'kode', path: '/repo/kode' }],
    bots: [
      { id: 'bot_design_01', name: '小艺（设计）', backend_key: 'claude', model: 'claude-sonnet-4-6', has_main_session: true, status: 'available' },
    ],
    delegationRoles: [
      { id: 'design-child', name: 'UI 走查', description: '暗/亮走查', target_kind: 'bot', bot_id: 'bot_design_01', bot_name: '小艺（设计）', bot_session_mode: 'child', bot_status: 'available' },
      { id: 'dead-audit', name: '旧安全审计', description: '已删除伙伴', target_kind: 'bot', bot_id: 'bot_deleted', bot_session_mode: 'child', bot_status: 'unavailable' },
    ],
  }

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.url === '/api/v1/messaging/node') {
      return send(200, { node_id: 'local-node', message_titles: true, queued_messages: true })
    }
    if (req.url === '/api/v1/messaging/sessions' && req.method === 'POST') {
      return send(200, { owner_token: 'session-token', session: { address: { node_id: 'local-node', session_id: body.session_id }, title: body.title } })
    }
    if (req.url?.startsWith('/api/v1/messaging/sessions') && req.method === 'GET') {
      sessionListUrls.push(req.url)
      return send(200, { sessions: [] })
    }
    if (req.url === '/api/v1/messaging/workbench/bots' && req.method === 'GET') {
      return send(200, botsRosterPayload)
    }
    if (req.url?.startsWith('/api/v1/messaging/events')) return send(200, { events: [], cursor: 0 })
    if (req.url?.startsWith('/api/v1/messaging/integrations')) return send(200, { messaging_enabled: true })
    if (req.url === '/api/v1/messaging/session-tools') {
      return send(200, {
        tools: [{
          name: 'kode_sessions_create',
          inputSchema: {
            properties: {
              role_id: { type: 'string' },
              bot_id: { type: 'string' },
              bot_session_mode: { type: 'string' },
              task_id: { type: 'string' },
            },
          },
        }],
      })
    }
    if (req.url === '/api/v1/messaging/session-tools/catalog') return send(200, catalogPayload)
    if (req.url === '/api/v1/messaging/session-tools/call') {
      calls.push(body)
      if (mockError) return send(400, { error: mockError })
      const args = body.arguments
      if (args.role_id === 'design-child') {
        return send(200, {
          created: true,
          runtime: 'dsh',
          target: { node_id: 'local-node', session_id: 'session-bot-child-1' },
          title: args.title,
          cwd: '/repo/kode',
          agent: 'dsh:claude',
          model: 'claude-sonnet-4-6',
          target_kind: 'bot',
          bot_id: 'bot_design_01',
          bot_name: '小艺（设计）',
          bot_session_mode: 'child',
          role_id: 'design-child',
          delegation_chain: ['bot_arch_00', 'bot_design_01'],
          message_id: 'msg-child-1',
          delivery_status: 'queued',
        })
      }
      if (args.bot_id === 'bot_design_01' && args.bot_session_mode === 'main') {
        return send(200, {
          created: false,
          delivered_to_main: true,
          runtime: 'dsh',
          target: { node_id: 'local-node', session_id: 'session-bot-main-1' },
          title: args.title,
          agent: 'claude',
          target_kind: 'bot',
          bot_id: 'bot_design_01',
          bot_name: '小艺（设计）',
          bot_session_mode: 'main',
          delegation_chain: ['bot_arch_00', 'bot_design_01'],
          message_id: 'msg-main-1',
          short_id: '0123456789',
          delivery_status: 'queued',
        })
      }
      return send(400, { error: 'unexpected arguments' })
    }
    return send(200, {})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const url = `http://127.0.0.1:${port}`

  const disposers = []
  const tools = new Map()
  const agent = {
    id: 'session-caller-1',
    session: { header: { title: '主架构师' }, snapshotEvents: () => [] },
    followup() {},
    ctx: {
      get: () => undefined,
      tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
      parallel: async () => {},
    },
  }
  const ctx = {
    agents: { list: () => [agent], get: id => id === agent.id ? agent : undefined },
    logger: { warn() {} },
    on: () => () => {},
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    inject() {},
    get: name => name === 'kodeSessionCreator'
      ? { catalog: async ({ callerCatalog } = {}) => callerCatalog?.delegationRoles ?? [], create: async () => { throw new Error('local creator should not run for bot targets') } }
      : undefined,
  }

  try {
    await apply(ctx, { url, tokenFile, stateFile: join(root, 'state.json'), pollMs: 5000, resumeInactive: false })

    // 1) kode_sessions_list description advertises scope: "bot" + botId, schema exposes include_archived,
    // and view='catalog' exposes bots delegation override summary (inherit vs override) + callerBot.
    const listTool = tools.get('kode_sessions_list')
    assert.match(listTool.description, /scope:\s*"bot"/)
    assert.match(listTool.description, /botId/)
    assert.equal(listTool.parameters.properties.include_archived.type, 'boolean')
    assert.equal(sessionListParameters.include_archived.type, 'boolean')

    const catalog = await listTool.execute({ view: 'catalog' }, { agent })
    assert.deepEqual(validate('sessions-list-catalog', catalog), { ok: true, errors: [] })
    assert.equal(catalog.bots.length, 1)
    assert.equal(catalog.bots[0].id, 'bot_design_01')
    assert.deepEqual(catalog.bots[0].delegation, { mode: 'inherit' })
    assert.deepEqual(catalog.callerBot, {
      id: 'bot_arch_00',
      name: '主架构师',
      delegation: {
        mode: 'override',
        enabled: true,
        hasTriggerPrompt: true,
        roleCount: 2,
        enabledRoleCount: 1,
        roleIds: ['design-child', 'disabled-role'],
      },
    })
    assert.deepEqual(summarizeBotDelegation(null), { mode: 'inherit' })

    // include_archived defaults to omitted (legacy-backend safe) and passes through when true
    await listTool.execute({}, { agent })
    await listTool.execute({ include_archived: false }, { agent })
    await listTool.execute({ include_archived: true }, { agent })
    await listTool.execute({ workspace: 'kode', include_archived: true }, { agent })
    assert.deepEqual(sessionListUrls, [
      '/api/v1/messaging/sessions',
      '/api/v1/messaging/sessions',
      '/api/v1/messaging/sessions?include_archived=true',
      '/api/v1/messaging/sessions?workspace_metadata=true&include_archived=true',
    ])

    // annotateSessionCreateTimeout enriches timeout errors with dedup & idempotency_key guidance
    const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const annotated = annotateSessionCreateTimeout(timeoutErr, { idempotencyKey: 'create-key-42' })
    assert.match(annotated.message, /kode_sessions_list/)
    assert.match(annotated.message, /create-key-42/)
    assert.equal(annotated.timedOut, true)
    const aborted = new AbortController()
    aborted.abort()
    assert.equal(annotateSessionCreateTimeout(timeoutErr, { signal: aborted.signal, idempotencyKey: 'k' }), timeoutErr)
    const regularErr = new Error('ERR_BOT_UNAVAILABLE')
    assert.equal(annotateSessionCreateTimeout(regularErr, { idempotencyKey: 'k' }), regularErr)
    const designRole = catalog.delegationRoles.find(r => r.id === 'design-child')
    assert.equal(designRole.target_kind, 'bot')
    assert.equal(designRole.bot_id, 'bot_design_01')
    assert.equal(designRole.bot_name, '小艺（设计）')
    assert.equal(designRole.bot_session_mode, 'child')
    assert.equal(designRole.bot_status, 'available')
    const deadRole = catalog.delegationRoles.find(r => r.id === 'dead-audit')
    assert.equal(deadRole.bot_status, 'unavailable')

    const getService = ctx.get
    ctx.get = () => undefined
    const unavailable = await tools.get('kode_sessions_list').execute({ view: 'catalog' }, { agent })
    ctx.get = getService
    assert.match(unavailable.delegationRolesError, /Cannot read delegation roles/)
    assert.deepEqual(validate('sessions-list-catalog', unavailable), { ok: true, errors: [] })

    // 2) kode_sessions_create with bot role_id routes to child mode via bridge session-tools/call.
    const create = tools.get('kode_sessions_create')
    const childResult = await create.execute({
      title: 'UI-Audit',
      task: '检查暗色主题',
      role_id: 'design-child',
      idempotency_key: 'k-child-1',
    }, { agent })
    assert.equal(childResult.status, 'assigned')
    assert.equal(childResult.target_kind, 'bot')
    assert.equal(childResult.bot_id, 'bot_design_01')
    assert.equal(childResult.bot_name, '小艺（设计）')
    assert.equal(childResult.bot_session_mode, 'child')
    assert.deepEqual(childResult.delegation_chain, ['bot_arch_00', 'bot_design_01'])
    assert.equal(childResult.address.session_id, 'session-bot-child-1')

    // 3) kode_sessions_create with direct bot_id + bot_session_mode='main' delivers to partner main session.
    const mainResult = await create.execute({
      title: 'Sync-Design',
      task: '同步设计规范决议',
      bot_id: 'bot_design_01',
      bot_session_mode: 'main',
      idempotency_key: 'k-main-1',
    }, { agent })
    assert.equal(mainResult.status, 'delivered')
    assert.equal(mainResult.delivered_to_main, true)
    assert.equal(mainResult.short_id, '0123456789')
    assert.equal(mainResult.bot_session_mode, 'main')
    assert.equal(mainResult.address.session_id, 'session-bot-main-1')
    assert.equal(calls.at(-1).arguments.bot_id, 'bot_design_01')
    assert.equal(calls.at(-1).arguments.bot_session_mode, 'main')

    // 4) ERR_BOT_UNAVAILABLE and ERR_DELEGATION_CYCLE propagate explicitly with no silent fallback.
    mockError = 'target partner bot_deleted is deleted or unavailable (ERR_BOT_UNAVAILABLE)'
    await assert.rejects(
      create.execute({ title: 'Dead-Audit', task: 'run', role_id: 'dead-audit', idempotency_key: 'k-dead-1' }, { agent }),
      /ERR_BOT_UNAVAILABLE/,
    )
    mockError = 'delegation cycle detected: bot_arch_00 -> bot_design_01 -> bot_arch_00 (ERR_DELEGATION_CYCLE)'
    await assert.rejects(
      create.execute({
        title: 'Loop-Back',
        task: 'loop',
        bot_id: 'bot_arch_00',
        delegation_chain: ['bot_arch_00', 'bot_design_01'],
        idempotency_key: 'k-cycle-1',
      }, { agent }),
      /ERR_DELEGATION_CYCLE/,
    )
  } finally {
    for (const dispose of disposers) { try { await dispose() } catch {} }
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  }
})
