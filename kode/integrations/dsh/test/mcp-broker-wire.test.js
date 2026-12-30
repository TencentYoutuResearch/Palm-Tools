import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { AcpSession } from '../src/acp-session.js'
import { BackendClient } from '../src/backend-client.js'
import {
  MCP_BROKER_ENV,
  MCP_BROKER_PATH,
  acpPluginServers,
  canonicalizeBrokerEndpoint,
  isReservedMcpServerName,
  mintBrokerMcpServers,
  proxyDefinitionToBrokerServer,
  scopedBrokerGrantTokenEnvVar,
} from '../src/bot-capabilities.js'
import { ExtensionHub, sessionOverlayContext } from '../src/extension-hub.js'
import {
  ensureDirectParentGrantsByServer,
  extractAllowedMcpServers,
  extractSessionInheritToChildren,
  extractSessionReadOnly,
  findParentGrantsByServer,
  resolveHostNativeProfile,
} from '../src/host.js'

const kodeBinary = process.env.KODE_TEST_BACKEND_BINARY
  || fileURLToPath(new URL('../../../target/debug/kode', import.meta.url))

function put(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function pkceS256(verifier) {
  return createHash('sha256').update(verifier).digest('base64url')
}

async function startIsolatedBrokerHub(nodeId) {
  const root = await mkdtemp(join(tmpdir(), 'kode-broker-e2e-hub-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('hex')
  const tokenFile = join(root, 'admin.token')
  const configFile = join(root, 'config.json')
  await writeFile(tokenFile, token, { mode: 0o600 })
  await writeFile(
    configFile,
    JSON.stringify({
      node_id: nodeId,
      database: join(root, 'ledger.sqlite'),
      peers: [],
    }),
    { mode: 0o600 },
  )
  await writeFile(
    join(root, 'gui-state.json'),
    JSON.stringify({ config_path: join(root, 'fixture-config.toml') }),
    { mode: 0o600 },
  )

  const child = spawn(
    kodeBinary,
    ['--kode-workbench-server', '--config', configFile, '--token-file', tokenFile, '--bind', '127.0.0.1:0'],
    {
      env: {
        ...process.env,
        HOME: home,
        KODE_AGENT_HUB_HOME: home,
        KODE_MCP_DISABLE_KEYCHAIN: '1',
        KODE_GUI_STATE_PATH: join(root, 'gui-state.json'),
        KODE_CLOUD_SYNC_CONFIG: join(root, 'cloud-sync.json'),
        KODE_MEMORY_ROOT: join(root, 'memory'),
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )

  const bind = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => finish(new Error('Isolated broker hub startup timed out')), 15_000)
    const finish = (err, addr) => {
      clearTimeout(timer)
      child.off('error', onError)
      child.off('exit', onExit)
      child.stdout.off('data', onData)
      err ? reject(err) : resolve(addr)
    }
    const onError = err => finish(err)
    const onExit = code => finish(new Error(`Isolated broker hub exited early (${code})`))
    const onData = bytes => {
      output = (output + bytes).slice(-8192)
      const match = output.match(/kode-session-server [a-zA-Z0-9_-]+ (127\.0\.0\.1:\d+)/)
      if (match) finish(null, match[1])
    }
    child.once('error', onError)
    child.once('exit', onExit)
    child.stdout.on('data', onData)
  })

  const url = `http://${bind}`
  const client = new BackendClient(url, token)

  const close = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGINT')
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 3000)
      try { await exited } finally { clearTimeout(killTimer) }
    }
    await rm(root, { recursive: true, force: true })
  }

  return { root, home, url, token, client, close }
}

function envPairsToObject(pairs) {
  return Object.fromEntries((pairs ?? []).map(({ name, value }) => [name, value]))
}

