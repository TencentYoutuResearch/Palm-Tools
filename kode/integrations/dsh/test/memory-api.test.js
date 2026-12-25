import test from 'node:test'
import assert from 'node:assert/strict'
import { registerMemoryApi } from '../src/memory-api.js'

function fixture(call, localBackend = true) {
  let handler, owner = true
  registerMemoryApi({
    webServer: { register(route) { handler = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: owner ? 'owner' : 'session' } } }) },
  }, { call }, { localBackend })
  return {
    setOwner(value) { owner = value },
    async request({ method = 'GET', query = '', body = null } = {}) {
      let status = 200, text = ''
      const headers = {}
      const chunks = body == null ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]
      const req = {
        method,
        url: '/api/kode/memory' + query,
        async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
      }
      const res = {
        set statusCode(code) { status = code },
        get statusCode() { return status },
        setHeader(k, v) { headers[k.toLowerCase()] = v },
        end(v) { text = v },
      }
      await handler(req, res)
      return { status, body: JSON.parse(text), headers }
    },
  }
}

test('memory api is owner-only and validates ids and actions before contacting backend', async () => {
  const calls = []
  const api = fixture(async (path, body) => { calls.push({ path, body }); return { ok: true } })

  api.setOwner(false)
  assert.equal((await api.request()).status, 403)
  assert.equal((await api.request({ query: '?view=facts&graph=1&limit=1000' })).status, 403)
  assert.equal((await api.request({ method: 'POST', body: { action: 'verify', id: '01FACT' } })).status, 403)
  assert.equal(calls.length, 0)

  api.setOwner(true)
  assert.equal((await api.request({ method: 'DELETE' })).status, 405)
  assert.equal((await api.request({ query: '?view=unknown' })).status, 400)
  assert.equal((await api.request({ method: 'POST', body: { action: 'review', id: '../bad', verdict: { kind: 'approve' } } })).status, 400)
  assert.equal((await api.request({ method: 'POST', body: { action: 'deprecate', id: 'bad/id', reason: 'x' } })).status, 400)
  assert.equal((await api.request({ method: 'POST', body: { action: 'unknown' } })).status, 400)
  assert.equal(calls.length, 0)
})

test('owner locale sync validates its payload and preserves the digest locale view', async () => {
  const calls = []
  const view = { enabled: true, kode_locale: 'zh-CN', effective_content_locale: 'ja' }
  const api = fixture(async (path, body) => { calls.push({ path, body }); return view })
  const post = body => api.request({ method: 'POST', body: { action: 'locale', ...body } })
  api.setOwner(false)
  assert.equal((await post({ locale: 'zh-CN' })).status, 403)
  api.setOwner(true)
  for (const body of [{}, { locale: 1 }, { locale: null, extra: true }]) {
    assert.equal((await post(body)).status, 400)
  }
  assert.deepEqual(calls, [])
  for (const locale of ['zh-CN', null]) {
    assert.equal((await post({ locale })).status, 200)
    assert.deepEqual(calls.pop(), { path: '/api/v1/messaging/memory/locale', body: { locale } })
  }
  assert.deepEqual((await api.request({ query: '?view=auto-digest' })).body, view)
  const remote = fixture(() => assert.fail('Remote locale sync was forwarded'), false)
  assert.equal((await remote.request({ method: 'POST', body: { action: 'locale', locale: 'en' } })).status, 403)
})

test('owner graph opt-in passes filters and keeps the backend edge set in both views', async () => {
  const calls = []
  const page = {
    facts: [{ id: 'a' }, { id: 'b' }],
    edges: [{ source: 'a', target: 'b', kind: 'related' }],
    scopes: ['shared'], scope_subjects: { shared: { type: 'project' } },
    total: 3, truncated: true,
  }
  const api = fixture(async path => { calls.push(path); return page })
  const graph = await api.request({ query: '?view=facts&graph=1&limit=1000&q=%20UART%20&scope=shared' })
  assert.equal(graph.status, 200)
  assert.deepEqual(graph.body, page)
  assert.equal(calls[0], '/api/v1/messaging/memory/facts?q=UART&scope=shared&limit=1000&graph=1')
  const list = await api.request({ query: '?view=facts&graph=0&limit=100' })
  assert.deepEqual(list.body, page)
  assert.equal(calls[1], '/api/v1/messaging/memory/facts?limit=100')
})

test('a host without graph support still returns its facts without inventing edges', async () => {
  const legacy = { facts: [{ id: 'a' }], scopes: ['shared'], total: 1 }
  const api = fixture(async () => legacy)
  const graph = await api.request({ query: '?view=facts&graph=1&limit=1000' })
  assert.equal(graph.status, 200)
  assert.deepEqual(graph.body, legacy)
})

