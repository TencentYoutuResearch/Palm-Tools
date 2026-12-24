import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerDelegationRolesApi, catalogDelegationRoles, normalizeRoles, auditDelegationRoutes, assertChangedRoleRoutes } from '../src/delegation-roles.js'

const role = { id: 'frontend', name: '前端', description: '开发交互与前端界面', profileId: 'custom-ui', model: 'model-a', reasoningEffort: 'high', enabled: true }

function fixture({ bots = [], index = null, seed = null } = {}) {
  let handler, auditHandler, document = seed ? { revision: 3, value: { version: 1, roles: structuredClone(seed) } } : { revision: 0, value: null }
  const calls = [], scans = []
  const profile = { id: 'custom-ui', name: '自定义前端', type: 'codebuddy', env: { PRIVATE: 'secret' } }
  // Saving checks what the CLI advertises right now; the audit reads the warm catalog.
  const runtime = { profiles: { list: () => [profile] }, hasRuntime: type => type === profile.type, adapter: {
    freshModels: async (...args) => { scans.push(args); return [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }] },
    listModels: async () => [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }],
  } }
  const backend = { call: async (path, input) => {
    if (path === '/api/v1/messaging/workbench/bots') return { bots: structuredClone(bots) }
    if (path === '/api/v1/messaging/workbench/documents/session-index') return { value: structuredClone(index), revision: 0 }
    assert.equal(path, '/api/v1/messaging/workbench/documents/delegation-roles')
    calls.push(input)
    if (input) {
      if (input.expected_revision !== document.revision) throw Object.assign(Error('configuration changed; reload before saving'), { status: 400 })
      document = { revision: document.revision + 1, value: input.value }
    }
    return document
  } }
  let auditService
  registerDelegationRolesApi({ webServer: { register(route) {
    if (route.path === '/api/kode/delegation-roles/audit') return auditHandler = route.handler
    assert.equal(route.path, '/api/kode/delegation-roles'); handler = route.handler
  } }, get: name => name === 'kodeDelegationRouteAudit' ? auditService : runtime }, backend)
  async function request(method = 'GET', input, kind = 'owner') {
    const req = Object.assign(Readable.from(input === undefined ? [] : [JSON.stringify(input)]), { method, headers: { 'content-type': 'application/json' } })
    const res = { setHeader() {}, end(raw) { this.data = JSON.parse(raw) } }
    await handler(req, res, { principal: { kind } })
    return { status: res.statusCode, data: res.data }
  }
  async function readAudit(kind = 'owner', method = 'GET') {
    const req = { method, headers: {} }, res = { setHeader() {}, end(raw) { this.data = JSON.parse(raw) } }
    await auditHandler(req, res, { principal: { kind } })
    return { status: res.statusCode, data: res.data }
  }
  return { request, readAudit, scans, calls, profile, runtime, bots, backend, setAuditService: service => { auditService = service } }
}

test('owner role configuration uses the existing profile, model scan and optimistic revision', async () => {
  const { request, calls, scans, runtime, profile } = fixture()
  assert.deepEqual(await request(), { status: 200, data: { revision: 0, roles: [] } })
  assert.equal((await request('POST', { expectedRevision: 0, roles: [role] }, 'guest')).status, 403)
  assert.equal(calls.length, 1)
  const save = roles => request('POST', { expectedRevision: 0, roles })
  const concurrent = await Promise.all([save([role]), save([role])])
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409])
  assert.deepEqual((await request()).data, { revision: 1, roles: [role] })
  assert.deepEqual(scans[0], ['kode-agent-custom-ui', profile, 'model-a'])
  runtime.profiles.list = () => []
  const off = { ...role, enabled: false }
  assert.equal((await request('POST', { expectedRevision: 1, roles: [off] })).status, 200)
  assert.equal((await request('POST', { expectedRevision: 2, roles: [role] })).status, 400)
  assert.equal((await request('POST', { expectedRevision: 2, roles: [] })).status, 200)
})

test('invalid and unsupported selections cannot be saved, and default selection does not scan models', async () => {
  const { request, scans } = fixture()
  const save = roles => request('POST', { expectedRevision: 0, roles })
  for (const roles of [[role,role], [{ ...role, profileId: 'nonexistent' }], [{ ...role, model: 'invented' }], [{ ...role, reasoningEffort: 'extreme' }], [{ ...role, model: undefined }], [{ ...role, description: '' }], [{ ...role, token: 'private' }]]) {
    assert.equal((await save(roles)).status, 400)
  }
  const count = scans.length
  assert.equal((await save([{ ...role, model: undefined, reasoningEffort: undefined }])).status, 200)
  assert.equal(scans.length, count)
})

