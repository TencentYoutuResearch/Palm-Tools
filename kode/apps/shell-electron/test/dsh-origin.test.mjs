import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createTcpServer, connect } from 'node:net'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { STABLE_PORT_RANGE, StableOrigin, isLoopbackAddress, loopbackTarget } from '../dsh-origin.mjs'

const quiet = () => {}

async function stateDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kode-dsh-origin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'dsh-origin.json')
}

// A stand-in DSH backend on a random port: records what it receives, and
// serves plain HTTP, an SSE stream, and a WebSocket echo.
async function backend(t, name) {
  const seen = []
  const server = createHttpServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, authorization: req.headers.authorization, cookie: req.headers.cookie })
    if (req.url.startsWith('/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write(`data: ${name}-1\n\n`)
      server.sse = res
      return
    }
    if (req.url.startsWith('/reset')) { req.socket.destroy(); return }
    if (req.url.startsWith('/upload')) {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => res.end(`${name}:${Buffer.concat(chunks).length}`))
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': `dsh-auth-test=${name}; Path=/; HttpOnly; SameSite=Strict` })
    res.end(`${name} ${req.method} ${req.url}`)
  })
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, upgrade: req.headers.upgrade })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    // Echo masked client text frames (short payloads only) back unmasked, tagged.
    socket.on('data', frame => {
      if ((frame[0] & 0x0f) === 0x8) { socket.end(Buffer.from([0x88, 0])); return }
      const length = frame[1] & 0x7f, mask = frame.subarray(2, 6)
      const text = Buffer.from(frame.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4])).toString()
      const reply = Buffer.from(`${name}:${text}`)
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const stop = () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })
  t.after(stop)
  return { server, seen, port: server.address().port, url: `http://127.0.0.1:${server.address().port}/?token=launch-secret`, stop }
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers, agent: false }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

test('loopbackTarget accepts only local HTTP backends', () => {
  assert.deepEqual(loopbackTarget('http://127.0.0.1:6123/?token=x'), { host: '127.0.0.1', port: 6123 })
  assert.deepEqual(loopbackTarget('http://localhost:6123/'), { host: '127.0.0.1', port: 6123 })
  assert.deepEqual(loopbackTarget('http://[::1]:6123/'), { host: '::1', port: 6123 })
  for (const raw of ['https://127.0.0.1:6123/', 'http://127.0.0.1/', 'http://10.0.0.8:6123/', 'http://example.com:6123/',
    'http://127.0.0.1.nip.io:6123/', 'http://user:pw@127.0.0.1:6123/', 'ws://127.0.0.1:6123/', 'kode-dsh://local/'])
    assert.throws(() => loopbackTarget(raw), /loopback HTTP backend/, raw)
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('192.168.1.2'), false)
  assert.equal(isLoopbackAddress(undefined), false)
})

test('a backend restart on a different random port keeps the same stable origin', async t => {
  const file = await stateDir(t)
  const first = await backend(t, 'first')
  const origin1 = new StableOrigin({ file, warn: quiet })
  t.after(() => origin1.close())
  const url1 = await origin1.forward(first.url)
  assert.equal(url1.hostname, '127.0.0.1')
  assert.ok(Number(url1.port) >= STABLE_PORT_RANGE[0] && Number(url1.port) < STABLE_PORT_RANGE[1])
  assert.notEqual(Number(url1.port), first.port)
  assert.equal(url1.pathname + url1.search, '/?token=launch-secret')
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, port: Number(url1.port) })
  // Listener stays on loopback only.
  assert.equal(origin1.server.address().address, '127.0.0.1')
  assert.equal((await get(url1.href)).body, 'first GET /?token=launch-secret')

  // Simulated Kode restart: the old process exits, a new backend picks another port.
  await origin1.close()
  await first.stop()
  const second = await backend(t, 'second')
  assert.notEqual(second.port, first.port)
  const origin2 = new StableOrigin({ file, warn: quiet })
  t.after(() => origin2.close())
  const url2 = await origin2.forward(second.url)
  assert.equal(url2.origin, url1.origin)
  assert.equal((await get(url2.href)).body, 'second GET /?token=launch-secret')
})

