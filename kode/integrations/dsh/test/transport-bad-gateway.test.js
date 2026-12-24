import test from 'node:test'
import assert from 'node:assert/strict'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import {
  BAD_GATEWAY_BODY_TIMEOUT_MS,
  BAD_GATEWAY_ERROR_CODE,
  MAX_BAD_GATEWAY_BODY_BYTES,
  extractBadGatewayReason,
  fetchWithBadGateway,
  formatTransportHost,
  sanitizeDiagnosticText,
} from '../packages/transport/bad-gateway.js'
import { createModelCatalogReader } from '../packages/transport/model-catalog.js'
import { fetchWithLocalAppearance } from '../packages/transport/preferences.js'
import { fetchWithWorkspaceSessionCreation } from '../packages/transport/session-creation.js'

function rpcInit(method = 'session/prompt', rpcId = 'rpc-1', payload = { args: { text: 'secret user prompt' } }, extra = {}) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    ...extra,
  }
}

test('local HTTP 502 plain text is normalized into a DSH RPC server-response error', async () => {
  const warnings = []
  const response = await fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-local-1'),
    {
      host: 'local',
      warn: (...args) => warnings.push(args),
      send: async () => new Response('DSH backend is not reachable.', {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
    },
  )

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json')
  assert.equal(response.headers.get('cache-control'), 'no-store')

  const body = await response.json()
  assert.deepEqual(body, {
    type: 'server-response',
    rpcId: 'rpc-local-1',
    result: {
      ok: false,
      error: {
        code: BAD_GATEWAY_ERROR_CODE,
        message: '[local] DSH backend is not reachable.',
        details: { httpStatus: 502, host: 'local' },
      },
    },
  })

  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][0], '[kode-transport] HTTP 502')
  assert.deepEqual(warnings[0][1], {
    host: 'local',
    path: '/api/session/prompt',
    method: 'session/prompt',
    reason: 'DSH backend is not reachable.',
  })
  assert.ok(!JSON.stringify(warnings).includes('secret user prompt'))
})

test('SSH remote HTTP 502 plain text preserves ssh:<host> identity and proxy reason', async () => {
  const warnings = []
  const response = await fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-ssh-text'),
    {
      host: 'wechat-server',
      warn: (...args) => warnings.push(args),
      send: async () => new Response('  SSH 连接已断开，请重新连接。\n', {
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }),
    },
  )

  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body, {
    type: 'server-response',
    rpcId: 'rpc-ssh-text',
    result: {
      ok: false,
      error: {
        code: BAD_GATEWAY_ERROR_CODE,
        message: '[ssh:wechat-server] SSH 连接已断开，请重新连接。',
        details: { httpStatus: 502, host: 'ssh:wechat-server' },
      },
    },
  })
  assert.equal(warnings[0][1].host, 'ssh:wechat-server')
})