test('model-facing role catalog publishes enabled records with known profiles and no profile secrets', () => {
  const { profile } = fixture()
  const { enabled, ...rest } = role
  const data = catalogDelegationRoles([role, { ...role, id: 'off', enabled: false }, { ...role, profileId: 'removed' }], [profile])
  assert.deepEqual(data, [{ ...rest, target_kind: 'agent', agent: profile.name }])
})

test('Cursor roles preserve legacy IDs and revalidate changes to Fast or model options alone', async () => {
  const { profile, runtime, request } = fixture()
  profile.type = 'cursor'
  const model = { id: 'grok-4.7', reasoningEfforts: [{ id: 'high' }], fastCapability: { transport: 'config-option' },
    modelConfigOptions: [{ id: 'context', options: [{ value: '256k' }, { value: '500k' }] }] }
  let scans = 0
  runtime.adapter.freshModels = async () => { scans++; return [model] }
  const legacy = { ...role, model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]' }
  const save = (expectedRevision, row) => request('POST', { expectedRevision, roles: [row] })
  assert.deepEqual((await save(0, legacy)).data.roles, [legacy])
  const configured = { ...role, model: model.id, fast: false, modelConfig: { context: '500k' } }
  assert.deepEqual((await save(1, configured)).data.roles, [configured])
  const [published] = catalogDelegationRoles((await request()).data.roles, [profile])
  assert.equal(published.fast, false)
  assert.deepEqual(published.modelConfig, configured.modelConfig)
  assert.equal((await save(2, { ...configured, name: 'new' })).status, 200)
  assert.equal(scans, 2)
  assert.equal((await save(3, { ...configured, modelConfig: { context: 'unknown' } })).status, 400)
  delete model.fastCapability
  assert.equal((await save(3, { ...configured, fast: true })).status, 400)
  assert.equal(scans, 4)
})

test('role option schemas reject invalid maps and require a model even for Fast off', async () => {
  const { request, scans } = fixture()
  for (const patch of [{ fast: 'true' }, { modelConfig: { _bad: 'x' } }, { modelConfig: { id: '\n' } },
    { modelConfig: { id: 'x'.repeat(257) } }, { modelConfig: null }, { model: undefined, fast: false }, { model: undefined, modelConfig: {} }]) {
    const result = await request('POST', { expectedRevision: 0, roles: [{ ...role, reasoningEffort: undefined, ...patch }] })
    assert.equal(result.status, 400)
  }
  assert.equal(scans.length, 0)
})

