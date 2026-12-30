import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { BackendClient } from '../src/backend-client.js'
import { mergeVary, registerNodesApi } from '../src/nodes-api.js'

function fixture(responder) {
  const routes = new Map()
  const calls = []
  registerNodesApi({
    webServer: { register: route => { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
    connection: { admit: req => req.role === 'anonymous' ? { rejection: {} } : { peer: { principal: { kind: req.role } } } },
  }, {
    call: async (path, body) => {
      calls.push({ path, body })
      return responder ? responder(path, body) : { ok: true }
    },
  })

  async function request(url, { method = 'GET', body, role = 'owner' } = {}) {
    const handler = routes.get('/api/kode/nodes')
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
    req.method = method
    req.url = url
    req.role = role
    const headers = {}
    let payload
    const res = {
      statusCode: 200,
      setHeader: (key, value) => { headers[key] = value },
      writeHead(status, values) { this.statusCode = status; Object.assign(headers, values) },
      end: value => { payload = Buffer.isBuffer(value) ? value : JSON.parse(value) },
    }
    await handler(req, res)
    return { status: res.statusCode, headers, payload }
  }

  return { calls, request }
}

test('only host owners can list and use nodes', async () => {
  const f = fixture()
  for (const role of ['anonymous', 'guest']) {
    assert.equal((await f.request('/api/kode/nodes', { role })).status, 403)
    assert.equal((await f.request('/api/kode/nodes/dev-box/sessions', { role })).status, 403)
  }
  assert.equal(f.calls.length, 0)
})

test('node listing proxies the unified directory', async () => {
  const source_errors = [{ source: 'worker', code: 'timeout', message: 'Node directory request timed out' }]
  const f = fixture(() => ({ nodes: [{ node_id: 'local', is_local: true }, { node_id: 'dev-box', is_local: false, online: true }], source_errors }))
  const list = await f.request('/api/kode/nodes')
  assert.equal(list.status, 200)
  assert.equal(list.payload.nodes.length, 2)
  assert.deepEqual(list.payload.source_errors, source_errors)
  assert.deepEqual(f.calls, [{ path: '/api/v1/nodes', body: undefined }])
  assert.equal((await f.request('/api/kode/nodes', { method: 'POST', body: {} })).status, 405)
})

test('node session paths are canonicalized, allowlisted and forwarded with their body', async () => {
  const f = fixture(() => ({ sessions: [{ id: 7 }] }))
  const node = 'node alpha:1'
  const base = '/api/kode/nodes/' + encodeURIComponent(node)
  assert.equal((await f.request(base + '/sessions')).status, 200)
  assert.deepEqual(f.calls.at(-1), { path: '/api/v1/nodes/node%20alpha%3A1/sessions', body: undefined })

  const history = await f.request(base + '/sessions/7/history?from=101&limit=50&before=77&after_seq=9')
  assert.equal(history.status, 200)
  assert.deepEqual(f.calls.at(-1), { path: '/api/v1/nodes/node%20alpha%3A1/sessions/7/history?from=101&limit=50&before=77&after_seq=9', body: undefined })
  assert.equal((await f.request(base + '/sessions/7/transcript?limit=10')).status, 200)
  assert.equal((await f.request(base + '/sessions/7')).status, 200)
  assert.equal(f.calls.at(-1).path, '/api/v1/nodes/node%20alpha%3A1/sessions/7')

  const command = await f.request(base + '/sessions/7/input', { method: 'POST', body: { text: 'hi' } })
  assert.equal(command.status, 200)
  assert.deepEqual(f.calls.at(-1), { path: '/api/v1/nodes/node%20alpha%3A1/sessions/7/input', body: { text: 'hi' } })
  await f.request('/api/kode/nodes/dev-box/sessions', { method: 'POST', body: { backend_key: 'codex' } })
  assert.deepEqual(f.calls.at(-1), { path: '/api/v1/nodes/dev-box/sessions', body: { backend_key: 'codex' } })
  // An empty POST body still goes out as POST (body {} instead of undefined).
  await f.request('/api/kode/nodes/dev-box/sessions/7/interrupt', { method: 'POST' })
  assert.deepEqual(f.calls.at(-1), { path: '/api/v1/nodes/dev-box/sessions/7/interrupt', body: {} })
})

test('remote creation catalogs are owner-only and read-only', async () => {
  const f = fixture()
  for (const catalog of ['backends', 'workspaces']) {
    const path = '/api/kode/nodes/dev-box/' + catalog
    assert.equal((await f.request(path, { role: 'guest' })).status, 403)
    assert.equal((await f.request(path, { method: 'POST', body: {} })).status, 400)
    assert.equal((await f.request(path)).status, 200)
    assert.deepEqual(f.calls.at(-1), { path: '/api/v1/nodes/dev-box/' + catalog, body: undefined })
  }
  assert.equal(f.calls.length, 2)
})

test('non-session and traversal paths are rejected before reaching the backend', async () => {
  const f = fixture()
  for (const path of [
    '/api/kode/nodes/dev-box',
    '/api/kode/nodes/dev-box/fs/list',
    '/api/kode/nodes/dev-box/sessions/7/delete',
    '/api/kode/nodes/dev-box/sessions/7/history/extra',
    '/api/kode/nodes/dev-box/sessions/..%2F..%2Fbackends',
    '/api/kode/nodes/dev-box/sessions/..',
    '/api/kode/nodes/%2E%2E/sessions',
    '/api/kode/nodes/dev-box/sessions/7/history?from=../../etc',
    '/api/kode/nodes/dev-box/sessions/7/history?from=1&limit=-5',
  ]) {
    assert.equal((await f.request(path)).status, 400, path)
  }
  // GET-only ops cannot be POSTed, and POST-only ops cannot be GETted.
  assert.equal((await f.request('/api/kode/nodes/dev-box/sessions/7/input')).status, 400)
  assert.equal((await f.request('/api/kode/nodes/dev-box/sessions/7/history', { method: 'POST', body: {} })).status, 400)
  assert.equal((await f.request('/api/kode/nodes', { method: 'DELETE' })).status, 405)
  assert.equal(f.calls.length, 0)
})

test('unknown query parameters are dropped, not forwarded to the backend', async () => {
  const f = fixture()
  await f.request('/api/kode/nodes/dev-box/sessions/7/input?after_seq=1&bad=2', { method: 'POST', body: {} })
  assert.equal(f.calls[0].path, '/api/v1/nodes/dev-box/sessions/7/input?after_seq=1')
})

test('a legacy backend 404 becomes an update-required 503', async () => {
  const backend = new BackendClient('https://bridge.example', 'test-token', {
    fetch: async () => new Response(null, { status: 404 }),
  })
  const f = fixture(path => backend.call(path))
  const listing = await f.request('/api/kode/nodes')
  assert.equal(listing.status, 503)
  assert.equal(listing.payload.code, 'KODE_SERVICE_UPDATE_REQUIRED')
  assert.equal(f.calls[0].path, '/api/v1/nodes')
})

test('node and session errors retain their upstream status and message', async () => {
  for (const [status, body, payload] of [
    [404, 'unknown node', { error: 'unknown node' }],
    [404, '{"error":"not_found","detail":"session 7"}', { code: 'not_found', error: 'session 7' }],
    [404, '{"code":"session_not_found","error":"session already closed"}', { code: 'session_not_found', error: 'session already closed' }],
    [503, 'node has no available session transport', { error: 'node has no available session transport' }],
  ]) {
    const backend = new BackendClient('https://bridge.example', 'test-token', {
      fetch: async () => new Response(body, { status }),
    })
    const f = fixture(path => backend.call(path))
    const result = await f.request('/api/kode/nodes/dev-box/sessions/7')
    assert.equal(result.status, status)
    assert.deepEqual(result.payload, payload)
  }
})

test('a node session stream is piped as server-sent events, never buffered as JSON', async () => {
  const routes = new Map()
  const opened = []
  registerNodesApi({
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }, {
    call: async () => { throw new Error('stream must not use call()') },
    stream: async (path, signal) => {
      opened.push({ path, signal })
      return Readable.from(['data: {"type":"message"}\n\n', ': keep-alive\n\n'])
    },
  })
  const req = Readable.from([])
  req.method = 'GET'
  req.url = '/api/kode/nodes/node-1/sessions/10/stream?after_seq=4'
  const headers = {}, written = []
  let ended = false
  const res = {
    statusCode: 0, headersSent: false,
    on() {}, off() {},
    setHeader: (key, value) => { headers[key] = value },
    writeHead(status, values) { this.statusCode = status; this.headersSent = true; Object.assign(headers, values) },
    write: chunk => { written.push(String(chunk)) },
    end: () => { ended = true },
  }
  await routes.get('/api/kode/nodes')(req, res)
  assert.equal(res.statusCode, 200)
  assert.equal(headers['content-type'], 'text/event-stream')
  assert.equal(opened[0].path, '/api/v1/nodes/node-1/sessions/10/stream')
  assert.ok(opened[0].signal instanceof AbortSignal)
  assert.deepEqual(written, ['data: {"type":"message"}\n\n', ': keep-alive\n\n'])
  assert.ok(ended)
})

test('owner node media proxy preserves Range and streams the 206 body', async t => {
  const { createServer } = await import('node:http')
  let handler
  const calls = []
  let upstreamResponder = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('ef'))
      controller.close()
    },
  }), { status: 206, headers: {
    'content-type': 'video/mp4',
    'content-range': 'bytes 4-5/10',
    'content-length': '2',
    'accept-ranges': 'bytes',
  } })
  const backend = new BackendClient('https://bridge.example', 'bridge-token', {
    fetch: async (url, options) => {
      calls.push({ url, options })
      return upstreamResponder(url, options)
    },
  })
  registerNodesApi({
    webServer: { register: route => { handler = route.handler } },
    connection: { admit: req => ({ peer: { principal: { kind: req.headers['x-fixture-role'] ?? 'owner' } } }) },
  }, backend)
  const server = createServer((req, res) => handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const path = '/api/kode/nodes/dev-box/sessions/7/media?path=clip+1.mp4'
  const url = `http://127.0.0.1:${server.address().port}${path}`
  const denied = await fetch(url, { headers: { 'x-fixture-role': 'guest' } })
  assert.equal(denied.status, 403)
  assert.equal(calls.length, 0)

  // Without upstream ETag, Cache-Control stays private, no-store while Range/206 headers pass through
  const response = await fetch(url, { headers: { range: 'bytes=4-5' } })
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('etag'), null)
  assert.equal(response.headers.get('content-range'), 'bytes 4-5/10')
  assert.equal(response.headers.get('accept-ranges'), 'bytes')
  assert.equal(response.headers.get('content-length'), '2')
  assert.equal(await response.text(), 'ef')
  assert.equal(calls[0].url, 'https://bridge.example/api/v1/nodes/dev-box/sessions/7/media?path=clip+1.mp4')
  assert.equal(calls[0].options.headers.range, 'bytes=4-5')
  assert.equal(calls[0].options.headers['if-none-match'], undefined)
  assert.equal(calls[0].options.headers.authorization, 'Bearer bridge-token')

  // With upstream ETag, 200/206/304/HEAD emit Vary: Authorization and preserve/dedupe upstream Vary headers (e.g. X-Kode-Device)
  assert.equal(mergeVary(null, 'Authorization'), 'Authorization')
  assert.equal(mergeVary('authorization, X-Kode-Device, x-kode-device', 'Authorization'), 'Authorization, X-Kode-Device')
  assert.equal(mergeVary('X-Kode-Device', 'Authorization'), 'X-Kode-Device, Authorization')
  assert.equal(mergeVary('*', 'Authorization'), '*')

  const tag = 'W/"dev-1-10-1700000000"'
  let upstreamVary = 'authorization, X-Kode-Device'
  upstreamResponder = (_upstreamUrl, options) => {
    const varyHeader = upstreamVary ? { vary: upstreamVary } : {}
    if (options.headers['if-none-match'] === tag) {
      return new Response(null, { status: 304, headers: { etag: tag, 'accept-ranges': 'bytes', ...varyHeader } })
    }
    if (options.headers.range === 'bytes=0-3') {
      return new Response('0123', {
        status: 206,
        headers: {
          etag: tag,
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-3/10',
          'content-length': '4',
          'accept-ranges': 'bytes',
          ...varyHeader,
        },
      })
    }
    return new Response('0123456789', {
      status: 200,
      headers: {
        etag: tag,
        'content-type': 'video/mp4',
        'content-length': '10',
        'accept-ranges': 'bytes',
        ...varyHeader,
      },
    })
  }

  const fullWithEtag = await fetch(url)
  assert.equal(fullWithEtag.status, 200)
  assert.equal(fullWithEtag.headers.get('etag'), tag)
  assert.equal(fullWithEtag.headers.get('cache-control'), 'private, max-age=0, must-revalidate')
  assert.equal(fullWithEtag.headers.get('vary'), 'Authorization, X-Kode-Device')
  assert.equal(fullWithEtag.headers.get('accept-ranges'), 'bytes')
  assert.equal(fullWithEtag.headers.get('content-length'), '10')
  assert.equal(await fullWithEtag.text(), '0123456789')

  const headWithEtag = await fetch(url, { method: 'HEAD' })
  assert.equal(headWithEtag.status, 200)
  assert.equal(headWithEtag.headers.get('etag'), tag)
  assert.equal(headWithEtag.headers.get('vary'), 'Authorization, X-Kode-Device')
  assert.equal(await headWithEtag.text(), '')

  const rangedWithEtag = await fetch(url, { headers: { range: 'bytes=0-3' } })
  assert.equal(rangedWithEtag.status, 206)
  assert.equal(rangedWithEtag.headers.get('etag'), tag)
  assert.equal(rangedWithEtag.headers.get('cache-control'), 'private, max-age=0, must-revalidate')
  assert.equal(rangedWithEtag.headers.get('vary'), 'Authorization, X-Kode-Device')
  assert.equal(rangedWithEtag.headers.get('content-range'), 'bytes 0-3/10')
  assert.equal(rangedWithEtag.headers.get('content-length'), '4')
  assert.equal(await rangedWithEtag.text(), '0123')

  upstreamVary = ''
  const revalidated = await fetch(url, { headers: { 'if-none-match': tag } })
  assert.equal(revalidated.status, 304)
  assert.equal(revalidated.headers.get('etag'), tag)
  assert.equal(revalidated.headers.get('cache-control'), 'private, max-age=0, must-revalidate')
  assert.equal(revalidated.headers.get('vary'), 'Authorization')
  assert.equal(revalidated.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await revalidated.text(), '')
  assert.equal(calls.at(-1).options.headers['if-none-match'], tag)

  // Non-media upstream responses remain blocked with 415 without leaking ETag
  upstreamResponder = () => new Response('<script>alert(1)</script>', {
    status: 200,
    headers: { etag: tag, 'content-type': 'text/html' },
  })
  const rejectedHtml = await fetch(url)
  assert.equal(rejectedHtml.status, 415)
  assert.equal(rejectedHtml.headers.get('etag'), null)
})

