import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { BackendClient } from '../src/backend-client.js'
import { registerPaApi, resolvePaBackendRoute } from '../src/pa-api.js'

test('resolvePaBackendRoute maps all PA endpoints and rejects traversal or invalid queries', () => {
  assert.deepEqual(resolvePaBackendRoute('GET', '/api/kode/pa/state', new URLSearchParams()), {
    method: 'GET', path: '/api/v1/pa/state', hasBody: false,
  })
  assert.deepEqual(resolvePaBackendRoute('PUT', '/api/kode/pa/runtime', new URLSearchParams()), {
    method: 'PUT', path: '/api/v1/pa/runtime', hasBody: true,
  })
  assert.equal(resolvePaBackendRoute('GET', '/api/kode/pa/runtime', new URLSearchParams()), null)
  assert.deepEqual(resolvePaBackendRoute('POST', '/api/kode/pa/threads/rotate', new URLSearchParams()), {
    method: 'POST', path: '/api/v1/pa/threads/rotate', hasBody: true,
  })
  assert.equal(resolvePaBackendRoute('GET', '/api/kode/pa/threads/rotate', new URLSearchParams()), null)
  assert.deepEqual(resolvePaBackendRoute('POST', '/api/kode/pa/messages', new URLSearchParams()), {
    method: 'POST', path: '/api/v1/pa/messages', hasBody: true,
  })
  assert.deepEqual(resolvePaBackendRoute('GET', '/api/kode/pa/messages/msg-1', new URLSearchParams()), {
    method: 'GET', path: '/api/v1/pa/messages/msg-1', hasBody: false,
  })
  assert.deepEqual(resolvePaBackendRoute('GET', '/api/kode/pa/proposals', new URLSearchParams('status=pending')), {
    method: 'GET', path: '/api/v1/pa/proposals?status=pending', hasBody: false,
  })
  assert.deepEqual(resolvePaBackendRoute('GET', '/api/kode/pa/proposals', new URLSearchParams('status=all')), {
    method: 'GET', path: '/api/v1/pa/proposals?status=all', hasBody: false,
  })
  assert.equal(resolvePaBackendRoute('GET', '/api/kode/pa/proposals', new URLSearchParams('status=bogus')), null)
  assert.deepEqual(resolvePaBackendRoute('POST', '/api/kode/pa/proposals/p-1/review', new URLSearchParams()), {
    method: 'POST', path: '/api/v1/pa/proposals/p-1/review', hasBody: true,
  })
  assert.deepEqual(resolvePaBackendRoute('GET', '/api/kode/pa/profile', new URLSearchParams()), {
    method: 'GET', path: '/api/v1/pa/profile', hasBody: false,
  })
  assert.deepEqual(resolvePaBackendRoute('PUT', '/api/kode/pa/profile', new URLSearchParams()), {
    method: 'PUT', path: '/api/v1/pa/profile', hasBody: true,
  })
  assert.deepEqual(resolvePaBackendRoute('DELETE', '/api/kode/pa/profile/episodes', new URLSearchParams()), {
    method: 'DELETE', path: '/api/v1/pa/profile/episodes', hasBody: false,
  })
  assert.deepEqual(resolvePaBackendRoute('DELETE', '/api/kode/pa/profile/episodes/ep-9', new URLSearchParams()), {
    method: 'DELETE', path: '/api/v1/pa/profile/episodes/ep-9', hasBody: false,
  })
  assert.deepEqual(resolvePaBackendRoute('GET', '/api/kode/pa/revisions', new URLSearchParams()), {
    method: 'GET', path: '/api/v1/pa/revisions', hasBody: false,
  })
  assert.equal(resolvePaBackendRoute('POST', '/api/kode/pa/revisions', new URLSearchParams()), null)
  assert.deepEqual(resolvePaBackendRoute('POST', '/api/kode/pa/revisions/pa-dod%3A4/revert', new URLSearchParams()), {
    method: 'POST', path: '/api/v1/pa/revisions/pa-dod%3A4/revert', hasBody: false,
  })
  assert.equal(resolvePaBackendRoute('GET', '/api/kode/pa/revisions/pa-dod%3A4/revert', new URLSearchParams()), null)
  assert.equal(resolvePaBackendRoute('POST', '/api/kode/pa/revisions/../revert', new URLSearchParams()), null)
  assert.equal(resolvePaBackendRoute('GET', '/api/kode/pa/messages/..', new URLSearchParams()), null)
  assert.equal(resolvePaBackendRoute('DELETE', '/api/kode/pa/profile/episodes/a%2Fb', new URLSearchParams()), null)
})

