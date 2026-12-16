import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cases from './avatar-model-cases.json' with { type: 'json' }
import { normalizeAvatarModel, SessionAppearance } from '../src/session-appearance.js'
import { registerAgentApi } from '../src/agent-api.js'
import { hostDirectory } from '../src/workspace-directory.js'

const rule = (id, family, agents = ['all'], custom = []) => ({
  id, enabled: true, agents, models: { families: family ? [family] : [], custom }, avatarId: `gallery/${id}`,
})

async function fixture(t, presentation = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kode-avatar-rules-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const client = {
    value: { version: 1, presentation }, revision: 0,
    async call(path, body) {
      if (path.endsWith('/node')) return { node_id: 'local' }
      if (path.endsWith('/workspaces')) return { value: null }
      if (path.endsWith('/transcript')) return { available: true }
      assert.ok(path.endsWith('/session-index'), path)
      if (body) {
        this.beforeWrite?.()
        if (this.revision !== body.expected_revision) throw Object.assign(new Error('conflict'), { status: 409 })
        this.value = structuredClone(body.value)
        this.revision++
      }
      return { value: structuredClone(this.value), revision: this.revision }
    },
  }
  const profile = { id: 'work', name: 'Work', type: 'codex', defaultModel: 'gemini-4-neon' }
  const profiles = { list: () => [profile], binding: () => ({ profile, model: 'gpt-6-astra' }) }
  const instance = () => new SessionAppearance(client, profiles, { avatarDirectory: root, bundledAvatarDirectory: '' })
  const frame = async (name, state = 'idle') => {
    const dir = join(root, 'gallery', name, state)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'frame-01.png'), 'png')
  }
  return { root, client, instance, appearance: instance(), profiles, frame }
}

test('packaged models seed clean profiles once; explicit v1 choices require a reset', async t => {
  const { root, client, profiles } = await fixture(t)
  const instance = () => new SessionAppearance(client, profiles, { avatarDirectory: join(root, 'missing') })
  const appearance = instance()
  const defaults = await appearance.modelSeed()
  assert.deepEqual(defaults.map(rule => rule.models.families[0]).sort(),
    ['claude', 'deepseek', 'doubao', 'gemini', 'glm', 'gpt', 'grok', 'hunyuan', 'kimi', 'minimax', 'qwen'])
  assert.deepEqual((await appearance.projectionIndex(client.value)).presentation.avatarRules, defaults)
  assert.equal(client.revision, 0)
  assert.deepEqual((await appearance.load()).presentation.avatarRules, defaults)
  assert.equal(appearance.avatarForSession('s', 'codex', undefined, 'work', 'gpt-6-astra').id, 'gallery/GPT娘')
  await instance().load()
  assert.equal(client.revision, 1)
  for (const rules of [[], [rule('only-agent', 'all', ['work'])]]) {
    client.value.presentation = { avatarRulesVersion: 1, avatarRules: rules }
    assert.deepEqual((await instance().load()).presentation.avatarRules, rules)
    assert.deepEqual((await instance().projectionIndex(client.value)).presentation.avatarRules, rules)
  }
  assert.equal(client.revision, 1)
  assert.deepEqual((await instance().resetRules()).presentation.avatarRules, defaults)
  await appearance.saveRules([])
  assert.deepEqual((await instance().load()).presentation.avatarRules, [])
})

test('shared model fixtures match the specific family, its parent and no unrelated parent', () => {
  const appearance = new SessionAppearance({}, {})
  const parents = new Set(cases.map(([, , family]) => family.split('-')[0]))
  for (const [model, normalized, family] of cases) {
    assert.equal(normalizeAvatarModel(model), normalized)
    for (const name of new Set([...parents, family])) {
      const index = { presentation: { avatarRules: [rule('art', name)] } }
      const expected = name === 'all' || family === name || family.startsWith(`${name}-`)
      assert.equal(appearance.avatarForSession('s', 'cursor', index, 'example', model).id, expected ? 'gallery/art' : null, `${model} × ${name}`)
    }
  }
})

