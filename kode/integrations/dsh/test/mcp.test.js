import { checkMcpPages } from './support/mcp-pages.js'
import { sessionMcp } from './support/session-mcp.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { BackendClient } from '../src/backend-client.js'
import { promisify } from 'node:util'
const url = process.env.KODE_TEST_BACKEND_URL
const tokenFile = process.env.KODE_TEST_TOKEN_FILE

test('MCP exposes session-bound model tools over real stdio and HTTP', { skip: !url || !tokenFile }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-mcp-'))
  const admin = new BackendClient(url, (await readFile(tokenFile, 'utf8')).trim())
  const source = await admin.call('/api/v1/messaging/sessions', { session_id: `mcp-${randomUUID()}`, title: 'MCP caller', runtime: 'external' })
  const target = await admin.call('/api/v1/messaging/sessions', { session_id: `target-${randomUUID()}`, title: 'Target', runtime: 'external' })
  const ownToken = join(root, 'session.token'); await writeFile(ownToken, source.owner_token, { mode: 0o600 })
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/mcp.js', import.meta.url))], { env: { ...process.env, KODE_MANAGED_SESSION: '', KODE_MESSAGING_URL: url, KODE_MESSAGING_TOKEN_FILE: ownToken }, stdio: ['pipe', 'pipe', 'inherit'] })
  const pending = new Map(); let next = 0
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => { const result = JSON.parse(line); pending.get(result.id)?.(result); pending.delete(result.id) })
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++next; const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 5000)
    pending.set(id, response => { clearTimeout(timer); resolve(response) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    const initialized = await call('initialize', { protocolVersion: '2024-11-05' })
    assert.equal(initialized.result.serverInfo.name, 'kode-sessions')
    const list = await call('tools/list', {})
    assert.deepEqual(list.result.tools.map(tool => tool.name).sort(), [
      'kode_sessions_archive', 'kode_sessions_cancel_input', 'kode_sessions_cancellation_status',
      'kode_sessions_delivery_status', 'kode_sessions_list', 'kode_sessions_message_read',
      'kode_sessions_read', 'kode_sessions_send', 'kode_sessions_wait',
    ])
    const sendTool = list.result.tools.find(tool => tool.name === 'kode_sessions_send')
    assert.equal(sendTool.inputSchema.properties.title.type, 'string')

    const fixture = { title: '核对通信标题', content: 'MCP peer message' }
    const sent = await call('tools/call', {
      name: sendTool.name,
      arguments: { ...target.session.address, ...fixture, idempotency_key: randomUUID() },
    })
    assert.equal(sent.result.isError, undefined)
    const message = JSON.parse(sent.result.content[0].text)
    assert.equal(message.source.session_id, source.session.address.session_id)
    assert.equal(message.title, fixture.title)
    assert.equal(message.content, fixture.content)

    const targetClient = admin.forSession(target.owner_token)
    const received = await targetClient.call(`/api/v1/messaging/messages/${message.id}`)
    assert.equal(received.title, fixture.title)
    assert.equal(received.content, fixture.content)
    await checkMcpPages(call, admin, source.session.address, target)
    const unknown = await call('tools/call', { name: 'unknown', arguments: {} }); assert.equal(unknown.result.isError, true)
  } finally {
    const exited = once(child, 'exit'); child.stdin.end(); await exited
    await rm(root, { recursive: true, force: true })
  }
})

test('managed stdio MCP unconditionally rejects both static token files and native admin-token + numeric KODE_SESSION_ID credentials', async () => {
  const mcpPath = fileURLToPath(new URL('../src/mcp.js', import.meta.url))
  for (const env of [
    { KODE_MANAGED_SESSION: '1', KODE_MESSAGING_TOKEN_FILE: '/nonexistent/kode-fixture-token' },
    {
      KODE_MANAGED_SESSION: '1',
      KODE_MESSAGING_ADMIN_TOKEN_FILE: '/nonexistent/kode-admin-token',
      KODE_SESSION_ID: '42',
    },
    { KODE_MANAGED_SESSION: '1' },
  ]) {
    await assert.rejects(promisify(execFile)(process.execPath, [mcpPath], {
      env,
      timeout: 5000,
    }), error => {
      assert.equal(error.code, 1)
      assert.equal(error.stdout, '')
      assert.match(error.stderr, /Static Kode messaging is disabled in managed sessions/)
      return true
    })
  }
})

test('sessionMcp helper explicitly clears KODE_MANAGED_SESSION so tests succeed inside managed sessions', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-session-mcp-helper-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const previous = process.env.KODE_MANAGED_SESSION
  process.env.KODE_MANAGED_SESSION = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.KODE_MANAGED_SESSION
    else process.env.KODE_MANAGED_SESSION = previous
  })
  const mcp = await sessionMcp(
    { root, url: `http://127.0.0.1:${server.address().port}` },
    { owner_token: 'fixture-owner-token', session: { address: { session_id: 'helper-fixture' } } },
  )
  await mcp.close()
})

test('external stdio MCP registers messaging tools and marks only empty waits as timed out', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-mcp-wait-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const token = join(root, 'session.token')
  await writeFile(token, 'fixture', { mode: 0o600 })
  const waits = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    res.setHeader('content-type', 'application/json')
    if (url.pathname.endsWith('/events')) {
      waits.push(url.searchParams.get('wait_ms'))
      res.end(JSON.stringify({ events: [], cursor: 7, latest_seq: 7 }))
    } else {
      res.end('{}')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/mcp.js', import.meta.url))], {
    env: {
      ...process.env,
      KODE_MESSAGING_URL: `http://127.0.0.1:${server.address().port}`,
      KODE_MESSAGING_TOKEN_FILE: token,
      KODE_MANAGED_SESSION: '',
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })
  const pages = []
  const exited = once(child, 'exit')
  const listed = once(lines, 'line')
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }) + '\n')
  assert.ok(JSON.parse((await listed)[0]).result.tools.some(tool => tool.name === 'kode_sessions_send'))
  lines.on('line', line => pages.push(JSON.parse(JSON.parse(line).result.content[0].text)))
  for (const [id, name] of ['kode_sessions_wait', 'kode_sessions_read'].entries()) {
    const response = once(lines, 'line')
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name, arguments: { after: 7, timeout_seconds: 1 } },
    }) + '\n')
    await response
  }
  child.stdin.end()
  assert.deepEqual(await exited, [0, null])
  assert.deepEqual(waits, ['1000', '0'])
  assert.deepEqual(pages.map(page => page.events), [[], []])
  assert.deepEqual(pages.map(page => page.timed_out), [true, undefined])
})