test('HTTP requests keep the token query, Host, Origin, Cookie and Authorization headers', async t => {
  const file = await stateDir(t)
  const dsh = await backend(t, 'dsh')
  const origin = new StableOrigin({ file, warn: quiet })
  t.after(() => origin.close())
  const url = await origin.forward(dsh.url)
  const response = await get(new URL('/api/kode/session-ready?token=launch-secret', url).href, {
    origin: url.origin, authorization: 'Bearer abc', cookie: 'dsh-auth-x=signed',
  })
  assert.equal(response.status, 200)
  assert.match(response.headers['set-cookie'][0], /^dsh-auth-test=dsh; Path=\/; HttpOnly; SameSite=Strict/)
  // The backend's Host/Origin fence and cookie authority see the stable origin.
  assert.deepEqual(dsh.seen.at(-1), { url: '/api/kode/session-ready?token=launch-secret', host: url.host, origin: url.origin,
    authorization: 'Bearer abc', cookie: 'dsh-auth-x=signed' })

  // Request bodies stream through unchanged.
  const body = Buffer.alloc(256 * 1024, 7)
  const uploaded = await new Promise((resolve, reject) => {
    const req = httpRequest(new URL('/upload', url), { method: 'POST', agent: false }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve(text))
    })
    req.on('error', reject)
    req.end(body)
  })
  assert.equal(uploaded, `dsh:${body.length}`)
})

test('SSE streams incrementally and a backend disconnect reaches the client', async t => {
  const file = await stateDir(t)
  const dsh = await backend(t, 'dsh')
  const origin = new StableOrigin({ file, warn: quiet })
  t.after(() => origin.close())
  const url = await origin.forward(dsh.url)
  const events = []
  let response
  const ended = new Promise((resolve, reject) => {
    const req = httpRequest(new URL('/events', url), { agent: false, headers: { accept: 'text/event-stream' } }, res => {
      response = res
      res.setEncoding('utf8')
      res.on('data', chunk => events.push(chunk))
      res.on('end', resolve)
      res.on('error', resolve)
      res.on('aborted', resolve)
    })
    req.on('error', reject)
    req.end()
  })
  while (!events.length) await new Promise(r => setTimeout(r, 5))
  assert.equal(events.join(''), 'data: dsh-1\n\n')
  assert.equal(response.headers['content-type'], 'text/event-stream')
  dsh.server.sse.write('data: dsh-2\n\n')
  while (events.join('').split('\n\n').length < 3) await new Promise(r => setTimeout(r, 5))
  assert.equal(events.join(''), 'data: dsh-1\n\ndata: dsh-2\n\n')
  // The backend dies mid-stream: the client must not hang.
  dsh.server.sse.socket.destroy()
  await ended

  // Reset before any response: the browser sees a closed connection, as without a proxy.
  await assert.rejects(get(new URL('/reset', url).href), /socket hang up|ECONNRESET/)
})

test('WebSocket upgrades pass through with the stable Host and Origin', async t => {
  const file = await stateDir(t)
  const dsh = await backend(t, 'dsh')
  const origin = new StableOrigin({ file, warn: quiet })
  t.after(() => origin.close())
  const url = await origin.forward(dsh.url)
  const ws = new URL('/api/remote.mux', url)
  ws.protocol = 'ws:'
  const socket = new WebSocket(ws.href)
  await once(socket, 'open')
  const reply = once(socket, 'message')
  socket.send('ping')
  assert.equal((await reply)[0].data, 'dsh:ping')
  socket.close()
  assert.deepEqual(dsh.seen.at(-1), { url: '/api/remote.mux', host: url.host, origin: undefined, upgrade: 'websocket' })
})

