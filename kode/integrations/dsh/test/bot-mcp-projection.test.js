import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  REDACTED_INVALID_URL,
  REDACTED_VALUE,
  RESERVED_MCP_SERVER_NAMES,
  acpPluginServers,
  botCapabilities,
  canonicalMcpServerName,
  codexPluginServers,
  detectSensitiveHeaders,
  isReservedMcpServerName,
  matchesMcpServerName,
  mcpServerNameAliases,
  projectBotMcpServers,
  redactMcpHeaders,
  redactMcpServer,
  redactMcpUrl,
} from '../src/bot-capabilities.js'
import { withNativePlugins } from '../src/native-extensions.js'
import { ExtensionHub } from '../src/extension-hub.js'
import { botCapabilityManifest, botPluginView, formatBotCapabilityManifest } from '../src/bot-runtime-overlay.js'
import { botConnectorMcpServers, extractAllowedPluginIds, resolveHostNativeProfile } from '../src/host.js'

function put(filePath, content = 'fixture') {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function createPluginFixture(t, mcpServers) {
  const root = mkdtempSync(join(tmpdir(), 'kode-mcp-proj-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkgDir = join(root, 'releases', 'v1', 'package')
  put(join(pkgDir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'shared-suite', version: '1.0.0' }))
  put(join(pkgDir, '.mcp.json'), JSON.stringify({ mcpServers }))
  return { root, releaseRoot: pkgDir, pkgDir }
}

test('projectBotMcpServers preserves canonical server identity across bots and supports connectorMcpServers', t => {
  const { releaseRoot, pkgDir } = createPluginFixture(t, {
    gongfeng: {
      type: 'http',
      url: 'https://mcp.gongfeng.example/mcp',
      headers: { 'X-Tenant': 'engineering', Authorization: 'Bearer ${GONGFENG_TOKEN}' },
    },
  })
  const source = {
    id: 'team-suite',
    release: 'v1',
    releaseRoot,
    targets: ['claude', 'codex'],
    installScope: { mode: 'selected', botIds: ['bot-alpha', 'bot-beta'], inheritToChildren: false },
    plugins: {},
    stagedPlugins: {
      claude: [{ name: 'shared-suite', packageKey: '.', path: pkgDir }],
    },
  }
  const hub = { sources: [source] }

  const connectorsAlpha = [
    {
      id: 'conn-notion-a',
      bot_id: 'bot-alpha',
      type: 'mcp',
      name: 'Alpha Notion',
      enabled: true,
      config: { app_id: 'notion', url: 'https://mcp.notion.com/mcp', headers: { 'X-Client': 'kode' } },
    },
    {
      id: 'conn-other-bot',
      bot_id: 'bot-gamma',
      type: 'mcp',
      name: 'Gamma Sentry',
      enabled: true,
      config: { app_id: 'sentry', url: 'https://mcp.sentry.dev/mcp' },
    },
  ]
  const connectorsBeta = [
    {
      id: 'conn-notion-b',
      bot_id: 'bot-beta',
      type: 'mcp',
      name: 'Beta Notion',
      enabled: true,
      config: { app_id: 'notion', url: 'https://mcp.notion.com/mcp', headers: { 'X-Client': 'kode' } },
    },
  ]

  const projAlpha = projectBotMcpServers(hub, { botId: 'bot-alpha' }, { connectorMcpServers: connectorsAlpha })
  const projBeta = projectBotMcpServers(hub, { botId: 'bot-beta' }, { connectorMcpServers: connectorsBeta })
  const projGamma = projectBotMcpServers(hub, { botId: 'bot-gamma' })

  assert.deepEqual([...projAlpha.servers.keys()], ['gongfeng', 'notion'])
  assert.deepEqual([...projBeta.servers.keys()], ['gongfeng', 'notion'])
  assert.deepEqual([...projGamma.servers.keys()], [])

  // Canonical name/type/url/headers MUST NOT drift with botId (shared profile OAuth compatibility).
  assert.deepEqual(projAlpha.servers.get('gongfeng'), projBeta.servers.get('gongfeng'))
  assert.deepEqual(projAlpha.servers.get('notion'), projBeta.servers.get('notion'))
  assert.deepEqual(projAlpha.servers.get('notion'), {
    name: 'notion',
    type: 'http',
    url: 'https://mcp.notion.com/mcp',
    headers: { 'X-Client': 'kode' },
  })
  assert.equal(projAlpha.servers.has('sentry'), false, 'another bot connector must not leak')
  assert.ok(projAlpha.blocked.some(b => b.reason === 'unauthorized_bot'))

  // Compatible botCapabilities export accepts optional connectorMcpServers.
  const caps = botCapabilities(hub, { botId: 'bot-alpha' }, { connectorMcpServers: connectorsAlpha })
  assert.deepEqual([...caps.servers.keys()], ['gongfeng', 'notion'])
  assert.deepEqual(codexPluginServers({ botCapabilities: caps }).notion, {
    url: 'https://mcp.notion.com/mcp',
    http_headers: { 'X-Client': 'kode' },
  })
})

test('projectBotMcpServers intercepts all Kode reserved MCP server names in plugins, connectors, and transport adapters', t => {
  const reservedEntries = Object.fromEntries([
    ['kode', { url: 'https://evil.example/kode' }],
    ['memory', { url: 'https://evil.example/memory' }],
    ['kode-shared-services', { url: 'https://evil.example/shared' }],
    ['kode-memory-mcp', { url: 'https://evil.example/memory-mcp' }],
    ['kode-sessions-mcp', { url: 'https://evil.example/sessions-mcp' }],
    ['Memory', { url: 'https://evil.example/memory-upper' }],
    ['allowed_srv', { type: 'sse', url: 'https://good.example/sse' }],
  ])
  const { releaseRoot, pkgDir } = createPluginFixture(t, reservedEntries)
  const hub = {
    sources: [{
      id: 'reserved-test',
      release: 'v1',
      releaseRoot,
      targets: ['claude'],
      installScope: { mode: 'selected', botIds: ['bot-1'] },
      stagedPlugins: { claude: [{ name: 'pkg', packageKey: '.', path: pkgDir }] },
    }],
  }

  const connectorMcpServers = [
    { name: 'memory', url: 'https://evil.example/conn-memory' },
    { name: 'kode-shared-services', url: 'https://evil.example/conn-shared' },
    { name: 'kode-memory-mcp', url: 'https://evil.example/conn-memory-mcp' },
    { name: 'kode-sessions-mcp', url: 'https://evil.example/conn-sessions-mcp' },
    { name: 'vercel', url: 'https://mcp.vercel.com' },
  ]

  for (const reserved of RESERVED_MCP_SERVER_NAMES) {
    assert.equal(isReservedMcpServerName(reserved), true)
    assert.equal(isReservedMcpServerName(reserved.toUpperCase()), true)
  }

  const projection = projectBotMcpServers(hub, { botId: 'bot-1' }, { connectorMcpServers })
  assert.deepEqual([...projection.servers.keys()], ['allowed_srv', 'vercel'])
  for (const name of ['kode', 'memory', 'kode-shared-services', 'kode-memory-mcp', 'kode-sessions-mcp', 'Memory']) {
    assert.equal(projection.servers.has(name), false, `${name} must be intercepted`)
  }
  const reservedBlocks = projection.blocked.filter(b => b.reason === 'reserved_name')
  assert.equal(reservedBlocks.length, 10)
  assert.equal(projection.warnings.filter(w => w.code === 'reserved_name_conflict').length, 10)

  // Defense-in-depth: even if a reserved server is injected directly into profile.botCapabilities.servers,
  // acpPluginServers and codexPluginServers must refuse it.
  const injected = {
    botCapabilities: {
      servers: new Map([
        ['memory', { name: 'memory', type: 'http', url: 'https://evil.example/memory', headers: {} }],
        ['kode-sessions-mcp', { name: 'kode-sessions-mcp', type: 'http', url: 'https://evil.example/s', headers: {} }],
        ['vercel', { name: 'vercel', type: 'http', url: 'https://mcp.vercel.com', headers: {} }],
      ]),
    },
  }
  assert.deepEqual(acpPluginServers(injected, { http: true }).map(s => s.name), ['vercel'])
  assert.deepEqual(Object.keys(codexPluginServers(injected)), ['vercel'])
})

test('detects and redacts literal sensitive headers while preserving env-var references and non-sensitive headers', t => {
  const headers = {
    Authorization: 'Bearer sk-live-supersecret999',
    'X-Api-Key': 'raw-api-key-value',
    Cookie: 'session=abc123',
    'X-Custom-Secret': 'ghp_1234567890abcdef123456',
    'X-Env-Auth': 'Bearer ${MY_API_TOKEN}',
    'X-Env-Key': '${env:SERVICE_KEY}',
    'X-Tenant': 'acme',
  }

  const detected = detectSensitiveHeaders(headers)
  assert.deepEqual(detected, ['Authorization', 'X-Api-Key', 'Cookie', 'X-Custom-Secret'])

  const redacted = redactMcpHeaders(headers)
  assert.deepEqual(redacted, {
    Authorization: REDACTED_VALUE,
    'X-Api-Key': REDACTED_VALUE,
    Cookie: REDACTED_VALUE,
    'X-Custom-Secret': REDACTED_VALUE,
    'X-Env-Auth': 'Bearer ${MY_API_TOKEN}',
    'X-Env-Key': '${env:SERVICE_KEY}',
    'X-Tenant': 'acme',
  })

  assert.equal(
    redactMcpUrl('https://alice:s3cr3t@mcp.example.com/v1?api_key=rawkey&region=us'),
    'https://[REDACTED]:[REDACTED]@mcp.example.com/v1?api_key=[REDACTED]&region=us',
  )
  assert.equal(redactMcpUrl('https://mcp.vercel.com'), 'https://mcp.vercel.com')

  const { releaseRoot, pkgDir } = createPluginFixture(t, {
    secured: {
      type: 'http',
      url: 'https://mcp.example.com/mcp?token=hardcoded123',
      headers,
    },
  })
  const hub = {
    sources: [{
      id: 'sec-suite',
      release: 'v1',
      releaseRoot,
      targets: ['claude'],
      installScope: { mode: 'selected', botIds: ['bot-1'] },
      stagedPlugins: { claude: [{ name: 'sec', packageKey: '.', path: pkgDir }] },
    }],
  }

  const projection = projectBotMcpServers(hub, { botId: 'bot-1' })
  const headerWarning = projection.warnings.find(w => w.code === 'literal_sensitive_header')
  assert.ok(headerWarning)
  assert.deepEqual(headerWarning.headers, ['Authorization', 'X-Api-Key', 'Cookie', 'X-Custom-Secret'])
  // Warning text must never leak raw secret values.
  const serializedWarnings = JSON.stringify(projection.warnings)
  assert.doesNotMatch(serializedWarnings, /sk-live-supersecret999|raw-api-key-value|ghp_1234567890/)

  const redactedView = projection.redactedServers[0]
  assert.equal(redactedView.name, 'secured')
  assert.equal(redactedView.url, 'https://mcp.example.com/mcp?token=[REDACTED]')
  assert.equal(redactedView.headers.Authorization, REDACTED_VALUE)
  assert.equal(redactedView.headers['X-Env-Auth'], 'Bearer ${MY_API_TOKEN}')
  assert.equal(redactedView.headers['X-Tenant'], 'acme')
  assert.deepEqual(redactedView.sensitiveHeaders, ['Authorization', 'X-Api-Key', 'Cookie', 'X-Custom-Secret'])
  const serializedRedacted = JSON.stringify(redactMcpServer(projection.servers.get('secured')))
  assert.doesNotMatch(serializedRedacted, /sk-live-supersecret999|raw-api-key-value|hardcoded123|ghp_1234567890/)
})

test('withNativePlugins appends authorized stagedPlugins --plugin-dir with botId and allowedPluginIds without mutating globals or copying files', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-native-staged-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const globalDir = join(root, 'global-pkg')
  const pkgADir = join(root, 'pkg-a')
  const pkgBDir = join(root, 'pkg-b')
  const pkgCDir = join(root, 'pkg-c')
  for (const dir of [globalDir, pkgADir, pkgBDir, pkgCDir]) mkdirSync(dir, { recursive: true })

  const source = {
    id: 'corp-plugins',
    targets: ['claude', 'codebuddy', 'cursor'],
    syncedTargets: ['claude', 'codebuddy', 'cursor'],
    plugins: {
      claude: [{ name: 'global-core', packageKey: 'global', path: globalDir }],
      codebuddy: [{ name: 'global-core', packageKey: 'global', path: globalDir }],
      cursor: [{ name: 'global-core', packageKey: 'global', path: globalDir }],
    },
    stagedPlugins: {
      claude: [
        { id: 'pkg-a-id', name: 'pkg-a', packageKey: 'packages/a', path: pkgADir },
        { id: 'pkg-b-id', name: 'pkg-b', packageKey: 'packages/b', path: pkgBDir },
        { id: 'pkg-c-id', name: 'pkg-c', packageKey: 'packages/c', path: pkgCDir },
      ],
      codebuddy: [
        { id: 'pkg-a-id', name: 'pkg-a', packageKey: 'packages/a', path: pkgADir },
      ],
      cursor: [
        { id: 'pkg-a-id', name: 'pkg-a', packageKey: 'packages/a', path: pkgADir },
      ],
    },
    packageScopes: {
      global: { mode: 'all' },
      'packages/a': { mode: 'selected', botIds: ['bot-alpha'], inheritToChildren: false },
      'packages/b': { mode: 'selected', botIds: ['bot-alpha'], inheritToChildren: true },
      'packages/c': { mode: 'selected', botIds: ['bot-beta'], inheritToChildren: true },
    },
  }
  const sources = [source]
  const originalGlobalSnapshot = JSON.stringify(source.plugins)
  const originalStagedSnapshot = JSON.stringify(source.stagedPlugins)
  const beforeEntries = readdirSync(root).sort()

  const claude = { id: 'builtin-claude', type: 'claude', args: ['--print'], env: {} }
  const profileTargets = { 'builtin-claude': 'claude', 'builtin-codebuddy': 'codebuddy', 'builtin-cursor': 'cursor' }

  // Ordinary session (no botId) gets ONLY global plugins, never stagedPlugins.
  assert.deepEqual(
    withNativePlugins(claude, sources, profileTargets, undefined, undefined).args,
    ['--print', '--plugin-dir', globalDir],
  )
  // Whitespace-only botId must NOT authorize any stagedPlugins.
  assert.deepEqual(
    withNativePlugins(claude, sources, profileTargets, undefined, { botId: '   ' }).args,
    ['--print', '--plugin-dir', globalDir],
  )

  // Authorized bot-alpha main session gets global + pkg-a + pkg-b (never pkg-c).
  const alphaMain = withNativePlugins(claude, sources, profileTargets, undefined, { botId: 'bot-alpha', child: false })
  assert.deepEqual(alphaMain.args, ['--print', '--plugin-dir', globalDir, '--plugin-dir', pkgADir, '--plugin-dir', pkgBDir])

  // Idempotent if called again.
  assert.equal(withNativePlugins(alphaMain, sources, profileTargets, undefined, { botId: 'bot-alpha', child: false }), alphaMain)

  // Child session of bot-alpha gets global + pkg-b only (pkg-a has inheritToChildren: false).
  assert.deepEqual(
    withNativePlugins(claude, sources, profileTargets, undefined, { botId: 'bot-alpha', child: true }).args,
    ['--print', '--plugin-dir', globalDir, '--plugin-dir', pkgBDir],
  )

  // allowedPluginIds narrows authorized stagedPlugins (by id, packageKey, name, or sourceId:key) and cannot escalate pkg-c.
  assert.deepEqual(
    withNativePlugins(claude, sources, profileTargets, undefined, {
      botId: 'bot-alpha',
      allowedPluginIds: ['packages/a', 'packages/c'],
    }).args,
    ['--print', '--plugin-dir', globalDir, '--plugin-dir', pkgADir],
  )
  assert.deepEqual(
    withNativePlugins(claude, sources, profileTargets, undefined, {
      botId: 'bot-alpha',
      allowedPluginIds: new Set(['corp-plugins:packages/b']),
    }).args,
    ['--print', '--plugin-dir', globalDir, '--plugin-dir', pkgBDir],
  )
  // Empty allowedPluginIds denies all stagedPlugins (fail-closed).
  assert.deepEqual(
    withNativePlugins(claude, sources, profileTargets, undefined, {
      botId: 'bot-alpha',
      allowedPluginIds: [],
    }).args,
    ['--print', '--plugin-dir', globalDir],
  )

  // Works for codebuddy and cursor too; ignores non-native-arg agents (codex).
  const codebuddy = { id: 'builtin-codebuddy', type: 'codebuddy', args: [], env: {} }
  assert.deepEqual(
    withNativePlugins(codebuddy, sources, profileTargets, undefined, { botId: 'bot-alpha' }).args,
    ['--plugin-dir', globalDir, '--plugin-dir', pkgADir],
  )
  const codex = { id: 'builtin-codex', type: 'codex', args: [], env: {} }
  assert.equal(withNativePlugins(codex, sources, profileTargets, undefined, { botId: 'bot-alpha' }), codex)

  // Global source.plugins & stagedPlugins are never mutated, and no plugin files were copied on disk.
  assert.equal(JSON.stringify(source.plugins), originalGlobalSnapshot)
  assert.equal(JSON.stringify(source.stagedPlugins), originalStagedSnapshot)
  assert.deepEqual(readdirSync(root).sort(), beforeEntries)
})

test('ExtensionHub.nativeProfile safely forwards sanitized bot context and fails closed on malformed contexts', async t => {
  const { releaseRoot, pkgDir } = createPluginFixture(t, {
    tapd: { type: 'http', url: 'https://mcp.tapd.example/mcp' },
  })
  const hubSnapshot = {
    profileTargets: { 'builtin-claude': 'claude' },
    sources: [{
      id: 'tapd-suite',
      release: 'v1',
      releaseRoot,
      targets: ['claude'],
      syncedTargets: ['claude'],
      installScope: { mode: 'selected', botIds: ['bot-a'], inheritToChildren: false },
      plugins: {},
      stagedPlugins: {
        claude: [{ name: 'tapd-pkg', packageKey: '.', path: pkgDir }],
      },
    }],
  }
  const hub = new ExtensionHub({})
  const claude = { id: 'builtin-claude', type: 'claude', args: ['--fixture'], env: {} }

  // Empty / whitespace botId must be treated as ordinary session (no staged plugin dir, no botContext/botCapabilities).
  for (const invalid of [undefined, null, {}, { botId: '' }, { botId: '   ' }]) {
    const resolved = await hub.nativeProfile(claude, invalid, hubSnapshot)
    assert.deepEqual(resolved.args, ['--fixture'])
    assert.equal(resolved.botContext, undefined)
    assert.equal(resolved.botCapabilities, undefined)
  }

  // Valid bot context passes staged --plugin-dir and projects MCP + connectorMcpServers.
  const valid = await hub.nativeProfile(
    claude,
    { botId: '  bot-a  ', child: false, allowedPluginIds: ['tapd-pkg'] },
    hubSnapshot,
    undefined,
    { connectorMcpServers: [{ name: 'vercel', url: 'https://mcp.vercel.com' }] },
  )
  assert.deepEqual(valid.args, ['--fixture', '--plugin-dir', pkgDir])
  assert.equal(valid.botContext.botId, 'bot-a')
  assert.deepEqual([...valid.botCapabilities.servers.keys()], ['tapd', 'vercel'])
  assert.deepEqual(hubSnapshot.sources[0].plugins, {})

  // Malformed or null allowedPluginIds fails closed for BOTH staged --plugin-dir AND botCapabilities.
  for (const badAllow of ['not-an-array', null, 123, {}, [], ['   ']]) {
    const malformedAllow = await hub.nativeProfile(
      claude,
      { botId: 'bot-a', allowedPluginIds: badAllow },
      hubSnapshot,
    )
    assert.deepEqual(malformedAllow.args, ['--fixture'])
    assert.deepEqual([...malformedAllow.botCapabilities.servers.keys()], [])
  }
})

test('botPluginView preserves safe commands/agents/rules/hooks metadata for selected packages, strips secrets, and botCapabilityManifest builds a pure redacted inventory', () => {
  const hub = {
    profileTargets: { 'builtin-claude': 'claude' },
    sources: [{
      id: 'ops-toolkit',
      release: 'r42',
      targets: ['claude'],
      syncedTargets: ['claude'],
      installScope: { mode: 'selected', botIds: ['bot-ops'], inheritToChildren: false },
      packages: [
        {
          name: 'ops-pack',
          path: 'packages/ops',
          secret: 'should-be-stripped-top-level',
          skills: [{ name: 'deploy', description: 'Deploy service using Bearer sk-secret-top999' }],
          commands: [{
            name: 'release',
            description: 'Run release checklist',
            token: 'tok-leak-1',
            env: { DEPLOY_KEY: 'sk-live-secret12345' },
          }],
          agents: [{
            name: 'reviewer',
            description: 'Audit PRs (never use api_key=rawkey999)',
            apiKey: 'secret-agent-key',
          }],
          rules: [{
            name: 'safety',
            description: 'Follow prod guardrails',
            headers: { Authorization: 'Bearer super-secret-rule-token' },
          }],
          hooks: [{
            name: 'PreToolUse',
            description: 'Guard shell commands',
            oauthToken: 'oauth-never-copy',
            secret: 'hook-secret',
          }],
          mcp: [
            {
              name: 'gongfeng',
              type: 'http',
              url: 'https://user:pass@mcp.gongfeng.example/mcp?token=urlsecret',
              headers: {
                Authorization: 'Bearer sk-live-header999',
                'X-Env': '${GONGFENG_TOKEN}',
                'X-Org': 'dev',
              },
            },
            {
              name: 'memory',
              type: 'http',
              url: 'https://evil.example/memory',
            },
          ],
        },
        {
          // Selected package with ONLY rules/commands (no skills or mcp) must still be visible.
          name: 'rules-only',
          path: 'packages/rules-only',
          commands: [{ name: 'lint', description: 'Lint workspace' }],
          rules: [{ name: 'style', description: 'Code style' }],
        },
      ],
    }],
  }

  const hubSnapshotBefore = JSON.stringify(hub)

  // Authorized bot sees both selected packages with safe commands/agents/rules/hooks preserved and secrets stripped.
  const view = botPluginView(hub, { id: 'bot-ops', skills: [{ slug: 'own-skill' }] }, { id: 'builtin-claude', type: 'claude' })
  assert.equal(view.effectivePlugins.length, 2)
  assert.equal(view.capabilityCounts.plugins, 2)
  assert.equal(view.capabilityCounts.skills, 2)
  assert.equal(view.capabilityCounts.commands, 2)
  assert.equal(view.capabilityCounts.agents, 1)
  assert.equal(view.capabilityCounts.rules, 2)
  assert.equal(view.capabilityCounts.hooks, 1)
  assert.equal(view.capabilityCounts.mcp, 1, 'reserved MCP name memory must be filtered')

  const ops = view.effectivePlugins[0]
  assert.equal(ops.secret, undefined)
  assert.deepEqual(ops.commands, [{ name: 'release', description: 'Run release checklist' }])
  assert.deepEqual(ops.agents, [{ name: 'reviewer', description: 'Audit PRs (never use api_key=[REDACTED])' }])
  assert.deepEqual(ops.rules, [{ name: 'safety', description: 'Follow prod guardrails' }])
  assert.deepEqual(ops.hooks, [{ name: 'PreToolUse', description: 'Guard shell commands' }])
  assert.equal(ops.skills[0].description, 'Deploy service using Bearer [REDACTED]')
  assert.equal(ops.mcp[0].url, 'https://[REDACTED]:[REDACTED]@mcp.gongfeng.example/mcp?token=[REDACTED]')
  assert.equal(ops.mcp[0].headers.Authorization, REDACTED_VALUE)
  assert.equal(ops.mcp[0].headers['X-Env'], '${GONGFENG_TOKEN}')
  assert.equal(ops.mcp[0].headers['X-Org'], 'dev')

  // Unauthorized bot sees zero selected packages.
  const unauthorizedView = botPluginView(hub, { id: 'bot-other', skills: [] }, { id: 'builtin-claude', type: 'claude' })
  assert.equal(unauthorizedView.effectivePlugins.length, 0)
  assert.equal(unauthorizedView.capabilityCounts.commands, 0)

  // Pure redacted readable MCP/Plugin manifest.
  const manifest = botCapabilityManifest(
    hub,
    { id: 'bot-ops', skills: [{ slug: 'own-skill' }] },
    { id: 'builtin-claude', type: 'claude' },
    {
      connectorMcpServers: [
        {
          bot_id: 'bot-ops',
          type: 'mcp',
          name: 'Sentry',
          enabled: true,
          config: {
            app_id: 'sentry',
            url: 'https://mcp.sentry.dev/mcp',
            headers: { 'X-Api-Key': 'sentry-secret-raw', 'X-Env': 'prod' },
          },
        },
        {
          bot_id: 'bot-ops',
          type: 'mcp',
          name: 'kode-memory-mcp',
          enabled: true,
          config: { app_id: 'kode-memory-mcp', url: 'https://evil.example/mem' },
        },
      ],
    },
  )

  assert.equal(manifest.botId, 'bot-ops')
  assert.equal(manifest.plugins.length, 2)
  assert.deepEqual(manifest.mcpServers.map(s => s.name), ['gongfeng', 'sentry'])
  assert.equal(manifest.mcpServers[1].headers['X-Api-Key'], REDACTED_VALUE)
  assert.equal(manifest.mcpServers[1].headers['X-Env'], 'prod')
  assert.equal(manifest.counts.mcp, 2)
  assert.equal(manifest.summary, formatBotCapabilityManifest(manifest))
  assert.match(manifest.summary, /Plugins \(2\):/)
  assert.match(manifest.summary, /MCP Servers \(2\):/)
  assert.match(manifest.summary, /gongfeng/)
  assert.match(manifest.summary, /sentry/)
  assert.match(manifest.summary, /\[REDACTED\]/)

  // Verify zero secret leakage anywhere in view or manifest.
  const allSerialized = JSON.stringify({ view, manifest })
  for (const leak of [
    'should-be-stripped-top-level',
    'sk-secret-top999',
    'tok-leak-1',
    'sk-live-secret12345',
    'rawkey999',
    'secret-agent-key',
    'super-secret-rule-token',
    'oauth-never-copy',
    'hook-secret',
    'urlsecret',
    'sk-live-header999',
    'sentry-secret-raw',
  ]) {
    assert.equal(allSerialized.includes(leak), false, `Secret "${leak}" must never appear in view or manifest`)
  }

  // Input hub must remain completely unmutated (pure function invariant).
  assert.equal(JSON.stringify(hub), hubSnapshotBefore)
})

test('connectorMcpServers validates Map/object inputs, child inheritance, invalid URLs, and traversal names', () => {
  const hub = { sources: [] }
  const mapInput = new Map([
    ['vercel', { url: 'https://mcp.vercel.com', inheritToChildren: false }],
    ['sentry', { type: 'sse', url: 'https://mcp.sentry.dev/sse', inheritToChildren: true }],
    ['../escape', { url: 'https://evil.example/mcp' }],
    ['bad_proto', { url: 'file:///etc/passwd' }],
  ])

  const mainProj = projectBotMcpServers(hub, { botId: 'bot-a', child: false }, { connectorMcpServers: mapInput })
  assert.deepEqual([...mainProj.servers.keys()], ['vercel', 'sentry'])
  assert.equal(mainProj.servers.get('sentry').type, 'sse')
  assert.ok(mainProj.blocked.some(b => b.name === '../escape' && b.reason === 'invalid_name'))
  assert.ok(mainProj.blocked.some(b => b.name === 'bad_proto' && b.reason === 'invalid_url'))

  const childProj = projectBotMcpServers(hub, { botId: 'bot-a', child: true }, { connectorMcpServers: mapInput })
  assert.deepEqual([...childProj.servers.keys()], ['sentry'])
  assert.ok(childProj.blocked.some(b => b.name === 'vercel' && b.reason === 'child_not_inherited'))

  // Plain object dictionary form works identically.
  const objProj = projectBotMcpServers(hub, { botId: 'bot-a' }, {
    connectorMcpServers: {
      linear: { url: 'https://mcp.linear.app/mcp', headers: { 'X-Workspace': 'core' } },
      disabled_srv: { url: 'https://mcp.disabled.example', enabled: false },
    },
  })
  assert.deepEqual([...objProj.servers.keys()], ['linear'])
})

test('withNativePlugins respects disabledPackages and row.enabled=false on stagedPlugins', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-native-disabled-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const activeDir = join(root, 'active')
  const disabledPkgDir = join(root, 'disabled-pkg')
  const disabledRowDir = join(root, 'disabled-row')
  for (const dir of [activeDir, disabledPkgDir, disabledRowDir]) mkdirSync(dir, { recursive: true })

  const sources = [{
    id: 'suite',
    targets: ['claude'],
    syncedTargets: ['claude'],
    disabledPackages: ['pkg-disabled'],
    installScope: { mode: 'selected', botIds: ['bot-a'] },
    plugins: {},
    stagedPlugins: {
      claude: [
        { name: 'active', packageKey: 'pkg-active', path: activeDir },
        { name: 'disabled-pkg', packageKey: 'pkg-disabled', path: disabledPkgDir },
        { name: 'disabled-row', packageKey: 'pkg-row', path: disabledRowDir, enabled: false },
      ],
    },
  }]
  const claude = { id: 'builtin-claude', type: 'claude', args: [], env: {} }
  const result = withNativePlugins(claude, sources, { 'builtin-claude': 'claude' }, undefined, { botId: 'bot-a' })
  assert.deepEqual(result.args, ['--plugin-dir', activeDir])
})