test('custom selectors use raw and normalized strings; priority, null, aliases and missing models', () => {
  const appearance = new SessionAppearance({}, {})
  const model = 'tcodex/GPT-6.3-astra-latest[fast]'
  const resolve = (rules, type = 'codex', current = model) => appearance.avatarForSession('s', type,
    { presentation: { avatarRules: rules, agentAvatars: { work: 'gallery/legacy' } } }, 'work', current).id
  for (const selector of ['6-3', { mode: 'contains', value: '[FAST]' }, { mode: 'prefix', value: 'TCODEX/' },
    { mode: 'exact', value: 'OpenAI/gpt-6-3-ASTRA' }, { mode: 'prefix', value: 'gpt-6.3' }]) {
    assert.equal(resolve([rule('custom', null, ['tcodex'], [selector])]), 'gallery/custom')
  }
  assert.equal(resolve([rule('custom', null, ['all'], [{ mode: 'exact', value: 'gpt' }])]), null)
  assert.equal(resolve([rule('custom', null, ['all'], ['claude'])], 'claude', ''), null)
  const fallback = rule('fallback', 'all')
  assert.equal(resolve([rule('first', 'gpt', ['work']), fallback]), 'gallery/first')
  assert.equal(resolve([{ ...fallback, enabled: false }, rule('team', 'gpt', ['agy'])], 'antigravity'), 'gallery/team')
  assert.equal(resolve([{ ...rule('none', 'all', ['claude']), avatarId: null }, fallback], 'tclaude'), null)
  assert.equal(resolve([rule('model', 'gpt'), fallback], 'codex', ''), 'gallery/fallback')
  assert.equal(resolve([]), null)
})

test('cold seed uses only real idle frames, resolves aliases and migrates legacy defaults once', async t => {
  const { root, client, appearance, frame, instance } = await fixture(t, { agentAvatars: { work: 'gallery/old', gone: null } })
  await Promise.all([frame('renamed'), frame('GPT娘'), frame('GLM娘', 'running'), frame('Grok娘')])
  await writeFile(join(root, '.dsh-gallery.json'), JSON.stringify({
    renamed: { 'gallery/Claude娘': 'gallery/intermediate', 'gallery/intermediate': 'gallery/renamed' }, hidden: ['gallery/Grok娘'],
  }))
  const [first] = await Promise.all([appearance.load(), appearance.load(), instance().load()])
  assert.equal(client.revision, 1)
  assert.equal(first.presentation.avatarRulesVersion, 1)
  assert.deepEqual(first.presentation.avatarRules, [
    { ...rule('rule-default-claude', 'claude'), avatarId: 'gallery/renamed' },
    { ...rule('rule-default-gpt', 'gpt'), avatarId: 'gallery/GPT娘' },
    { ...rule('rule-agent-work', 'all', ['work']), avatarId: 'gallery/old' },
  ])
  const resolve = model => appearance.avatarForSession('s', 'codex', undefined, 'work', model).id
  assert.equal(resolve('tclaude-claude-haiku-4'), 'gallery/renamed')
  assert.equal(resolve('unknown'), 'gallery/old')
  await appearance.renameAvatar('gallery/renamed', 'ClaudeNew')
  assert.equal(client.value.presentation.avatarRules[0].avatarId, 'gallery/ClaudeNew')
  await appearance.setSession('s', 'gallery/manual')
  assert.equal(resolve('gpt'), 'gallery/manual')
  await appearance.setSession('s', null)
  assert.equal(resolve('gpt'), null)
  await appearance.saveRules([])
  const revision = client.revision
  assert.deepEqual((await instance().load()).presentation.avatarRules, [])
  delete client.value.presentation.avatarRules
  const cold = instance()
  await cold.load()
  assert.equal(cold.avatarForSession('other', 'codex', undefined, 'work', 'gpt').id, null)
  assert.equal(client.revision, revision)
})

test('initialization loses CAS to user edits; save retries unrelated changes', async t => {
  const { client, appearance, frame } = await fixture(t)
  await frame('GPT娘')
  client.beforeWrite = () => {
    delete client.beforeWrite
    client.value.presentation.avatarRules = [rule('user', 'all')]
    client.revision++
  }
  assert.deepEqual((await appearance.load()).presentation.avatarRules, [rule('user', 'all')])
  assert.equal(client.revision, 1)
  client.beforeWrite = () => {
    delete client.beforeWrite
    client.value.presentation.interface = { tokenIsland: false }
    client.revision++
  }
  await appearance.saveRules([rule('saved', 'claude')])
  assert.deepEqual(client.value.presentation, { avatarRulesVersion: 1, avatarRules: [rule('saved', 'claude')], interface: { tokenIsland: false } })
  client.beforeWrite = () => {
    delete client.beforeWrite
    client.value.presentation.avatarRules = []
    client.revision++
  }
  await assert.rejects(appearance.resetRules(), /其他客户端/)
  assert.deepEqual(client.value.presentation.avatarRules, [])
})

test('legacy picker maintains only its own fallback after migration', async t => {
  const { appearance, client } = await fixture(t, { avatarRules: [rule('first', 'claude')] })
  const resolve = model => appearance.avatarForSession('s', 'codex', undefined, 'work', model).id
  await appearance.setAgent('work', 'gallery/old')
  assert.equal(resolve('gpt'), 'gallery/old')
  await appearance.setAgent('work', 'gallery/updated')
  assert.equal(resolve('gpt'), 'gallery/updated')
  assert.equal(resolve('claude'), 'gallery/first')
  await appearance.setAgent('work', null)
  assert.equal(resolve('gpt'), null)
  assert.deepEqual(client.value.presentation.avatarRules, [rule('first', 'claude')])
})

