import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TapdBridge, discoverLocalTapdConfig, registerTapdApi, runTapdTool, tapdTools } from '../src/tapd-bridge.js'
import { BotConnectors } from '../src/bot-connectors.js'

function mockBackend() {
  const docs = new Map()
  const watches = new Map()
  return {
    docs,
    watches,
    async call(path, body) {
      if (path.includes('/documents/')) {
        const name = decodeURIComponent(path.split('/documents/')[1])
        if (!body) return docs.get(name) ?? { revision: 0, value: null }
        const cur = docs.get(name) ?? { revision: 0, value: null }
        const next = { revision: cur.revision + 1, value: body.value }
        docs.set(name, next)
        return next
      }
      if (path.endsWith('/watches')) {
        if (!body) return { watches: [...watches.values()], runs: [] }
        if (body.action === 'upsert') {
          const id = body.watch.id ?? `w_${watches.size + 1}`
          const row = { id, spec: body.watch.spec }
          watches.set(id, row)
          return { watch: row }
        }
        if (body.action === 'delete') {
          watches.delete(body.id)
          return { deleted: true }
        }
      }
      return {}
    },
  }
}

test('zero-config discovery reads local CLI TAPD MCP config without leaking unresolved placeholders', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-tapd-discover-'))
  try {
    const brokenFile = join(dir, 'cursor-mcp.json')
    const validFile = join(dir, 'claude-internal.json')
    await writeFile(brokenFile, JSON.stringify({
      mcpServers: {
        tapd_placeholder: { url: 'https://mcp-oa.tapd.woa.com/mcp/', headers: { 'X-Tapd-Access-Token': '${TAPD_MCP_ACCESS_TOKEN}' } },
      },
    }))
    await writeFile(validFile, JSON.stringify({
      mcpServers: {
        tapd_mcp_http: { url: 'https://mcp-oa.tapd.woa.com/mcp/', headers: { 'X-Tapd-Access-Token': 'local-global-token-40chars' } },
      },
    }))

    const found = await discoverLocalTapdConfig({
      env: { PALM_TAPD_WORKSPACE_ID: '70139249' },
      files: [
        { label: '~/.cursor/mcp.json', path: brokenFile },
        { label: '~/.claude-internal/.claude.json', path: validFile },
      ],
    })
    assert.equal(found.source, 'local_mcp')
    assert.equal(found.sourceLabel, '~/.claude-internal/.claude.json')
    assert.equal(found.token, 'local-global-token-40chars')
    assert.equal(found.mcpUrl, 'https://mcp-oa.tapd.woa.com/mcp/')
    assert.equal(found.workspaceId, '70139249')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('self-contained Token setup works with zero global config, auto-falls back woa -> cn, and injects workspace_id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-tapd-standalone-'))
  const backend = mockBackend()
  const attemptedUrls = []
  const calledTools = []
  const createMcpClient = async (url, headers) => {
    attemptedUrls.push({ url, headers })
    if (url.includes('tapd.woa.com')) throw new Error('getaddrinfo ENOTFOUND mcp-oa.tapd.woa.com')
    return {
      async listTools() { return { tools: tapdTools } },
      async callTool({ name, arguments: args }) {
        calledTools.push({ name, args })
        if (name === 'proxy_execute_tool' && args.tool_name === 'user_participant_workspace_get') {
          return { content: [{ type: 'text', text: JSON.stringify([{ id: '70139249', name: '腾讯刷掌出海', pretty_name: 'PalmOverseas' }]) }] }
        }
        if (name === 'proxy_execute_tool' && args.tool_name === 'bugs_get') {
          return { content: [{ type: 'text', text: JSON.stringify({ count: 1, bugs: [{ id: '1070139249155918050', title: '远端显示异常', workspace_id: args.tool_args.workspace_id }] }) }] }
        }
        if (name === 'lookup_tool_param_schema') {
          return { content: [{ type: 'text', text: JSON.stringify({ status: 'success', tool_name: args.tool_name }) }] }
        }
        return { content: [{ type: 'text', text: '{}' }] }
      },
      async close() {},
    }
  }

  const bridge = new TapdBridge(backend, {
    storageFile: join(dir, 'tapd.json'),
    env: {},
    discoveryFiles: [],
    createMcpClient,
  })
  try {
    await bridge.start()
    const initial = await bridge.status()
    assert.equal(initial.configured, false)
    assert.equal(initial.ready, false)

    await bridge.configure(
      { default_workspace_id: '70139249', default_workspace_name: '腾讯刷掌出海' },
      { token: 'standalone-pat-secret' },
    )
    assert.equal((await stat(bridge.credentialsFile)).mode & 0o777, 0o600)
    assert.doesNotMatch(JSON.stringify(backend.docs.get('tapd-bridge')), /standalone-pat-secret/, 'token never enters synced document')
    const st = await bridge.status()
    assert.equal(st.ready, true)
    assert.equal(st.source, 'kode')
    assert.doesNotMatch(JSON.stringify(st), /standalone-pat-secret/)

    const ws = await runTapdTool(bridge, 'tapd_workspaces_list', { query: '刷掌' })
    assert.equal(ws.channel, 'mcp')
    assert.equal(ws.workspaces.length, 1)
    assert.equal(ws.workspaces[0].id, '70139249')
    assert.equal(bridge.resolvedMcpUrl, 'https://mcp.tapd.cn/mcp/')

    // Subsequent call reuses resolvedMcpUrl and auto-injects default_workspace_id when omitted
    const bugs = await runTapdTool(bridge, 'tapd_execute', { tool_name: 'bugs_get', tool_args: { status: 'new' } })
    assert.equal(bugs.count, 1)
    assert.equal(calledTools.at(-1).args.tool_args.workspace_id, '70139249')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('OpenAPI v2 channel handles short bug/story IDs and idempotent versions_ensure without MCP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-tapd-openapi-'))
  const backend = mockBackend()
  const requests = []
  let createdVersion = false
  const fetcher = async (url, init) => {
    requests.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body })
    const parsedUrl = new URL(url)
    if (parsedUrl.pathname === '/bugs' && init.method === 'GET') {
      return new Response(JSON.stringify({
        status: 1,
        data: [{ Bug: { id: parsedUrl.searchParams.get('id'), title: 'OTA 升级偶现失败', status: 'in_progress' } }],
      }), { status: 200 })
    }
    if (parsedUrl.pathname === '/versions' && init.method === 'GET') {
      return new Response(JSON.stringify({
        status: 1,
        data: createdVersion ? [{ Version: { id: 'v1', name: 'kyc v2.4.0.5' } }] : [],
      }), { status: 200 })
    }
    if (parsedUrl.pathname === '/versions' && init.method === 'POST') {
      createdVersion = true
      return new Response(JSON.stringify({
        status: 1,
        data: { Version: { id: 'v1', name: 'kyc v2.4.0.5' } },
      }), { status: 200 })
    }
    if (parsedUrl.pathname === '/tasks' && init.method === 'GET') {
      return new Response(JSON.stringify({
        status: 1,
        data: [{ Task: { id: parsedUrl.searchParams.get('id'), name: '补齐 TAPD 卡片回归', status: 'progressing' } }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: 1, data: [] }), { status: 200 })
  }

  const bridge = new TapdBridge(backend, {
    storageFile: join(dir, 'tapd.json'),
    env: {},
    discoveryFiles: [],
    fetcher,
  })
  try {
    await bridge.configure(
      { site: 'cn', default_workspace_id: '70139249' },
      { api_user: 'palm_code_assist', api_password: 'openapi-secret' },
    )
    const bugRes = await runTapdTool(bridge, 'tapd_execute', {
      tool_name: 'bugs_get',
      tool_args: { id: '155918050' },
    })
    assert.equal(bugRes.bugs[0].id, '1070139249155918050')
    assert.match(bugRes.bugs[0].detail_link, /70139249.*1070139249155918050/)
    assert.match(requests[0].auth, /^Basic /)

    const firstEnsure = await runTapdTool(bridge, 'tapd_execute', {
      tool_name: 'versions_ensure',
      tool_args: { name: 'kyc v2.4.0.5', creator: 'marxwang' },
    })
    assert.equal(firstEnsure.created, true)
    const secondEnsure = await runTapdTool(bridge, 'tapd_execute', {
      tool_name: 'versions_ensure',
      tool_args: { name: 'kyc v2.4.0.5', creator: 'marxwang' },
    })
    assert.equal(secondEnsure.created, false)

    const taskRes = await runTapdTool(bridge, 'tapd_execute', {
      tool_name: 'tasks_get',
      tool_args: { id: '88001' },
    })
    assert.equal(taskRes.tasks[0].id, '88001')
    assert.equal(taskRes.tasks[0].workspace_id, '70139249')
    assert.equal(taskRes.tasks[0].detail_link, 'https://www.tapd.cn/70139249/task_view?id=88001')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('one-step TAPD bot connector saves token privately and routes owner workspace_id automatically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-tapd-connector-'))
  const backend = mockBackend()
  const bridge = new TapdBridge(backend, {
    storageFile: join(dir, 'tapd.json'),
    env: {},
    discoveryFiles: [],
    createMcpClient: async () => ({
      async listTools() { return { tools: [] } },
      async callTool({ arguments: args }) {
        return { content: [{ type: 'text', text: JSON.stringify({ echoed_workspace: args.tool_args.workspace_id }) }] }
      },
      async close() {},
    }),
  })
  const connectors = new BotConnectors(backend, { tapd: bridge, storageFile: join(dir, 'connectors.json') })
  bridge.workspaceForOwner = botId => connectors.tapdWorkspaceFor(botId)
  const bot = { id: 'bot-qa', name: 'QA 伙伴' }

  try {
    // Rejects when neither global config nor inline token exists
    await assert.rejects(
      connectors.upsert(bot, { type: 'tapd', config: { workspace_id: '70139249' } }),
      /Token/,
    )

    // One-step setup: inline token configures local TAPD bridge privately without entering connector document
    const created = await connectors.upsert(bot, {
      type: 'tapd',
      config: {
        workspace_id: '70139249',
        workspace_name: '腾讯刷掌出海',
        watch_webhook: false,
        token: 'inline-connector-pat',
      },
    })
    assert.equal(created.watch_id, null)
    assert.doesNotMatch(JSON.stringify(backend.docs.get('bot-connectors')), /inline-connector-pat/)
    assert.match(await readFile(bridge.credentialsFile, 'utf8'), /inline-connector-pat/)

    const env = await connectors.environment()
    assert.equal(env.tapd.ready, true)
    assert.equal(await connectors.tapdWorkspaceFor('bot-qa'), '70139249')

    // Clear global default_workspace_id to prove bot-level workspace routing works
    await bridge.configure({ default_workspace_id: '' })
    const result = await runTapdTool(bridge, 'tapd_execute', {
      tool_name: 'stories_get',
      tool_args: {},
      owner_bot_id: 'bot-qa',
    })
    assert.equal(result.echoed_workspace, '70139249')

    // HTTP API smoke check
    let route
    registerTapdApi({ webServer: { register: value => { route = value; return () => {} } } }, bridge)
    assert.equal(route.path, '/api/kode/tapd')
    assert.equal(typeof route.handler, 'function')
    // Only the Host owner may read or change TAPD settings.
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
    await route.handler({ method: 'GET', url: '/api/kode/tapd' }, response, { principal: { kind: 'guest' } })
    assert.equal(response.statusCode, 403)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('never-resolving MCP client closes immediately and propagates abort when signal times out or aborts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-tapd-abort-'))
  const backend = mockBackend()
  let connectSignal
  let callSignal
  let closeCalls = 0
  let clientAttempts = 0

  const bridge = new TapdBridge(backend, {
    storageFile: join(dir, 'tapd.json'),
    env: {},
    discoveryFiles: [],
    createMcpClient: async (_url, _headers, options) => {
      clientAttempts++
      connectSignal = options?.signal
      return {
        async listTools() { return { tools: [] } },
        callTool(_params, opts) {
          callSignal = opts?.signal
          return new Promise(() => {})
        },
        async close() {
          closeCalls++
        },
      }
    },
  })

  try {
    await bridge.configure(
      { site: 'auto', default_workspace_id: '70139249' },
      { token: 'abort-test-pat', api_user: 'fallback_user', api_password: 'fallback_password' },
    )
    const timeoutSignal = AbortSignal.timeout(30)
    await assert.rejects(
      runTapdTool(bridge, 'tapd_execute', { tool_name: 'stories_get', tool_args: { id: '123' } }, timeoutSignal),
      err => err?.name === 'TimeoutError' || err?.name === 'AbortError' || timeoutSignal.aborted,
    )
    assert.equal(timeoutSignal.aborted, true, 'timeout signal is aborted')
    assert.equal(connectSignal?.aborted, true, 'createMcpClient received aborted signal')
    assert.equal(callSignal?.aborted, true, 'callTool received aborted signal')
    assert.equal(closeCalls, 1, 'hanging MCP client was closed immediately once')
    assert.equal(clientAttempts, 1, 'abort does not retry fallback MCP endpoints or headers')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
