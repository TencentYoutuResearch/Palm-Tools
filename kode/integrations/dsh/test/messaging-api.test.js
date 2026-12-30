import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { registerMessagingApi, registerSessionTreeApi, syncSessionTitles } from '../src/messaging-api.js'
import { SessionAppearance } from '../src/session-appearance.js'

test('visual name directory is owner-only and contains no backend credentials', async () => {
  let handler, calls = 0
  registerMessagingApi({
    webServer: { register: route => { handler = route.handler } },
    connection: { admit: req => req.headers['x-test-role'] === 'owner' ? { peer: { principal: { kind: 'owner' } } } : req.headers['x-test-role'] === 'guest' ? { peer: { principal: { kind: 'guest' } } } : { rejection: 401 } },
  }, { call: async path => { calls++; assert.equal(path, '/api/v1/messaging/sessions?include_archived=true'); return { sessions: [{ address: { node_id: 'remote', session_id: 'review' }, title: '评审会话', online: true, token: 'never-expose', runtime: 'external' }] } } }, 'local')
  const server = http.createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await fetch(url, { headers: { 'x-test-role': 'guest' } })).status, 403)
    assert.equal((await fetch(url, { method: 'POST', headers: { 'x-test-role': 'owner' } })).status, 405)
    assert.equal(calls, 0)
    const result = await (await fetch(url, { headers: { 'x-test-role': 'owner' } })).json()
    assert.equal(result.nodeId, 'local')
    assert.equal(result.sessions[0].title, '评审会话')
    assert.equal(result.sessions[0].token, undefined)
  } finally { await new Promise(resolve => server.close(resolve)) }
})


function directoryFixture(options) {
  const routes = new Map(), calls = []
  const profile = { id: 'team', type: 'claude', name: 'Team Claude', env: { secret: 'private' } }
  const profiles = {
    list: () => [profile],
    sharedState: { desktop_ids: { team: 'team-backend' } },
    binding: id => id === 'child' ? { threadId: 'native-child', profile, model: 'old-model' } : undefined,
  }
  const basic = (session_id, node_id = 'local') => ({ address: { session_id, node_id }, title: session_id, online: true })
  const rows = [basic('child'), basic('child', 'remote'), basic('kode:runtime:gui:4'), basic('partner'), basic('unknown'), basic('kode:runtime:gui:5')]
  const services = {
    kodeAgents: { profiles },
    sessionController: { list: async () => ({ items: [{
      sessionId: 'child', projections: { values: { modelSelection: { pending: { model: 'tcodex/GPT-6.3-Astra-latest[fast]' } } } },
    }] }) },
  }
  const ctx = {
    get: key => services[key],
    webServer: { register: route => routes.set(route.path, route.handler) },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }
  const index = {
    presentation: { avatarRulesVersion: 1, avatarRules: [
      { id: 'team-astra', agents: ['tclaude'], enabled: true, models: { families: ['gpt-astra'], custom: [] }, avatarId: 'gallery/Astra' },
      { id: 'all', agents: ['all'], enabled: true, models: { families: ['all'], custom: [] }, avatarId: 'gallery/default' },
    ] },
    gui: { tabs: [{ backend_key: 'codex', session_id: 'gui-thread', avatar_id: 'gallery/manual' }] },
  }
  const client = {
    async call(path, body) {
      calls.push(path)
      if (path.endsWith('/workspaces')) {
        assert.deepEqual(body, { action: 'archive-projection' })
        return { archived_session_ids: [] }
      }
      assert.equal(body, undefined)
      if (path === '/api/v1/messaging/sessions?include_archived=true') return { sessions: rows.map(row => ({ ...row, token: 'private' })) }
      if (path.endsWith('/runtime/sessions?live_only=1')) {
        if (this.offline) throw new Error('runtime unavailable')
        return { sessions: [
          { runtime: 'dsh', runtime_session_id: 'child', native_thread_id: 'native-child', model: 'old-model' },
          { runtime: 'gui', id: 4, session_uuid: 'gui-thread', backend_key: 'codex', agent_id: 'work', model: 'gpt-6' },
          { runtime: 'gui', id: 5, session_uuid: 'other-thread', backend_key: 'gui:team-backend', model: 'gpt-6-astra' },
          { runtime: 'dsh', runtime_session_id: 'partner', runtime_backend_key: 'dsh:team', bot_id: 'bot', bot_kind: 'main', avatar_id: 'gallery/Kit', model: 'claude' },
        ] }
      }
      if (path.endsWith('/session-index')) {
        if (this.missingIndex) throw new Error('appearance unavailable')
        return { value: index }
      }
      if (path.endsWith('/session-tree')) return { value: { links: {
        'native-child': { kind: 'subtask', parent: 'main' },
        'kode:runtime:gui:4': { kind: 'helper', parent: 'main' },
        watch: { kind: 'watch', parent: 'main', agent: 'Watcher', agent_type: 'cursor', agent_id: 'watcher', model: 'grok' },
      } } }
      assert.fail(path)
    },
  }
  services.kodeAgents.appearance = new SessionAppearance(client, profiles)
  registerMessagingApi(ctx, client, 'local')
  registerSessionTreeApi(ctx, client, options)
  const read = async (path = 'sessions') => {
    let result
    const res = { setHeader() {}, end: body => { result = JSON.parse(body) } }
    await routes.get(`/api/kode/${path}`)({ method: 'GET' }, res)
    assert.equal(res.statusCode, 200)
    assert.doesNotMatch(JSON.stringify(result), /private/)
    return result
  }
  return { client, services, read, rows, calls }
}