test('an unreachable backend answers 502, and retargeting recovers and drops stale connections', async t => {
  const file = await stateDir(t)
  const dead = await backend(t, 'dead')
  const warnings = []
  const origin = new StableOrigin({ file, warn: (...args) => warnings.push(args) })
  const target = new URL(dead.url)
  t.after(() => origin.close())
  const url = await origin.forward(dead.url)
  // A long-lived stream on the old backend.
  let streamClosed
  const closed = new Promise(resolve => { streamClosed = resolve })
  const req = httpRequest(new URL('/events', url), { agent: false }, res => {
    res.on('data', () => {})
    res.on('close', streamClosed)
  })
  req.on('error', streamClosed)
  req.end()
  while (!dead.server.sse) await new Promise(r => setTimeout(r, 5))
  await dead.stop()

  const down = await get(url.href)
  assert.equal(down.status, 502)
  assert.equal(down.headers['cache-control'], 'no-store')
  assert.deepEqual(warnings[0].slice(1, 4), [target.hostname, Number(target.port), 'ECONNREFUSED'])
  assert.match(warnings[0][4], /ECONNREFUSED/)
  // WebSocket handshakes get the same answer instead of hanging.
  const ws = new URL(url.href)
  ws.protocol = 'ws:'
  const failed = new WebSocket(ws.href)
  await once(failed, 'error')

  const live = await backend(t, 'live')
  const again = await origin.forward(live.url)
  assert.equal(again.origin, url.origin)
  assert.equal((await get(again.href)).body, 'live GET /?token=launch-secret')
  await closed

  // Retargeting while the previous backend is still alive drops its pinned connections.
  const older = live
  let olderClosed
  const olderDone = new Promise(resolve => { olderClosed = resolve })
  const pinned = httpRequest(new URL('/events', url), { agent: false }, res => { res.on('data', () => {}); res.on('close', olderClosed) })
  pinned.on('error', olderClosed)
  pinned.end()
  while (!older.server.sse) await new Promise(r => setTimeout(r, 5))
  const newest = await backend(t, 'newest')
  await origin.forward(newest.url)
  await olderDone
  assert.equal((await get(url.href)).body, 'newest GET /?token=launch-secret')
})

test('no target or a closed forwarder never reaches a backend', async t => {
  const file = await stateDir(t)
  const dsh = await backend(t, 'dsh')
  const origin = new StableOrigin({ file, warn: quiet })
  const url = await origin.forward(dsh.url)
  origin.target = null
  assert.equal((await get(url.href)).status, 503)
  await origin.close()
  await assert.rejects(get(url.href), /ECONNREFUSED/)
  await assert.rejects(origin.forward(dsh.url), /closed/)
  await assert.rejects(new StableOrigin({ file, warn: quiet }).forward('http://192.168.0.10:80/'), /loopback HTTP backend/)
  assert.equal(dsh.seen.length, 0)
})

test('a briefly busy stable port is awaited, a persistently busy one moves once and is persisted', async t => {
  const file = await stateDir(t)
  const dsh = await backend(t, 'dsh')
  const original = new StableOrigin({ file, warn: quiet })
  const url = await original.forward(dsh.url)
  const port = Number(url.port)
  await original.close()

  // An old Kode process still quitting holds the port briefly.
  const squatter = createTcpServer()
  squatter.listen(port, '127.0.0.1')
  await once(squatter, 'listening')
  setTimeout(() => squatter.close(), 120)
  const waited = new StableOrigin({ file, retryMs: 3000, retryIntervalMs: 25, warn: quiet })
  t.after(() => waited.close())
  assert.equal((await waited.forward(dsh.url)).origin, url.origin)
  await waited.close()

  // A foreign service keeps it: move to a new port and remember that one.
  const foreign = createTcpServer(socket => socket.destroy())
  foreign.listen(port, '127.0.0.1')
  await once(foreign, 'listening')
  t.after(() => new Promise(resolve => foreign.close(() => resolve())))
  const warnings = []
  const moved = new StableOrigin({ file, retryMs: 50, retryIntervalMs: 10, warn: (...args) => warnings.push(args.join(' ')) })
  t.after(() => moved.close())
  const next = await moved.forward(dsh.url)
  assert.notEqual(next.port, url.port)
  assert.match(warnings.join('\n'), /in use by another process/)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).port, Number(next.port))
  assert.equal((await get(next.href)).body, 'dsh GET /?token=launch-secret')
})