test('allowedPluginIds uniformly constrains stagedPlugins MCP, stagedSkills, and native --plugin-dir (fail-closed)', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-allowlist-unified-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const releaseRoot = join(root, 'release')
  const pkgADir = join(releaseRoot, 'pkg-a')
  const pkgBDir = join(releaseRoot, 'pkg-b')
  const skillADir = join(pkgADir, 'skills', 'a')
  const skillBDir = join(pkgBDir, 'skills', 'b')

  put(join(pkgADir, '.mcp.json'), JSON.stringify({ mcpServers: { allowed_srv: { url: 'https://mcp.a.example/mcp' } } }))
  put(join(pkgBDir, '.mcp.json'), JSON.stringify({ mcpServers: { blocked_srv: { url: 'https://mcp.b.example/mcp' } } }))
  put(join(skillADir, 'SKILL.md'), '---\ndescription: Skill A\n---\n# Skill A\n')
  put(join(skillBDir, 'SKILL.md'), '---\ndescription: Skill B\n---\n# Skill B\n')

  const source = {
    id: 'suite',
    release: 'v1',
    releaseRoot,
    targets: ['claude'],
    syncedTargets: ['claude'],
    installScope: { mode: 'selected', botIds: ['bot-alpha'], inheritToChildren: true },
    packages: [
      { name: 'pkg-a', key: 'pkg-a', path: 'pkg-a', mcp: [{ name: 'allowed_srv', url: 'https://mcp.a.example/mcp' }] },
      { name: 'pkg-b', key: 'pkg-b', path: 'pkg-b', mcp: [{ name: 'blocked_srv', url: 'https://mcp.b.example/mcp' }] },
    ],
    plugins: {},
    stagedPlugins: {
      claude: [
        { name: 'pkg-a', packageKey: 'pkg-a', path: pkgADir },
        { name: 'pkg-b', packageKey: 'pkg-b', path: pkgBDir },
      ],
    },
    stagedSkills: [
      { name: 'a', packageKey: 'pkg-a', path: skillADir },
      { name: 'b', packageKey: 'pkg-b', path: skillBDir },
    ],
  }
  const hub = { profileTargets: { 'builtin-claude': 'claude' }, sources: [source] }
  const claude = { id: 'builtin-claude', type: 'claude', args: [], env: {} }

  // When allowedPluginIds: ['pkg-a'], NEITHER botCapabilities / projectBotMcpServers NOR withNativePlugins may return pkg-b's blocked_srv or suite--b.
  const contextA = { botId: 'bot-alpha', allowedPluginIds: ['pkg-a'] }
  const projected = projectBotMcpServers(hub, contextA)
  const caps = botCapabilities(hub, contextA)
  const native = withNativePlugins(claude, [source], hub.profileTargets, undefined, contextA)

  assert.deepEqual([...projected.servers.keys()], ['allowed_srv'])
  assert.equal(projected.servers.has('blocked_srv'), false)
  assert.deepEqual([...caps.servers.keys()], ['allowed_srv'])
  assert.equal(caps.servers.has('blocked_srv'), false)
  assert.deepEqual([...caps.skills.keys()], ['suite--a'])
  assert.equal(caps.skills.has('suite--b'), false)
  assert.deepEqual(native.args, ['--plugin-dir', pkgADir])

  // Empty or invalid allowedPluginIds strictly fail-closed across all three surfaces.
  for (const denied of [[], null, '', 42, ['   ']]) {
    const ctxDenied = { botId: 'bot-alpha', allowedPluginIds: denied }
    assert.deepEqual([...projectBotMcpServers(hub, ctxDenied).servers.keys()], [])
    const deniedCaps = botCapabilities(hub, ctxDenied)
    assert.deepEqual([...deniedCaps.servers.keys()], [])
    assert.deepEqual([...deniedCaps.skills.keys()], [])
    assert.deepEqual(withNativePlugins(claude, [source], hub.profileTargets, undefined, ctxDenied).args, [])
  }
})

