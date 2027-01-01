import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { registerInterfacePreferencesApi, SessionAppearance } from '../src/session-appearance.js'
import { installInterfacePreferences } from '../packages/transport/interface.js'
import { fetchWithLocalAppearance } from '../packages/transport/preferences.js'

const path = '/api/kode/interface-preferences'
const documentPath = '/api/v1/messaging/workbench/documents/session-index'
const defaults = { tokenIsland: true, tokenPeriod: 'today' }

async function fixture(t, initial = null) {
  let value = initial, revision = 0
  const backend = {
    reads: 0,
    writes: 0,
    beforeWrite: undefined,
    change(next) { value = structuredClone(next); revision++ },
    async call(requestPath, body) {
      assert.equal(requestPath, documentPath)
      if (body) {
        this.writes++
        this.beforeWrite?.(this.writes)
        if (revision !== body.expected_revision) throw new Error('configuration changed; reload before saving')
        this.change(body.value)
      } else {
        this.reads++
      }
      return { value: structuredClone(value), revision }
    },
  }
  return { backend, request: await startApi(t, backend), value: () => value }
}

async function startApi(t, backend) {
  let route
  const appearance = new SessionAppearance(backend, {})
  const dispose = () => {}
  assert.equal(registerInterfacePreferencesApi({
    webServer: { register(value) { route = value; return dispose } },
    connection: {
      admit(request) {
        return request.headers['x-test-principal']
          ? { peer: { principal: { kind: request.headers['x-test-principal'] } } }
          : { rejection: 401 }
      },
    },
  }, appearance), dispose)
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, path)
  const server = createServer((req, res) => route.handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const request = async (method = 'GET', body, principal = 'owner') => {
    const headers = { 'content-type': 'application/json' }
    if (principal) headers['x-test-principal'] = principal
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers, body,
      ...(body instanceof Readable ? { duplex: 'half' } : {}),
    })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return { status: response.status, body: await response.json() }
  }
  return request
}

test('avatar background round-trips through session-index across different Host ports', async t => {
  const options = {
    tokenIsland: false, tokenPeriod: 'month', tokenMetric: 'cost', quotaMode: 'custom',
    autoIncludeNew: false, excluded: ['codex'], included: ['cursor'],
  }
  const { backend, request, value } = await fixture(t, { presentation: { interface: options } })
  const otherPort = await startApi(t, backend)
  for (const avatarBackground of ['motion', 'still', 'off']) {
    const expected = { ...options, avatarBackground }
    assert.deepEqual(await request('PUT', JSON.stringify({ avatarBackground })), { status: 200, body: expected })
    assert.deepEqual(value().presentation.interface, expected)
    assert.deepEqual(await otherPort(), { status: 200, body: expected })
  }
})

test('monitor options round-trip independently of legacy fields and preserve concurrent edits', async t => {
  const options = { tokenMetric: 'tokens_cost', quotaMode: 'custom', autoIncludeNew: false, excluded: ['codex'], included: ['cursor'] }
  const { backend, request, value } = await fixture(t, { presentation: { interface: { ...defaults, theme: 'dark' } } })
  assert.deepEqual(await request('PUT', JSON.stringify(options)), { status: 200, body: { ...defaults, ...options } })
  assert.deepEqual((await request()).body, { ...defaults, ...options })
  await request('POST', JSON.stringify(options))
  assert.equal(backend.writes, 1)
  backend.beforeWrite = count => {
    if (count === 2) backend.change({ presentation: { interface: { ...value().presentation.interface, tokenPeriod: 'month' } } })
  }
  const patch = { included: [], autoIncludeNew: true }
  const expected = { ...defaults, ...options, ...patch, tokenPeriod: 'month' }
  assert.deepEqual((await request('POST', JSON.stringify(patch))).body, expected)
  assert.deepEqual(value().presentation.interface, { ...expected, theme: 'dark' })
  assert.deepEqual((await request('PUT', '{"tokenIsland":false}')).body, { ...expected, tokenIsland: false })
  for (const bad of [{ tokenMetric: 0 }, { quotaMode: '' }, { tokenMetric: 'total' }, { quotaMode: 'remaining' },
    { autoIncludeNew: 0 }, { excluded: {} }, { included: [null] }]) {
    assert.equal((await request('PUT', JSON.stringify(bad))).status, 400)
  }
})