test('memory api proxies pending, facts, review, and deprecate requests to backend', async () => {
  const calls = []
  const api = fixture(async (path, body) => {
    calls.push({ path, body })
    if (path.includes('/pending') && !body) return { pending: [{ id: '01TEST' }], stats: { pending: 1, facts: 2 }, max_energy: 15 }
    if (path.includes('/facts?')) return { facts: [{ id: '01FACT' }], scopes: ['shared'], total: 1 }
    if (path.includes('/review')) return { outcome: 'approved', author_energy: 15, max_energy: 15, remaining_pending: 0 }
    return { ok: true }
  })

  const pending = await api.request()
  assert.equal(pending.status, 200)
  assert.equal(pending.headers['cache-control'], 'no-store')
  assert.equal(pending.body.stats.pending, 1)

  const facts = await api.request({ query: '?view=facts&q=uart&scope=shared&limit=20' })
  assert.equal(facts.status, 200)
  assert.equal(calls[1].path, '/api/v1/messaging/memory/facts?q=uart&scope=shared&limit=20')

  const review = await api.request({
    method: 'POST',
    body: { action: 'review', id: '01TEST', verdict: { kind: 'approve' } },
  })
  assert.equal(review.status, 200)
  assert.equal(review.body.outcome, 'approved')
  assert.equal(calls[2].path, '/api/v1/messaging/memory/pending/01TEST/review')
  assert.deepEqual(calls[2].body, { verdict: { kind: 'approve' } })

  const dep = await api.request({
    method: 'POST',
    body: { action: 'deprecate', id: '01FACT', reason: 'outdated' },
  })
  assert.equal(dep.status, 200)
  assert.equal(calls[3].path, '/api/v1/messaging/memory/facts/01FACT/deprecate')
  assert.deepEqual(calls[3].body, { reason: 'outdated' })
  assert.equal((await api.request({ method: 'POST', body: { action: 'verify', id: '../bad' } })).status, 400)
  const verified = await api.request({ method: 'POST', body: { action: 'verify', id: '01FACT' } })
  assert.equal(verified.status, 200)
  assert.deepEqual(calls[4], { path: '/api/v1/messaging/memory/facts/01FACT/verify', body: {} })
})

test('memory api surfaces 503 when remote Kode backend is older and lacks review routes', async () => {
  const api = fixture(async () => {
    throw Object.assign(new Error('not found'), { status: 404 })
  })
  const res = await api.request()
  assert.equal(res.status, 503)
  assert.equal(res.body.code, 'KODE_SERVICE_UPDATE_REQUIRED')
})