test('SSH remote HTTP 502 JSON extracts error field and avoids double ssh: prefix', async () => {
  const response = await fetchWithBadGateway(
    '/api/session/prompt',
    rpcInit('session/prompt', 'rpc-ssh-json'),
    {
      host: 'ssh:wechat-server',
      warn: () => {},
      send: async () => new Response(JSON.stringify({ error: 'SSH tunnel failed: connect ECONNREFUSED 127.0.0.1:49123' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    },
  )

  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.result, {
    ok: false,
    error: {
      code: BAD_GATEWAY_ERROR_CODE,
      message: '[ssh:wechat-server] SSH tunnel failed: connect ECONNREFUSED 127.0.0.1:49123',
      details: { httpStatus: 502, host: 'ssh:wechat-server' },
    },
  })
})

test('sensitive query params, tokens, bearer headers, cookies, and URL credentials are redacted', async () => {
  const warnings = []
  const rawError = [
    'upstream https://alice:top-secret-pass@remote.example/api/session/prompt?token=tok_live_12345&access_token=acc_999&keep=ok',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'bearer raw_bearer_secret',
    'api_key=sk-secret-key',
    'Cookie: dsh_session=cookie_secret_val; other=1',
  ].join(' | ')

  const response = await fetchWithBadGateway(
    'api/session/prompt?token=query_token_secret&api_key=query_key_secret',
    rpcInit('session/prompt', 'rpc-redact', { args: { text: 'private prompt body' } }),
    {
      host: 'prod-box',
      warn: (...args) => warnings.push(args),
      send: async () => new Response(JSON.stringify({ error: rawError }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      }),
    },
  )

  const body = await response.json()
  const message = body.result.error.message
  const combined = `${message} ${JSON.stringify(warnings)}`

  for (const secret of [
    'top-secret-pass',
    'tok_live_12345',
    'acc_999',
    'eyJhbGciOiJIUzI1NiJ9',
    'raw_bearer_secret',
    'sk-secret-key',
    'cookie_secret_val',
    'query_token_secret',
    'query_key_secret',
    'private prompt body',
  ]) {
    assert.ok(!combined.includes(secret), `secret leaked: ${secret}`)
  }

  assert.ok(message.startsWith('[ssh:prod-box] '))
  assert.ok(message.includes('token=[REDACTED]'))
  assert.ok(message.includes('keep=ok'))
  assert.equal(warnings[0][1].path, '/api/session/prompt')
  assert.ok(body.result.error.message.length <= '[ssh:prod-box] '.length + 240)

  const sanitizedDirect = sanitizeDiagnosticText('Authorization: Bearer secret123 and bearer secret456 and token=secret789')
  assert.ok(!sanitizedDirect.includes('secret123'))
  assert.ok(!sanitizedDirect.includes('secret456'))
  assert.ok(!sanitizedDirect.includes('secret789'))
  assert.ok(sanitizedDirect.includes('[REDACTED]'))
})

test('extractBadGatewayReason handles length capping, HTML pages, nested JSON, and empty bodies', () => {
  assert.equal(formatTransportHost('local'), 'local')
  assert.equal(formatTransportHost(''), 'local')
  assert.equal(formatTransportHost('wechat-server'), 'ssh:wechat-server')
  assert.equal(formatTransportHost('ssh:wechat-server'), 'ssh:wechat-server')

  const longText = 'upstream failure: ' + 'x'.repeat(400)
  const capped = extractBadGatewayReason(longText, 'text/plain')
  assert.equal(capped.length, 240)
  assert.ok(capped.endsWith('…'))

  assert.equal(
    extractBadGatewayReason('<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>', 'text/html'),
    '502 Bad Gateway',
  )
  assert.equal(
    extractBadGatewayReason(JSON.stringify({ error: { message: 'nested upstream error' } }), 'application/json'),
    'nested upstream error',
  )
  assert.equal(extractBadGatewayReason('{}', 'application/json'), '')
  assert.equal(extractBadGatewayReason('   \n  ', 'text/plain'), '')
})

test('non-RPC requests pass HTTP 502 through unchanged without consuming their body', async () => {
  const cases = [
    ['GET SSE/stream', '/api/events?token=sse_secret', { method: 'GET' }],
    ['binary upload', 'api/session/uploadFileBinary?sessionId=s1', { method: 'POST', body: new Blob(['png']) }],
    ['non-RPC JSON POST', '/api/kode/project-hosts', { method: 'POST', body: JSON.stringify({ action: 'prepare', id: 's1' }) }],
    ['non-/api POST', '/other/rpc', rpcInit('session/prompt', 'rpc-non-api')],
  ]

  for (const [label, input, init] of cases) {
    const warnings = []
    const original = new Response('SSH 连接已断开，请重新连接。', { status: 502 })
    const returned = await fetchWithBadGateway(input, init, {
      host: 'wechat-server',
      warn: (...args) => warnings.push(args),
      send: async () => original,
    })

    assert.equal(returned, original, `${label} should preserve exact Response object`)
    assert.equal(returned.status, 502, `${label} should preserve HTTP 502`)
    assert.equal(returned.bodyUsed, false, `${label} should not consume body`)
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0][1].rpc, false)
    assert.ok(!JSON.stringify(warnings).includes('sse_secret'))
  }
})