test('BackendClient permits /api/v1/pa/* requests and preserves status codes', async () => {
  const calls = []
  const client = new BackendClient('http://127.0.0.1:47870', 'secret-token', {
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body })
      if (url.endsWith('/api/v1/pa/messages')) {
        return Response.json({ message_id: 'm1', status: 'queued_offline', session: null }, { status: 202 })
      }
      if (url.endsWith('/api/v1/pa/profile') && init.method === 'PUT') {
        return Response.json({ error: 'version conflict' }, { status: 409 })
      }
      if (url.endsWith('/api/v1/pa/runtime') && init.method === 'PUT') {
        const body = JSON.parse(init.body)
        return Response.json({
          backend_key: body.backend_key ?? 'dsh:antigravity',
          model: body.model ?? 'gemini-neon',
          session_id: '55',
          rotated: true,
        })
      }
      return Response.json({ ok: true })
    },
  })
  const queued = await client.request('POST', '/api/v1/pa/messages', { text: 'hi', client_msg_id: 'c1' })
  assert.equal(queued.status, 'queued_offline')
  const runtime = await client.request('PUT', '/api/v1/pa/runtime', { backend_key: 'codex', model: 'gpt-5.4' })
  assert.deepEqual(runtime, { backend_key: 'codex', model: 'gpt-5.4', session_id: '55', rotated: true })
  await assert.rejects(
    client.request('PUT', '/api/v1/pa/profile', { expected_version: 1, taste_slots: { ui_visual: 'clean' } }),
    { status: 409 },
  )
  await client.request('DELETE', '/api/v1/pa/profile/episodes/ep-1')
  await client.request('GET', '/api/v1/pa/revisions')
  await client.request('POST', '/api/v1/pa/revisions/pa-dod%3A1/revert')
  assert.deepEqual(calls.map(c => c.method), ['POST', 'PUT', 'PUT', 'DELETE', 'GET', 'POST'])
})

test('registerPaApi enforces owner admission and proxies queued_offline as 202', async () => {
  let registered
  const ctx = {
    connection: {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    },
    webServer: {
      register(entry) { registered = entry; return () => {} },
    },
  }
  const seen = []
  const backend = {
    async request(method, path, body) {
      seen.push({ method, path, body })
      if (path === '/api/v1/pa/messages') {
        return { message_id: 'm2', status: 'queued_offline', primary_device_id: 'mac', pa_epoch: 1, session: null }
      }
      return { deleted: 2 }
    },
  }
  registerPaApi(ctx, backend)
  assert.equal(registered.kind, 'prefix')
  assert.equal(registered.path, '/api/kode/pa')

  const invoke = async (method, url, body, peer = { principal: { kind: 'owner' } }) => {
    const req = Readable.from(Array.isArray(body) ? body : body ? [JSON.stringify(body)] : [])
    req.method = method
    req.url = url
    req.headers = {}
    let status = 200
    let payload = ''
    const res = {
      set statusCode(v) { status = v },
      get statusCode() { return status },
      setHeader() {},
      end(chunk) { payload = String(chunk ?? '') },
    }
    await registered.handler(req, res, peer)
    return { status, body: JSON.parse(payload) }
  }

  const forbidden = await invoke('GET', '/api/kode/pa/state', null, { principal: { kind: 'guest' } })
  assert.equal(forbidden.status, 403)

  const accepted = await invoke('POST', '/api/kode/pa/messages', { text: 'hello', client_msg_id: 'id-1' })
  assert.equal(accepted.status, 202)
  assert.equal(accepted.body.status, 'queued_offline')

  const cleared = await invoke('DELETE', '/api/kode/pa/profile/episodes', null)
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.deleted, 2)
  assert.equal(seen.length, 2)

  const file = { content: '中' + 'x'.repeat(128 * 1024 - 3), expected_version: 1 }
  const bytes = Buffer.from(JSON.stringify(file))
  const split = bytes.indexOf('中') + 1
  const save = await invoke('PUT', '/api/kode/pa/files/SOP.md', [bytes.subarray(0, split), bytes.subarray(split)])
  assert.equal(save.status, 200)
  assert.deepEqual(seen.at(-1).body, file)
  assert.equal((await invoke('PUT', '/api/kode/pa/files/SOP.md', [Buffer.alloc(256 * 1024 + 1)])).status, 413)

})