test('monitor accepts every scheme C metric and quota mode, ignoring invalid stored enums independently', async t => {
  const { backend, request } = await fixture(t)
  for (const tokenMetric of ['tokens', 'tokens_cost', 'cost', 'none']) {
    for (const quotaMode of ['auto', 'custom']) {
      const patch = { tokenMetric, quotaMode }
      assert.equal((await request('PUT', JSON.stringify(patch))).status, 200)
      assert.deepEqual((await request()).body, { ...defaults, ...patch })
    }
  }
  backend.change({ presentation: { interface: { tokenMetric: 'total', quotaMode: 'custom', autoIncludeNew: false } } })
  assert.deepEqual((await request()).body, { ...defaults, quotaMode: 'custom', autoIncludeNew: false })
})

test('interface preferences require a Host owner for reads and writes', async t => {
  const { backend, request } = await fixture(t)
  for (const principal of [null, 'agent']) {
    assert.equal((await request('GET', undefined, principal)).status, 403)
    assert.equal((await request('PUT', '{"tokenIsland":false}', principal)).status, 403)
    assert.equal((await request('POST', '{"tokenIsland":false}', principal)).status, 403)
  }
  assert.equal((await request('DELETE')).status, 405)
  assert.equal(backend.reads, 0)
  assert.equal(backend.writes, 0)
})

test('GET applies defaults field by field and reflects subsequent document changes', async t => {
  const { backend, request } = await fixture(t)
  assert.deepEqual(await request(), { status: 200, body: defaults })
  backend.change({ presentation: { interface: { tokenIsland: false, tokenPeriod: 'week' } } })
  assert.deepEqual((await request()).body, { tokenIsland: false, tokenPeriod: 'today' })
  for (const tokenPeriod of ['today', 'month', 'all', 'follow']) {
    backend.change({ presentation: { interface: { tokenIsland: 'false', tokenPeriod } } })
    assert.deepEqual((await request()).body, { tokenIsland: true, tokenPeriod })
  }
  assert.equal(backend.writes, 0)
})

test('PUT and POST merge partial preferences alongside existing session data', async t => {
  const initial = {
    gui: { tabs: [{ session_id: 'example' }] },
    presentation: {
      agentAvatars: { codex: 'gallery/example' },
      interface: { tokenPeriod: 'month', theme: 'dark' },
    },
  }
  const { backend, request, value } = await fixture(t, initial)
  assert.deepEqual(await request('PUT', '{"tokenIsland":false}'), {
    status: 200,
    body: { tokenIsland: false, tokenPeriod: 'month' },
  })
  assert.deepEqual(await request('POST', '{"tokenPeriod":"follow"}'), {
    status: 200,
    body: { tokenIsland: false, tokenPeriod: 'follow' },
  })
  assert.deepEqual((await request()).body, { tokenIsland: false, tokenPeriod: 'follow' })
  assert.deepEqual((await request('PUT', '{}')).body, { tokenIsland: false, tokenPeriod: 'follow' })
  assert.equal((await request('PUT', '{"tokenPeriod":"follow"}')).status, 200)
  assert.equal(backend.writes, 2)
  assert.deepEqual(value(), {
    gui: initial.gui,
    presentation: {
      agentAvatars: initial.presentation.agentAvatars,
      interface: { tokenIsland: false, tokenPeriod: 'follow', theme: 'dark' },
    },
  })
})

test('writes validate JSON fields and bound both fixed-length and streamed bodies', async t => {
  const { backend, request } = await fixture(t)
  for (const body of ['', '{', 'null', '[]', '{"tokenIsland":null}', '{"tokenIsland":"false"}',
    '{"avatarBackground":"auto"}', '{"avatarBackground":null}', '{"avatarBackground":true,"tokenIsland":false}',
    '{"tokenPeriod":null}', '{"tokenPeriod":"week"}', '{"other":true}']) {
    assert.equal((await request('PUT', body)).status, 400, body)
  }
  assert.equal((await request('PUT', ' '.repeat(4097))).status, 413)
  const first = Buffer.from('{"padding":"')
  const second = Buffer.from('日'.repeat(1366) + '"}')
  assert.equal((await request('POST', Readable.from([first, second]))).status, 413)
  assert.equal(backend.reads, 0)
  assert.equal(backend.writes, 0)
  const patch = '{"tokenPeriod":"all"}'
  assert.deepEqual(await request('PUT', patch.padEnd(4096)), {
    status: 200,
    body: { tokenIsland: true, tokenPeriod: 'all' },
  })
})