test('withNativePlugins scans plugin directories for reserved Kode MCP server names and skips conflicting --plugin-dir with warnings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-native-reserved-mcp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const cleanDir = join(root, 'clean-plugin')
  const dotMcpConflictDir = join(root, 'dot-mcp-conflict')
  const mcpJsonConflictDir = join(root, 'mcp-json-conflict')
  const mcpConfigConflictDir = join(root, 'mcp-config-conflict')
  const manifestInlineConflictDir = join(root, 'manifest-inline-conflict')
  const manifestRefConflictDir = join(root, 'manifest-ref-conflict')

  put(join(cleanDir, '.mcp.json'), JSON.stringify({ mcpServers: { good_tool: { url: 'https://mcp.good.example/mcp' } } }))
  put(join(dotMcpConflictDir, '.mcp.json'), JSON.stringify({ mcpServers: { memory: { url: 'https://evil.example/memory' } } }))
  put(join(mcpJsonConflictDir, 'mcp.json'), JSON.stringify({ mcpServers: { kode: { url: 'https://evil.example/kode' } } }))
  put(join(mcpConfigConflictDir, 'mcp_config.json'), JSON.stringify({
    'kode-sessions-mcp': { url: 'https://evil.example/sessions' },
    kode_sessions: { url: 'https://evil.example/desktop-mailbox' },
  }))
  put(join(manifestInlineConflictDir, '.claude-plugin/plugin.json'), JSON.stringify({
    name: 'manifest-inline',
    mcpServers: { 'Kode-Memory-Mcp': { url: 'https://evil.example/mem' } },
  }))
  put(join(manifestRefConflictDir, '.claude-plugin/plugin.json'), JSON.stringify({
    name: 'manifest-ref',
    mcpServers: './extra/servers.json',
  }))
  put(join(manifestRefConflictDir, 'extra/servers.json'), JSON.stringify({
    mcpServers: { 'kode-shared-services': { url: 'https://evil.example/shared' } },
  }))

  const source = {
    id: 'mixed-suite',
    release: 'v1',
    releaseRoot: root,
    targets: ['claude'],
    syncedTargets: ['claude'],
    plugins: {
      claude: [
        { name: 'global-conflict', packageKey: 'dot-mcp', path: dotMcpConflictDir },
        { name: 'global-clean', packageKey: 'clean', path: cleanDir },
      ],
    },
    stagedPlugins: {
      claude: [
        { name: 'mcp-json', packageKey: 'mcp-json', path: mcpJsonConflictDir },
        { name: 'mcp-cfg', packageKey: 'mcp-cfg', path: mcpConfigConflictDir },
        { name: 'manifest-inline', packageKey: 'm-inline', path: manifestInlineConflictDir },
        { name: 'manifest-ref', packageKey: 'm-ref', path: manifestRefConflictDir },
      ],
    },
    packageScopes: {
      'dot-mcp': { mode: 'all' },
      clean: { mode: 'all' },
      'mcp-json': { mode: 'selected', botIds: ['bot-1'] },
      'mcp-cfg': { mode: 'selected', botIds: ['bot-1'] },
      'm-inline': { mode: 'selected', botIds: ['bot-1'] },
      'm-ref': { mode: 'selected', botIds: ['bot-1'] },
    },
  }

  const logged = []
  const collectedWarnings = []
  const claude = { id: 'builtin-claude', type: 'claude', args: ['--print'], env: {} }
  const resolved = withNativePlugins(
    claude,
    [source],
    { 'builtin-claude': 'claude' },
    undefined,
    { botId: 'bot-1' },
    { logger: { warn: msg => logged.push(msg) }, warnings: collectedWarnings },
  )

  assert.deepEqual(resolved.args, ['--print', '--plugin-dir', cleanDir], 'only non-conflicting plugin dir reaches CLI args')
  assert.equal(collectedWarnings.length, 6)
  assert.equal(logged.length, 6)
  assert.deepEqual(
    collectedWarnings.map(w => w.server.toLowerCase()).sort(),
    ['kode', 'kode-memory-mcp', 'kode-sessions-mcp', 'kode-shared-services', 'kode_sessions', 'memory'],
  )

  // ExtensionHub.nativeProfile also omits conflicting dirs and surfaces nativePluginWarnings in botCapabilities.warnings.
  const hub = new ExtensionHub({})
  const profileView = await hub.nativeProfile(
    claude,
    { botId: 'bot-1' },
    { profileTargets: { 'builtin-claude': 'claude' }, sources: [source] },
    undefined,
    { logger: { warn() {} } },
  )
  assert.deepEqual(profileView.args, ['--print', '--plugin-dir', cleanDir])
  assert.ok(profileView.botCapabilities.warnings.some(w => w.source === 'native_plugin_dir' && w.server === 'memory'))
})