test('directory projects pending selection, binding, saved tab and profile default without writing', async t => {
  const { client, appearance, profiles, frame } = await fixture(t)
  await Promise.all(['Claude娘', 'GPT娘', 'Gemini娘', 'DeepSeek娘'].map(name => frame(name)))
  client.value.gui = { tabs: [{ backend_key: 'codex', agent_id: 'work', session_id: 'saved', cwd: '/tmp', model: 'deepseek-v4' }] }
  const services = {
    workspaceRegistry: { archivedSessionIds: [], list: () => [] }, kodeAgents: { profiles, appearance },
    sessionController: { list: async () => ({ items: [
      { sessionId: 'live', title: 'Live', blank: false, projections: { values: { modelSelection: { pending: { model: 'claude-opus' }, lastUsed: { model: 'gpt' } } } } },
      { sessionId: 'bound', title: 'Bound', blank: false },
    ] }) },
  }
  const read = () => hostDirectory({ get: key => services[key] }, { backendClient: client })
  const avatars = async () => (await read()).sessions.map(row => row.agent.avatar.id)
  assert.deepEqual(await avatars(), ['gallery/Claude娘', 'gallery/GPT娘', 'gallery/DeepSeek娘'])
  assert.equal(client.revision, 0)
  await appearance.load()
  assert.equal(appearance.profilesView()[0].avatar.id, 'gallery/Gemini娘')
  assert.deepEqual(await avatars(), ['gallery/Claude娘', 'gallery/GPT娘', 'gallery/DeepSeek娘'])
})

test('owner API validates before writing, saves and resets from current assets on both routes', async t => {
  const { client, appearance, profiles, frame } = await fixture(t, { agentAvatars: { work: 'gallery/old' } })
  const routes = new Map(), events = []
  const dispose = registerAgentApi({
    connection: { admit: req => ({ peer: { principal: { kind: req.headers.owner === 'yes' ? 'owner' : 'guest' } } }) },
    webServer: { register: route => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    emit: event => events.push(event),
  }, { appearance, profiles })
  const server = createServer((req, res) => routes.get(req.url)(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); dispose() })
  const post = async (action, data = {}, status = 200, path = 'agent-profiles', owner = 'yes') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/kode/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', owner }, body: JSON.stringify({ action, ...data }),
    })
    const body = await res.json()
    assert.equal(res.status, status, JSON.stringify(body))
    return body
  }
  await post('avatar-rules-get', {}, 403, 'agent-profiles', 'no')
  assert.equal(client.revision, 0)
  const initial = await post('avatar-rules-get')
  assert.equal(initial.avatarRulesVersion, 1)
  assert.equal(initial.rules[0].avatarId, 'gallery/old')
  const valid = rule('new', 'gpt-sol', ['work'], ['test', { mode: 'exact', value: 'sol' }])
  for (const patch of [{ agents: [] }, { agents: [' '] }, { id: '' }, { enabled: 'true' }, { avatarId: 'gallery/..' },
    { avatarId: 'gallery/a\\b' }, { avatarId: 'gallery/a/b' }, { avatarId: 'gallery/x\0' }, { avatarId: 42 },
    { models: { families: ['bogus'], custom: [] } }, { models: { families: [], custom: [{ mode: 'regex', value: '.*' }] } }]) {
    await post('avatar-rules-save', { rules: [{ ...valid, ...patch }] }, 400)
  }
  await post('avatar-rules-save', { rules: [valid, valid] }, 400)
  assert.equal(client.revision, 1)
  assert.deepEqual(await post('avatar-rules-save', { rules: [valid] }, 200, 'agents'), { ok: true, rules: [valid] })
  assert.deepEqual(
    await post('avatar-rules-save', { avatarRules: [{ id: 'wild', enabled: true, agents: ['*'], models: { families: ['*'], custom: [] }, avatarId: null }] }, 200),
    { ok: true, rules: [{ id: 'wild', enabled: true, agents: ['all'], models: { families: ['all'], custom: [] }, avatarId: null }] },
  )
  assert.deepEqual(await post('avatar-rules-save', { rules: [valid] }, 200, 'agents'), { ok: true, rules: [valid] })
  assert.deepEqual((await post('avatar-rules-get')).rules, [valid])
  await frame('GPT娘')
  const reset = await post('avatar-rules-reset', { preserveAgentFallback: false })
  assert.deepEqual(reset, { ok: true, rules: [{ ...rule('rule-default-gpt', 'gpt'), avatarId: 'gallery/GPT娘' }] })
  assert.deepEqual((await post('avatar-rules-reset', { preserveAgentFallback: true })).rules, [...reset.rules, ...initial.rules])
  assert.deepEqual(events, Array(5).fill('kode/runtimes-changed'))
})