test('optimistic writes reread on conflict and preserve changes from another client', async t => {
  const { backend, request, value } = await fixture(t)
  backend.beforeWrite = attempt => {
    if (attempt < 6) backend.change({
      native_sessions: [{ session_id: 'new-session' }],
      presentation: { interface: { tokenPeriod: 'all' } },
    })
  }
  assert.deepEqual(await request('PUT', '{"tokenIsland":false}'), {
    status: 200,
    body: { tokenIsland: false, tokenPeriod: 'all' },
  })
  assert.equal(backend.reads, 6)
  assert.equal(backend.writes, 6)
  assert.deepEqual(value().native_sessions, [{ session_id: 'new-session' }])
})

test('optimistic writes report a conflict after six stale revisions', async t => {
  const { backend, request, value } = await fixture(t)
  backend.beforeWrite = () => backend.change({ version: 1 })
  assert.equal((await request('PUT', '{"tokenIsland":false}')).status, 409)
  assert.equal(backend.reads, 6)
  assert.equal(backend.writes, 6)
  assert.deepEqual(value(), { version: 1 })
})

const init = (method, args = {}) => ({ method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'example', method, payload: { args } }) })
const response = namespaces => new Response(JSON.stringify({ type: 'server-response', rpcId: 'example', result: { ok: true, value: { writable: true, namespaces } } }), { headers: { 'content-type': 'application/json' } })
test('SSH reads retain local theme and fonts while execution settings remain remote', async () => {
  const local = { ns: 'ui-theme', revision: 7, value: { preference: 'dark', terminalFontFamily: 'Example Mono', terminalFontSize: 15 } }
  const calls = [], send = async (_path, _init, host) => { calls.push(host); return host === 'local' ? response([local, { ns: 'agent-loop', value: { host: 'local' } }]) : response([{ ns: 'ui-theme', revision: 1, value: { preference: 'light' } }, { ns: 'agent-loop', value: { host: 'remote' } }]) }
  const result = await fetchWithLocalAppearance('api/settings/describe', init('settings/describe'), { current: 'ssh-example', send })
  const body = await result.json()
  assert.deepEqual(body.result.value.namespaces.find(row => row.ns === 'ui-theme'), local)
  assert.equal(body.result.value.namespaces.find(row => row.ns === 'agent-loop').value.host, 'remote')
  assert.deepEqual(calls.sort(), ['local', 'ssh-example'])
})
test('theme writes go to the entry Host; permissions, Agents and credentials keep their target', async () => {
  const calls = [], send = async (path, request, host) => { calls.push({ path, request, host }); return response([]) }
  for (const method of ['mutate', 'replace']) await fetchWithLocalAppearance(`/api/settings/${method}`, init(`settings/${method}`, { ns: 'ui-theme', ops: [] }), { current: 'ssh-example', send })
  await fetchWithLocalAppearance('/api/settings/mutate', init('settings/mutate', { ns: 'permission-presets' }), { current: 'ssh-example', send })
  await fetchWithLocalAppearance('/api/credentials/set', init('credentials/set', { ref: 'provider' }), { current: 'ssh-example', send })
  assert.deepEqual(calls.map(row => row.host), ['local', 'local', 'ssh-example', 'ssh-example'])
})
test('local preference failures cannot silently replace the window theme with the SSH theme', async () => {
  const send = async (_path, _request, host) => host === 'local' ? new Response('unavailable', { status: 503 }) : response([{ ns: 'ui-theme', value: { preference: 'light' } }])
  assert.equal((await fetchWithLocalAppearance('/api/settings/describe', init('settings/describe'), { current: 'ssh-example', send })).status, 503)
})

