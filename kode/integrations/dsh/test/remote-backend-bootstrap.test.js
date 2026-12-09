/** Installer bootstrap remains usable while rolling back an older frontend release. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compileFunction } from 'node:vm'

const source = await readFile(new URL('../src/remote-install.mjs', import.meta.url), 'utf8')
const body = source.slice(source.indexOf('async function sharedBackend('), source.indexOf('async function pair('))

test('rollback uses the uploaded Kode bootstrap and remains available after cancellation', async () => {
  const calls = [], children = new Set(), stop = new AbortController()
  stop.abort()
  const connection = { token_file: '/fixture/shared/admin.token', server_command: '/fixture/shared/bin/kode' }
  const spawn = (binary, args, options) => {
    calls.push({ binary, args, signal: options.signal })
    const child = new EventEmitter()
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
    queueMicrotask(() => {
      child.stdout.emit('data', JSON.stringify({ connection_file: '/fixture/shared/connection.json', node_id: 'existing-node', remote_port: 47870, link_token: 'existing-link-token' }))
      child.emit('close', 0)
    })
    return child
  }
  const chmods = []
  const rollbackAttached = new Error('stop after reconnecting the previous release')
  const { start, sharedBackend } = compileFunction(`${body}; return { start, sharedBackend }`, ['spawn', 'join', 'staging', 'request', 'stop', 'children', 'readJson', 'readFile', 'chmod', 'data', 'mkdir'])(
    spawn, join, '/fixture/upload', { localNode: 'desktop', linkToken: 'new-token' }, stop, children,
    async () => connection, async () => 'administrator-token\n', async (path, mode) => { chmods.push({ path, mode }) },
    '/fixture/data', async () => { throw rollbackAttached },
  )
  const state = { release: '/fixture/old-release', backendPid: 42 }
  await assert.rejects(start(state, true), error => error === rollbackAttached)
  assert.deepEqual(chmods[0], { path: '/fixture/upload/bin/kode', mode: 0o700 })
  assert.equal(calls[0].binary, '/fixture/upload/bin/kode')
  assert.deepEqual(calls[0].args, ['--kode-workbench-server', '--bootstrap-workbench', '--local-node', 'desktop', '--link-token', 'new-token'])
  assert.equal(calls[0].signal, undefined)
  assert.equal(state.nodeId, 'existing-node')
  assert.equal(state.backendPid, undefined)
  assert.equal(children.size, 0)
  await sharedBackend(state)
  assert.equal(calls[1].signal, stop.signal)
  assert.ok(calls[1].args.includes('--agent-authority'))
})

test('installer readiness accepts an authenticated legacy frontend without probing Agent settings', async t => {
  const calls = []
  let readiness = 404
  let agents = 503
  const upstream = createServer((req, res) => {
    if (req.url === '/?token=fixture-web-token') {
      res.writeHead(303, { 'set-cookie': 'fixture=owner', location: '/' }); res.end(); return
    }
    calls.push({ path: req.url, cookie: req.headers.cookie })
    if (req.headers.cookie !== 'fixture=owner') { res.writeHead(401); res.end(); return }
    if (req.url === '/api/kode/session-ready') res.writeHead(readiness).end()
    else if (req.url === '/api/kode/agent-ready') res.writeHead(agents).end()
    else if (req.url === '/api/kode/project-hosts') res.end('{"hosts":[]}')
    else if (req.url === '/api/session/list') res.end('{"result":{"ok":true,"value":{"items":[]}}}')
    else res.writeHead(503).end()
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const readyWeb = compileFunction(`${source.slice(source.indexOf('async function web('), source.indexOf('async function healthy('))}; return readyWeb`, ['fetch', 'randomUUID'])(fetch, () => 'fixture-rpc')
  const state = { webPort: upstream.address().port, token: 'fixture-web-token' }
  await readyWeb(state)
  assert.deepEqual(calls.map(row => row.path), ['/api/kode/session-ready', '/api/kode/project-hosts', '/api/session/list'])
  assert.ok(calls.every(row => row.cookie === 'fixture=owner'))
  calls.length = 0
  await assert.rejects(readyWeb(state, true), { status: 503 })
  agents = 204
  await readyWeb(state, true)
  assert.deepEqual(calls.map(row => row.path), ['/api/kode/agent-ready', '/api/kode/agent-ready'])
  readiness = 503
  calls.length = 0
  await assert.rejects(readyWeb(state), { status: 503 })
  assert.deepEqual(calls.map(row => row.path), ['/api/kode/session-ready'])
})