test('messaging directory and delegation tree share rule, saved GUI and partner avatar precedence', async () => {
  const { read, rows, calls } = directoryFixture()
  const { sessions } = await read()
  assert.deepEqual(sessions[0], {
    ...rows[0], agent: 'Team Claude', agent_type: 'claude', agent_id: 'team', model: 'tcodex/GPT-6.3-Astra-latest[fast]',
    avatar: { id: 'gallery/Astra', url: '/api/kode/avatars/media?avatar=gallery%2FAstra&state=idle' },
  })
  assert.deepEqual(sessions[1], rows[1], 'the remote participant shares an id, not a local identity')
  assert.equal(sessions[2].avatar.id, 'gallery/manual')
  assert.equal(sessions[3].avatar.id, 'gallery/Kit')
  assert.deepEqual(sessions[4], rows[4])
  assert.equal(sessions[5].agent_id, 'team')
  assert.equal(sessions[5].avatar.id, 'gallery/Astra')
  assert.equal(calls.filter(path => path.endsWith('/session-index')).length, 1)
  assert.equal(calls.filter(path => path.endsWith('/runtime/sessions?live_only=1')).length, 1)
  const { links } = await read('session-tree')
  assert.equal(links[0].child, 'child')
  for (const [link, session] of [[links[0], sessions[0]], [links[1], sessions[2]]]) {
    for (const key of ['agent', 'agent_type', 'agent_id', 'model', 'avatar']) assert.deepEqual(link[key], session[key])
  }
  assert.equal(links[2].agent_id, 'watcher')
  assert.equal(links[2].avatar.id, 'gallery/default')
})

test('optional runtime and artwork failures never break the name directory or hide child links', async () => {
  const { read, client, rows, services } = directoryFixture()
  client.offline = true
  assert.deepEqual((await read()).sessions, rows)
  assert.equal((await read('session-tree')).links[0].avatar.id, 'gallery/Astra')
  client.offline = false
  client.missingIndex = true
  assert.deepEqual((await read()).sessions, rows)
  assert.equal((await read('session-tree')).links[0].agent_id, 'team')
  client.missingIndex = false
  services.kodeAgents.appearance.avatarForSession = () => { throw new Error('warming up') }
  assert.deepEqual((await read()).sessions, rows)
  delete services.kodeAgents.appearance
  assert.deepEqual((await read()).sessions, rows)
})

test('tree serves a previous complete snapshot during one slow refresh and accepts a refreshed empty tree', async () => {
  const { read, client } = directoryFixture({ freshMs: 0 })
  const original = await read('session-tree')
  let release, calls = 0
  client.call = async path => {
    assert.match(path, /session-tree$/)
    calls++
    return new Promise(resolve => { release = resolve })
  }
  const [a, b] = await Promise.all([read('session-tree'), read('session-tree')])
  assert.equal(calls, 1)
  for (const result of [a, b]) {
    assert.equal(result.stale, true)
    assert.equal(result.partial, true)
    assert.deepEqual(result.links, original.links)
  }
  release({ value: { links: {} } })
  await new Promise(resolve => setImmediate(resolve))
  client.call = async () => { throw new Error('offline') }
  assert.deepEqual(await read('session-tree'), { links: [], stale: true, partial: true })
})

test('unresponsive optional tree sources time out independently and partial results do not poison the cache', async () => {
  const { read, client, services } = directoryFixture({ contextTimeoutMs: 20 })
  const call = client.call.bind(client)
  const signals = []
  services.sessionController.list = async () => new Promise(() => {})
  client.call = (path, body, signal) => {
    if (path.endsWith('/session-tree')) return call(path, body)
    signals.push(signal)
    return new Promise(() => {})
  }
  const partial = await read('session-tree')
  assert.equal(partial.partial, true)
  assert.equal(partial.links.length, 3)
  assert.equal(signals.length, 3)
  assert.ok(signals.every(signal => signal.aborted))
  client.call = call
  services.sessionController.list = async () => ({ items: [] })
  const result = await read('session-tree')
  assert.equal(result.partial, undefined)
  assert.equal(result.links[0].child, 'child')
})

