import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerDelegationRolesApi, catalogDelegationRoles } from '../src/delegation-roles.js'

const role = { id: 'frontend', name: '前端', description: '开发交互与前端界面', profileId: 'custom-ui', model: 'model-a', reasoningEffort: 'high', enabled: true }

function fixture() {
  let handler, document = { revision: 0, value: null }
  const calls = [], scans = []
  const profile = { id: 'custom-ui', name: '自定义前端', type: 'codebuddy', env: { PRIVATE: 'secret' } }
  const runtime = { profiles: { list: () => [profile] }, hasRuntime: type => type === profile.type, adapter: {
    listModels: async (...args) => { scans.push(args); return [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }] },
  } }
  const backend = { call: async (path, input) => {
    assert.equal(path, '/api/v1/messaging/workbench/documents/delegation-roles')
    calls.push(input)
    if (input) {
      if (input.expected_revision !== document.revision) throw Object.assign(Error('configuration changed; reload before saving'), { status: 400 })
      document = { revision: document.revision + 1, value: input.value }
    }
    return document
  } }
  registerDelegationRolesApi({ webServer: { register(route) { assert.equal(route.path, '/api/kode/delegation-roles'); handler = route.handler } }, get: () => runtime }, backend)
  async function request(method = 'GET', input, kind = 'owner') {
    const req = Object.assign(Readable.from(input === undefined ? [] : [JSON.stringify(input)]), { method, headers: { 'content-type': 'application/json' } })
    const res = { setHeader() {}, end(raw) { this.data = JSON.parse(raw) } }
    await handler(req, res, { principal: { kind } })
    return { status: res.statusCode, data: res.data }
  }
  return { request, scans, calls, profile, runtime }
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
  assert.deepEqual(data, [{ ...rest, agent: profile.name }])
})

test('Cursor roles preserve legacy IDs and revalidate changes to Fast or model options alone', async () => {
  const { profile, runtime, request } = fixture()
  profile.type = 'cursor'
  const model = { id: 'grok-4.7', reasoningEfforts: [{ id: 'high' }], fastCapability: { transport: 'config-option' },
    modelConfigOptions: [{ id: 'context', options: [{ value: '256k' }, { value: '500k' }] }] }
  let scans = 0
  runtime.adapter.listModels = async () => { scans++; return [model] }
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
