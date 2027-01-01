import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createToolProxy } from '../src/tool-proxy.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('Desktop MCP launch explicitly retains Electron Node mode', async () => {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  Object.defineProperty(process.versions, 'electron', { value: '44.7.0', configurable: true })
  let proxy
  const client = new Client({ name: 'desktop-launch-test', version: '1' })
  try {
    proxy = await createToolProxy([], async () => { throw new Error('unexpected tool call') })
    const env = Object.fromEntries(proxy.definition.env.map(({ name, value }) => [name, value]))
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
    // Launch the emitted MCP definition as a CLI would, without inherited Host env.
    await client.connect(new StdioClientTransport({ ...proxy.definition, env }))
    assert.deepEqual((await client.listTools()).tools, [])
  } finally {
    if (original) Object.defineProperty(process.versions, 'electron', original)
    else delete process.versions.electron
    await client.close()
    await proxy?.close()
  }
})
test('MCP tool bridges reject foreign credentials and expose only their owning Agent tools', async () => {
  const tools = [{ name: 'kode_sessions_list', description: 'List', parameters: { type: 'object' } }]
  const calls = []
  const a = await createToolProxy(tools, async (name, args) => { calls.push({ name, args }); return { success: true, contentItems: [{ type: 'inputText', text: 'owned directory' }] } })
  const b = await createToolProxy([], async () => { throw new Error('foreign execution') })
  const client = new Client({ name: 'test', version: '1' })
  try {
    const token = await readFile(a.tokenFile, 'utf8')
    assert.equal(a.url, b.url)
    const retired = await readFile(b.tokenFile, 'utf8')
    await b.close()
    assert.equal((await fetch(a.url, { method: 'POST', headers: { authorization: `Bearer ${retired}` }, body: '{}' })).status, 401)
    assert.equal((await fetch(a.url, { method: 'POST', body: '{}' })).status, 401)
    assert.equal((await fetch(a.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, origin: 'https://untrusted.example' }, body: '{}' })).status, 403)
    await client.connect(new StreamableHTTPClientTransport(new URL(a.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['kode_sessions_list'])
    assert.equal((await client.callTool({ name: 'kode_sessions_list', arguments: {} })).content[0].text, 'owned directory')
    await assert.rejects(client.callTool({ name: 'foreign_tool', arguments: {} }), /unadvertised/)
    assert.equal(calls.length, 1)
  } finally { await client.close(); await Promise.all([a.close(), b.close()]) }
})

test('the installed Rust proxy is preferred only after capability detection', { skip: process.platform === 'win32' }, async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'kode-proxy-probe-'))
  const original = process.env.KODE_CLI_BIN
  t.after(async () => {
    if (original === undefined) delete process.env.KODE_CLI_BIN
    else process.env.KODE_CLI_BIN = original
    await rm(root, { recursive: true, force: true })
  })
  const binary = process.env.KODE_CLI_BIN = join(root, 'kode')
  for (const supported of [false, true]) {
    await writeFile(binary, '#!/bin/sh\n' + (supported
      ? 'echo "usage: kode --stdio-mcp-proxy [--url URL]" >&2\nexit 1\n'
      : 'echo "unexpected argument --stdio-mcp-proxy" >&2\nexit 2\n'), { mode: 0o700 })
    const { createToolProxy } = await import('../src/tool-proxy.js?native=' + supported)
    const proxy = await createToolProxy([], async () => {})
    try {
      assert.equal(proxy.definition.command, supported ? binary : process.execPath)
      if (supported) assert.deepEqual(proxy.definition.args, ['--stdio-mcp-proxy'])
      else assert.match(proxy.definition.args[0], /tool-proxy-stdio\.js$/)
    } finally { await proxy.close() }
  }
})

test('real Kode stdio client calls the authenticated multiplexed host', { skip: !process.env.KODE_TEST_CLI_BIN }, async () => {
  const original = process.env.KODE_CLI_BIN
  process.env.KODE_CLI_BIN = process.env.KODE_TEST_CLI_BIN
  const { createToolProxy } = await import('../src/tool-proxy.js?native-integration')
  const client = new Client({ name: 'native-test', version: '1' })
  let proxy
  try {
    proxy = await createToolProxy([{ name: 'echo', description: 'echo', parameters: { type: 'object' } }],
      async (_, args) => ({ success: true, contentItems: [{ type: 'inputText', text: args.text }] }))
    assert.deepEqual(proxy.definition.args, ['--stdio-mcp-proxy'])
    const env = Object.fromEntries(proxy.definition.env.map(({ name, value }) => [name, value]))
    await client.connect(new StdioClientTransport({ ...proxy.definition, env }))
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['echo'])
    assert.equal((await client.callTool({ name: 'echo', arguments: { text: 'roundtrip' } })).content[0].text, 'roundtrip')
  } finally {
    await client.close()
    await proxy?.close()
    if (original === undefined) delete process.env.KODE_CLI_BIN
    else process.env.KODE_CLI_BIN = original
  }
})

test('Antigravity PA tools get their own lazy schema cache identity and remain callable', async () => {
  const names = ['pa_partner_context', 'pa_decision_act', 'pa_partner_steer']
  const tools = names.map(name => ({ name, description: name, parameters: { type: 'object' } }))
  const execute = async name => ({ success: true, contentItems: [{ type: 'inputText', text: name }] })
  const options = { backend: 'antigravity' }
  const ordinary = await createToolProxy([], execute, options)
  const pa = await createToolProxy(tools, execute, options)
  const client = new Client({ name: 'pa-schema-test', version: '1' })
  try {
    assert.equal(ordinary.definition.name, 'kode')
    assert.match(pa.definition.name, /^kode-pa-[0-9a-f]{12}$/)
    const env = Object.fromEntries(pa.definition.env.map(({ name, value }) => [name, value]))
    await client.connect(new StdioClientTransport({ ...pa.definition, env }))
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), names)
    for (const name of names) assert.equal((await client.callTool({ name, arguments: {} })).content[0].text, name)
  } finally { await client.close(); await Promise.all([ordinary.close(), pa.close()]) }
})