test('bot target roles sanitize agent fields, forbid fallback, and enforce ERR_BOT_UNAVAILABLE and ERR_SELF_DELEGATION', async () => {
  const bots = [
    { id: 'bot_design_01', name: '小艺（设计）', backend_key: 'claude' },
    { id: 'bot_arch_00', name: '主架构师', backend_key: 'codex' },
  ]
  const { request, profile } = fixture({ bots })
  const save = (expectedRevision, roles) => request('POST', { expectedRevision, roles })

  // Save a bot role with stale agent fields: sanitized cleanly and defaulted to child mode.
  const noisyBotRole = {
    id: 'design-review', name: 'UI 走查', description: '输出交互与双色截图',
    targetKind: 'bot', botId: 'bot_design_01',
    profileId: 'custom-ui', model: 'model-a', fast: true,
    maxDepth: 2, enabled: true,
  }
  const saved = await save(0, [noisyBotRole])
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.data.roles, [{
    id: 'design-review', name: 'UI 走查', description: '输出交互与双色截图',
    targetKind: 'bot', botId: 'bot_design_01', botSessionMode: 'child',
    maxDepth: 2, enabled: true,
  }])

  // Forbid fallback field explicitly.
  const withFallback = await save(1, [{ ...saved.data.roles[0], fallback: { profileId: 'custom-ui' } }])
  assert.equal(withFallback.status, 400)
  assert.match(withFallback.data.error, /fallback/)

  // Missing/deleted bot fails on save with ERR_BOT_UNAVAILABLE.
  const missingBot = await save(1, [{
    id: 'dead', name: '已删', description: '测试',
    targetKind: 'bot', botId: 'bot_deleted', botSessionMode: 'main', enabled: true,
  }])
  assert.equal(missingBot.status, 400)
  assert.match(missingBot.data.error, /ERR_BOT_UNAVAILABLE/)

  // Self-delegation in bot context fails with ERR_SELF_DELEGATION.
  assert.throws(
    () => normalizeRoles([{
      id: 'self', name: '自环', description: '不允许',
      targetKind: 'bot', botId: 'bot_arch_00', enabled: true,
    }], { ownerBotId: 'bot_arch_00' }),
    /ERR_SELF_DELEGATION/,
  )

  // Deleting target bot allows disabling the broken role, but re-enabling fails with ERR_BOT_UNAVAILABLE.
  bots.splice(0, 1)
  assert.equal((await save(1, [{ ...saved.data.roles[0], enabled: false }])).status, 200)
  const reenable = await save(2, [{ ...saved.data.roles[0], enabled: true }])
  assert.equal(reenable.status, 400)
  assert.match(reenable.data.error, /ERR_BOT_UNAVAILABLE/)

  // Catalog projects target_kind, bot_id, bot_name, bot_session_mode, bot_status (available/unavailable).
  const catalog = catalogDelegationRoles([
    { id: 'r-ok', name: 'A', description: 'D', targetKind: 'bot', botId: 'bot_arch_00', botSessionMode: 'main', enabled: true },
    { id: 'r-dead', name: 'B', description: 'D', targetKind: 'bot', botId: 'bot_design_01', enabled: true },
  ], [profile], { bots: [{ id: 'bot_arch_00', name: '主架构师' }] })
  assert.deepEqual(catalog, [
    { id: 'r-ok', name: 'A', description: 'D', target_kind: 'bot', bot_id: 'bot_arch_00', bot_name: '主架构师', bot_session_mode: 'main', bot_status: 'available' },
    { id: 'r-dead', name: 'B', description: 'D', target_kind: 'bot', bot_id: 'bot_design_01', bot_session_mode: 'child', bot_status: 'unavailable' },
  ])
  // Self target in bot context is marked unavailable.
  const selfCatalog = catalogDelegationRoles([
    { id: 'r-self', name: 'Self', description: 'D', targetKind: 'bot', botId: 'bot_arch_00', enabled: true },
  ], [profile], { bots: [{ id: 'bot_arch_00', name: '主架构师' }], ownerBotId: 'bot_arch_00' })
  assert.equal(selfCatalog[0].bot_status, 'unavailable')
})

test('saving reads what the Agent advertises now and refuses a route it cannot confirm', async () => {
  const { request, scans, runtime, profile } = fixture()
  const save = roles => request('POST', { expectedRevision: 0, roles })
  assert.equal((await save([{ ...role, reasoningEffort: 'medium' }])).status, 400)
  assert.deepEqual(scans, [['kode-agent-custom-ui', profile, 'model-a']])
  // A CLI that cannot be probed is no reason to pin an unverified route.
  runtime.adapter.freshModels = async () => { throw new Error('spawn claude ENOENT') }
  const unreadable = await save([role])
  assert.equal(unreadable.status, 503)
  assert.match(unreadable.data.error, /暂时无法读取「自定义前端」当前公布的模型目录，未保存所选模型，请稍后重试。（spawn claude ENOENT）/)
  assert.equal((await request()).data.revision, 0, 'a refused save never reaches the document')
  // Following the Agent default names no model, so there is nothing to confirm.
  runtime.adapter.freshModels = async () => { throw new Error('must not probe') }
  assert.equal((await save([{ ...role, model: undefined, reasoningEffort: undefined }])).status, 200)
})

test('a newly enabled or edited route is checked on save, while keeping a stale one disabled is not', async () => {
  const { profile } = fixture()
  const stale = { ...role, reasoningEffort: 'medium' }
  const calls = []
  const runtime = { profiles: { list: () => [profile] }, hasRuntime: () => true, adapter: {
    freshModels: async () => { calls.push('probe'); return [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }] },
  } }
  // Nothing changed since it was saved: editing other roles must stay possible.
  await assertChangedRoleRoutes(runtime, [{ ...stale, enabled: false }], [stale])
  await assertChangedRoleRoutes(runtime, [stale], [stale])
  await assertChangedRoleRoutes(runtime, [{ ...stale, id: 'partner', targetKind: 'bot', botId: 'b1' }], [])
  assert.equal(calls.length, 0)
  // A description edit leaves the route alone; the Host audit covers routes that went stale by themselves.
  await assertChangedRoleRoutes(runtime, [{ ...stale, description: 'edited' }], [stale])
  await assert.rejects(assertChangedRoleRoutes(runtime, [stale], [{ ...stale, enabled: false }]), /未公布该推理强度/)
  await assert.rejects(assertChangedRoleRoutes(runtime, [{ ...stale, reasoningEffort: 'low' }], [stale]), /未公布该推理强度/)
  await assert.rejects(assertChangedRoleRoutes(undefined, [stale], []), /Agent 服务暂不可用/)
  assert.equal(calls.length, 2)
})