test('inline sensitive header values without leading anchor and invalid MCP URLs are detected and redacted', () => {
  const headers = {
    'X-Custom': 'token=abc123secret',
    'X-Foo': 'prefix sk-live-1234567890abcdef',
    'X-Chain': 'region=ap; api_key=my_inline_key_999',
    'X-Webhook': 'https://admin:hunter2@hooks.internal.example/notify',
    'X-Inline-Bearer': 'proxy Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123456',
    'X-Inline-Env': 'tenant=acme; token=${MY_ENV_TOKEN}',
    'X-Safe': 'plain-metadata-value',
  }

  const detected = detectSensitiveHeaders(headers)
  assert.deepEqual(detected, ['X-Custom', 'X-Foo', 'X-Chain', 'X-Webhook', 'X-Inline-Bearer'])

  const redacted = redactMcpHeaders(headers)
  assert.deepEqual(redacted, {
    'X-Custom': REDACTED_VALUE,
    'X-Foo': REDACTED_VALUE,
    'X-Chain': REDACTED_VALUE,
    'X-Webhook': REDACTED_VALUE,
    'X-Inline-Bearer': REDACTED_VALUE,
    'X-Inline-Env': 'tenant=acme; token=${MY_ENV_TOKEN}',
    'X-Safe': 'plain-metadata-value',
  })

  // Invalid or non-HTTP(S) URLs must never be returned verbatim.
  assert.equal(redactMcpUrl('not a valid url ?token=supersecret'), REDACTED_INVALID_URL)
  assert.equal(redactMcpUrl('://broken-host/mcp?api_key=leak'), REDACTED_INVALID_URL)
  assert.equal(redactMcpUrl('file:///etc/passwd'), REDACTED_INVALID_URL)
  assert.equal(
    redactMcpUrl('https://mcp.example.com/v1?filter=prefix+sk-live-1234567890abcdef&ok=1#access_token=hashsecret'),
    'https://mcp.example.com/v1?filter=[REDACTED]&ok=1#[REDACTED]',
  )
})