test('registerPaApi forwards model and backend_key on POST /messages and returns session_id', async () => {
  let registered
  const ctx = {
    connection: {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    },
    webServer: {
      register(entry) { registered = entry; return () => {} },
    },
  }
  const seen = []
  const backend = {
    async request(method, path, body) {
      seen.push({ method, path, body })
      if (path === '/api/v1/pa/messages') {
        return {
          message_id: 'm3',
          status: 'dispatched',
          primary_device_id: 'mac-studio',
          pa_epoch: 2,
          session_id: '42',
          session: { id: 42, session_uuid: 'uuid-42', model: body.model },
        }
      }
      if (path === '/api/v1/pa/runtime') {
        return {
          backend_key: body.backend_key ?? 'dsh:antigravity',
          model: body.model ?? 'gemini-neon',
          session_id: '88',
          rotated: true,
        }
      }
      if (path === '/api/v1/pa/threads/rotate') {
        return {
          rotated: true,
          previous_session_id: '42',
          archived_episode_id: 'ep-42',
          active_session_cursor: null,
        }
      }
      return { pa_state: { active_session_cursor: '42', backend_key: 'dsh:antigravity', model: 'gemini-neon' }, devices: [] }
    },
  }
  registerPaApi(ctx, backend)

  const invoke = async (method, url, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : [])
    req.method = method
    req.url = url
    req.headers = {}
    let status = 200
    let payload = ''
    const res = {
      set statusCode(v) { status = v },
      get statusCode() { return status },
      setHeader() {},
      end(chunk) { payload = String(chunk ?? '') },
    }
    await registered.handler(req, res, { principal: { kind: 'owner' } })
    return { status, body: JSON.parse(payload) }
  }

  const dispatched = await invoke('POST', '/api/kode/pa/messages', {
    text: 'summarize today',
    client_msg_id: 'id-2',
    backend_key: 'dsh:antigravity',
    model: 'gemini-neon',
    reasoning_effort: 'high',
  })
  assert.equal(dispatched.status, 200)
  assert.equal(dispatched.body.session_id, '42')
  assert.equal(dispatched.body.session.model, 'gemini-neon')
  assert.deepEqual(seen[0], {
    method: 'POST',
    path: '/api/v1/pa/messages',
    body: {
      text: 'summarize today',
      client_msg_id: 'id-2',
      backend_key: 'dsh:antigravity',
      model: 'gemini-neon',
      reasoning_effort: 'high',
    },
  })

  const stateRes = await invoke('GET', '/api/kode/pa/state', null)
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.body.pa_state.active_session_cursor, '42')
  assert.equal(stateRes.body.pa_state.backend_key, 'dsh:antigravity')
  assert.equal(stateRes.body.pa_state.model, 'gemini-neon')

  const runtimeRes = await invoke('PUT', '/api/kode/pa/runtime', {
    backend_key: 'claude-code',
    model: 'claude-sonnet-4-6',
    reasoning_effort: 'medium',
  })
  assert.equal(runtimeRes.status, 200)
  assert.deepEqual(seen[2], {
    method: 'PUT',
    path: '/api/v1/pa/runtime',
    body: {
      backend_key: 'claude-code',
      model: 'claude-sonnet-4-6',
      reasoning_effort: 'medium',
    },
  })
  assert.deepEqual(runtimeRes.body, {
    backend_key: 'claude-code',
    model: 'claude-sonnet-4-6',
    session_id: '88',
    rotated: true,
  })

  const rotateRes = await invoke('POST', '/api/kode/pa/threads/rotate', { summary_hint: 'archive sprint sync' })
  assert.equal(rotateRes.status, 200)
  assert.deepEqual(rotateRes.body, {
    rotated: true,
    previous_session_id: '42',
    archived_episode_id: 'ep-42',
    active_session_cursor: null,
  })
  assert.deepEqual(seen.at(-1), {
    method: 'POST',
    path: '/api/v1/pa/threads/rotate',
    body: { summary_hint: 'archive sprint sync' },
  })
})