test('the audit reports every saved or pinned route that can no longer start, once per route', async () => {
  const route = { profileId: 'custom-ui', model: 'model-a', reasoningEffort: 'high' }
  const pinned = { id: 'prepared', ...route, reasoningEffort: 'xhigh' }
  const index = {
    version: 1,
    forwardedRoleRoutes: {
      k1: { host: 'h', role: { id: 'pinned-ok', ...route } },
      k2: { host: 'h', role: { id: 'pinned-model', ...route, model: 'retired-model' } },
    },
    creations: {
      c1: { stage: 'prepared', role: pinned },
      c2: { stage: 'started', role: { id: 'finished', ...route, model: 'retired-model' } },
    },
  }
  const botRole = { id: 'partner-stale', name: '伙伴走查', description: 'UI', profileId: 'custom-ui', model: 'model-a', reasoningEffort: 'xhigh', enabled: true }
  const saved = [
    { ...role, id: 'owner-ok' }, { ...role, id: 'owner-stale', reasoningEffort: 'xhigh' },
    { ...role, id: 'owner-off', model: 'retired-model', enabled: false }, { ...role, id: 'owner-gone', profileId: 'removed-agent' },
    { ...role, id: 'owner-unreadable', model: 'unreachable' },
  ]
  const { readAudit, setAuditService, runtime, backend } = fixture({ index, seed: saved, bots: [{ id: 'bot_design_01', name: '小艺', delegation: { roles: [botRole] } }] })
  const probed = []
  runtime.adapter.listModels = async (_provider, _profile, hint) => {
    probed.push(hint)
    if (hint === 'unreachable') throw new Error('probe timed out')
    return [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }]
  }
  const result = await auditDelegationRoutes({ get: () => runtime }, backend)
  const brief = result.issues.map(({ source, role_id, problem, bot_id, bot_name, key }) => ({ source, role_id, problem, ...(bot_id ? { bot_id, bot_name } : {}), ...(key ? { key } : {}) }))
  assert.deepEqual(brief, [
    { source: 'global', role_id: 'owner-stale', problem: 'effort_unpublished' },
    { source: 'global', role_id: 'owner-gone', problem: 'agent_unavailable' },
    { source: 'global', role_id: 'owner-unreadable', problem: 'catalog_unavailable' },
    { source: 'bot', role_id: 'partner-stale', problem: 'effort_unpublished', bot_id: 'bot_design_01', bot_name: '小艺' },
    { source: 'pinned', role_id: 'pinned-model', problem: 'model_unknown', key: 'k2' },
    { source: 'pinned', role_id: 'prepared', problem: 'effort_unpublished', key: 'c1' },
  ])
  assert.equal(result.routes, 5, 'identical routes share one check and a finished creation is not re-checked')
  assert.deepEqual(probed, ['model-a', 'model-a', 'unreachable', 'retired-model'], 'each distinct route is probed once, in source order')
  assert.equal(result.issues[3].message, '此模型未公布该推理强度，请重新选择。')
  assert.equal(result.issues[3].reasoning_effort, 'xhigh')
  assert.equal(result.issues[0].agent, '自定义前端')

  // Without the Agent runtime nothing is called broken; the audit has not run yet.
  assert.deepEqual((await auditDelegationRoutes({ get: () => undefined }, { call: async () => ({ value: null, revision: 0 }) })).issues, [])
  // A source that cannot be read is a finding of its own, not a silent gap.
  const partial = await auditDelegationRoutes({ get: () => runtime }, { call: async path => {
    if (path.endsWith('/bots')) throw new Error('Kode service unavailable')
    return { value: null, revision: 0 }
  } })
  assert.deepEqual(partial.issues, [{ source: 'bot', problem: 'source_unreadable', message: 'Kode service unavailable' }])

  // The settings page reads the latest audit, or asks for a fresh one after saving.
  let passes = 0
  setAuditService({ get last() { return passes ? result : null }, run: async () => { passes++; return result } })
  assert.deepEqual(await readAudit(), { status: 200, data: { checkedAt: null, routes: 0, issues: [] } })
  assert.equal(passes, 0, 'reading never starts a probe')
  assert.deepEqual(await readAudit('owner', 'POST'), { status: 200, data: result })
  assert.deepEqual(await readAudit(), { status: 200, data: result })
  assert.equal((await readAudit('guest', 'POST')).status, 403)
  assert.equal((await readAudit('owner', 'DELETE')).status, 405)
})