test('HTTP 200 and non-502 error responses pass through with zero modification', async () => {
  for (const status of [200, 204, 400, 401, 403, 404, 500, 503]) {
    const warnings = []
    const original = status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify({ type: 'server-response', rpcId: 'rpc-ok', result: { ok: true, value: 1 } }), {
        status,
        headers: { 'content-type': 'application/json' },
      })

    const returned = await fetchWithBadGateway('api/session/prompt', rpcInit('session/prompt', 'rpc-ok'), {
      host: 'wechat-server',
      warn: (...args) => warnings.push(args),
      send: async () => original,
    })

    assert.equal(returned, original, `status ${status} must return original response`)
    assert.equal(returned.bodyUsed, false, `status ${status} must not read body`)
    assert.equal(warnings.length, 0, `status ${status} must not log 502 warning`)
  }
})

test('response clone/read failure degrades cleanly and AbortSignal aborts cleanly', async () => {
  const broken = {
    status: 502,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    clone() { throw new Error('stream already locked') },
  }
  const fallback = await fetchWithBadGateway('api/session/prompt', rpcInit('session/prompt', 'rpc-fallback'), {
    host: 'local',
    warn: () => {},
    send: async () => broken,
  })
  const fallbackBody = await fallback.json()
  assert.equal(fallbackBody.result.error.message, '[local] HTTP 502 Bad Gateway')

  const controller = new AbortController()
  const abortedError = new Error('caller cancelled')
  const stalled = {
    status: 502,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    clone() {
      return {
        body: { cancel: async () => {} },
        text: () => new Promise(() => {}),
      }
    },
  }
  const pending = fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-abort', { args: {} }, { signal: controller.signal }),
    {
      host: 'wechat-server',
      warn: () => {},
      send: async () => {
        queueMicrotask(() => controller.abort(abortedError))
        return stalled
      },
    },
  )
  await assert.rejects(pending, error => error === abortedError)
})

test('host snapshot avoids switch race and local appearance routing keeps actual target host', async () => {
  let current = 'wechat-server'
  const deferred = Promise.withResolvers()

  const inFlight = fetchWithBadGateway('api/session/prompt', rpcInit('session/prompt', 'rpc-race'), {
    host: current,
    warn: () => {},
    send: () => deferred.promise,
  })
  current = 'local'
  deferred.resolve(new Response('SSH 连接已断开，请重新连接。', { status: 502 }))

  const raceBody = await (await inFlight).json()
  assert.equal(raceBody.result.error.details.host, 'ssh:wechat-server')
  assert.equal(raceBody.result.error.message, '[ssh:wechat-server] SSH 连接已断开，请重新连接。')

  // ui-theme mutation routes to local even when current host is SSH; a 502 must report [local].
  const appearanceResp = await fetchWithLocalAppearance(
    'api/settings/mutate',
    rpcInit('settings/mutate', 'rpc-theme', { args: { ns: 'ui-theme', patch: {} } }),
    {
      current: 'wechat-server',
      send: (target, options, targetHost) => fetchWithBadGateway(target, options, {
        host: targetHost,
        warn: () => {},
        send: async (_u, _o, routedHost) => {
          assert.equal(routedHost, 'local')
          return new Response('DSH backend is not reachable.', { status: 502 })
        },
      }),
    },
  )
  const appearanceBody = await appearanceResp.json()
  assert.equal(appearanceBody.result.error.details.host, 'local')
  assert.equal(appearanceBody.result.error.message, '[local] DSH backend is not reachable.')
})