test('registerPaApi proxies GET /revisions and POST /revisions/:id/revert', async () => {
  let registered
  const ctx = {
    connection: {
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    },
    webServer: {
      register(entry) { registered = entry; return () => {} },
    },
  }
  const seen = []
  const backend = {
    async request(method, path, body) {
      seen.push({ method, path, body })
      if (path === '/api/v1/pa/revisions') {
        return { revisions: [{ revision_id: 'pa-dod:2', lifecycle: 'trial', version: 2 }] }
      }
      if (path === '/api/v1/pa/revisions/pa-dod%3A2/revert') {
        return { revision: { revision_id: 'pa-dod:2', lifecycle: 'reverted', version: 2 } }
      }
      return {}
    },
  }
  registerPaApi(ctx, backend)
  const invoke = async (method, url) => {
    const req = Readable.from([])
    req.method = method
    req.url = url
    req.headers = {}
    let status = 200
    let payload = ''
    const res = {
      set statusCode(v) { status = v },
      get statusCode() { return status },
      setHeader() {},
      end(chunk) { payload = String(chunk ?? '') },
    }
    await registered.handler(req, res, { principal: { kind: 'owner' } })
    return { status, body: JSON.parse(payload) }
  }

  const listRes = await invoke('GET', '/api/kode/pa/revisions')
  assert.equal(listRes.status, 200)
  assert.equal(listRes.body.revisions.length, 1)

  const revertRes = await invoke('POST', '/api/kode/pa/revisions/pa-dod%3A2/revert')
  assert.equal(revertRes.status, 200)
  assert.equal(revertRes.body.revision.lifecycle, 'reverted')
  assert.deepEqual(seen, [
    { method: 'GET', path: '/api/v1/pa/revisions', body: undefined },
    { method: 'POST', path: '/api/v1/pa/revisions/pa-dod%3A2/revert', body: undefined },
  ])
})

test('PA policy, files and calendar archive accept only supported methods and names', () => {
  const route = (method, tail) => resolvePaBackendRoute(method, '/api/kode/pa/' + tail, new URLSearchParams())
  for (const tail of ['config', 'git', 'git/sync', 'files/AGENT.md', 'files/SOP.md', 'files/MEMORY.md', 'reflections', 'reflections/2024-02-29', 'reflections/run']) {
    const allowed = (tail === 'reflections/run' || tail === 'git/sync') ? ['POST']
      : (tail === 'files/MEMORY.md' || tail.startsWith('reflections')) ? ['GET'] : ['GET', 'PUT']
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      assert.deepEqual(route(method, tail), allowed.includes(method)
        ? { method, path: '/api/v1/pa/' + tail, hasBody: method !== 'GET' } : null)
    }
  }
  // The retired PA index stays readable for migration hints, but writes are no longer proxied.
  assert.deepEqual(route('GET', 'files/MEMORY.md'), { method: 'GET', path: '/api/v1/pa/files/MEMORY.md', hasBody: false })
  assert.equal(route('PUT', 'files/MEMORY.md'), null)
  assert.deepEqual(route('PUT', 'files/AGENT.md'), { method: 'PUT', path: '/api/v1/pa/files/AGENT.md', hasBody: true })
  assert.deepEqual(route('PUT', 'files/SOP.md'), { method: 'PUT', path: '/api/v1/pa/files/SOP.md', hasBody: true })
  for (const tail of ['files/CLAUDE.md', 'files/../AGENT.md', 'files/%2FSOP.md', 'reflections/2025-02-29', 'reflections/2025-1-01', 'git/unknown']) {
    assert.equal(route('GET', tail), null)
  }
})

