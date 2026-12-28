import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile, lstat, readlink, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ISOLATION_SPECS,
  applySessionIsolation,
  defaultIsolatedHomeFor,
  defaultSourceHomeFor,
  ensureIsolatedAgentHome,
  hasCustomIsolationOverride,
  supportsSessionIsolation,
} from '../src/agent-session-isolation.js'
import { AgentProfiles } from '../src/agent-profiles.js'
import { registerAgentApi } from '../src/agent-api.js'

test('ensureIsolatedAgentHome symlinks shared config/auth and excludes session/state data across all 5 Agent types', async () => {
  const cases = [
    { kind: 'codex', sharedFiles: ['auth.json', 'config.toml'], sharedDirs: ['skills'], excluded: ['sessions', 'state_5.sqlite', 'thread_history_1.sqlite', 'session_index.jsonl'] },
    { kind: 'codebuddy', sharedFiles: ['.credentials.json', 'settings.json', 'mcp.json'], sharedDirs: ['skills', 'plugins'], excluded: ['sessions', 'projects', 'codebuddy.db', 'ide-acp'] },
    { kind: 'claude', sharedFiles: ['settings.json', 'CLAUDE.md'], sharedDirs: ['plugins', 'skills'], excluded: ['projects', 'history.jsonl', 'todos'] },
    { kind: 'cursor', sharedFiles: ['cli-config.json', 'hooks.json', 'auth.json', 'statsig-cache.json', 'agent-cli-state.json'], sharedDirs: ['skills', 'skills-cursor', 'plugins'], excluded: ['chats', 'acp-sessions', 'projects'] },
    { kind: 'antigravity', sharedFiles: ['antigravity-oauth-token', 'settings.json'], sharedDirs: ['builtin'], excluded: ['conversations', 'brain', 'conversation_summaries.db'] },
  ]
  const root = await mkdtemp(join(tmpdir(), 'kode-multi-agent-iso-'))
  try {
    for (const row of cases) {
      const sourceHome = join(root, `${row.kind}-src`)
      const isolatedHome = join(root, `${row.kind}-iso`)
      await mkdir(sourceHome, { recursive: true })
      for (const f of row.sharedFiles) await writeFile(join(sourceHome, f), `shared-${f}`)
      for (const d of row.sharedDirs) {
        await mkdir(join(sourceHome, d), { recursive: true })
        await writeFile(join(sourceHome, d, 'item.txt'), 'ok')
      }
      for (const ex of row.excluded) await writeFile(join(sourceHome, ex), 'private-session')

      const result = ensureIsolatedAgentHome(row.kind, { sourceHome, isolatedHome })
      assert.equal(result, isolatedHome)

      for (const f of [...row.sharedFiles, ...row.sharedDirs]) {
        assert.ok(ISOLATION_SPECS[row.kind].sharedEntries.includes(f))
        const stat = await lstat(join(isolatedHome, f))
        assert.equal(stat.isSymbolicLink(), true, `${row.kind}:${f} should be symlinked`)
        assert.equal(await readlink(join(isolatedHome, f)), join(sourceHome, f))
      }
      for (const ex of row.excluded) {
        await assert.rejects(() => lstat(join(isolatedHome, ex)), { code: 'ENOENT' })
      }
    }

    // Never overwrite a real user-created file inside isolatedHome.
    const isoCodex = join(root, 'codex-iso')
    const srcCodex = join(root, 'codex-src')
    await writeFile(join(isoCodex, 'AGENTS.md'), 'custom-local')
    await writeFile(join(srcCodex, 'AGENTS.md'), 'shared-source')
    ensureIsolatedAgentHome('codex', { sourceHome: srcCodex, isolatedHome: isoCodex })
    assert.equal((await lstat(join(isoCodex, 'AGENTS.md'))).isSymbolicLink(), false)
    assert.equal(await readFile(join(isoCodex, 'AGENTS.md'), 'utf8'), 'custom-local')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tcodex and tclaude isolation share their own CLI homes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-tcodex-iso-'))
  const keys = ['USERPROFILE', 'HOME', 'CODEX_HOME', 'KODE_CODEX_SOURCE_HOME', 'CLAUDE_CONFIG_DIR', 'KODE_CLAUDE_SOURCE_HOME']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  try {
    process.env.USERPROFILE = root
    process.env.HOME = root
    delete process.env.CODEX_HOME
    delete process.env.KODE_CODEX_SOURCE_HOME
    delete process.env.CLAUDE_CONFIG_DIR
    delete process.env.KODE_CLAUDE_SOURCE_HOME
    await mkdir(join(root, '.tcodex', 'skills'), { recursive: true })
    await writeFile(join(root, '.tcodex', 'config.toml'), 'model = "tcodex"\n')
    await writeFile(join(root, '.tcodex', 'skills', 'SKILL.md'), 'tcodex skill')
    await mkdir(join(root, '.codex'), { recursive: true })
    await writeFile(join(root, '.codex', 'config.toml'), 'model = "codex"\n')
    await mkdir(join(root, '.tclaude', 'skills'), { recursive: true })
    await writeFile(join(root, '.tclaude', 'settings.json'), '{"tclaude":true}\n')
    await writeFile(join(root, '.tclaude', 'skills', 'SKILL.md'), 'tclaude skill')
    await mkdir(join(root, '.claude'), { recursive: true })
    await writeFile(join(root, '.claude', 'settings.json'), '{"claude":true}\n')

    const tcodex = { id: 'kode-tcodex', name: 'tcodex', type: 'codex', executable: 'C:\\tools\\tcodex.exe', args: [], env: {} }
    const tclaude = { id: 'kode-tclaude', name: 'tclaude', type: 'claude', executable: 'C:\\tools\\tclaude.exe', args: [], env: {} }
    assert.equal(defaultSourceHomeFor(tcodex, { home: root, env: {} }), join(root, '.tcodex'))
    assert.equal(defaultSourceHomeFor({ ...tcodex, type: 'custom', protocol: 'codex', executable: 'tcodex.cmd' }, { home: root, env: {} }), join(root, '.tcodex'))
    assert.equal(defaultSourceHomeFor(tclaude, { home: root, env: {} }), join(root, '.tclaude'))
    assert.equal(defaultSourceHomeFor(tcodex, { home: root, env: { CODEX_HOME: join(root, 'custom') } }), join(root, 'custom'))

    const isolated = join(root, '.kode', 'codex-home')
    assert.equal(ensureIsolatedAgentHome(tcodex, { isolatedHome: isolated }), isolated)
    assert.equal(await readlink(join(isolated, 'config.toml')), join(root, '.tcodex', 'config.toml'))
    assert.equal(await readlink(join(isolated, 'skills')), join(root, '.tcodex', 'skills'))
    assert.equal(await readFile(join(isolated, 'skills', 'SKILL.md'), 'utf8'), 'tcodex skill')
    const isolatedClaude = join(root, '.kode', 'claude-home')
    assert.equal(ensureIsolatedAgentHome(tclaude, { isolatedHome: isolatedClaude }), isolatedClaude)
    assert.equal(await readlink(join(isolatedClaude, 'settings.json')), join(root, '.tclaude', 'settings.json'))
    assert.equal(await readlink(join(isolatedClaude, 'skills')), join(root, '.tclaude', 'skills'))
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('applySessionIsolation supports env-based Agents, arg-based Antigravity, and respects custom overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-apply-iso-'))
  const sourceHome = join(root, 'src')
  const isolatedHome = join(root, 'iso')
  try {
    await mkdir(sourceHome, { recursive: true })
    const dsh = { id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' }
    const codex = { id: 'builtin-codex', name: 'Codex', type: 'codex', executable: 'codex', args: [], env: {} }
    const codebuddy = { id: 'builtin-codebuddy', name: 'CodeBuddy', type: 'codebuddy', executable: 'codebuddy', args: [], env: {} }
    const claude = { id: 'builtin-claude', name: 'Claude Code', type: 'claude', executable: 'claude', args: [], env: {} }
    const cursor = { id: 'builtin-cursor', name: 'Cursor', type: 'cursor', executable: 'agent', args: [], env: {} }
    const agy = { id: 'builtin-antigravity', name: 'Antigravity', type: 'antigravity', executable: 'agy', args: [], env: {} }
    const customCodex = { id: 'custom-1', name: 'MyCodex', type: 'custom', protocol: 'codex', executable: 'codex', args: [], env: {} }
    const customAcp = { id: 'custom-2', name: 'MyAcp', type: 'custom', protocol: 'acp', executable: 'myacp', args: [], env: {} }

    assert.equal(supportsSessionIsolation(dsh), false)
    assert.equal(supportsSessionIsolation(customAcp), false)
    for (const p of [codex, codebuddy, claude, cursor, agy, customCodex]) {
      assert.equal(supportsSessionIsolation(p), true, `${p.id} should support isolation`)
    }

    assert.equal(applySessionIsolation(codex, true, { sourceHome, isolatedHome }).env.CODEX_HOME, isolatedHome)
    assert.equal(applySessionIsolation(codebuddy, true, { sourceHome, isolatedHome }).env.CODEBUDDY_CONFIG_DIR, isolatedHome)
    assert.equal(applySessionIsolation(claude, true, { sourceHome, isolatedHome }).env.CLAUDE_CONFIG_DIR, isolatedHome)
    assert.equal(applySessionIsolation(cursor, true, { sourceHome, isolatedHome }).env.CURSOR_CONFIG_DIR, isolatedHome)
    assert.equal(applySessionIsolation(agy, true, { sourceHome, isolatedHome }).isolatedAppDataDir, 'kode-antigravity')
    assert.equal(applySessionIsolation(agy, false, { sourceHome, isolatedHome }).isolatedAppDataDir, undefined)

    // Respect explicit overrides.
    const customCodeBuddy = { ...codebuddy, env: { CODEBUDDY_CONFIG_DIR: '/custom/cb' } }
    assert.equal(hasCustomIsolationOverride(customCodeBuddy), true)
    assert.equal(applySessionIsolation(customCodeBuddy, true, { sourceHome, isolatedHome }).env.CODEBUDDY_CONFIG_DIR, '/custom/cb')

    const customAgy = { ...agy, args: ['--app-data-dir', 'my-dir'] }
    assert.equal(hasCustomIsolationOverride(customAgy), true)
    assert.equal(applySessionIsolation(customAgy, true, { sourceHome, isolatedHome }).isolatedAppDataDir, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('AgentProfiles.setSessionIsolation persists across all supported Agents, isolates new sessions only, and rejects dsh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-profiles-multi-iso-'))
  const file = join(root, 'profiles.json')
  const envBackup = {
    KODE_CODEX_HOME: process.env.KODE_CODEX_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    KODE_CODEBUDDY_HOME: process.env.KODE_CODEBUDDY_HOME,
    CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR,
    KODE_ANTIGRAVITY_HOME: process.env.KODE_ANTIGRAVITY_HOME,
    KODE_ANTIGRAVITY_SOURCE_HOME: process.env.KODE_ANTIGRAVITY_SOURCE_HOME,
  }
  process.env.KODE_CODEX_HOME = join(root, 'iso-codex')
  process.env.CODEX_HOME = join(root, 'src-codex')
  process.env.KODE_CODEBUDDY_HOME = join(root, 'iso-codebuddy')
  process.env.CODEBUDDY_CONFIG_DIR = join(root, 'src-codebuddy')
  process.env.KODE_ANTIGRAVITY_HOME = join(root, 'iso-antigravity')
  process.env.KODE_ANTIGRAVITY_SOURCE_HOME = join(root, 'src-antigravity')
  try {
    await mkdir(process.env.CODEX_HOME, { recursive: true })
    await mkdir(process.env.CODEBUDDY_CONFIG_DIR, { recursive: true })
    await mkdir(process.env.KODE_ANTIGRAVITY_SOURCE_HOME, { recursive: true })
    const profiles = await new AgentProfiles(file).open([])
    await profiles.ensureBuiltins([
      { id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' },
      { id: 'builtin-codex', name: 'Codex', type: 'codex', executable: 'codex', args: [], env: {} },
      { id: 'builtin-codebuddy', name: 'CodeBuddy', type: 'codebuddy', executable: 'codebuddy', args: [], env: {} },
      { id: 'builtin-antigravity', name: 'Antigravity', type: 'antigravity', executable: 'agy', args: [], env: {} },
    ])

    const oldCb = await profiles.bind('sess-old-cb', 'builtin-codebuddy')
    assert.equal(oldCb.profile.env?.CODEBUDDY_CONFIG_DIR, undefined)

    assert.throws(() => profiles.setSessionIsolation('builtin-dsh', true), /不支持独立会话存储/)

    await profiles.setSessionIsolation('builtin-codebuddy', true)
    await profiles.setSessionIsolation('builtin-antigravity', true)

    const reopened = await new AgentProfiles(file).open([])
    assert.equal(reopened.sessionIsolationFor('builtin-codebuddy'), true)
    assert.equal(reopened.sessionIsolationFor('builtin-antigravity'), true)
    assert.equal(reopened.binding('sess-old-cb').profile.env?.CODEBUDDY_CONFIG_DIR, undefined)

    const newCb = await reopened.bind('sess-new-cb', 'builtin-codebuddy')
    assert.equal(newCb.profile.env?.CODEBUDDY_CONFIG_DIR, defaultIsolatedHomeFor('codebuddy'))

    const newAgy = await reopened.bind('sess-new-agy', 'builtin-antigravity')
    assert.equal(newAgy.profile.isolatedAppDataDir, 'kode-antigravity')
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('agent API exposes sessionIsolation on GET and accepts set-session-isolation for CodeBuddy/Claude/Codex while rejecting DSH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-api-multi-iso-'))
  const envBackup = {
    KODE_CODEBUDDY_HOME: process.env.KODE_CODEBUDDY_HOME,
    CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR,
    KODE_CLAUDE_HOME: process.env.KODE_CLAUDE_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  }
  process.env.KODE_CODEBUDDY_HOME = join(root, 'iso-cb')
  process.env.CODEBUDDY_CONFIG_DIR = join(root, 'src-cb')
  process.env.KODE_CLAUDE_HOME = join(root, 'iso-claude')
  process.env.CLAUDE_CONFIG_DIR = join(root, 'src-claude')
  try {
    await mkdir(process.env.CODEBUDDY_CONFIG_DIR, { recursive: true })
    await writeFile(join(process.env.CODEBUDDY_CONFIG_DIR, 'settings.json'), '{"theme":"dark"}')
    await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true })
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), '{}')
    const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([])
    await profiles.ensureBuiltins([
      { id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' },
      { id: 'builtin-codebuddy', name: 'CodeBuddy', type: 'codebuddy', executable: 'codebuddy', args: [], env: {} },
      { id: 'builtin-claude', name: 'Claude Code', type: 'claude', executable: 'claude', args: [], env: {} },
    ])
    let apiHandler
    const ctx = {
      webServer: { register: route => { if (route.path === '/api/kode/agents') apiHandler = route.handler; return () => {} } },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      agents: { get: () => undefined },
      agentDefaultModel: { currentSelection: () => null },
      sessionProjections: { stateOf: () => undefined },
    }
    registerAgentApi(ctx, { profiles, adapter: { listModels: async () => [] }, refresh() {} })

    const invoke = async (method, body) => {
      let statusCode = 200, payload = ''
      const req = {
        method,
        url: '/api/kode/agents?configuration=1&profiles_only=1',
        headers: body ? { 'content-type': 'application/json' } : {},
        async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body) },
      }
      const res = {
        setHeader() {},
        set statusCode(code) { statusCode = code },
        get statusCode() { return statusCode },
        end(chunk = '') { payload += chunk },
      }
      await apiHandler(req, res)
      return { status: statusCode, data: JSON.parse(payload) }
    }

    const rejected = await invoke('POST', { action: 'set-session-isolation', profileId: 'builtin-dsh', isolated: true })
    assert.equal(rejected.status, 400)
    assert.match(rejected.data.error, /不支持独立会话存储/)

    const cbRes = await invoke('POST', { action: 'set-session-isolation', profileId: 'builtin-codebuddy', isolated: true })
    assert.equal(cbRes.status, 200)
    assert.equal(cbRes.data.sessionIsolation['builtin-codebuddy'], true)
    assert.equal((await lstat(join(process.env.KODE_CODEBUDDY_HOME, 'settings.json'))).isSymbolicLink(), true)

    const claudeRes = await invoke('POST', { action: 'set-session-isolation', profileId: 'builtin-claude', isolated: true })
    assert.equal(claudeRes.status, 200)
    assert.deepEqual(claudeRes.data.sessionIsolation, { 'builtin-codebuddy': true, 'builtin-claude': true })
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('aggregate memory MCP sessions get a filtered isolated MCP config without touching global files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-aggregated-mcp-'))
  try {
    const sourceHome = join(root, 'src')
    const isolatedHome = join(root, 'iso')
    await mkdir(sourceHome, { recursive: true })
    const codexConfig = [
      '[mcp_servers.memory]',
      'command = "/Applications/Kode.app/Contents/Resources/bin/kode-memory-mcp"',
      '',
      '[mcp_servers.memory.env]',
      'KODE_MEMORY_ROOT = "/tmp/vault"',
      '',
      '[mcp_servers.other]',
      'command = "third-party"',
      '',
      '[mcp_servers.kode_sessions]',
      'command = "node"',
      'args = ["/Applications/Kode.app/Contents/Resources/kode/integrations/dsh/src/mcp.js"]',
      '',
      '[projects."/tmp"]',
      'trust_level = "trusted"',
      '',
    ].join('\n')
    const cursorConfig = JSON.stringify({ mcpServers: {
      memory: { command: '/Applications/Kode.app/Contents/Resources/bin/kode-memory-mcp', env: { KODE_MEMORY_ROOT: '/tmp/vault' } },
      other: { command: 'third-party' },
    } }, null, 2)
    await writeFile(join(sourceHome, 'config.toml'), codexConfig)
    await writeFile(join(sourceHome, 'mcp.json'), cursorConfig)
    await writeFile(join(sourceHome, 'auth.json'), 'secret')

    for (const kind of ['codex', 'cursor']) {
      ensureIsolatedAgentHome(kind, { sourceHome, isolatedHome, aggregateMemoryMcp: true })
    }
    const filtered = await readFile(join(isolatedHome, 'config.toml'), 'utf8')
    assert.match(filtered, /mcp_servers\.other/)
    assert.match(filtered, /trust_level/)
    assert.doesNotMatch(filtered, /kode-memory-mcp/)
    assert.doesNotMatch(filtered, /mcp_servers\.memory/)
    // The static desktop mailbox is refused in a managed session; an isolated home does not offer it at all.
    assert.doesNotMatch(filtered, /mcp_servers\.kode_sessions/)
    assert.match(await readFile(join(sourceHome, 'config.toml'), 'utf8'), /mcp_servers\.kode_sessions/)
    const cursor = JSON.parse(await readFile(join(isolatedHome, 'mcp.json'), 'utf8'))
    assert.equal(cursor.mcpServers.memory, undefined)
    assert.equal(cursor.mcpServers.other.command, 'third-party')
    assert.equal((await lstat(join(isolatedHome, 'auth.json'))).isSymbolicLink(), true)
    // Global configuration is never rewritten.
    assert.equal(await readFile(join(sourceHome, 'config.toml'), 'utf8'), codexConfig)
    assert.equal(await readFile(join(sourceHome, 'mcp.json'), 'utf8'), cursorConfig)

    const profile = { id: 'builtin-codex', type: 'codex', executable: 'codex', args: [], env: {} }
    const bound = applySessionIsolation(profile, true, { sourceHome, isolatedHome, aggregateMemoryMcp: true })
    assert.equal(bound.env.KODE_AGGREGATED_MEMORY_MCP, '1')
    assert.equal(bound.env.CODEX_HOME, isolatedHome)

    // Idempotent in both directions: disabling aggregation restores symlinks.
    ensureIsolatedAgentHome('codex', { sourceHome, isolatedHome })
    assert.equal((await lstat(join(isolatedHome, 'config.toml'))).isSymbolicLink(), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('aggregate filters managed Windows launchers but preserves foreign TOML and JSON servers', async () => {
  const { stripManagedMemoryServer: strip } = await import('../src/agent-session-isolation.js')
  const foreign = '[mcp_servers.memory]\ncommand = "foreign"\n[mcp_servers.memory.env]\nUSER = "yes"\n'
  assert.equal(strip(foreign + '[mcp_servers.kode-shared-services]\ncommand = "/bin/shared-session-mcp"\n', 'config.toml'), foreign)
  const servers = { memory: { command: 'C:\\bin\\kode-memory-mcp.exe' }, 'kode-shared-services': { command: 'foreign' },
    kode_sessions: { command: 'node', args: ['/opt/kode/integrations/dsh/src/mcp.js'] } }
  assert.deepEqual(JSON.parse(strip(JSON.stringify({ servers }), '.claude.json')).servers,
    { 'kode-shared-services': { command: 'foreign' } })
})

test('the static desktop mailbox is stripped only when it is the Kode-served one', async () => {
  const { stripManagedMemoryServer: strip } = await import('../src/agent-session-isolation.js')
  const served = [
    '[mcp_servers.kode_sessions]\ncommand = "node"\nargs = ["/opt/kode/integrations/dsh/src/mcp.js"]\n',
    '[mcp_servers.kode_sessions]\ncommand = "/Applications/Kode.app/Contents/Resources/bin/kode"\nargs = ["--kode-session-mcp"]\n',
  ]
  const foreign = [
    '[mcp_servers.kode_sessions]\nurl = "https://example.org/mcp"\n',
    '[mcp_servers.kode_sessions]\ncommand = "node"\nargs = ["/opt/other-agent/src/mcp.js"]\n',
    '[mcp_servers.kode_sessions]\ncommand = "foreign"\n',
  ]
  for (const text of served) {
    assert.equal(strip(`[mcp_servers.other]\ncommand = "x"\n${text}`, 'config.toml'), '[mcp_servers.other]\ncommand = "x"\n')
    const [command, ...args] = [...text.matchAll(/"([^"]+)"/g)].map(match => match[1])
    const doc = { mcpServers: { kode_sessions: { command, args }, other: { command: 'x' } } }
    assert.deepEqual(JSON.parse(strip(JSON.stringify(doc), 'mcp.json')).mcpServers, { other: { command: 'x' } })
  }
  for (const text of foreign) assert.equal(strip(text, 'config.toml'), text)
})

test('Antigravity migrates the shared MCP lock directory and retains user servers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceHome = join(root, 'src'), isolatedHome = join(root, 'bot')
  await mkdir(join(sourceHome, 'mcp', 'kode'), { recursive: true })
  await writeFile(join(sourceHome, 'mcp', '.write.lock'), 'global')
  await mkdir(isolatedHome)
  await symlink(join(sourceHome, 'mcp'), join(isolatedHome, 'mcp'), 'junction')
  const config = JSON.stringify({ mcpServers: { other: { command: 'other' } } })
  await writeFile(join(sourceHome, 'mcp_config.json'), config)
  ensureIsolatedAgentHome('antigravity', { sourceHome, isolatedHome })
  assert.ok((await lstat(join(isolatedHome, 'mcp'))).isDirectory())
  for (const name of ['kode', '.write.lock']) {
    await assert.rejects(lstat(join(isolatedHome, 'mcp', name)), { code: 'ENOENT' })
  }
  assert.equal(await readFile(join(isolatedHome, 'mcp_config.json'), 'utf8'), config)
})


test('Grok isolates its home and unpacked runtime while sharing configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-grok-isolation-'))
  try {
    const sourceHome = join(root, 'source'), isolatedHome = join(root, 'isolated')
    await mkdir(sourceHome)
    await writeFile(join(sourceHome, 'auth.json'), '{}')
    const profile = { type: 'cursor', executable: '/fixture/bin/grok', env: {} }
    const isolated = applySessionIsolation(profile, true, { sourceHome, isolatedHome })
    assert.equal(isolated.env.GROK_HOME, isolatedHome)
    assert.equal(isolated.env.GROK_AGENT_HOST_RUNTIME_DIR, join(isolatedHome, 'runtime'))
    assert.equal(await readlink(join(isolatedHome, 'auth.json')), join(sourceHome, 'auth.json'))
    assert.equal(isolated.env.CURSOR_CONFIG_DIR, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})
