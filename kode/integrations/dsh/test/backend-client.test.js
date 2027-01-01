import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendClient } from '../src/backend-client.js'
const path = '/api/v1/messaging/runtime/sessions'
const client = response => new BackendClient('http://localhost:47870', 'test-token', { fetch: async () => response })
test('missing backend API reports the version mismatch instead of a JSON parser error', async () => {
  await assert.rejects(client(new Response(null, {status:404})).call(path), /missing .*runtime\/sessions.*HTTP 404.*update/)
})
test('a missing task on an existing task board preserves the backend error', async () => {
  const board = '/api/v1/messaging/workbench/bot-tasks'
  await assert.rejects(client(Response.json({ error: 'Task no longer exists' }, { status: 404 })).call(board, {
    action: 'upsert', task: { id: 'missing', session: { runtime: 'dsh', session_id: 'child' } },
  }), { status: 404, message: 'kode backend (404): Task no longer exists' })
})
test('empty or malformed JSON responses identify the backend endpoint', async () => {
  await assert.rejects(client(new Response(null, {status:200})).call(path), /empty response.*HTTP 200/)
  await assert.rejects(client(new Response('{', {status:502})).call(path), /invalid JSON.*HTTP 502/)
})
test('valid backend payloads and error messages retain their behavior', async () => {
  assert.deepEqual(await client(Response.json({sessions:[]})).call(path), {sessions:[]})
  await assert.rejects(client(Response.json({error:'denied'}, {status:403})).call(path), /kode backend \(403\): denied/)
})
test('binary backend assets retain authentication, content type and byte payloads', async () => {
  let request
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
  const binary = new BackendClient('http://localhost:47870', 'test-token', { fetch: async (url, options) => {
    request = { url, options }
    return new Response(bytes, { headers: { 'content-type': 'image/png', 'content-length': String(bytes.length) } })
  } })
  const result = await binary.asset('/api/v1/messaging/workbench/agent-hub?logo=team&package=0')
  assert.equal(request.options.headers.authorization, 'Bearer test-token'); assert.equal(request.options.redirect, 'error')
  assert.equal(result.contentType, 'image/png'); assert.deepEqual([...result.body], [...bytes])
  await assert.rejects(client(new Response('<html></html>', { headers: { 'content-type': 'text/html' } })).asset(path), /image/)
})