test('registerPaApi proxies GET/PUT /git and POST /git/sync', async () => {
  let registered
  const runtimeBridge = { ids: new Map([['dsh-pa-uuid-42', 42], ['dsh-other', 99]]) }
  const ctx = {
    get: name => (name === 'kodeRuntimeBridge' ? runtimeBridge : undefined),
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(entry) { registered = entry; return () => {} } },
  }
  const seen = []
  const backend = {
    async request(method, path, body) {
      seen.push({ method, path, body })
      if (path === '/api/v1/pa/state' && method === 'GET') {
        return { pa_state: { active_session_cursor: '42', backend_key: 'dsh:antigravity' }, devices: [] }
      }
      if (path === '/api/v1/pa/git' && method === 'GET') {
        return { inherit_memory_remote: true, remote: null, effective_remote: 'git@example.com:u/mem.git', branch: 'kode-pa', auto_sync: true, auto_push: true, head_sha: 'abcdef123456', dirty: false, sync_pending: false, last_sync_at_ms: 1700000000000, last_error: null }
      }
      if (path === '/api/v1/pa/git' && method === 'PUT') {
        return { inherit_memory_remote: false, remote: body.remote, effective_remote: body.remote, branch: body.branch ?? 'kode-pa', auto_sync: body.auto_sync, auto_push: body.auto_push, head_sha: 'abcdef123456', dirty: false, sync_pending: false, last_sync_at_ms: 1700000000000, last_error: null }
      }
      if (path === '/api/v1/pa/git/sync' && method === 'POST') {
        return { inherit_memory_remote: false, remote: 'git@example.com:u/pa.git', effective_remote: 'git@example.com:u/pa.git', branch: 'kode-pa', auto_sync: true, auto_push: true, head_sha: '1234567890ab', dirty: false, sync_pending: false, last_sync_at_ms: 1700000005000, last_error: null }
      }
      return {}
    },
  }
  registerPaApi(ctx, backend)
  const invoke = async (method, url, body) => {
    const req = Readable.from(body !== undefined ? [JSON.stringify(body)] : [])
    req.method = method
    req.url = url
    req.headers = {}
    let status = 200
    let payload = ''
    const res = {
      set statusCode(v) { status = v },
      get statusCode() { return status },
      setHeader() {},
      end(chunk) { payload = String(chunk ?? '') },
    }
    await registered.handler(req, res, { principal: { kind: 'owner' } })
    return { status, body: JSON.parse(payload) }
  }

  const stateRes = await invoke('GET', '/api/kode/pa/state')
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.body.pa_state.active_session_cursor, '42')
  assert.equal(stateRes.body.pa_state.active_runtime_session_id, 'dsh-pa-uuid-42')

  const getRes = await invoke('GET', '/api/kode/pa/git')
  assert.equal(getRes.status, 200)
  assert.equal(getRes.body.branch, 'kode-pa')
  assert.equal(getRes.body.inherit_memory_remote, true)

  const putRes = await invoke('PUT', '/api/kode/pa/git', { inherit_memory_remote: false, remote: 'git@example.com:u/pa.git', branch: 'kode-pa', auto_sync: true, auto_push: false })
  assert.equal(putRes.status, 200)
  assert.equal(putRes.body.remote, 'git@example.com:u/pa.git')

  const syncRes = await invoke('POST', '/api/kode/pa/git/sync', {})
  assert.equal(syncRes.status, 200)
  assert.equal(syncRes.body.head_sha, '1234567890ab')

  assert.deepEqual(seen.map(item => [item.method, item.path]), [
    ['GET', '/api/v1/pa/state'],
    ['GET', '/api/v1/pa/git'],
    ['PUT', '/api/v1/pa/git'],
    ['POST', '/api/v1/pa/git/sync'],
  ])
})