test('memory Git routes preserve owner admission, data, and diagnostics', async () => {
  const calls = []
  const api = fixture(async (path, body) => {
    calls.push([path, body])
    if (path.endsWith('/sync')) throw new Error('git fetch: authentication failed')
    return { remote: 'git@example.com:team/memory.git', branch: 'main' }
  })
  const config = { remote: '', auto_sync: true, auto_push: false, sync_pending: false }
  const save = { method: 'POST', body: { action: 'git-configure', ...config } }
  const sync = { method: 'POST', body: { action: 'git-sync', pull_only: true } }
  api.setOwner(false)
  for (const request of [{ query: '?view=git' }, save, sync]) {
    assert.equal((await api.request(request)).status, 403)
  }
  api.setOwner(true)
  assert.equal((await api.request({ ...save, body: { ...save.body, auto_sync: 'true' } })).status, 400)
  assert.equal(calls.length, 0)
  assert.equal((await api.request({ query: '?view=git' })).body.branch, 'main')
  assert.equal((await api.request(save)).status, 200)
  assert.deepEqual(await api.request(sync), {
    status: 400,
    // Backend failures carry the structured code too; the Git panel still reads `error`.
    body: { code: 'KODE_MEMORY_BACKEND', error: 'git fetch: authentication failed' },
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
  assert.deepEqual(calls, [
    ['/api/v1/messaging/memory/git', undefined],
    ['/api/v1/messaging/memory/git', config],
    ['/api/v1/messaging/memory/git/sync', { pull_only: true }],
  ])
})

test('memory api names every refusal with a stable code and passes backend failures through for localized display', async () => {
  const api = fixture(async () => ({ ok: true }))
  const code = async options => (await api.request(options)).body
  assert.equal((await code({ query: '?view=unknown' })).code, 'KODE_MEMORY_UNKNOWN_VIEW')
  assert.equal((await code({ method: 'DELETE' })).code, 'KODE_MEMORY_METHOD')
  assert.equal((await code({ method: 'POST', body: 'not json' })).code, 'KODE_MEMORY_BAD_JSON')
  assert.equal((await code({ method: 'POST', body: { action: 'review', id: '../bad', verdict: { kind: 'approve' } } })).code, 'KODE_MEMORY_INVALID_ID')
  assert.equal((await code({ method: 'POST', body: { action: 'review', id: '01FACT' } })).code, 'KODE_MEMORY_MISSING_VERDICT')
  assert.equal((await code({ method: 'POST', body: { action: 'unknown' } })).code, 'KODE_MEMORY_UNKNOWN_ACTION')
  api.setOwner(false)
  assert.equal((await code({})).code, 'KODE_MEMORY_OWNER_REQUIRED')
  api.setOwner(true)

  const failing = fixture(async () => { throw Object.assign(new Error('kode backend (400): inactive fact'), { status: 400 }) })
  const failure = await failing.request({ method: 'POST', body: { action: 'verify', id: '01FACT' } })
  assert.equal(failure.status, 400)
  // `error` stays readable on its own; `code` + `detail` let the Client name the failure in the interface language.
  assert.deepEqual(failure.body, { code: 'KODE_MEMORY_BACKEND', error: 'kode backend (400): inactive fact', status: 400, detail: 'inactive fact' })
  const wrapped = fixture(async () => { throw new Error('vault is locked') })
  assert.deepEqual((await wrapped.request({ method: 'POST', body: { action: 'verify', id: '01FACT' } })).body,
    { code: 'KODE_MEMORY_BACKEND', error: 'vault is locked' })
})

test('auto digest configuration is owner-only and rejects unrecognized fields', async () => {
  const calls = []
  const api = fixture(async (path, body) => { calls.push(path); return body })
  const config = { enabled: true, backends: ['claude'], bot_overrides: { a: false, b: ['claude'] }, idle_minutes: 10, max_daily_proposals: 4 }
  const post = patch => api.request({ method: 'POST', body: { action: 'auto-digest', config: { ...config, ...patch } } })
  api.setOwner(false)
  assert.equal((await post()).status, 403)
  assert.equal((await api.request({ query: '?view=auto-digest' })).status, 403)
  api.setOwner(true)
  for (const patch of [{ force: true }, { idle_minutes: 0 }, { idle_minutes: 1441 }, { backends: [false] }, { max_daily_proposals: 0 }, { max_daily_proposals: 51 }, { on_child_report: 'false' }, { content_language: 42 }, { content_language: true }]) {
    assert.equal((await post(patch)).status, 400)
  }
  assert.deepEqual(calls, [])
  assert.deepEqual((await post()).body, config)
  assert.deepEqual((await post({ content_language: null })).body, { ...config, content_language: null })
  assert.deepEqual((await post({ content_language: 'zh-CN' })).body, { ...config, content_language: 'zh-CN' })
  const updated = { ...config, backends: undefined, on_child_report: false, idle_minutes: 1440, max_daily_proposals: 50 }
  const { backends, ...expected } = updated
  assert.deepEqual((await post(updated)).body, expected)
  assert.deepEqual(calls, Array(4).fill('/api/v1/messaging/memory/auto-digest'))
})

test('memory api proxies the silent audit trail, experiences, revert and parity for the owner', async () => {
  const calls = []
  const api = fixture(async (path, body) => {
    calls.push({ path, body })
    if (path.includes('auto-committed')) return { hours: 168, auto_committed: [{ id: '01FACT', revert_id: '01FACT' }], staged: [], counts: { auto_committed: 1 } }
    if (path.includes('experiences')) return { projects: [{ slug: 'palm-tools', items: [] }] }
    if (path.endsWith('/revert')) return { id: '01FACT', restored: [], automatic: true }
    if (path.endsWith('/parity')) return { index_total: 3, matched: [], index_only: [], vault_only: [] }
    return { ok: true }
  })
  api.setOwner(false)
  assert.equal((await api.request({ query: '?view=auto-committed' })).status, 403)
  assert.equal((await api.request({ method: 'POST', body: { action: 'revert', id: '01FACT' } })).status, 403)
  api.setOwner(true)
  const audit = await api.request({ query: '?view=auto-committed&hours=168&scope=project%3Apalm-tools&junk=1' })
  assert.equal(audit.status, 200)
  assert.equal(audit.body.auto_committed[0].revert_id, '01FACT')
  assert.equal(calls.at(-1).path, '/api/v1/messaging/memory/auto-committed?hours=168&scope=project%3Apalm-tools')
  assert.equal((await api.request({ query: '?view=auto-committed' })).status, 200)
  assert.equal(calls.at(-1).path, '/api/v1/messaging/memory/auto-committed')
  await api.request({ query: '?view=experiences&scope=project%3Apalm-tools' })
  assert.equal(calls.at(-1).path, '/api/v1/messaging/memory/experiences?scope=project%3Apalm-tools')
  assert.equal((await api.request({ method: 'POST', body: { action: 'revert', id: '../bad' } })).status, 400)
  const revert = await api.request({ method: 'POST', body: { action: 'revert', id: '01FACT', reason: 'wrong project' } })
  assert.equal(revert.body.automatic, true)
  assert.equal(calls.at(-1).path, '/api/v1/messaging/memory/facts/01FACT/revert')
  assert.deepEqual(calls.at(-1).body, { reason: 'wrong project' })
  assert.equal((await api.request({ method: 'POST', body: { action: 'parity', index: '' } })).status, 400)
  assert.equal((await api.request({ method: 'POST', body: { action: 'parity', index: '/x/MEMORY.md', extra: 1 } })).status, 400)
  const parity = await api.request({ method: 'POST', body: { action: 'parity', index: '/home/example/.claude/projects/bot/memory/MEMORY.md' } })
  assert.equal(parity.body.index_total, 3)
  assert.deepEqual(calls.at(-1).body, { index: '/home/example/.claude/projects/bot/memory/MEMORY.md' })
})