test('DSH mintBrokerMcpServers, resolveHostNativeProfile, and AcpSession enforce zero-secret proxy env, fail-closed child/readOnly narrowing, fallback, and best-effort revoke-grant', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-dsh-broker-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const pkgDir = join(root, 'releases/v1/palm-pkg')
  put(join(pkgDir, 'plugin.json'), JSON.stringify({ name: 'palm-device-toolkit', version: '1.0.0' }))
  put(join(pkgDir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'palm-device-toolkit', version: '1.0.0' }))
  put(join(pkgDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      tapd_taihu: { type: 'http', url: 'https://mcpgw.knot.woa.com/tapd/' },
      unmanaged_docs: { type: 'http', url: 'https://docs.unmanaged.example/mcp' },
    },
  }))
  put(join(pkgDir, '.mcp.json'), JSON.stringify({
    mcpServers: {
      tapd_taihu: { type: 'http', url: 'https://mcpgw.knot.woa.com/tapd/' },
      unmanaged_docs: { type: 'http', url: 'https://docs.unmanaged.example/mcp' },
    },
  }))

  assert.equal(canonicalizeBrokerEndpoint('https://MCPGW.knot.woa.com:443/tapd/'), 'https://mcpgw.knot.woa.com/tapd')

  // `[P2-6]` & `[P3-7]`: Reject any proxyDefinition with `kmg_` substrings, `--header` / `-H` / secret flags, or reserved `kode-messaging` name.
  assert.equal(isReservedMcpServerName('kode-messaging'), true)
  assert.equal(isReservedMcpServerName('KODE-MESSAGING'), true)
  assert.equal(proxyDefinitionToBrokerServer({
    grantId: 'grant_ok',
    grantToken: 'kmg_secret123',
    brokerHttpUrl: 'http://127.0.0.1:41000/mcp/grant_ok/kode-messaging',
    proxyDefinition: {
      name: 'kode-messaging',
      command: '/usr/local/bin/kode',
      args: ['--mcp-proxy', '--grant', 'grant_ok'],
    },
  }), null)

  for (const badArg of [
    '--token=kmg_secret123',
    '--header=Authorization: kmg_other_secret',
    '--header=X-Custom: plain',
    '--header',
    '-H',
    '-HAuthorization: secret',
    '--authorization=secret',
    '--auth=secret',
    '--api-key=secret',
    '--secret=secret',
    '--password=secret',
    'prefix_kmg_other_secret',
  ]) {
    assert.equal(proxyDefinitionToBrokerServer({
      grantId: 'grant_bad',
      grantToken: 'kmg_secret123',
      brokerHttpUrl: 'http://127.0.0.1:41000/mcp/grant_bad/tapd_taihu',
      proxyDefinition: {
        name: 'tapd_taihu',
        command: '/usr/local/bin/kode',
        args: ['--mcp-proxy', '--grant', 'grant_bad', badArg],
      },
    }), null, `expected secret-bearing arg ${badArg} to be rejected`)
  }

  const hubSnapshot = {
    sources: [{
      id: 'palm-device-toolkit',
      release: 'v1',
      releaseRoot: join(root, 'releases/v1'),
      targets: ['antigravity', 'claude'],
      syncedTargets: ['antigravity', 'claude'],
      installScope: { mode: 'all', inheritToChildren: true },
      plugins: {
        antigravity: [{ name: 'palm-device-toolkit', packageKey: 'palm-pkg', path: pkgDir }],
        claude: [{ name: 'palm-device-toolkit', packageKey: 'palm-pkg', path: pkgDir }],
      },
      packages: [{
        key: 'palm-pkg',
        path: 'palm-pkg',
        name: 'palm-device-toolkit',
        enabled: true,
        mcp: [
          { name: 'tapd_taihu', type: 'http' },
          { name: 'unmanaged_docs', type: 'http' },
        ],
      }],
    }],
    profileTargets: { 'p-agy': 'antigravity', 'p-claude': 'claude' },
  }

  const brokerCalls = []
  let nextGrant = 1
  let failRevoke = false
  const mockBackend = {
    call: async (path, body) => {
      if (path === '/api/v1/messaging/workbench/agent-hub') return hubSnapshot
      if (path === MCP_BROKER_PATH) {
        brokerCalls.push(body)
        if (body.action === 'list') {
          return {
            credentials: [
              {
                canonicalEndpoint: 'https://mcpgw.knot.woa.com/tapd',
                upstreamUrl: 'https://mcpgw.knot.woa.com/tapd/',
                accountLabel: 'default',
                authMode: 'oauth',
                status: 'authorized',
                shareable: true,
              },
              {
                canonicalEndpoint: 'https://native.only.example/mcp',
                accountLabel: 'default',
                authMode: 'native-only',
                status: 'native-only',
                shareable: false,
              },
            ],
          }
        }
        if (body.action === 'mint-grant') {
          const id = `grant_mock_${nextGrant++}`
          const srv = body.serverName ?? 'tapd_taihu'
          return {
            grantId: id,
            grantToken: `kmg_live_secret_token_${id}`,
            parentGrantId: body.parentGrantId ?? null,
            brokerHttpUrl: `http://127.0.0.1:45555/mcp/${id}/${srv}`,
            brokerSocketPath: '/tmp/kode-mcp-proxy-test/proxy.sock',
            proxyDefinition: {
              name: srv,
              grantId: id,
              targetServer: srv,
              command: '/usr/local/bin/kode',
              args: ['--mcp-proxy', '--grant', id, '--server', srv],
              envVars: ['KODE_MCP_GRANT_TOKEN', 'KODE_MCP_BROKER_URL', 'KODE_MCP_BROKER_SOCKET'],
              httpUrl: `http://127.0.0.1:45555/mcp/${id}/${srv}`,
              socketPath: '/tmp/kode-mcp-proxy-test/proxy.sock',
              bearerTokenEnvVar: 'KODE_MCP_GRANT_TOKEN',
            },
          }
        }
        if (body.action === 'revoke-grant') {
          if (failRevoke) throw new Error('simulated backend offline during close')
          return { revoked: true, revokedGrantIds: [body.grantId] }
        }
      }
      throw new Error(`unexpected path: ${path}`)
    },
  }

  const hub = new ExtensionHub(mockBackend)
  const agyBase = { id: 'p-agy', type: 'antigravity', executable: 'agy', args: [], env: {} }

  // 1) Main Antigravity bot session with a connector (`sentry` backed by Broker? No -> falls back; `tapd_taihu` global plugin -> Broker proxy + `palm-device-toolkit_tapd_taihu` override!).
  let mainMinted = null
  const mainResolved = await resolveHostNativeProfile({
    hub,
    backend: mockBackend,
    baseProfile: agyBase,
    profile: agyBase,
    overlayContext: { botId: 'violet', child: false },
    readBotConnectors: async () => [
      { id: 'c-unmanaged', bot_id: 'violet', type: 'mcp', name: 'Unmanaged', enabled: true, config: { app_id: 'unmanaged_conn', url: 'https://unmanaged.connector.example/mcp' } },
    ],
    onBrokerGrantsMinted: m => { mainMinted = m },
  })

  const mainMintCall = brokerCalls.find(c => c.action === 'mint-grant')
  assert.deepEqual(mainMintCall, {
    action: 'mint-grant',
    endpoint: 'https://mcpgw.knot.woa.com/tapd',
    accountLabel: 'default',
    serverName: 'tapd_taihu',
    inheritToChildren: true,
    allowedServers: ['tapd_taihu'],
    readOnly: false,
    ownerBot: 'violet',
    child: false,
  })

  const agyAcpServers = acpPluginServers(mainResolved, { http: true })
  // Unmanaged connector stays HTTP fallback, while tapd_taihu AND palm-device-toolkit_tapd_taihu are zero-secret stdio Broker proxies!
  assert.deepEqual(agyAcpServers.map(s => s.name), ['unmanaged_conn', 'tapd_taihu', 'palm-device-toolkit_tapd_taihu'])
  for (const srvName of ['tapd_taihu', 'palm-device-toolkit_tapd_taihu']) {
    const entry = agyAcpServers.find(s => s.name === srvName)
    assert.equal(entry.command, '/usr/local/bin/kode')
    assert.deepEqual(entry.args, ['--mcp-proxy', '--grant', 'grant_mock_1', '--server', 'tapd_taihu'])
    assert.equal(JSON.stringify(entry.args).includes('kmg_'), false, 'argv must contain zero grant tokens')
    const envObj = envPairsToObject(entry.env)
    assert.equal(envObj[MCP_BROKER_ENV.grantToken], 'kmg_live_secret_token_grant_mock_1')
    assert.equal(envObj[MCP_BROKER_ENV.brokerSocket], '/tmp/kode-mcp-proxy-test/proxy.sock')
    assert.equal(envObj[MCP_BROKER_ENV.brokerUrl], 'http://127.0.0.1:45555/mcp/grant_mock_1/tapd_taihu')
  }

  // 2) Child read-only session inherits from parentGrantId, sets child:true, inheritToChildren:false, readOnly:true, and narrows allowedMcpServers fail-closed!
  const childAgent = {
    id: 'sess-child-1',
    session: {
      header: { parentSession: 'sess-main-1', delegation: { allowed_mcp_servers: ['palm-device-toolkit_tapd_taihu'] } },
      snapshotEvents: () => [
        { type: 'plugin:kode/bot-runtime', data: { botId: 'violet', child: true } },
        { type: 'plugin:kode/role-permission', data: { permissionCeiling: 'plan', roleReadOnly: true } },
      ],
    },
  }
  assert.equal(extractSessionReadOnly(childAgent, agyBase, null, { botId: 'violet', child: true }), true)
  assert.deepEqual(
    extractAllowedMcpServers(childAgent, { allowedMcpServers: ['tapd_taihu', 'other'] }, null, {}),
    ['palm-device-toolkit_tapd_taihu'],
  )

  const claudeBase = { id: 'p-claude', type: 'claude', executable: 'claude', args: [], env: {} }
  const childResolved = await resolveHostNativeProfile({
    hub,
    backend: mockBackend,
    baseProfile: claudeBase,
    agent: childAgent,
    profile: claudeBase,
    overlayContext: { botId: 'violet', child: true },
    parentGrantsByServer: mainMinted.grantsByServer,
  })
  const childMintCall = brokerCalls.findLast(c => c.action === 'mint-grant')
  assert.deepEqual(childMintCall, {
    action: 'mint-grant',
    parentGrantId: 'grant_mock_1',
    inheritToChildren: false,
    allowedServers: ['tapd_taihu'],
    readOnly: true,
    ownerBot: 'violet',
    child: true,
  })
  const childServers = acpPluginServers(childResolved, { http: true })
  assert.deepEqual(childServers.map(s => s.name), ['tapd_taihu'])

  // 3) AcpSession.close() triggers best-effort revoke-grant without blocking even if backend throws!
  const capturedOpen = []
  const acp = new AcpSession(childResolved, root)
  acp.initialize = async () => { acp.info = { agentCapabilities: { mcpCapabilities: { http: true } } } }
  acp.request = async (method, params) => {
    capturedOpen.push({ method, params })
    return { sessionId: 'native-acp-1' }
  }
  await acp.open({}, [])
  assert.equal(capturedOpen[0].params.mcpServers[0].name, 'tapd_taihu')
  assert.deepEqual(capturedOpen[0].params.mcpServers[0].args, ['--mcp-proxy', '--grant', 'grant_mock_2', '--server', 'tapd_taihu'])

  await acp.close()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(brokerCalls.some(c => c.action === 'revoke-grant' && c.grantId === 'grant_mock_2'))

  // Even when revoke-grant fails, AcpSession.close() resolves cleanly without throwing:
  failRevoke = true
  const acpOfflineClose = new AcpSession(mainResolved, root)
  await acpOfflineClose.close()
  failRevoke = false

  // 4a) `[P1-1]` Missing / undefined `parentGrantsByServer` on a child session MUST fail closed:
  //     zero `mint-grant` calls, `grantIds: []`, and `blockedServers` populated!
  const p11Calls = []
  const p11Backend = {
    call: async (path, body) => {
      if (path === '/api/v1/messaging/workbench/agent-hub') return hubSnapshot
      if (path === MCP_BROKER_PATH) {
        p11Calls.push(body)
        if (body.action === 'list') {
          return {
            credentials: [{
              canonicalEndpoint: 'https://mcpgw.knot.woa.com/tapd',
              upstreamUrl: 'https://mcpgw.knot.woa.com/tapd/',
              accountLabel: 'default',
              authMode: 'oauth',
              status: 'authorized',
              shareable: true,
            }],
          }
        }
        if (body.action === 'mint-grant') {
          throw new Error('BUG: child session with undefined parentGrantsByServer must NEVER call mint-grant!')
        }
      }
      throw new Error(`unexpected path: ${path}`)
    },
  }
  const blockedUndefinedParent = await mintBrokerMcpServers({
    backend: p11Backend,
    hub: hubSnapshot,
    profile: claudeBase,
    context: { botId: 'violet', child: true },
    parentGrantsByServer: undefined,
  })
  assert.deepEqual(blockedUndefinedParent.grantIds, [])
  assert.deepEqual(blockedUndefinedParent.brokerMcpServers, [])
  assert.equal(p11Calls.filter(c => c.action === 'mint-grant').length, 0)
  assert.equal(blockedUndefinedParent.blockedServers.has('tapd_taihu'), true)

  // `[P2-4]`: `foo-bar`, `foo.bar`, `foo_bar`, and `Foo-Bar` produce collision-free env keys!
  const envKeys = new Set([
    scopedBrokerGrantTokenEnvVar('foo-bar'),
    scopedBrokerGrantTokenEnvVar('foo.bar'),
    scopedBrokerGrantTokenEnvVar('foo_bar'),
    scopedBrokerGrantTokenEnvVar('Foo-Bar'),
  ])
  assert.equal(envKeys.size, 4, 'foo-bar / foo.bar / foo_bar / Foo-Bar must produce 4 distinct env keys')

  // 4b) `[P1-2]` Negative test: when `mint-grant` with `parentGrantId` fails for ANY reason,
  //    it MUST strictly fail-closed — NEVER issue a second `mint-grant` against raw `endpoint`,
  //    and return zero grants with the server added to `blockedServers`!
  const p12Calls = []
  const rejectingParentBackend = {
    call: async (path, body) => {
      if (path === '/api/v1/messaging/workbench/agent-hub') return hubSnapshot
      if (path === MCP_BROKER_PATH) {
        p12Calls.push(body)
        if (body.action === 'list') {
          return {
            credentials: [{
              canonicalEndpoint: 'https://mcpgw.knot.woa.com/tapd',
              upstreamUrl: 'https://mcpgw.knot.woa.com/tapd/',
              accountLabel: 'default',
              authMode: 'oauth',
              status: 'authorized',
              shareable: true,
            }],
          }
        }
        if (body.action === 'mint-grant') {
          if (body.parentGrantId) {
            throw new Error(`parent grant ${body.parentGrantId} disables inheritToChildren`)
          }
          throw new Error('BUG: fallback root endpoint mint-grant should never be called!')
        }
      }
      throw new Error(`unexpected path: ${path}`)
    },
  }
  const deniedFromParent = await mintBrokerMcpServers({
    backend: rejectingParentBackend,
    hub: hubSnapshot,
    profile: claudeBase,
    context: { botId: 'violet', child: true },
    parentGrantsByServer: new Map([['tapd_taihu', { grantId: 'grant_parent_no_inherit' }]]),
  })
  const p12MintCalls = p12Calls.filter(c => c.action === 'mint-grant')
  assert.equal(p12MintCalls.length, 1, 'must NOT issue a second fallback mint-grant against raw endpoint')
  assert.equal(p12MintCalls[0].parentGrantId, 'grant_parent_no_inherit')
  assert.equal(p12MintCalls[0].endpoint, undefined)
  assert.deepEqual(deniedFromParent.grantIds, [])
  assert.deepEqual(deniedFromParent.brokerMcpServers, [])
  assert.equal(deniedFromParent.blockedServers.has('tapd_taihu'), true)

  // 5) `[P1-3]` & `[P2-3]` & `[P1-1]` Three-generation nested delegation (`root -> child -> grandchild -> great-grandchild`)
  //    driven through the REAL production contracts:
  //    - `session-tree` links carry ONLY real `session_tree.rs` fields (`{ parent, kind, title, created }` — ZERO injected depth fields!)
  //    - `GET /api/v1/messaging/session-tools/catalog?session_id=...` returns real `session_tools.rs` `session_policy` depth fields
  //      (`delegationDepth` / `maxDepth` / `remainingDepth` from `role_session:*`, or omitted when no `role_session:*` record exists)
  //    - `treeHub.context(agent)` (`sessionOverlayContext`) + `ensureDirectParentGrantsByServer` + `resolveHostNativeProfile`!
  const treeGrants = new Map()
  const pendingParentMints = new Map()
  const treeGrantsMeta = new Map()
  let treeSeq = 100
  const treeCalls = []
  const treeRoster = {
    bots: [{
      id: 'violet',
      name: 'Violet',
      delegation: { enabled: true },
      main_session: { session_id: 'sess-dsh-main' },
      skills: [],
      updated_at: 1,
    }],
    homes: {},
    main_aliases: { violet: ['sess-root'] },
    adopted: {},
  }
  // Exact `session_tree.rs:55-99` `linked_value` shape — NO `maxDepth`/`delegationDepth`/`remainingDepth` on `treeLinks`!
  const treeLinks = {
    'sess-1st-from-dsh': { parent: 'sess-dsh-main', kind: 'subtask', title: 'Feat-First Order', created: 1700000001 },
    'sess-child-unrecorded': { parent: 'sess-root', kind: 'helper', title: 'Feat-Unrecorded Child', created: 1700000002 },
    'sess-child-no-inherit': { parent: 'sess-root', kind: 'subtask', title: 'Bug-Single Hop', created: 1700000003 },
    'sess-grandchild-blocked': { parent: 'sess-child-no-inherit', kind: 'helper', title: 'Bug-Blocked Hop', created: 1700000004 },
    'sess-child-ro-sub': { parent: 'sess-root', kind: 'subtask', title: 'MR-Review Multi Hop', created: 1700000005 },
    'sess-grandchild-escalate': { parent: 'sess-child-ro-sub', kind: 'helper', title: 'Bug-Escalate Hop', created: 1700000006 },
    'sess-grandchild-ro': { parent: 'sess-child-ro-sub', kind: 'helper', title: 'MR-Audit Subtask', created: 1700000007 },
    'sess-great-grandchild-blocked': { parent: 'sess-grandchild-ro', kind: 'helper', title: 'Bug-Too Deep', created: 1700000008 },
  }
  // Exact `session_tools.rs` `session-tools/catalog` response payloads backed by `role_session:*`
  // (note `sess-1st-from-dsh`, `sess-root`, and `sess-child-unrecorded` intentionally have NO `role_session:*` depth fields -> fail-closed!):
  const sessionCatalogBySessionId = {
    'sess-child-no-inherit': { delegationDepth: 1, maxDepth: 1, remainingDepth: 0 },
    'sess-grandchild-blocked': { delegationDepth: 2, maxDepth: 1, remainingDepth: 0 },
    'sess-child-ro-sub': { delegationDepth: 1, maxDepth: 2, remainingDepth: 1 },
    'sess-grandchild-escalate': { delegationDepth: 2, maxDepth: 2, remainingDepth: 0 },
    'sess-grandchild-ro': { delegationDepth: 2, maxDepth: 2, remainingDepth: 0 },
    'sess-great-grandchild-blocked': { delegationDepth: 3, maxDepth: 2, remainingDepth: 0 },
  }
  const treeConnectors = [
    { id: 'conn-private', bot_id: 'violet', type: 'mcp', name: 'PrivateOnly', enabled: true, inheritToChildren: false, config: { app_id: 'private_conn', url: 'https://private.corp.example/mcp' } },
    { id: 'conn-shared', bot_id: 'violet', type: 'mcp', name: 'SharedConn', enabled: true, inheritToChildren: true, config: { app_id: 'shared_conn', url: 'https://shared.corp.example/mcp' } },
  ]
  const treeBackend = {
    call: async (path, body) => {
      if (path === '/api/v1/messaging/workbench/agent-hub') return hubSnapshot
      if (path === '/api/v1/messaging/workbench/bots') return treeRoster
      if (path === '/api/v1/messaging/workbench/documents/session-tree') return { value: { links: treeLinks } }
      if (path.startsWith('/api/v1/messaging/session-tools/catalog')) {
        const parsedUrl = new URL(path, 'http://127.0.0.1')
        const sid = parsedUrl.searchParams.get('session_id') ?? ''
        const bot = treeRoster.bots[0]
        const delegationEnabled = bot?.delegation?.enabled !== false
        const depthFields = sessionCatalogBySessionId[sid] ?? {}
        return {
          botId: 'violet',
          delegationEnabled,
          delegationRoles: [],
          ...depthFields,
        }
      }
      if (path === MCP_BROKER_PATH) {
        treeCalls.push(body)
        if (body.action === 'list') {
          return {
            credentials: [
              {
                canonicalEndpoint: 'https://mcpgw.knot.woa.com/tapd',
                upstreamUrl: 'https://mcpgw.knot.woa.com/tapd/',
                accountLabel: 'default',
                authMode: 'oauth',
                status: 'authorized',
                shareable: true,
              },
              {
                canonicalEndpoint: 'https://private.corp.example/mcp',
                upstreamUrl: 'https://private.corp.example/mcp',
                accountLabel: 'default',
                authMode: 'bearer',
                status: 'authorized',
                shareable: true,
              },
              {
                canonicalEndpoint: 'https://shared.corp.example/mcp',
                upstreamUrl: 'https://shared.corp.example/mcp',
                accountLabel: 'default',
                authMode: 'bearer',
                status: 'authorized',
                shareable: true,
              },
            ],
          }
        }
        if (body.action === 'mint-grant') {
          if (body.parentGrantId) {
            const pMeta = treeGrantsMeta.get(body.parentGrantId)
            if (!pMeta || !pMeta.inheritToChildren) {
              throw new Error(`parent grant ${body.parentGrantId} disables inheritToChildren`)
            }
            if (pMeta.readOnly && !body.readOnly) {
              throw new Error('child grant cannot escalate a read_only parent grant')
            }
          }
          const gid = `grant_tree_${treeSeq++}`
          const srv = body.serverName ?? body.allowedServers?.[0] ?? 'tapd_taihu'
          treeGrantsMeta.set(gid, {
            serverName: srv,
            inheritToChildren: Boolean(body.inheritToChildren),
            readOnly: Boolean(body.readOnly),
            parentGrantId: body.parentGrantId ?? null,
          })
          return {
            grantId: gid,
            grantToken: `kmg_tok_${gid}`,
            parentGrantId: body.parentGrantId ?? null,
            brokerHttpUrl: `http://127.0.0.1:45555/mcp/${gid}/${srv}`,
            proxyDefinition: {
              name: srv,
              grantId: gid,
              targetServer: srv,
              command: '/usr/local/bin/kode',
              args: ['--mcp-proxy', '--grant', gid, '--server', srv],
            },
          }
        }
      }
      throw new Error(`unexpected path: ${path}`)
    },
  }
  const treeHub = new ExtensionHub(treeBackend)
  const readTreeSessionCatalog = id => treeBackend.call(`/api/v1/messaging/session-tools/catalog?session_id=${encodeURIComponent(id)}`)
  const liveAgents = new Map()

  // Legitimate 1st-order ACP child whose parent is a live `dsh` partner main session (`sess-dsh-main`):
  // `ensureDirectParentGrantsByServer` mints & tracks the root partner main session's grants first,
  // whereas if `sess-dsh-main` is disposed or missing (e.g. post-restart ghost), it returns `undefined` and fails closed!
  const dshMainSess = {
    id: 'sess-dsh-main',
    disposed: false,
    session: { header: {}, snapshotEvents: () => [] },
  }
  liveAgents.set('sess-dsh-main', dshMainSess)
  const firstOrderChildFromDsh = {
    id: 'sess-1st-from-dsh',
    session: { header: { parentSession: 'sess-dsh-main' }, snapshotEvents: () => [] },
  }
  const firstOrderCtx = await treeHub.context(firstOrderChildFromDsh)
  assert.equal(firstOrderCtx.botId, 'violet')
  assert.equal(firstOrderCtx.child, true)
  const dshParentMap = await ensureDirectParentGrantsByServer(firstOrderChildFromDsh, {
    sessionBrokerGrants: treeGrants,
    pendingParentMints,
    lookupParentAgent: id => liveAgents.get(id),
    resolveOverlayContext: a => treeHub.context(a),
    resolveParentBaseProfile: async () => ({ id: 'builtin-dsh', type: 'dsh', args: [], env: {} }),
    hub: treeHub,
    backend: treeBackend,
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
  })
  assert.equal(dshParentMap instanceof Map, true)
  assert.equal(dshParentMap.has('tapd_taihu'), true)
  assert.equal(dshParentMap.has('shared_conn'), true)
  const firstOrderResolved = await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: firstOrderChildFromDsh,
    profile: claudeBase,
    overlayContext: firstOrderCtx,
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: dshParentMap,
  })
  // `private_conn` (`inheritToChildren: false` on connector) fails closed on 1st-order child, while `shared_conn` & `tapd_taihu` inherit via `parentGrantId`!
  assert.deepEqual(acpPluginServers(firstOrderResolved, { http: true }).map(s => s.name), ['shared_conn', 'tapd_taihu'])

  // Now test full 3-generation ACP tree via `treeHub.context(agent)` (`sessionOverlayContext`) + `readSessionCatalog`:
  const rootSess = {
    id: 'sess-root',
    session: { header: {}, snapshotEvents: () => [{ type: 'plugin:kode/bot-runtime', data: { botId: 'violet', child: false } }] },
  }
  liveAgents.set('sess-root', rootSess)
  const rootCtx = await treeHub.context(rootSess)
  assert.equal(rootCtx.child, false)
  await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: rootSess,
    profile: claudeBase,
    overlayContext: rootCtx,
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(rootSess, treeGrants),
    onBrokerGrantsMinted: m => treeGrants.set('sess-root', { ...m, child: false }),
  })
  const rootGrantId = treeGrants.get('sess-root').grantsByServer.get('tapd_taihu').grantId

  // Unrecorded child (no `role_session:*` depth fields in `session-tools/catalog`) MUST default to `inheritToChildren: false` fail-closed!
  const unrecordedChildSess = {
    id: 'sess-child-unrecorded',
    session: { header: { parentSession: 'sess-root' }, snapshotEvents: () => [] },
  }
  await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: unrecordedChildSess,
    profile: claudeBase,
    overlayContext: await treeHub.context(unrecordedChildSess),
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(unrecordedChildSess, treeGrants),
    onBrokerGrantsMinted: m => treeGrants.set('sess-child-unrecorded', { ...m, child: true }),
  })
  assert.equal(
    treeGrants.get('sess-child-unrecorded').grantsByServer.get('tapd_taihu').inheritToChildren,
    false,
    'child with no depth record in session-tools/catalog must fail-closed to inheritToChildren:false',
  )

  // Generation 2 (`child` with `maxDepth: 1, remainingDepth: 0` in `session-tools/catalog` -> `inheritToChildren: false`):
  const childNoInheritSess = {
    id: 'sess-child-no-inherit',
    session: {
      header: { parentSession: 'sess-root' },
      snapshotEvents: () => [{ type: 'plugin:kode/role-permission', data: { roleReadOnly: true } }],
    },
  }
  const childNoInheritCtx = await treeHub.context(childNoInheritSess)
  assert.equal(childNoInheritCtx.child, true)
  // Real `session-tree` link has no depth fields, so `sessionOverlayContext` leaves `inheritToChildren` undefined until `readSessionCatalog` resolves it:
  assert.equal(childNoInheritCtx.inheritToChildren, undefined)
  await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: childNoInheritSess,
    profile: claudeBase,
    overlayContext: childNoInheritCtx,
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(childNoInheritSess, treeGrants),
    onBrokerGrantsMinted: m => treeGrants.set('sess-child-no-inherit', { ...m, child: true }),
  })
  const childNoInheritGrantId = treeGrants.get('sess-child-no-inherit').grantsByServer.get('tapd_taihu').grantId
  assert.notEqual(childNoInheritGrantId, rootGrantId)
  assert.equal(treeGrants.get('sess-child-no-inherit').grantsByServer.get('tapd_taihu').inheritToChildren, false)

  // Generation 3a (`grandchild` under `sess-child-no-inherit`): MUST hit `childNoInheritGrantId` (NOT `rootGrantId`!) and fail closed!
  const grandchildBlockedSess = {
    id: 'sess-grandchild-blocked',
    session: {
      header: { parentSession: 'sess-child-no-inherit' },
      snapshotEvents: () => [],
    },
  }
  const grandchildBlockedCtx = await treeHub.context(grandchildBlockedSess)
  const resolvedDirectParentMap = findParentGrantsByServer(grandchildBlockedSess, treeGrants)
  assert.equal(resolvedDirectParentMap.get('tapd_taihu').grantId, childNoInheritGrantId)

  const callsBeforeGrandchild = treeCalls.length
  const grandchildBlockedProfile = await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: grandchildBlockedSess,
    profile: claudeBase,
    overlayContext: grandchildBlockedCtx,
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: resolvedDirectParentMap,
    onBrokerGrantsMinted: m => treeGrants.set('sess-grandchild-blocked', { ...m, child: true }),
  })
  const grandchildCalls = treeCalls.slice(callsBeforeGrandchild).filter(c => c.action === 'mint-grant')
  assert.equal(grandchildCalls.length, 2)
  assert.ok(grandchildCalls.every(c => c.parentGrantId !== rootGrantId), 'grandchild must NOT climb past child to rootGrantId')
  assert.deepEqual(acpPluginServers(grandchildBlockedProfile, { http: true }), [])

  // Generation 3b (`child` with `delegationDepth: 1, maxDepth: 2, remainingDepth: 1` from `session-tools/catalog` ->
  // `resolveHostNativeProfile` + `extractSessionInheritToChildren` derives `inheritToChildren: true` from real backend catalog,
  // while `bot.delegation.enabled === false` or `catalog.delegationEnabled === false` vetoes it fail-closed!):
  const childReadOnlySubdelegatingSess = {
    id: 'sess-child-ro-sub',
    session: {
      header: { parentSession: 'sess-root' },
      snapshotEvents: () => [{ type: 'plugin:kode/role-permission', data: { roleReadOnly: true } }],
    },
  }
  const childRoSubCtx = await sessionOverlayContext(treeRoster, treeLinks, childReadOnlySubdelegatingSess)
  const childRoSubCatalog = await readTreeSessionCatalog('sess-child-ro-sub')
  assert.equal(childRoSubCtx.child, true)
  assert.equal(childRoSubCtx.inheritToChildren, undefined, 'real session-tree links contain no depth fields')
  assert.equal(
    extractSessionInheritToChildren(childReadOnlySubdelegatingSess, claudeBase, childRoSubCatalog, childRoSubCtx),
    true,
    'P2-3: real session-tools/catalog remainingDepth:1 / maxDepth:2 must authorize inheritToChildren:true',
  )
  assert.equal(
    extractSessionInheritToChildren(childReadOnlySubdelegatingSess, claudeBase, { ...childRoSubCatalog, delegationEnabled: false }, childRoSubCtx),
    false,
    'P2-3: delegationEnabled:false must veto inheritToChildren fail-closed',
  )
  const disabledBotRoster = {
    ...treeRoster,
    bots: [{ ...treeRoster.bots[0], delegation: { enabled: false } }],
  }
  const disabledBotCtx = await sessionOverlayContext(disabledBotRoster, treeLinks, childReadOnlySubdelegatingSess)
  assert.equal(disabledBotCtx.inheritToChildren, false)
  assert.equal(
    extractSessionInheritToChildren(childReadOnlySubdelegatingSess, claudeBase, childRoSubCatalog, disabledBotCtx),
    false,
    'P2-3: bot.delegation.enabled:false in roster must veto catalog remainingDepth:1 fail-closed',
  )

  await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: childReadOnlySubdelegatingSess,
    profile: claudeBase,
    overlayContext: await treeHub.context(childReadOnlySubdelegatingSess),
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(childReadOnlySubdelegatingSess, treeGrants),
    onBrokerGrantsMinted: m => treeGrants.set('sess-child-ro-sub', { ...m, child: true }),
  })
  const childRoGrantId = treeGrants.get('sess-child-ro-sub').grantsByServer.get('tapd_taihu').grantId
  assert.equal(treeGrants.get('sess-child-ro-sub').grantsByServer.get('tapd_taihu').inheritToChildren, true)

  const grandchildEscalateSess = {
    id: 'sess-grandchild-escalate',
    session: {
      header: { parentSession: 'sess-child-ro-sub' },
      snapshotEvents: () => [],
    },
  }
  const escalatedProfile = await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: grandchildEscalateSess,
    profile: claudeBase,
    overlayContext: await treeHub.context(grandchildEscalateSess),
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(grandchildEscalateSess, treeGrants),
  })
  assert.deepEqual(acpPluginServers(escalatedProfile, { http: true }), [], 'grandchild escalating readOnly:false over readOnly:true child must fail closed')

  const grandchildRoSess = {
    id: 'sess-grandchild-ro',
    session: {
      header: { parentSession: 'sess-child-ro-sub' },
      snapshotEvents: () => [{ type: 'plugin:kode/role-permission', data: { roleReadOnly: true } }],
    },
  }
  const grandchildRoCtx = await treeHub.context(grandchildRoSess)
  const grandchildRoCatalog = await readTreeSessionCatalog('sess-grandchild-ro')
  assert.equal(
    extractSessionInheritToChildren(grandchildRoSess, claudeBase, grandchildRoCatalog, grandchildRoCtx),
    false,
    'P2-3: grandchild at remainingDepth=0 in session-tools/catalog must drop inheritToChildren back to false',
  )
  const grandchildRoProfile = await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: grandchildRoSess,
    profile: claudeBase,
    overlayContext: grandchildRoCtx,
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(grandchildRoSess, treeGrants),
    onBrokerGrantsMinted: m => treeGrants.set('sess-grandchild-ro', { ...m, child: true }),
  })
  assert.deepEqual(acpPluginServers(grandchildRoProfile, { http: true }).map(s => s.name), ['shared_conn', 'tapd_taihu'])
  assert.equal(treeGrants.get('sess-grandchild-ro').grantsByServer.get('tapd_taihu').inheritToChildren, false)
  assert.ok(treeCalls.filter(c => c.action === 'mint-grant').slice(-2).some(c => c.parentGrantId === childRoGrantId))

  // Generation 4 (`great-grandchild` under `sess-grandchild-ro` where `remainingDepth: 0`): blocked fail-closed!
  const greatGrandchildSess = {
    id: 'sess-great-grandchild-blocked',
    session: {
      header: { parentSession: 'sess-grandchild-ro' },
      snapshotEvents: () => [{ type: 'plugin:kode/role-permission', data: { roleReadOnly: true } }],
    },
  }
  const greatGrandchildProfile = await resolveHostNativeProfile({
    hub: treeHub,
    backend: treeBackend,
    baseProfile: claudeBase,
    agent: greatGrandchildSess,
    profile: claudeBase,
    overlayContext: await treeHub.context(greatGrandchildSess),
    readBotConnectors: async () => treeConnectors,
    readSessionCatalog: readTreeSessionCatalog,
    parentGrantsByServer: findParentGrantsByServer(greatGrandchildSess, treeGrants),
  })
  assert.deepEqual(acpPluginServers(greatGrandchildProfile, { http: true }), [], '4th-gen exceeding maxDepth=2 must fail closed')

  // Also test lazy `mintBrokerMcpServers` directly on AcpSession when `brokerBackend` is supplied on profile:
  failRevoke = false
  const lazyAcp = new AcpSession({
    ...claudeBase,
    brokerBackend: mockBackend,
    brokerHub: hubSnapshot,
    botContext: { botId: 'violet', child: false },
  }, root)
  lazyAcp.initialize = async () => { lazyAcp.info = { agentCapabilities: { mcpCapabilities: { http: true } } } }
  lazyAcp.request = async () => ({ sessionId: 'native-acp-lazy' })
  await lazyAcp.open({}, [])
  await lazyAcp.close()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(brokerCalls.some(c => c.action === 'revoke-grant' && c.grantId === 'grant_mock_3'))
})