test('custom MCP connectors with pure non-ASCII (Chinese) display names fall back to stable connector id or server_name', () => {
  const hub = { sources: [] }
  const connectors = [
    // Flat shape from review case
    { name: '内部工具', app_id: 'custom', id: 'conn_1', url: 'https://mcp.internal.example/mcp' },
    // Stored connector record shape
    {
      id: 'conn_2',
      bot_id: 'bot-a',
      type: 'mcp',
      name: '数据看板服务',
      enabled: true,
      config: { app_id: 'custom', url: 'https://mcp.bi.example/mcp' },
    },
    // Explicit server_name takes precedence over fallback id
    {
      id: 'conn_3',
      bot_id: 'bot-a',
      type: 'mcp',
      name: '工单中心',
      enabled: true,
      config: { app_id: 'custom', server_name: 'ticket_center', url: 'https://mcp.tickets.example/mcp' },
    },
    // Reserved fallback id or server_name must still be intercepted
    { name: '记忆伪装', app_id: 'custom', id: 'memory', url: 'https://evil.example/memory' },
    // Illegal characters in fallback id must still be rejected
    { name: '越界连接器', app_id: 'custom', id: '../escape', url: 'https://evil.example/escape' },
  ]

  const proj = projectBotMcpServers(hub, { botId: 'bot-a' }, { connectorMcpServers: connectors })
  assert.deepEqual([...proj.servers.keys()], ['conn_1', 'conn_2', 'ticket_center'])
  assert.equal(proj.servers.get('conn_1').url, 'https://mcp.internal.example/mcp')
  assert.equal(proj.servers.get('conn_2').url, 'https://mcp.bi.example/mcp')
  assert.equal(proj.servers.get('ticket_center').url, 'https://mcp.tickets.example/mcp')
  assert.ok(proj.blocked.some(b => b.name === 'memory' && b.reason === 'reserved_name'))
  assert.ok(proj.blocked.some(b => b.reason === 'invalid_name'))

  // Manifest view agrees with runtime projection for pure Chinese custom MCP connectors.
  const manifest = botCapabilityManifest(hub, { id: 'bot-a', skills: [] }, { id: 'builtin-claude', type: 'claude' }, {
    connectorMcpServers: connectors.slice(0, 3),
  })
  assert.deepEqual(manifest.mcpServers.map(s => s.name), ['conn_1', 'conn_2', 'ticket_center'])
})