test('a backend already listening on the stable port is used directly', async t => {
  const file = await stateDir(t)
  const dsh = await backend(t, 'dsh')
  await writeFile(file, JSON.stringify({ version: 1, port: dsh.port }))
  const origin = new StableOrigin({ file, warn: quiet })
  t.after(() => origin.close())
  const url = await origin.forward(dsh.url)
  assert.equal(url.href, dsh.url)
  assert.equal(origin.server, null)
})

test('invalid state is replaced and concurrent forwards share one listener', async t => {
  const file = await stateDir(t)
  await writeFile(file, '{"version":1,"port":80}')
  const dsh = await backend(t, 'dsh')
  const warnings = []
  const origin = new StableOrigin({ file, warn: message => warnings.push(message) })
  t.after(() => origin.close())
  const [a, b] = await Promise.all([origin.forward(dsh.url), origin.forward(dsh.url)])
  assert.equal(a.origin, b.origin)
  assert.match(warnings.join('\n'), /invalid/)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).port, Number(a.port))
  // The forwarder never targets itself.
  await assert.rejects(origin.forward(a.href), /collides/)
  const raw = connect(Number(a.port), '127.0.0.1')
  await once(raw, 'connect')
  raw.destroy()
})

test('repeated BAD_GATEWAY upstream warnings are throttled per 5s window and reset after a successful connect', async t => {
  const file = await stateDir(t)
  let currentNow = 10_000
  const warnings = []

  // Allocate an ephemeral port, close it immediately, and forward to it while closed.
  const probe = createTcpServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const targetPort = probe.address().port
  await new Promise(resolve => probe.close(() => resolve()))

  const origin = new StableOrigin({
    file,
    now: () => currentNow,
    warn: (...args) => warnings.push(args),
  })
  t.after(() => origin.close())

  const url = await origin.forward(`http://127.0.0.1:${targetPort}/?token=secret`)

  // Within the 5s window, multiple failed requests all receive 502, but warn() fires only once.
  assert.equal((await get(url.href)).status, 502)
  currentNow += 1000
  assert.equal((await get(url.href)).status, 502)
  currentNow += 3999
  assert.equal((await get(url.href)).status, 502)
  assert.equal(warnings.length, 1)
  assert.deepEqual(warnings[0].slice(0, 4), ['DSH stable origin upstream failed:', '127.0.0.1', targetPort, 'ECONNREFUSED'])

  // Once 5s elapses, the next failure warns again (and subsequent ones in the new window are throttled).
  currentNow += 1
  assert.equal((await get(url.href)).status, 502)
  assert.equal(warnings.length, 2)
  currentNow += 500
  assert.equal((await get(url.href)).status, 502)
  assert.equal(warnings.length, 2)

  // Now bring up a backend on the exact same host:port so upstream emits 'connect' and resets the throttle state.
  const recovered = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  recovered.listen(targetPort, '127.0.0.1')
  await once(recovered, 'listening')
  assert.equal((await get(url.href)).body, 'ok')

  // Stop the backend immediately (still only +100ms, well within 5s of warnings[1]) and verify the reset makes it warn immediately.
  recovered.closeAllConnections?.()
  await new Promise(resolve => recovered.close(() => resolve()))
  currentNow += 100
  assert.equal((await get(url.href)).status, 502)
  assert.equal(warnings.length, 3, 'successful upstream connect must reset BAD_GATEWAY warning throttle')
})