function preferences(initial) {
  let stored = initial, cleanup, storageListener
  const env = { localStorage: { getItem: () => stored ?? null, setItem: (_key, value) => { stored = value } }, window: {
    addEventListener: (_type, fn) => { storageListener = fn }, removeEventListener: (_type, fn) => { assert.equal(fn, storageListener); storageListener = undefined },
  } }
  const ctx = { provide(name, value) { this[name] = value }, effect(fn) { cleanup = fn() } }
  return { env, ctx, get stored() { return stored }, external(value) { stored = value; storageListener({ key: 'kode.interface.v1' }) }, cleanup: () => cleanup(), get listener() { return storageListener } }
}
test('token island preference saves immediately, survives reload, and synchronizes other windows', () => {
  const p = preferences(), service = installInterfacePreferences(p.ctx, p.env)
  assert.equal(service.getSnapshot().tokenIsland, true)
  assert.equal(p.ctx.kodeInterface, service)
  let updates = 0; const unsubscribe = service.subscribe(() => updates++)
  service.update({ tokenIsland: false })
  assert.equal(service.getSnapshot().tokenIsland, false)
  assert.deepEqual(JSON.parse(p.stored), { tokenIsland: false, tokenPeriod: 'today' })
  service.update({ tokenIsland: false }); assert.equal(updates, 1)
  assert.equal(installInterfacePreferences({ provide() {}, effect() {} }, preferences(p.stored).env).getSnapshot().tokenIsland, false)
  p.external('{"tokenIsland":true}'); assert.equal(service.getSnapshot().tokenIsland, true); assert.equal(updates, 2)
  unsubscribe(); p.external('{"tokenIsland":false}'); assert.equal(updates, 2)
  p.cleanup(); assert.equal(p.listener, undefined)
})
test('invalid settings default to visible and storage failures do not falsely change the island', () => {
  const p = preferences('broken json'), service = installInterfacePreferences(p.ctx, p.env)
  assert.equal(service.getSnapshot().tokenIsland, true)
  assert.throws(() => service.update({ tokenIsland: 'false' }), /无效/)
  p.env.localStorage.setItem = () => { throw new Error('storage denied') }
  assert.throws(() => service.update({ tokenIsland: false }), /storage denied/)
  assert.equal(service.getSnapshot().tokenIsland, true)
  p.cleanup()
})

test('meter period persists independently of visibility and migrates old preferences', () => {
 const p = preferences('{"tokenIsland":false}'), service = installInterfacePreferences(p.ctx, p.env)
 assert.deepEqual(service.getSnapshot(), { tokenIsland: false, tokenPeriod: 'today' })
 service.update({ tokenPeriod: 'month' }); assert.deepEqual(service.getSnapshot(), { tokenIsland: false, tokenPeriod: 'month' })
 service.update({ tokenIsland: true }); assert.equal(service.getSnapshot().tokenPeriod, 'month')
 assert.equal(installInterfacePreferences({ provide() {}, effect() {} }, preferences(p.stored).env).getSnapshot().tokenPeriod, 'month')
 service.update({ tokenPeriod: 'all' }); assert.equal(service.getSnapshot().tokenPeriod, 'all')
 service.update({ tokenPeriod: 'follow' }); assert.equal(service.getSnapshot().tokenPeriod, 'follow')
 assert.equal(installInterfacePreferences({ provide() {}, effect() {} }, preferences(p.stored).env).getSnapshot().tokenPeriod, 'follow')
 assert.throws(() => service.update({ tokenPeriod: 'invalid' }), /无效/)
 p.external('{"tokenIsland":true,"tokenPeriod":"month"}'); assert.equal(service.getSnapshot().tokenPeriod, 'month')
 p.external('{"tokenPeriod":"bad"}'); assert.equal(service.getSnapshot().tokenPeriod, 'today')
 p.cleanup()
})

test('readingMask round-trips through shared interface preferences and focus refresh', async t => {
  const { backend, request, value } = await fixture(t, { presentation: { interface: { ...defaults, avatarBackground: 'still' } } })
  const makeClient = async () => {
    let stored = null, focusListener
    const env = {
      localStorage: { getItem: k => k === 'kode.interface.v1' ? stored : null, setItem: (k, v) => { if (k === 'kode.interface.v1') stored = String(v) } },
      window: { addEventListener: (name, fn) => { if (name === 'focus') focusListener = fn }, removeEventListener: () => {} },
      fetch: async (url, init = {}) => {
        const res = await request(init.method || 'GET', init.body)
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body }
      },
    }
    const service = installInterfacePreferences({ provide() {}, effect() {} }, env, { retryDelays: [] })
    await new Promise(resolve => setImmediate(resolve))
    return { service, focus: () => focusListener?.(), stored: () => stored }
  }
  const clientA = await makeClient()
  const clientB = await makeClient()
  clientA.service.update({ readingMask: 'comfort' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(clientA.service.getSnapshot().readingMask, 'comfort')
  assert.equal(JSON.parse(clientA.stored()).readingMask, 'comfort')
  assert.equal(value().presentation.interface.readingMask, 'comfort')
  assert.throws(() => clientA.service.update({ readingMask: 'ultra' }), /无效/)
  clientB.focus()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(clientB.service.getSnapshot().readingMask, 'comfort')
  clientA.service.update({ readingMask: 'airy' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal((await request()).body.readingMask, 'airy')
  clientB.focus()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(clientB.service.getSnapshot().readingMask, 'airy')
})
