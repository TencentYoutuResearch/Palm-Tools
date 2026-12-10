import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createAgyMcpTerminal } from '../src/agy-mcp-terminal.js'
import { registerAgentHubApi } from '../src/agent-hub-api.js'

const profile = { id: 'agy-fixture', type: 'antigravity', executable: process.execPath, env: { HOME: '/fixture/home' } }

function terminalProvider() {
  const children = []
  return {
    children,
    async spawnTerminal(spec) {
      const output = new PassThrough()
      const { promise: done, resolve } = Promise.withResolvers()
      const child = {
        spec, output, done, writes: [], sizes: [], stops: 0,
        async write(data) { child.writes.push(data) },
        async resize(cols, rows) { child.sizes.push([cols, rows]) },
        exit() { output.end(); resolve({ exitCode: 0 }) },
        async terminate() { child.stops++; child.exit() },
      }
      children.push(child)
      return child
    },
  }
}

test('only the admitting owner of the originating Host can open and operate the agy authorization terminal', async t => {
  async function host() {
    const provider = terminalProvider()
    let handler
    const unregister = registerAgentHubApi({
      webServer: { register(route) { handler = route.handler } },
      connection: { admit: req => ({ peer: { principal: { kind: req.headers['x-role'] } } }) },
      get: name => name === 'subprocess' ? provider : undefined,
    }, {
      service: { profiles: { list: () => [profile] } },
      hub: { change(input) {
        assert.equal(input.action, 'mcp-login')
        return input.name === 'http-mcp' ? { interactive: { plugin: 'kode-fixture' } } : { rows: [] }
      } },
    })
    const server = createServer((req, res) => void handler(req, res)).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => { await unregister(); server.closeAllConnections(); server.close() })
    const call = async (body, role = 'owner', query = '') => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/kode/agent-hub${query}`, {
        method: body ? 'POST' : 'GET', headers: { 'x-role': role, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, type: response.headers.get('content-type'), body: await response.text() }
    }
    return { provider, call }
  }
  const [local, remote] = await Promise.all([host(), host()])
  const login = { action: 'mcp-login', profileId: profile.id, id: 'source', packageKey: '.', name: 'http-mcp' }
  assert.equal((await remote.call(login, 'guest')).status, 403)
  assert.equal((await remote.call({ ...login, name: 'other' })).status, 200)
  assert.equal(remote.provider.children.length, 0)
  assert.equal((await remote.call(undefined, 'guest', '?terminal_asset=js')).status, 403)
  const js = await remote.call(undefined, 'owner', '?terminal_asset=js')
  assert.equal(js.status, 200); assert.match(js.type, /javascript/)
  assert.match(js.body, /Terminal/)
  const fit = await remote.call(undefined, 'owner', '?terminal_asset=fit')
  assert.equal(fit.status, 200); assert.match(fit.body, /FitAddon/)
  const css = await remote.call(undefined, 'owner', '?terminal_asset=css')
  assert.equal(css.status, 200); assert.match(css.type, /text\/css/)
  assert.equal((await remote.call(undefined, 'owner', '?terminal_asset=package.json')).status, 404)

  const started = await remote.call(login)
  assert.equal(started.status, 200, started.body)
  const { id: terminalId, plugin } = JSON.parse(started.body).interactive
  assert.equal(plugin, 'kode-fixture')
  const [child] = remote.provider.children
  assert.deepEqual(child.spec.argv, [process.execPath, '-i', '/plugin'])
  assert.equal(child.spec.env.HOME, profile.env.HOME)
  assert.equal(child.spec.env.KODE_BRIDGE_TOKEN, undefined)
  await access(child.spec.cwd)
  assert.equal((await remote.call(login)).status, 400)
  const write = { action: 'mcp-terminal-write', terminalId, text: 'input\r' }
  assert.equal((await local.call(write)).status, 400)
  assert.equal((await remote.call(write, 'guest')).status, 403)
  assert.equal((await remote.call({ ...write, terminalId: 'wrong-job' })).status, 400)
  assert.equal((await remote.call({ ...write, text: 'x'.repeat(16385) })).status, 400)
  assert.deepEqual(child.writes, [])
  assert.equal((await remote.call(write)).status, 200)
  assert.deepEqual(child.writes, ['input\r'])
  child.output.write(Buffer.from('授权').subarray(0, 2))
  child.output.write(Buffer.from('授权').subarray(2))
  const read = { action: 'mcp-terminal-read', terminalId, offset: 0 }
  const first = JSON.parse((await remote.call(read)).body)
  assert.equal(first.output, '授权'); assert.equal(first.done, false)
  assert.equal(JSON.parse((await remote.call({ ...read, offset: first.offset })).body).output, '')
  assert.equal((await remote.call({ action: 'mcp-terminal-resize', terminalId, cols: 76, rows: 24 })).status, 200)
  assert.deepEqual(child.sizes, [[76, 24]])
  const close = { action: 'mcp-terminal-close', terminalId }
  assert.equal((await remote.call(close)).status, 200)
  assert.equal((await remote.call(close)).status, 200)
  await assert.rejects(access(child.spec.cwd), { code: 'ENOENT' })
  assert.equal(child.stops, 1)
  assert.equal((await remote.call(write)).status, 400)
  assert.equal((await remote.call(login)).status, 200)
})

test('native exit and timeout release the terminal and remove its temporary directory', async () => {
  const provider = terminalProvider()
  const terminal = createAgyMcpTerminal(provider, { timeout: 200 })
  try {
    const opened = await terminal.open(profile)
    const first = provider.children[0]
    first.output.write('last output')
    first.exit()
    await once(first.output, 'end')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(await terminal.action({ action: 'mcp-terminal-read', terminalId: opened.id, offset: 0 }),
      { output: 'last output', offset: 1, reset: false, done: true })
    const second = await terminal.open(profile)
    await assert.rejects(access(first.spec.cwd), { code: 'ENOENT' })
    await new Promise(resolve => setTimeout(resolve, 250))
    await assert.rejects(terminal.action({ action: 'mcp-terminal-write', terminalId: second.id, text: 'late' }), /已关闭/)
    await assert.rejects(access(provider.children[1].spec.cwd), { code: 'ENOENT' })
    assert.equal(provider.children[1].stops, 1)
    await terminal.open(profile)
  } finally { await terminal.close() }
})