test('a slow 1000-event history page hits the host deadline and becomes a retryable 504', async t => {
  // Scale BackendClient's real 15000ms AbortSignal.timeout down so the
  // deadline/abort path is exercised deterministically: a 1000-event page is
  // slow enough to abort, a 100-event tail answers in time.
  const original = AbortSignal.timeout
  AbortSignal.timeout = ms => original(Math.min(ms, 30))
  t.after(() => { AbortSignal.timeout = original })
  const backend = new BackendClient('http://127.0.0.1:47870', 'test-token', {
    fetch: async (url, options) => {
      const limit = Number(new URL(url).searchParams.get('limit'))
      const events = Array.from({ length: limit }, (_, index) => ({ ts: index, type: 'message', payload: { id: index } }))
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ events })), limit === 1000 ? 200 : 1)
        options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason) }, { once: true })
      })
    },
  })
  const f = fixture(path => backend.call(path))
  const slow = await f.request('/api/kode/nodes/dev-box/sessions/7/history?from=0&limit=1000')
  assert.equal(slow.status, 504)
  assert.equal(slow.payload.code, 'KODE_NODE_REQUEST_TIMEOUT')
  assert.match(slow.payload.error, /超时/)
  assert.equal(f.calls.at(-1).path, '/api/v1/nodes/dev-box/sessions/7/history?from=0&limit=1000')

  const fast = await f.request('/api/kode/nodes/dev-box/sessions/7/history?from=0&limit=100')
  assert.equal(fast.status, 200)
  assert.equal(fast.payload.events.length, 100)
  assert.equal(f.calls.at(-1).path, '/api/v1/nodes/dev-box/sessions/7/history?from=0&limit=100')
})