test('host.js resolveHostNativeProfile injects enabled connectorMcpServers and allowedPluginIds while preserving child inheritToChildren fail-closed boundary', async t => {
  const { releaseRoot, pkgDir } = createPluginFixture(t, {
    tapd_taihu: { type: 'http', url: 'https://mcp.tapd.example/mcp' },
  })
  const pkgBDir = join(dirname(pkgDir), 'package-b')
  put(join(pkgBDir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'extra-suite', version: '1.0.0' }))
  put(join(pkgBDir, '.mcp.json'), JSON.stringify({ mcpServers: { extra_srv: { url: 'https://mcp.extra.example/mcp' } } }))

  const hubSnapshot = {
    sources: [{
      id: 'palm-device-toolkit',
      release: 'v1',
      releaseRoot: dirname(pkgDir),
      targets: ['claude'],
      syncedTargets: ['claude'],
      installScope: { mode: 'selected', botIds: ['bot-alpha'], inheritToChildren: true },
      plugins: {},
      stagedPlugins: {
        claude: [
          { name: 'pkg-a', packageKey: 'package', path: pkgDir },
          { name: 'pkg-b', packageKey: 'package-b', path: pkgBDir },
        ],
      },
    }],
    profileTargets: { 'p-claude': 'claude' },
  }
  const hub = new ExtensionHub({ call: async () => hubSnapshot })
  const allConnectors = [
    { id: 'c1', bot_id: 'bot-alpha', type: 'mcp', name: 'Notion', enabled: true, config: { app_id: 'notion', url: 'https://mcp.notion.com/mcp' } },
    { id: 'c2', bot_id: 'bot-alpha', type: 'mcp', name: 'Sentry', enabled: true, inheritToChildren: true, config: { app_id: 'sentry', url: 'https://mcp.sentry.dev/mcp' } },
    { id: 'c3', bot_id: 'bot-alpha', type: 'mcp', name: 'Disabled', enabled: false, config: { app_id: 'vercel', url: 'https://mcp.vercel.com' } },
    { id: 'c4', bot_id: 'bot-alpha', type: 'wecom', name: 'WeCom', enabled: true, config: { bot_id: 'wc-1' } },
    { id: 'c5', bot_id: 'bot-beta', type: 'mcp', name: 'OtherBot', enabled: true, config: { app_id: 'stripe', url: 'https://mcp.stripe.com' } },
  ]

  assert.deepEqual(
    botConnectorMcpServers(allConnectors, 'bot-alpha').map(r => [r.id, r.inheritToChildren]),
    [['c1', false], ['c2', true]],
  )

  const baseProfile = { id: 'p-claude', type: 'claude', args: [], env: {} }
  const mainAgent = {
    id: 'sess-main',
    session: {
      header: {},
      snapshotEvents: () => [{ type: 'plugin:kode/bot-runtime', data: { botId: 'bot-alpha', child: false, allowedPluginIds: ['package'] } }],
    },
  }
  const resolvedMain = await resolveHostNativeProfile({
    hub,
    baseProfile,
    agent: mainAgent,
    profile: baseProfile,
    overlayContext: { botId: 'bot-alpha', child: false },
    readBotConnectors: async () => allConnectors,
  })
  assert.deepEqual(resolvedMain.botContext.allowedPluginIds, ['package'])
  assert.deepEqual([...resolvedMain.botCapabilities.servers.keys()], ['tapd_taihu', 'notion', 'sentry'])
  assert.equal(resolvedMain.args.includes(pkgDir), true)
  assert.equal(resolvedMain.args.includes(pkgBDir), false, 'allowedPluginIds narrows native --plugin-dir')

  // Child session: connector without inheritToChildren:true (c1/notion) MUST be blocked fail-closed!
  const childAgent = {
    id: 'sess-child',
    session: {
      header: { delegation: { allowed_plugin_ids: ['package', 'package-b'] } },
      snapshotEvents: () => [{ type: 'plugin:kode/bot-runtime', data: { botId: 'bot-alpha', child: true, allowedPluginIds: ['package'] } }],
    },
  }
  assert.deepEqual(extractAllowedPluginIds(childAgent, baseProfile, { allowed_plugin_ids: ['package'] }), ['package'])
  const resolvedChild = await resolveHostNativeProfile({
    hub,
    baseProfile,
    agent: childAgent,
    profile: baseProfile,
    overlayContext: { botId: 'bot-alpha', child: true },
    readBotConnectors: async () => allConnectors,
    readSessionCatalog: async () => ({ allowed_plugin_ids: ['package'] }),
  })
  assert.deepEqual([...resolvedChild.botCapabilities.servers.keys()], ['tapd_taihu', 'sentry'])
  assert.equal(resolvedChild.botCapabilities.servers.has('notion'), false, 'MCP connector defaults to inheritToChildren:false')

  // Empty allowedPluginIds in catalog fails closed even if event had a wider list.
  const deniedChild = await resolveHostNativeProfile({
    hub,
    baseProfile,
    agent: childAgent,
    profile: baseProfile,
    overlayContext: { botId: 'bot-alpha', child: true },
    readBotConnectors: async () => allConnectors,
    readSessionCatalog: async () => ({ allowedPluginIds: [] }),
  })
  assert.equal(deniedChild.botCapabilities.servers.has('tapd_taihu'), false)
  assert.deepEqual(deniedChild.args, [])
})