test('messaging-api passes partnerAvatarId only for bot_kind === main, letting adopted/subtask child sessions hit avatarRules', async () => {
  const routes = new Map()
  const profile = { id: 'tcodex', type: 'codex', name: 'tcodex' }
  const profiles = {
    list: () => [profile],
    sharedState: { desktop_ids: { tcodex: 'tcodex' } },
    binding: () => undefined,
  }
  const basic = session_id => ({ address: { session_id, node_id: 'local' }, title: session_id, online: true })
  const rows = [basic('s-main'), basic('s-child'), basic('s-subtask')]
  const services = {
    kodeAgents: { profiles },
    sessionController: { list: async () => ({ items: [] }) },
  }
  const ctx = {
    get: key => services[key],
    webServer: { register: route => routes.set(route.path, route.handler) },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }
  const index = {
    presentation: {
      avatarRulesVersion: 1,
      avatarRules: [
        { id: 'rule-deepseek', agents: ['all'], enabled: true, models: { families: ['deepseek', 'deepseek-flash'], custom: [] }, avatarId: 'gallery/DeepSeek娘' },
      ],
    },
  }
  const client = {
    async call(path) {
      if (path === '/api/v1/messaging/sessions?include_archived=true') return { sessions: rows }
      if (path.endsWith('/runtime/sessions?live_only=1')) {
        return {
          sessions: [
            { runtime: 'dsh', runtime_session_id: 's-main', runtime_backend_key: 'dsh:tcodex', bot_id: 'bot-kanade', bot_kind: 'main', avatar_id: 'gallery/立华奏', model: 'deepseek-v4.1-flash' },
            { runtime: 'dsh', runtime_session_id: 's-child', runtime_backend_key: 'dsh:tcodex', bot_id: 'bot-kanade', bot_kind: 'adopted', avatar_id: 'gallery/立华奏', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
            { runtime: 'dsh', runtime_session_id: 's-subtask', runtime_backend_key: 'dsh:tcodex', bot_id: 'bot-kanade', bot_kind: 'subtask', avatar_id: 'gallery/立华奏', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
          ],
        }
      }
      if (path.endsWith('/session-index')) return { value: index }
      if (path.endsWith('/session-tree')) {
        return {
          value: {
            links: {
              's-child': { kind: 'subtask', parent: 's-main', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
            },
          },
        }
      }
      if (path.endsWith('/workspaces')) return { archived_session_ids: [] }
      assert.fail(path)
    },
  }
  const appearance = new SessionAppearance(client, profiles)
  const partnerAvatarCalls = new Map()
  const originalAvatarForSession = appearance.avatarForSession.bind(appearance)
  appearance.avatarForSession = (sessionId, type, idx, profileId, model, options) => {
    partnerAvatarCalls.set(sessionId, options?.partnerAvatarId)
    return originalAvatarForSession(sessionId, type, idx, profileId, model, options)
  }
  services.kodeAgents.appearance = appearance
  registerMessagingApi(ctx, client, 'local')
  registerSessionTreeApi(ctx, client)

  const read = async path => {
    let result
    const res = { setHeader() {}, end: body => { result = JSON.parse(body) } }
    await routes.get(`/api/kode/${path}`)({ method: 'GET' }, res)
    assert.equal(res.statusCode, 200)
    return result
  }

  const { sessions } = await read('sessions')
  const byId = Object.fromEntries(sessions.map(row => [row.address.session_id, row]))
  assert.equal(partnerAvatarCalls.get('s-main'), 'gallery/立华奏')
  assert.equal(partnerAvatarCalls.get('s-child'), undefined)
  assert.equal(partnerAvatarCalls.get('s-subtask'), undefined)
  assert.equal(byId['s-main'].avatar.id, 'gallery/立华奏')
  assert.equal(byId['s-child'].avatar.id, 'gallery/DeepSeek娘')
  assert.equal(byId['s-subtask'].avatar.id, 'gallery/DeepSeek娘')

  const { links } = await read('session-tree')
  assert.equal(links[0].child, 's-child')
  assert.equal(links[0].avatar.id, 'gallery/DeepSeek娘')
})

test('name backfill reads persisted titles without resuming or touching unowned sessions', async () => {
  const calls = []
  await syncSessionTitles({ list: async () => ({ items: [
    { sessionId: 'owned', projections: { values: { title: 'Code review' } } },
    { sessionId: 'foreign', projections: { values: { title: 'Other project' } } },
  ] }) }, { call: async (path, body) => { calls.push({ path, body }) } }, new Set(['owned']))
  assert.deepEqual(calls, [{ path: '/api/v1/messaging/sessions/owned/title', body: { title: 'Code review' } }])
})

test('persisted local dispatch links resolve activity and navigation after migration', async () => {
  const { read, client } = directoryFixture()
  const call = client.call.bind(client)
  const child = 'mobile-dispatched'
  client.call = async (path, body) => {
    if (path.endsWith('/session-tree')) {
      return { value: { links: {
        [child]: { parent: 'session-main', child_id: 42, kind: 'subtask', title: 'Dispatched', created: 900 },
      } } }
    }
    if (path.endsWith('/runtime/sessions?live_only=1')) {
      return { sessions: [{
        id: 42, runtime: 'dsh', runtime_session_id: child, status: 'idle',
        child_started_at: 1000, child_last_active_at: 3500,
      }] }
    }
    return call(path, body)
  }
  const { links: [link] } = await read('session-tree')
  assert.equal(link.child, child)
  assert.equal(link.parent, 'session-main')
  assert.equal(link.child_node_id, undefined)
  assert.equal(link.started_at, 1000)
  assert.equal(link.last_active_at, 3500)
})