test('CLI update waits for the installer response and preserves owner authentication', async t => {
  const { createServer } = await import('node:http')
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const valid = req.method === 'POST' && req.headers.authorization === 'Bearer test-token'
      && JSON.parse(body).update_profile === 'cursor'
    res.writeHead(valid ? 200 : 403).end(JSON.stringify({ updated: valid }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const api = new BackendClient('http://127.0.0.1:' + server.address().port, 'test-token')
  assert.deepEqual(await api.call('/api/v1/messaging/workbench/agent-versions', { update_profile: 'cursor' }), { updated: true })
})

test('worktree ledger and sync endpoints receive an extended timeout budget', async () => {
  const seen = []
  const originalTimeout = AbortSignal.timeout
  AbortSignal.timeout = ms => {
    seen.push(ms)
    return originalTimeout(ms)
  }
  try {
    const api = new BackendClient('http://localhost:47870', 'test-token', {
      fetch: async () => Response.json({ repositories: [] }),
    })
    await api.call('/api/v1/messaging/worktrees')
    await api.call('/api/v1/messaging/worktrees?repo=%2Ftmp%2Frepo')
    await api.call('/api/v1/messaging/worktrees/sync-primary', { repo_path: '/tmp/repo' })
    await api.call('/api/v1/messaging/worktrees/create', { repo_path: '/tmp/repo' })
    await api.call('/api/v1/messaging/workbench/documents/workspaces', { revision: 1, value: {} })
    await api.call(path)
    assert.deepEqual(seen, [180000, 180000, 45000, 60000, 45000, 15000])
  } finally {
    AbortSignal.timeout = originalTimeout
  }
})

test('kode_sessions_create and bot_task_update receive aligned extended timeout budgets', async () => {
  const seen = []
  const originalTimeout = AbortSignal.timeout
  AbortSignal.timeout = ms => {
    seen.push(ms)
    return originalTimeout(ms)
  }
  try {
    const api = new BackendClient('http://localhost:47870', 'test-token', {
      fetch: async () => Response.json({ ok: true }),
    })
    await api.call('/api/v1/messaging/session-tools/call', {
      name: 'kode_sessions_create',
      arguments: { title: 'Feat-Test', task: 'Run', idempotency_key: 'k1' },
    })
    await api.call('/api/v1/messaging/session-tools/call', {
      name: 'kode_sessions_create',
      arguments: { title: 'Feat-WT', task: 'Run', worktree: true, idempotency_key: 'k2' },
    })
    await api.call('/api/v1/messaging/session-tools/call', {
      name: 'bot_task_update',
      arguments: { title: 'Track', status: 'in_progress' },
    })
    await api.call('/api/v1/messaging/workbench/bot-tasks', {
      action: 'upsert',
      task: { bot: 'bot_1', title: 'Track', status: 'in_progress' },
    })
    await api.call('/api/v1/messaging/workbench/bot-tasks', {
      action: 'approve',
      id: 'task-1',
    })
    await api.call('/api/v1/messaging/messages', {
      managed_assignment: true,
      target: { node_id: 'local', session_id: 's1' },
      content: 'Task',
      idempotency_key: 'k3',
    })
    await api.call('/api/v1/messaging/messages', {
      target: { node_id: 'local', session_id: 's1' },
      content: 'Regular',
      idempotency_key: 'k4',
    })
    assert.deepEqual(seen, [75000, 90000, 30000, 30000, 330000, 30000, 15000])
  } finally {
    AbortSignal.timeout = originalTimeout
  }
})
test('node session streams require the stream path and an event-stream response', async () => {
  let request
  const sse = new BackendClient('http://localhost:47870', 'test-token', { fetch: async (url, options) => {
    request = { url, options }
    return new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
  } })
  const body = await sse.stream('/api/v1/nodes/node-1/sessions/10/stream')
  assert.equal(await new Response(body).text(), 'data: {}\n\n')
  assert.equal(request.url, 'http://localhost:47870/api/v1/nodes/node-1/sessions/10/stream')
  assert.equal(request.options.headers.authorization, 'Bearer test-token')
  await assert.rejects(sse.stream('/api/v1/messaging/events'), /unsupported backend path/)
  await assert.rejects(client(Response.json({ error: 'no transport' }, { status: 501 })).stream('/api/v1/nodes/n/sessions/1/stream'), { message: 'no transport', status: 501 })
  await assert.rejects(client(Response.json({})).stream('/api/v1/nodes/n/sessions/1/stream'), /stream unavailable/)
})

test('the local bridge client permits only the read-only native session preview endpoints', async () => {
  const paths = []
  const client = new BackendClient('http://127.0.0.1:9870', 'fixture', { fetch: async (url, request) => {
    paths.push([new URL(url).pathname, request.method, request.headers.authorization, request.headers.range, request.headers['if-none-match']])
    return Response.json({ ok: true })
  } })
  await client.call('/api/v1/sessions/12/fs-stat?path=sample')
  await client.call('/api/v1/sessions/12/fs-list?path=sample')
  await client.media('/api/v1/sessions/12/fs-download?path=sample', 'GET')
  await client.media('/api/v1/sessions/12/fs-archive?path=sample', 'HEAD')
  await client.media('/api/v1/sessions/12/media?path=clip.mp4', 'GET', 'bytes=0-15', undefined, 'W/"1-2"')
  assert.deepEqual(paths, [
    ['/api/v1/sessions/12/fs-stat', 'GET', 'Bearer fixture', undefined, undefined],
    ['/api/v1/sessions/12/fs-list', 'GET', 'Bearer fixture', undefined, undefined],
    ['/api/v1/sessions/12/fs-download', 'GET', 'Bearer fixture', undefined, undefined],
    ['/api/v1/sessions/12/fs-archive', 'HEAD', 'Bearer fixture', undefined, undefined],
    ['/api/v1/sessions/12/media', 'GET', 'Bearer fixture', 'bytes=0-15', 'W/"1-2"'],
  ])
  await assert.rejects(client.call('/api/v1/sessions/12/fs-stat?path=sample', {}), /unsupported backend path/)
  await assert.rejects(client.call('/api/v1/sessions/12/commands'), /unsupported backend path/)
})

test('conditional workspace reads skip 304 bodies and unchanged legacy revisions', async () => {
  const { BackendDocument } = await import('../src/backend-state.js')
  for (const response of [new Response(null, { status: 304 }), Response.json({ revision: 7, value: {} })]) {
    const backend = new BackendClient('http://localhost:47870', 'test-token', { fetch: async url => {
      assert.ok(url.endsWith('/documents/workspaces?if_none_match_rev=7'))
      return response
    } })
    assert.equal(await new BackendDocument(backend, 'workspaces').read(7), undefined)
  }
})

test('legacy workspace server returning identical bytes bypasses JSON decoding on the next poll', async () => {
  const backend = new BackendClient('http://localhost:47870', 'test-token', {
    fetch: async () => Response.json({ revision: 9, value: { version: 2 } }),
  })
  const path = '/api/v1/messaging/workbench/documents/workspaces'
  const original = await backend.call(path)
  original.value.version = 3
  assert.equal(await backend.call(path + '?if_none_match_rev=9'), null)
  assert.equal((await backend.call(path)).value.version, 2)
})

test('agent authority changes survive an unchanged local binding revision', async () => {
  const { BackendDocument } = await import('../src/backend-state.js')
  const doc = new BackendDocument(client(Response.json({
    authority_node_id: 'peer', revision: 7, value: { profiles: [{ id: 'updated' }] },
  })), 'agents')
  assert.deepEqual(await doc.read(7), { profiles: [{ id: 'updated' }] })
})