test('E2E Broker <-> CLI / ACP wire: mock OAuth 2.1 upstream -> 1x Broker login -> multi-CLI connected -> DSH mint-grant + zero-secret stdio proxy Preloading -> cascading parent revoke blocks child immediately', { skip: !existsSync(kodeBinary) }, async t => {
  const workRoot = await mkdtemp(join(tmpdir(), 'kode-broker-wire-e2e-'))
  const upstreamSecret = 'tapd_taihu_live_oauth_secret_99887766'
  const pkceStore = new Map()
  const upstreamHits = []

  // Start mock OAuth 2.1 + TAPD Taihu Streamable HTTP MCP upstream on 127.0.0.1:0.
  const upstreamServer = createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host}`)
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const origin = `http://${req.headers.host}`
      const sendJson = (code, payload, extraHeaders = {}) => {
        res.writeHead(code, { 'content-type': 'application/json', ...extraHeaders })
        res.end(JSON.stringify(payload))
      }

      if (req.method === 'GET' && reqUrl.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return sendJson(200, {
          resource: `${origin}/mcp/tapd`,
          authorization_servers: [origin],
          scopes_supported: ['tapd:read', 'tapd:write'],
        })
      }
      if (req.method === 'GET' && reqUrl.pathname === '/.well-known/oauth-authorization-server') {
        return sendJson(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          code_challenge_methods_supported: ['S256'],
        })
      }
      if (req.method === 'POST' && reqUrl.pathname === '/oauth/register') {
        return sendJson(201, {
          client_id: 'dcr_e2e_tapd_taihu',
          token_endpoint_auth_method: 'none',
        })
      }
      if (req.method === 'GET' && reqUrl.pathname === '/oauth/authorize') {
        const challenge = reqUrl.searchParams.get('code_challenge')
        const method = reqUrl.searchParams.get('code_challenge_method')
        const state = reqUrl.searchParams.get('state')
        const redirectUri = reqUrl.searchParams.get('redirect_uri')
        if (method !== 'S256' || !challenge || !state || !redirectUri) {
          return sendJson(400, { error: 'invalid_request' })
        }
        const code = `authcode_${randomBytes(8).toString('hex')}`
        pkceStore.set(code, { challenge, redirectUri })
        return sendJson(200, { code, state, redirectUri })
      }
      if (req.method === 'POST' && reqUrl.pathname === '/oauth/token') {
        const form = new URLSearchParams(body)
        const code = form.get('code')
        const verifier = form.get('code_verifier')
        const expected = pkceStore.get(code)
        if (!expected || !verifier || pkceS256(verifier) !== expected.challenge) {
          return sendJson(400, { error: 'invalid_grant' })
        }
        pkceStore.delete(code)
        return sendJson(200, {
          access_token: upstreamSecret,
          refresh_token: 'rt_tapd_taihu_e2e_1',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'tapd:read tapd:write',
        })
      }
      if (reqUrl.pathname === '/mcp/tapd') {
        const auth = req.headers.authorization
        const leakedGrantHeader = req.headers['x-kode-grant-token']
        upstreamHits.push({ method: req.method, auth, hasGrantHeader: Boolean(leakedGrantHeader) })
        if (leakedGrantHeader) {
          return sendJson(500, { error: 'x-kode-grant-token must be stripped before reaching upstream' })
        }
        if (auth !== `Bearer ${upstreamSecret}`) {
          return sendJson(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer realm="tapd_taihu"' })
        }
        const rpc = JSON.parse(body || '{}')
        const result = rpc.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'tapd_taihu', version: '1.0.0' },
            }
          : rpc.method === 'tools/list'
            ? {
                tools: [
                  { name: 'get_story', description: 'Read story', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
                  { name: 'delete_story', description: 'Delete story', annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: { type: 'object' } },
                ],
              }
            : rpc.method === 'tools/call'
              ? { content: [{ type: 'text', text: `tapd_ok:${rpc.params?.name}` }] }
              : {}
        return sendJson(200, { jsonrpc: '2.0', id: rpc.id, result })
      }
      sendJson(404, { error: 'not_found' })
    })
  })

  await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstreamServer.address().port
  const tapdEndpoint = `http://127.0.0.1:${upstreamPort}/mcp/tapd`

  const hubProc = await startIsolatedBrokerHub('e2e-broker-wire')
  t.after(async () => {
    await hubProc.close()
    await new Promise(resolve => upstreamServer.close(resolve))
    await rm(workRoot, { recursive: true, force: true })
  })

  // Create mock CLI binaries and plugin package `palm-device-toolkit` with `tapd_taihu`.
  const binDir = join(workRoot, 'bin')
  mkdirSync(binDir, { recursive: true })
  const agyRegFile = join(workRoot, 'agy-reg.json')
  writeFileSync(agyRegFile, '[]')
  for (const [name, script] of [
    ['claude', '#!/bin/sh\necho "Status: needs authentication"\n'],
    ['codebuddy', '#!/bin/sh\necho "Status: needs authentication"\n'],
    ['codex', '#!/bin/sh\necho "[]"\n'],
    ['cursor-agent', '#!/bin/sh\necho "tapd_taihu: requires_authentication"\n'],
    ['agy', `#!/bin/sh\nif [ "$2" = "list" ]; then /bin/cat "${agyRegFile}"; exit 0; fi\nif [ "$2" = "install" ]; then SRC="$3"; DEST="${hubProc.home}/.gemini/config/plugins/palm-device-toolkit"; /bin/rm -rf "$DEST"; /bin/mkdir -p "$DEST"; /bin/cp -R "$SRC/" "$DEST/"; printf '[%s]' '{"name":"palm-device-toolkit","path":"'"$DEST"'","enabled":true,"mcpServers":["tapd_taihu"]}' > "${agyRegFile}"; exit 0; fi\nexit 0\n`],
  ]) {
    const p = join(binDir, name)
    writeFileSync(p, script, { mode: 0o700 })
  }

  const agentsDoc = await hubProc.client.call('/api/v1/messaging/workbench/documents/agents')
  const profiles = [
    { id: 'e2e-claude', name: 'Claude', type: 'claude', executable: join(binDir, 'claude'), args: [], env: {} },
    { id: 'e2e-codebuddy', name: 'CodeBuddy', type: 'codebuddy', executable: join(binDir, 'codebuddy'), args: [], env: {} },
    { id: 'e2e-codex', name: 'Codex', type: 'codex', executable: join(binDir, 'codex'), args: [], env: { PATH: `${binDir}:${process.env.PATH}` } },
    { id: 'e2e-cursor', name: 'Cursor', type: 'cursor', executable: join(binDir, 'cursor-agent'), args: [], env: {} },
    { id: 'e2e-agy', name: 'Antigravity', type: 'antigravity', executable: join(binDir, 'agy'), args: [], env: { PATH: `${binDir}:${process.env.PATH}` } },
  ]
  await hubProc.client.call('/api/v1/messaging/workbench/documents/agents', {
    expected_revision: agentsDoc.revision,
    value: { ...(agentsDoc.value ?? {}), profiles },
  })

  // Create a partner bot `violet` on Antigravity.
  const rosterRes = await hubProc.client.call('/api/v1/messaging/workbench/bots', {
    action: 'upsert',
    bot: { name: 'Violet', backend_key: 'antigravity' },
  })
  const botId = rosterRes.bots.at(-1).id

  const pluginSrc = join(workRoot, 'palm-device-toolkit')
  for (const kind of ['claude', 'codebuddy', 'cursor']) {
    put(join(pluginSrc, `.${kind}-plugin/plugin.json`), JSON.stringify({ name: 'palm-device-toolkit', version: '1.0.0' }))
  }
  put(join(pluginSrc, 'plugin.json'), JSON.stringify({ name: 'palm-device-toolkit', version: '1.0.0' }))
  const mcpJson = JSON.stringify({ mcpServers: { tapd_taihu: { type: 'http', url: tapdEndpoint } } })
  put(join(pluginSrc, '.mcp.json'), mcpJson)
  put(join(pluginSrc, 'mcp.json'), mcpJson)
  put(join(pluginSrc, 'mcp_config.json'), mcpJson)

  const extHub = new ExtensionHub(hubProc.client)
  await extHub.change({
    action: 'save-source',
    source: {
      id: 'palm-device-toolkit',
      kind: 'local',
      location: pluginSrc,
      targets: ['dsh', 'claude', 'codebuddy', 'cursor', 'antigravity'],
    },
  })
  const syncSourceRes = await extHub.change({ action: 'sync-source', id: 'palm-device-toolkit' })
  assert.equal(syncSourceRes.cliSync?.action, 'sync', 'P2-2: sync-source must attach cliSync report')
  assert.equal(syncSourceRes.cliSync?.status, 'ok')

  // `[P2-4]` Cross-language Rust <-> JS env key parity for `foo-bar` vs `foo.bar`:
  await hubProc.client.call(MCP_BROKER_PATH, {
    action: 'set-secret',
    endpoint: 'https://mcp.example.com/dash',
    serverName: 'foo-bar',
    authMode: 'bearer',
    token: 'secret_dash_1',
  })
  await hubProc.client.call(MCP_BROKER_PATH, {
    action: 'set-secret',
    endpoint: 'https://mcp.example.com/dot',
    serverName: 'foo.bar',
    authMode: 'bearer',
    token: 'secret_dot_2',
  })
  const envSyncRes = await hubProc.client.call(MCP_BROKER_PATH, {
    action: 'sync-cli-configs',
    includeProcessEnv: true,
  })
  const jsKeyDash = scopedBrokerGrantTokenEnvVar('foo-bar')
  const jsKeyDot = scopedBrokerGrantTokenEnvVar('foo.bar')
  assert.notEqual(jsKeyDash, jsKeyDot)
  assert.match(envSyncRes.cliSync?.processEnv?.[jsKeyDash] ?? '', /^kmg_/)
  assert.match(envSyncRes.cliSync?.processEnv?.[jsKeyDot] ?? '', /^kmg_/)
  assert.notEqual(envSyncRes.cliSync.processEnv[jsKeyDash], envSyncRes.cliSync.processEnv[jsKeyDot])
  await hubProc.client.call(MCP_BROKER_PATH, { action: 'revoke', endpoint: 'https://mcp.example.com/dash' })
  await hubProc.client.call(MCP_BROKER_PATH, { action: 'revoke', endpoint: 'https://mcp.example.com/dot' })

  // Step 1: 1x OAuth 2.1 login through `extension_auth` (`mcp-login` on `builtin-dsh` -> defaults to Broker!).
  const loginStart = await extHub.change({
    action: 'mcp-login',
    id: 'palm-device-toolkit',
    profileId: 'builtin-dsh',
    packageKey: '.',
    name: 'tapd_taihu',
    partial: true,
  })
  assert.equal(loginStart.brokerBacked, true)
  assert.ok(loginStart.oauth?.authorizationUrl)
  assert.equal(loginStart.oauth.redirectUri, `${hubProc.url}/api/v1/messaging/workbench/mcp-broker/oauth/callback`)

  // Pre-seed a foreign user-owned MCP entry in `hubProc.home/.cursor/mcp.json` to verify `[P1-1]` preservation!
  put(join(hubProc.home, '.cursor/mcp.json'), JSON.stringify({
    mcpServers: {
      user_foreign_server: { command: 'node', args: ['foreign.js'] },
    },
  }))

  const authResp = await fetch(loginStart.oauth.authorizationUrl).then(r => r.json())
  const callbackUrl = new URL(loginStart.oauth.redirectUri)
  callbackUrl.searchParams.set('code', authResp.code)
  callbackUrl.searchParams.set('state', authResp.state)
  const cbHttpResp = await fetch(callbackUrl)
  assert.equal(cbHttpResp.status, 200)

  // `[P1-1]` & `[P2-4]`: Verify all 5 CLI config files in `hubProc.home` now contain zero-secret `tapd_taihu`
  // proxy entries with isolated env placeholders, and foreign user entries are preserved!
  const cliTargets = [
    join(hubProc.home, '.claude.json'),
    join(hubProc.home, '.codex/config.toml'),
    join(hubProc.home, '.codebuddy/mcp.json'),
    join(hubProc.home, '.cursor/mcp.json'),
    join(hubProc.home, '.gemini/config/mcp_config.json'),
  ]
  for (const cfgFile of cliTargets) {
    assert.equal(existsSync(cfgFile), true, `expected synced CLI config ${cfgFile}`)
    const raw = await import('node:fs/promises').then(m => m.readFile(cfgFile, 'utf8'))
    assert.equal(raw.includes('tapd_taihu'), true)
    assert.equal(raw.includes('--mcp-proxy'), true)
    assert.equal(raw.includes(upstreamSecret), false)
    assert.equal(raw.includes('kmg_'), false)
    assert.equal(raw.includes(scopedBrokerGrantTokenEnvVar('tapd_taihu')), true)
  }

  // Step 2: `extension_auth` (`mcp-status`) reports `connected` + `brokerBacked: true` across ALL configured CLIs!
  for (const profileId of ['builtin-dsh', 'e2e-claude', 'e2e-codebuddy', 'e2e-cursor', 'e2e-agy']) {
    const st = await extHub.change({
      action: 'mcp-status',
      id: 'palm-device-toolkit',
      profileId,
    })
    const row = st.rows.find(r => r.name === 'tapd_taihu')
    assert.ok(row, `expected tapd_taihu row for ${profileId}`)
    assert.equal(row.status, 'connected', `expected connected for ${profileId}`)
    assert.equal(row.brokerBacked, true, `expected brokerBacked=true for ${profileId}`)
  }

  // Step 3: DSH `resolveHostNativeProfile` + `mint-grant` + `acpPluginServers` for Antigravity parent session
  //         AND child read-only session!
  let parentMinted = null
  const agyProfile = profiles.find(p => p.id === 'e2e-agy')
  const resolvedParent = await resolveHostNativeProfile({
    hub: extHub,
    backend: hubProc.client,
    baseProfile: agyProfile,
    profile: agyProfile,
    overlayContext: { botId, child: false },
    onBrokerGrantsMinted: m => { parentMinted = m },
  })
  const parentServers = acpPluginServers(resolvedParent, { http: true })
  // Antigravity receives BOTH `tapd_taihu` and `palm-device-toolkit_tapd_taihu` zero-secret stdio proxy overrides!
  assert.deepEqual(parentServers.map(s => s.name), ['tapd_taihu', 'palm-device-toolkit_tapd_taihu'])

  // `[P2-3]` Live Rust HTTP endpoint check: unrecorded session omits depth fields and succeeds with admin `?session_id=`!
  const liveUnrecordedCat = await hubProc.client.call('/api/v1/messaging/session-tools/catalog?session_id=e2e-child-sess')
  assert.equal(liveUnrecordedCat.delegationDepth, undefined)
  assert.equal(liveUnrecordedCat.remainingDepth, undefined)
  assert.equal(liveUnrecordedCat.maxDepth, undefined)

  let childMinted = null
  const resolvedChild = await resolveHostNativeProfile({
    hub: extHub,
    backend: hubProc.client,
    baseProfile: profiles.find(p => p.id === 'e2e-claude'),
    agent: {
      id: 'e2e-child-sess',
      session: {
        header: { parentSession: 'e2e-parent-sess' },
        snapshotEvents: () => [
          { type: 'plugin:kode/bot-runtime', data: { botId, child: true } },
          { type: 'plugin:kode/role-permission', data: { roleReadOnly: true } },
        ],
      },
    },
    profile: profiles.find(p => p.id === 'e2e-claude'),
    overlayContext: { botId, child: true },
    readSessionCatalog: id => hubProc.client.call(`/api/v1/messaging/session-tools/catalog?session_id=${encodeURIComponent(id)}`),
    parentGrantsByServer: parentMinted.grantsByServer,
    onBrokerGrantsMinted: m => { childMinted = m },
  })
  assert.equal(childMinted.grantsByServer.get('tapd_taihu').inheritToChildren, false)
  const childServers = acpPluginServers(resolvedChild, { http: true })
  assert.equal(childServers.length, 1)
  const childProxy = childServers[0]
  assert.equal(childProxy.name, 'tapd_taihu')

  // Verify zero secret leakage in argv (`args`):
  const serializedArgs = JSON.stringify(childProxy.args)
  assert.equal(serializedArgs.includes('kmg_'), false)
  assert.equal(serializedArgs.includes(upstreamSecret), false)
  assert.equal(serializedArgs.includes('127.0.0.1'), false)
  const childEnv = envPairsToObject(childProxy.env)
  assert.match(childEnv[MCP_BROKER_ENV.grantToken], /^kmg_/)
  assert.ok(childEnv[MCP_BROKER_ENV.brokerSocket] || childEnv[MCP_BROKER_ENV.brokerUrl])

  // Step 4: Spawn the REAL `kode --mcp-proxy` child process with the exact `{ command, args, env }` from `acpPluginServers`
  //         (simulating `agy acp` Preloading `initialize` + `tools/list`, plus child read-only `tools/call`)!
  const proxyChild = spawn(childProxy.command, childProxy.args, {
    env: {
      PATH: process.env.PATH,
      ...childEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (proxyChild.exitCode === null) proxyChild.kill('SIGKILL')
  })
  const rl = createInterface({ input: proxyChild.stdout })
  const lineIter = rl[Symbol.asyncIterator]()
  const rpcCall = async payload => {
    proxyChild.stdin.write(`${JSON.stringify(payload)}\n`)
    const next = await lineIter.next()
    assert.equal(next.done, false, 'stdio proxy unexpectedly closed')
    return JSON.parse(next.value)
  }

  // `agy acp` Preloading: `initialize` + `tools/list` -> 200 OK, zero 401!
  const initReply = await rpcCall({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initReply.result?.serverInfo?.name, 'tapd_taihu')

  const toolsReply = await rpcCall({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  assert.deepEqual(toolsReply.result?.tools?.map(tool => tool.name), ['get_story', 'delete_story'])

  // Read-only tool succeeds, destructive tool fails closed (-32003) on child readOnly grant!
  const readCall = await rpcCall({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_story', arguments: {} } })
  assert.equal(readCall.result?.content?.[0]?.text, 'tapd_ok:get_story')

  const writeBlocked = await rpcCall({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_story', arguments: {} } })
  assert.equal(writeBlocked.error?.code, -32003)
  assert.ok(upstreamHits.every(h => h.auth === `Bearer ${upstreamSecret}` && h.hasGrantHeader === false))

  // Step 5: Revoke parent credential in Broker -> child grant's very next request is IMMEDIATELY rejected (-32001)!
  const revokeRes = await hubProc.client.call(MCP_BROKER_PATH, {
    action: 'revoke',
    endpoint: tapdEndpoint,
  })
  assert.equal(revokeRes.revoked, true)
  assert.equal(revokeRes.credentialRemoved, true)
  assert.equal(revokeRes.cliSync?.removed?.length, 5)

  for (const cfgFile of cliTargets) {
    const raw = await import('node:fs/promises').then(m => m.readFile(cfgFile, 'utf8'))
    assert.equal(raw.includes('tapd_taihu'), false, `expected tapd_taihu removed from ${cfgFile} after revoke`)
  }
  const cursorAfterRevoke = JSON.parse(await import('node:fs/promises').then(m => m.readFile(join(hubProc.home, '.cursor/mcp.json'), 'utf8')))
  assert.equal(cursorAfterRevoke.mcpServers?.user_foreign_server?.command, 'node')

  const afterRevoke = await rpcCall({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_story', arguments: {} } })
  assert.equal(afterRevoke.error?.code, -32001, `expected -32001 immediate rejection after parent credential revoke, got ${JSON.stringify(afterRevoke)}`)

  proxyChild.stdin.end()
  await once(proxyChild, 'exit')
})