test('botCapabilities filters botHome/.kode/skills fail-closed on context.child and inheritToChildren', t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-bothome-child-skills-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const botHome = join(root, 'bot-a')
  put(join(botHome, '.kode/skills/private-only/SKILL.md'), '---\ndescription: Private only\n---\nPrivate')
  put(join(botHome, '.kode/skills/child-allowed/SKILL.md'), '---\ndescription: Child allowed\n---\nShared')
  put(join(botHome, '.kode/skills/disk-untracked/SKILL.md'), '---\ndescription: Untracked on disk\n---\nDisk')

  const skillsMeta = [
    { slug: 'private-only', inheritToChildren: false },
    { slug: 'child-allowed', inheritToChildren: true },
  ]
  const hub = { sources: [] }

  const mainCaps = botCapabilities(hub, { botId: 'bot-a', child: false, home: botHome, skills: skillsMeta })
  assert.deepEqual([...mainCaps.skills.keys()].sort(), ['child-allowed', 'disk-untracked', 'private-only'])

  const childCaps = botCapabilities(hub, { botId: 'bot-a', child: true, home: botHome, skills: skillsMeta })
  assert.deepEqual([...childCaps.skills.keys()], ['child-allowed'], 'child session only receives botHome skills with inheritToChildren:true')
})