test('registerPaApi awaits cold-start runtimeBridge.ensureInitialPublish with bounded timeout and flags pending fallback', async () => {
  const makeHarness = (runtimeBridge, options) => {
    let registered
    const ctx = {
      get: name => (name === 'kodeRuntimeBridge' ? runtimeBridge : undefined),
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { register(entry) { registered = entry; return () => {} } },
    }
    const backend = {
      async request(method, path) {
        if (method === 'GET' && path === '/api/v1/pa/state') {
          return { pa_state: { active_session_cursor: '42', backend_key: 'dsh:antigravity' }, devices: [] }
        }
        if (method === 'POST' && path === '/api/v1/pa/incognito') {
          return { incognito_session_id: '108', backend_key: 'dsh:antigravity' }
        }
        return {}
      },
    }
    registerPaApi(ctx, backend, options)
    return async (method, url) => {
      const req = Readable.from([])
      req.method = method
      req.url = url
      req.headers = {}
      let status = 200
      let payload = ''
      const res = {
        set statusCode(v) { status = v },
        get statusCode() { return status },
        setHeader() {},
        end(chunk) { payload = String(chunk ?? '') },
      }
      await registered.handler(req, res, { principal: { kind: 'owner' } })
      return { status, body: JSON.parse(payload) }
    }
  }

  // 1. Cold-start: ids initially empty -> ensureInitialPublish() asynchronously populates ids -> returns active_runtime_session_id
  let ensureCalls = 0
  const asyncBridge = {
    ids: new Map(),
    initialPublishDone: false,
    async ensureInitialPublish() {
      ensureCalls += 1
      await new Promise(resolve => setTimeout(resolve, 15))
      this.ids.set('dsh-pa-cold-42', 42)
      this.ids.set('dsh-incog-108', 108)
      this.initialPublishDone = true
      return true
    },
  }
  const invokeAsync = makeHarness(asyncBridge, { initialPublishWaitMs: 500 })
  const coldRes = await invokeAsync('GET', '/api/kode/pa/state')
  assert.equal(coldRes.status, 200)
  assert.equal(ensureCalls, 1)
  assert.equal(coldRes.body.pa_state.active_runtime_session_id, 'dsh-pa-cold-42')
  assert.equal(coldRes.body.pa_state.active_runtime_ids_pending, undefined)

  const incogRes = await invokeAsync('POST', '/api/kode/pa/incognito')
  assert.equal(incogRes.status, 200)
  assert.equal(incogRes.body.incognito_session_id, '108')
  assert.equal(incogRes.body.incognito_runtime_session_id, 'dsh-incog-108')

  // 2. Bounded timeout fallback: slow ensureInitialPublish() does not block past initialPublishWaitMs and sets active_runtime_ids_pending
  let finishSlowPublish
  const slowBridge = {
    ids: new Map(),
    initialPublishDone: false,
    ensureInitialPublish() {
      return new Promise(resolve => {
        finishSlowPublish = () => {
          this.ids.set('dsh-pa-late-42', 42)
          this.initialPublishDone = true
          resolve(true)
        }
      })
    },
  }
  const invokeSlow = makeHarness(slowBridge, { initialPublishWaitMs: 25 })
  const startedAt = Date.now()
  const pendingRes = await invokeSlow('GET', '/api/kode/pa/state')
  const elapsedMs = Date.now() - startedAt
  assert.equal(pendingRes.status, 200)
  assert.ok(elapsedMs < 250, `expected bounded wait, got ${elapsedMs}ms`)
  assert.equal(pendingRes.body.pa_state.active_runtime_session_id, undefined)
  assert.equal(pendingRes.body.pa_state.active_runtime_ids_pending, true)

  // Once initial publish eventually completes, subsequent /state resolves active_runtime_session_id without pending flag
  finishSlowPublish()
  await new Promise(resolve => setImmediate(resolve))
  const readyRes = await invokeSlow('GET', '/api/kode/pa/state')
  assert.equal(readyRes.status, 200)
  assert.equal(readyRes.body.pa_state.active_runtime_session_id, 'dsh-pa-late-42')
  assert.equal(readyRes.body.pa_state.active_runtime_ids_pending, undefined)
})

test('owner attachment chunks pass through BackendClient without widening message or read access', async () => {
  const paths = []
  const chunk = { data: 'a'.repeat(512 * 1024) }
  const client = new BackendClient('http://localhost', 'owner-token', {
    fetch: async (url, init) => {
      assert.equal(init.headers.authorization, 'Bearer owner-token')
      assert.deepEqual(JSON.parse(init.body), chunk)
      paths.push(new URL(url).pathname)
      return new Response('{}')
    },
  })
  let handler
  registerPaApi({ webServer: { register(entry) { handler = entry.handler } } }, client)
  const post = async (tail, kind = 'owner') => {
    const req = Object.assign(Readable.from([JSON.stringify(chunk)]), {
      method: 'POST', url: '/api/kode/pa/' + tail, headers: {},
    })
    const res = { setHeader() {}, end() {} }
    await handler(req, res, { principal: { kind } })
    return res.statusCode
  }
  assert.equal(await post('attachments'), 200)
  assert.equal(await post('incognito/17/attachments'), 200)
  assert.equal(await post('messages'), 413)
  assert.equal(await post('attachments', 'guest'), 403)
  await assert.rejects(client.request('GET', '/api/v1/attachments'), /unsupported backend path/)
  assert.deepEqual(paths, ['/api/v1/attachments', '/api/v1/pa/incognito/17/attachments'])
})