test('compatible end-to-end with real DSH installConnection rpc.call and transport middleware stack', async () => {
  let current = 'wechat-server'
  const readModelCatalog = createModelCatalogReader()
  const warnings = []
  let nextResponse = () => new Response('SSH 连接已断开，请重新连接。', {
    status: 502,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })

  const provided = new Map()
  const ctx = {
    provide(name, value) { provided.set(name, value) },
  }

  installConnection(ctx, {
    location: { hostname: '127.0.0.1' },
    transport: {
      fetch: (input, init) => {
        const host = current
        const sendHost = (target, options, targetHost = host) => fetchWithBadGateway(target, options, {
          host: targetHost,
          warn: (...args) => warnings.push(args),
          send: async () => nextResponse(target, options, targetHost),
        })
        return readModelCatalog(input, init, `${host}:1`, (path, request) =>
          fetchWithWorkspaceSessionCreation(path, request, (target, options) =>
            fetchWithLocalAppearance(target, options, { current: host, send: sendHost })))
      },
    },
  })

  const connection = provided.get('connection')
  const sshResult = await connection.rpc.call('/api', 'session/prompt', { args: { text: 'hi' } })
  assert.deepEqual(sshResult, {
    ok: false,
    error: {
      code: BAD_GATEWAY_ERROR_CODE,
      message: '[ssh:wechat-server] SSH 连接已断开，请重新连接。',
      details: { httpStatus: 502, host: 'ssh:wechat-server' },
    },
  })

  // Concurrent catalog reads coalesced by createModelCatalogReader both receive valid RPC errors with matching rpcIds.
  let catalogCalls = 0
  nextResponse = async () => {
    catalogCalls++
    await new Promise(resolve => setImmediate(resolve))
    return new Response(JSON.stringify({ error: 'SSH tunnel unavailable' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    })
  }
  const [cat1, cat2] = await Promise.all([
    connection.rpc.call('/api', 'models/catalog', { args: {} }),
    connection.rpc.call('/api', 'models/catalog', { args: {} }),
  ])
  assert.equal(catalogCalls, 1)
  assert.equal(cat1.ok, false)
  assert.equal(cat2.ok, false)
  assert.equal(cat1.error.message, '[ssh:wechat-server] SSH tunnel unavailable')
  assert.equal(cat2.error.message, '[ssh:wechat-server] SSH tunnel unavailable')

  // Non-502 failure (e.g. 503) still preserves DSH rpc.ts transport throw behavior.
  current = 'local'
  nextResponse = () => new Response('Service Unavailable', { status: 503 })
  await assert.rejects(
    connection.rpc.call('/api', 'session/prompt', { args: {} }),
    /transport failure for \/api\/session\/prompt: HTTP 503/,
  )

  // Normal 200 RPC response works untouched.
  nextResponse = (_target, options) => {
    const req = JSON.parse(options.body)
    return Response.json({
      type: 'server-response',
      rpcId: req.rpcId,
      result: { ok: true, value: { accepted: true } },
    })
  }
  const okResult = await connection.rpc.call('/api', 'session/prompt', { args: {} })
  assert.deepEqual(okResult, { ok: true, value: { accepted: true } })
  assert.equal(warnings.length, 2)
})

test('sanitizeDiagnosticText handles 64KB adversarial ReDoS inputs in linear time (< 200ms)', () => {
  const payloads = [
    'a-'.repeat(32000) + '=x',
    'a_'.repeat(32000) + '=x',
    'a-'.repeat(32000) + ':x',
    '"' + 'a-'.repeat(32000) + '":x',
    ' a:b'.repeat(16000),
  ]

  const start = performance.now()
  for (const payload of payloads) {
    const out = sanitizeDiagnosticText(payload)
    assert.equal(out.length, payload.trim().length)
  }
  const elapsedMs = performance.now() - start
  assert.ok(elapsedMs < 200, `expected 5x 64KB payloads to finish under 200ms, took ${elapsedMs.toFixed(2)}ms`)
})

test('sanitizeDiagnosticText covers Authorization schemes, Digest, camelCase secrets, arbitrary URI schemes, and bare proxy userinfo', () => {
  const cases = [
    [
      'Authorization: Token mysecrettoken\r\nProxy-Authorization: CustomScheme proxysecret999\r\nX-Upstream: gateway-a',
      ['mysecrettoken', 'proxysecret999'],
      ['Authorization: [REDACTED]', 'Proxy-Authorization: [REDACTED]', 'X-Upstream: gateway-a'],
    ],
    [
      'Authorization: Digest username=alice, realm=x, nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", response=deadbeef',
      ['alice', 'dcd98b7102dd2f0e8b11d0f600bfb0c093', 'deadbeef'],
      ['Authorization: [REDACTED]'],
    ],
    [
      'WWW-Auth failed: Digest username=bob, realm=internal, response=feedface1234',
      ['bob', 'feedface1234'],
      ['Digest [REDACTED]'],
    ],
    [
      'accessToken=secret789&refreshToken=ref_456&apiKey=ak_111&clientSecret=cs_222&idToken=idt_333&keep=ok',
      ['secret789', 'ref_456', 'ak_111', 'cs_222', 'idt_333'],
      [
        'accessToken=[REDACTED]',
        'refreshToken=[REDACTED]',
        'apiKey=[REDACTED]',
        'clientSecret=[REDACTED]',
        'idToken=[REDACTED]',
        'keep=ok',
      ],
    ],
    [
      JSON.stringify({
        accessToken: 'abc123',
        refreshToken: 'refJson456',
        apiKey: 'apiJson789',
        clientSecret: 'secJson000',
        idToken: 'idJson999',
        sessionId: 'sess-keep',
        author: 'alice-author',
      }),
      ['abc123', 'refJson456', 'apiJson789', 'secJson000', 'idJson999'],
      ['"accessToken":[REDACTED]', '"sessionId":"sess-keep"', '"author":"alice-author"'],
    ],
    [
      'dial failed: ssh://alice:hunter2@host:22 and socks5h://bob:s3cr3t!@10.0.0.2:1080 via user:pass@proxy.example:8080 (HTTPS_PROXY=admin:p@ss_w0rd@127.0.0.1:3128)',
      ['hunter2', 's3cr3t!', 'pass@proxy', 'p@ss_w0rd'],
      [
        'ssh://alice:[REDACTED]@host:22',
        'socks5h://bob:[REDACTED]@10.0.0.2:1080',
        'user:[REDACTED]@proxy.example:8080',
        'HTTPS_PROXY=admin:[REDACTED]@127.0.0.1:3128',
      ],
    ],
  ]

  for (const [input, secrets, expectedSubstrings] of cases) {
    const sanitized = sanitizeDiagnosticText(input)
    assert.ok(!/[\r\n]/.test(sanitized), 'newlines/CRLF must be normalized')
    for (const secret of secrets) {
      assert.ok(!sanitized.includes(secret), `secret leaked: ${secret} in "${sanitized}"`)
    }
    for (const expected of expectedSubstrings) {
      assert.ok(sanitized.includes(expected), `expected "${expected}" in "${sanitized}"`)
    }
  }
})

test('fetchWithBadGateway streams at most 16 KiB with reader.cancel() and falls back on stalled or errored chunked 502 bodies', async () => {
  assert.equal(MAX_BAD_GATEWAY_BODY_BYTES, 16 * 1024)
  assert.equal(BAD_GATEWAY_BODY_TIMEOUT_MS, 1500)

  // 1. Oversized / infinite chunked stream: stops after 16 KiB and cancels reader.
  let pulledChunks = 0
  let cancelledOversized = false
  const chunkBytes = new TextEncoder().encode('upstream gateway overloaded: ' + 'x'.repeat(4096))
  const makeInfinite502 = () => ({
    status: 502,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
    clone() {
      const stream = new ReadableStream({
        pull(controller) {
          pulledChunks += 1
          controller.enqueue(chunkBytes)
        },
        cancel() {
          cancelledOversized = true
        },
      })
      return { body: stream }
    },
  })

  const truncatedResp = await fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-oversized'),
    {
      host: 'wechat-server',
      warn: () => {},
      send: async () => makeInfinite502(),
    },
  )
  const truncatedBody = await truncatedResp.json()
  assert.equal(cancelledOversized, true)
  assert.ok(pulledChunks <= 5, `expected reader to stop pulling after ~16 KiB, pulled ${pulledChunks} chunks`)
  assert.ok(truncatedBody.result.error.message.startsWith('[ssh:wechat-server] upstream gateway overloaded:'))

  // 2. Fallback path without getReader() also enforces the 16 KiB bound before sanitization.
  const tailSecret = 'accessToken=should_not_even_be_scanned_past_16k'
  const fallbackLarge = {
    status: 502,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    clone() {
      return {
        text: async () => 'proxy error prefix ' + 'z'.repeat(MAX_BAD_GATEWAY_BODY_BYTES + 1024) + ' ' + tailSecret,
      }
    },
  }
  const cappedFallback = await (await fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-no-reader-cap'),
    {
      host: 'local',
      warn: () => {},
      send: async () => fallbackLarge,
    },
  )).json()
  assert.ok(cappedFallback.result.error.message.startsWith('[local] proxy error prefix '))
  assert.ok(!cappedFallback.result.error.message.includes('should_not_even_be_scanned_past_16k'))

  // 3. Stalled chunked 502 stream times out, cancels reader, and silently falls back to HTTP 502 Bad Gateway.
  let cancelledStalled = false
  const hanging502 = {
    status: 502,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    clone() {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial chunk before hang'))
        },
        pull() {
          return new Promise(() => {})
        },
        cancel() {
          cancelledStalled = true
        },
      })
      return { body: stream }
    },
  }
  const timedOutBody = await (await fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-timeout'),
    {
      host: 'wechat-server',
      bodyTimeoutMs: 60,
      warn: () => {},
      send: async () => hanging502,
    },
  )).json()
  assert.equal(cancelledStalled, true)
  assert.equal(timedOutBody.result.error.message, '[ssh:wechat-server] HTTP 502 Bad Gateway')

  // 4. Mid-stream read error also falls back to HTTP 502 Bad Gateway.
  const erroredStream502 = {
    status: 502,
    ok: false,
    headers: new Headers({ 'content-type': 'text/plain' }),
    clone() {
      return {
        body: new ReadableStream({
          pull() {
            throw new Error('reset mid-body')
          },
        }),
      }
    },
  }
  const erroredBody = await (await fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-stream-error'),
    {
      host: 'local',
      warn: () => {},
      send: async () => erroredStream502,
    },
  )).json()
  assert.equal(erroredBody.result.error.message, '[local] HTTP 502 Bad Gateway')

  // 5. Caller AbortSignal during getReader().read() cancels stream and rethrows caller abort reason.
  let cancelledAbortedReader = false
  const abortController = new AbortController()
  const abortReason = new Error('aborted while streaming 502')
  const readerAbortPending = fetchWithBadGateway(
    'api/session/prompt',
    rpcInit('session/prompt', 'rpc-reader-abort', { args: {} }, { signal: abortController.signal }),
    {
      host: 'wechat-server',
      bodyTimeoutMs: 5000,
      warn: () => {},
      send: async () => ({
        status: 502,
        ok: false,
        headers: new Headers({ 'content-type': 'text/plain' }),
        clone() {
          return {
            body: new ReadableStream({
              pull() {
                queueMicrotask(() => abortController.abort(abortReason))
                return new Promise(() => {})
              },
              cancel() {
                cancelledAbortedReader = true
              },
            }),
          }
        },
      }),
    },
  )
  await assert.rejects(readerAbortPending, err => err === abortReason)
  assert.equal(cancelledAbortedReader, true)
})