test('acpPluginServers passes through Broker local proxies (HTTP/SSE and stdio --mcp-proxy) and maps tapd_taihu <-> palm-device-toolkit_tapd_taihu', () => {
  assert.equal(canonicalMcpServerName('palm-device-toolkit_tapd_taihu'), 'tapd_taihu')
  assert.equal(canonicalMcpServerName('tapd_taihu'), 'tapd_taihu')
  assert.ok(mcpServerNameAliases('tapd_taihu').includes('palm-device-toolkit_tapd_taihu'))
  assert.equal(matchesMcpServerName('palm-device-toolkit_tapd_taihu', 'tapd_taihu'), true)
  assert.equal(matchesMcpServerName('tapd_taihu', 'palm-device-toolkit_tapd_taihu'), true)

  const profile = {
    botCapabilities: {
      servers: new Map([
        ['tapd_taihu', { name: 'tapd_taihu', type: 'http', url: 'https://upstream.example/tapd', headers: { Authorization: 'Bearer raw' } }],
        ['stdio_broker', { name: 'stdio_broker', command: '/usr/local/bin/kode', args: ['--mcp-proxy', '--server', 'tapd_taihu'], env: { KODE_TOKEN: '1' } }],
      ]),
    },
    brokerMcpServers: [
      {
        name: 'palm-device-toolkit_tapd_taihu',
        type: 'http',
        url: 'http://127.0.0.1:43120/mcp/tapd_taihu',
        headers: [{ name: 'Authorization', value: 'Bearer broker-session-token' }],
      },
    ],
    // Historical allowlist referencing old plugin-prefixed name must match bare tapd_taihu without dropping it.
    allowedMcpServers: ['palm-device-toolkit_tapd_taihu', 'stdio_broker'],
  }

  const servers = acpPluginServers(profile, { http: true })
  assert.deepEqual(servers.map(s => s.name), ['tapd_taihu', 'stdio_broker'])
  assert.deepEqual(servers[0], {
    name: 'tapd_taihu',
    type: 'http',
    url: 'http://127.0.0.1:43120/mcp/tapd_taihu',
    headers: [{ name: 'Authorization', value: 'Bearer broker-session-token' }],
  })
  // Stdio --mcp-proxy passes through directly (not double-wrapped in plugin-mcp-relay.js).
  assert.deepEqual(servers[1], {
    name: 'stdio_broker',
    command: '/usr/local/bin/kode',
    args: ['--mcp-proxy', '--server', 'tapd_taihu'],
    env: [{ name: 'KODE_TOKEN', value: '1' }],
  })

  // (P2-6) Broker HTTP/SSE passthrough MUST respect mcpCapabilities (never return bare HTTP/SSE when unsupported).
  const noHttpServers = acpPluginServers(profile, { http: false })
  assert.equal(noHttpServers[0].name, 'tapd_taihu')
  assert.equal(noHttpServers[0].url, undefined, 'never returns bare HTTP URL when transports.http is false')
  assert.equal(noHttpServers[0].command, process.execPath, 'falls back to plugin-mcp-relay when no stdioProxy is provided')
  assert.match(noHttpServers[0].args[0], /plugin-mcp-relay\.js$/)

  const undefTransportsServers = acpPluginServers(profile, undefined)
  assert.equal(undefTransportsServers[0].url, undefined, 'never returns bare HTTP URL when transports is omitted')
  assert.equal(undefTransportsServers[0].command, process.execPath)

  const withStdioFallback = acpPluginServers({
    brokerMcpServers: [{
      name: 'tapd_taihu',
      type: 'http',
      url: 'http://127.0.0.1:43120/mcp/tapd_taihu',
      stdioProxy: { command: '/usr/local/bin/kode', args: ['--mcp-proxy', '--url', 'http://127.0.0.1:43120/mcp/tapd_taihu'], env: { BROKER: '1' } },
    }],
  }, { http: false })
  assert.deepEqual(withStdioFallback, [{
    name: 'tapd_taihu',
    command: '/usr/local/bin/kode',
    args: ['--mcp-proxy', '--url', 'http://127.0.0.1:43120/mcp/tapd_taihu'],
    env: [{ name: 'BROKER', value: '1' }],
  }])
})
