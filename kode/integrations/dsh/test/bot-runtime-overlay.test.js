import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { botPluginView, withLegacyBotRuntime } from '../src/bot-runtime-overlay.js'
import { acpPluginServers, botCapabilities, codexPluginServers, readBotSkill } from '../src/bot-capabilities.js'
import { ExtensionHub, sessionOverlayContext } from '../src/extension-hub.js'
import { botIds, converge, withoutManualPlugin } from '../scripts/converge-bot-plugins.mjs'

function put(path, content = 'example') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'kode-overlay-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, 'backend.agent-hub/sources/palm-device-toolkit/releases/fixture/package')
  const skill = join(path, 'skills/private')
  put(join(skill, 'SKILL.md'), '---\nname: private\ndescription: Test\n---\nTest')
  const manifest = JSON.stringify({ name: 'sample', version: '1.2.3', description: 'Test' })
  put(join(path, '.codex-plugin/plugin.json'), manifest)
  put(join(path, 'plugin.json'), manifest)
  const mcp = { command: process.execPath, args: ['--eval', `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (id === undefined) return
      let result = {}
      if (method === 'initialize') result = {
        protocolVersion: params.protocolVersion, capabilities: {tools:{}}, serverInfo:{name:'fixture',version:'1'},
      }
      if (method === 'tools/list') result = {tools:[{name:'search_merge_request',inputSchema:{type:'object'}}]}
      if (method === 'tools/call') result = {content:[{type:'text',text:JSON.stringify([{iid:params.arguments.iid,state:'merged'}])}]}
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
    })
  `] }
  put(join(path, '.mcp.json'), JSON.stringify({ mcpServers: { gongfeng: mcp, tapd_taihu: mcp } }))
  const context = { botId: botIds[0], child: false, home: join(home, 'bots', botIds[0]), skills: [{ slug: 'personal' }] }
  put(join(context.home, '.kode/skills/personal/SKILL.md'))
  const plugin = { name: 'sample', path, packageKey: '.' }
  const targets = ['claude', 'tclaude', 'codebuddy', 'cursor', 'codex', 'tcodex', 'antigravity', 'dsh']
  const source = {
    id: 'palm-device-toolkit', release: 'fixture', targets, plugins: {},
    installScope: { mode: 'selected', botIds, inheritToChildren: false, includeNonBot: false },
    packages: [{ name: 'sample', path: '.', skills: [{ name: 'private' }] }],
    stagedSkills: [{ name: 'private', path: skill, packageKey: '.' }],
    stagedPlugins: { claude: [plugin], codebuddy: [plugin], cursor: [plugin], codex: [plugin] },
    stagedAntigravity: [{ ...plugin, target: 'antigravity' }],
  }
  const hub = { sources: [source], profileTargets: Object.fromEntries(targets.map(k => [k, k])) }
  return { home, hub, source, context, path, skill }
}

test('ownership follows the Host session, not a shared default_cwd; watch and descendants are children', () => {
  const roster = { bots: [{ id: 'owner', default_cwd: '/repo', main_session: { session_id: 'main' } }], homes: { owner: '/bots/owner' } }
  const links = { child: { parent: 'main' }, grandchild: { parent: 'child' } }
  const resolve = (id, data) => sessionOverlayContext(roster, links, { id, session: { header: { cwd: '/repo' }, snapshotEvents: () => data ? [{ type: 'plugin:kode/bot-runtime', data }] : [] } })
  assert.equal(resolve('ordinary'), undefined)
  assert.equal(resolve('main').child, false)
  assert.equal(resolve('main').home, '/bots/owner')
  assert.equal(resolve('grandchild').child, true)
  assert.equal(resolve('new-watch', { botId: 'owner', child: true }).child, true)
  assert.equal(resolve('new', { botId: 'owner', child: false }).botId, 'owner')
  assert.equal(resolve('unknown', { botId: 'deleted' }), undefined)
})

test('overlay catalog families differ; invalidate closes idle only and retires active on completion', async () => {
  const adapter = new AgentRuntimeAdapter({}, {})
  const key = (botId, child) => adapter.catalogKey('x', { type: 'codex', overlayContext: { botId, child } }, 1)
  assert.equal(new Set([key('a', false), key('a', true), key('b', false)]).size, 3)
  const closed = []
  for (const id of ['idle', 'busy', 'other']) adapter.live.set(id, { profile: { botContext: { botId: id === 'other' ? 'b' : 'a' } }, close: () => closed.push(id) })
  adapter.busy.add('busy')
  await adapter.invalidateExtensions('a')
  assert.deepEqual(closed, ['idle'])
  assert.equal(adapter.live.get('busy').extensionsStale, true)
  assert.ok(!adapter.live.get('other').extensionsStale)
})

test('migration refuses old services, backs up and replays with a six-bot + ordinary matrix', async t => {
  const { home, hub, source, skill } = fixture(t)
  const config = join(home, '.codex/config.toml')
  const original = '[plugins."palm-device-toolkit@palm-device-team"]\nenabled = true\n[plugins."other@palm-device-team"]\nenabled = true\n'
  put(config, original)
  assert.equal(withoutManualPlugin(original), '[plugins."other@palm-device-team"]\nenabled = true\n')
  const roster = { bots: [...botIds, 'third', 'fourth', 'fifth', 'sixth'].map(id => ({ id })), homes: {} }
  hub.sources.push({ id: 'testx-api', release: 'fixture', targets: source.targets, plugins: {}, stagedSkills: [{ name: 'testx', path: skill }] })
  const backend = { async call(path, body) {
    if (path.endsWith('/bots')) return roster
    if (body) {
      const source = hub.sources.find(s => s.id === body.id)
      source.installScope = body.installScope
      for (const pkg of source.packages ?? []) pkg.installScope = body.installScope
    }
    return hub
  } }
  await assert.rejects(converge(backend, home, 'apply'), /Deploy/)
  assert.equal(readFileSync(config, 'utf8'), original)
  hub.capabilities = { botScopedPlugins: true, inheritToChildrenToggle: true }
  const result = await converge(backend, home, 'apply')
  assert.equal(readFileSync(join(result.backup, '.codex/config.toml'), 'utf8'), original)
  assert.equal(result.matrix.length, 13)
  assert.deepEqual(result.matrix.filter(row => row.plugins.length).map(row => row.bot), botIds)
  assert.deepEqual((await converge(backend, home, 'apply')).matrix, result.matrix)
})


test('all launch profiles keep their native history and configs while partner grants control capabilities', async t => {
  const { home, hub, source, context } = fixture(t)
  const extension = new ExtensionHub({})
  for (const [type, key] of Object.entries({ codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR',
    codebuddy: 'CODEBUDDY_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR', dsh: 'DSH_AGENTS_HOME', antigravity: 'HOME', custom: 'HOME' })) {
    const native = join(home, `.${type}`)
    const history = join(native, 'sessions', 'existing')
    put(history, 'old native session')
    const profile = { id: type, type, env: { [key]: native }, args: ['--fixture'] }
    if (type === 'antigravity') profile.geminiDir = join(native, '.gemini')
    for (const owner of [context, { ...context, child: true }, { botId: 'unrelated' }, undefined]) {
      const resolved = await extension.nativeProfile(profile, owner, hub)
      assert.deepEqual(resolved.env, profile.env)
      assert.deepEqual(resolved.args, profile.args)
      assert.equal(resolved.geminiDir, profile.geminiDir)
      assert.equal(readFileSync(history, 'utf8'), 'old native session')
      assert.deepEqual([...resolved.botCapabilities?.servers.keys() ?? []],
        owner === context ? ['gongfeng', 'tapd_taihu'] : [])
      assert.equal(resolved.botCapabilities?.skills.has('palm-device-toolkit--private') ?? false, owner === context)
    }
    assert.deepEqual(source.plugins, {})
    assert.ok(!existsSync(join(native, 'skills')))
  }
  assert.equal(botPluginView(hub, { id: context.botId, skills: context.skills }, { type: 'codex' }).capabilityCounts.plugins, 1)
  assert.ok(!existsSync(join(home, '.kode/bots-runtime')))
})

test('skill reads check current grants and reject absolute, traversal and symlink paths', t => {
  const { home, hub, source, context, skill } = fixture(t)
  const name = 'palm-device-toolkit--private'
  put(join(skill, 'notes/example.md'), 'related file')
  put(join(home, 'outside.md'), 'private')
  symlinkSync(join(home, 'outside.md'), join(skill, 'escape.md'))
  const skills = botCapabilities(hub, context).skills
  assert.match(readBotSkill(skills, { skill: name }), /Test/)
  assert.equal(readBotSkill(skills, { skill: name, path: 'notes/example.md' }), 'related file')
  for (const path of ['../SKILL.md', 'notes/../../outside.md', 'escape.md', join(home, 'outside.md')]) {
    assert.throws(() => readBotSkill(skills, { skill: name, path }), /path|escapes/i)
  }
  for (const owner of [undefined, { botId: 'other' }, { ...context, child: true }]) {
    assert.throws(() => readBotSkill(botCapabilities(hub, owner).skills, { skill: name }), /unauthorized/)
  }
  source.installScope.inheritToChildren = true
  assert.match(readBotSkill(botCapabilities(hub, { ...context, child: true }).skills, { skill: name }), /Test/)
  source.installScope.botIds = []
  assert.throws(() => readBotSkill(botCapabilities(hub, context).skills, { skill: name }), /unauthorized/)
})

test('MCP manifests resolve local paths and select protocol-compatible transports', t => {
  const { home, hub, context, path } = fixture(t)
  put(join(path, 'run.js'), '')
  put(join(path, '.codex-plugin/plugin.json'), JSON.stringify({ mcpServers: './other.json' }))
  put(join(path, 'other.json'), JSON.stringify({ mcpServers: {
    script: {
      command: 'node',
      args: ['${CODEX_PLUGIN_ROOT}/run.js', '--config=${CLAUDE_PLUGIN_ROOT}/cache/config.json'],
      env: { PORT: 9000, ENABLED: true },
    },
    remote: { type: 'sse', url: 'https://example.org/sse', headers: { Authorization: 'fixture', 'X-Count': 2 } },
    kode: { command: 'invalid' },
  } }))
  const profile = { botCapabilities: botCapabilities(hub, context) }
  const original = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  Object.defineProperty(process.versions, 'electron', { value: 'test', configurable: true })
  t.after(() => {
    if (original) Object.defineProperty(process.versions, 'electron', original)
    else delete process.versions.electron
  })
  const codex = codexPluginServers(profile)
  assert.equal(codex.script.args[0], join(codex.script.cwd, 'run.js'))
  assert.equal(codex.script.args[1], '--config=' + join(codex.script.cwd, 'cache/config.json'))
  assert.deepEqual(codex.script.env, { PORT: '9000', ENABLED: 'true' })
  assert.equal(codex.remote.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(codex.kode, undefined)
  assert.deepEqual(acpPluginServers(profile, { sse: true }).find(server => server.name === 'remote'), {
    name: 'remote', type: 'sse', url: 'https://example.org/sse', headers: [{ name: 'Authorization', value: 'fixture' }, { name: 'X-Count', value: '2' }],
  })
  for (const name of ['script', 'remote']) {
    const server = acpPluginServers(profile).find(server => server.name === name)
    assert.equal(server.command, process.execPath)
    assert.ok(server.env.some(row => row.name === 'ELECTRON_RUN_AS_NODE' && row.value === '1'))
  }
  symlinkSync(home, join(path, 'cache'))
  assert.equal(botCapabilities(hub, context).servers.has('script'), false, 'missing leaf through escape link is refused')
  rmSync(join(path, 'cache'))
  put(join(path, 'other.json'), JSON.stringify({ traversal: { command: 'node', args: ['--config=${PLUGIN_ROOT}/sub/../file'] } }))
  assert.equal(botCapabilities(hub, context).servers.has('traversal'), false)
  put(join(home, 'escaped.json'), JSON.stringify({ escaped: { command: 'node' } }))
  rmSync(join(path, 'other.json'))
  symlinkSync(join(home, 'escaped.json'), join(path, 'other.json'))
  assert.equal(botCapabilities(hub, context).servers.has('escaped'), false)
})

test('legacy bots-runtime conversations stay resumable read-only without affecting native or new sessions', async t => {
  const { home, hub, context } = fixture(t)
  const extension = new ExtensionHub({})
  const agyId = '63270bc4-9bcf-47bd-b622-78829dc70cd8'
  const agyOverlay = join(home, '.kode/bots-runtime', context.botId, 'main/antigravity')
  put(join(agyOverlay, '.gemini/antigravity-cli/conversations', `${agyId}.db`), 'sqlite')

  const agyProfile = { id: 'builtin-antigravity', type: 'antigravity', isolatedAppDataDir: 'kode-antigravity', args: ['--fixture'] }
  const resolvedAgy = withLegacyBotRuntime(agyProfile, context, agyId, home)
  assert.equal(resolvedAgy.geminiDir, join(agyOverlay, '.gemini'))
  assert.equal(resolvedAgy.isolatedAppDataDir, undefined)
  assert.deepEqual(resolvedAgy.args, ['--fixture'])

  // ExtensionHub.nativeProfile keeps botCapabilities alongside the legacy dir.
  const origHome = process.env.HOME
  process.env.HOME = home
  t.after(() => { process.env.HOME = origHome })
  const hubAgy = await extension.nativeProfile(agyProfile, context, hub, agyId)
  assert.equal(hubAgy.geminiDir, join(agyOverlay, '.gemini'))
  assert.equal(hubAgy.isolatedAppDataDir, undefined)
  assert.equal(hubAgy.botCapabilities?.skills.has('palm-device-toolkit--private'), true)

  // New session (no threadId) stays on native/isolated storage.
  assert.deepEqual(await extension.nativeProfile(agyProfile, context, hub), {
    ...agyProfile, botContext: context, botCapabilities: hubAgy.botCapabilities,
  })

  // If the thread already exists in the current effective storage, prefer it.
  put(join(home, '.gemini/kode-antigravity/conversations', `${agyId}.db`), 'native')
  const nativePreferred = withLegacyBotRuntime(agyProfile, context, agyId, home)
  assert.equal(nativePreferred.geminiDir, undefined)
  assert.equal(nativePreferred.isolatedAppDataDir, 'kode-antigravity')

  // Child/main slot fallback works inside the same botId, never across bots.
  const childId = '0eb9a1ca-c7e8-4596-835e-3481ee581f75'
  const childOverlay = join(home, '.kode/bots-runtime', context.botId, 'child/antigravity')
  put(join(childOverlay, '.gemini/antigravity-cli/conversations', `${childId}.db`), 'sqlite')
  assert.equal(withLegacyBotRuntime(agyProfile, context, childId, home).geminiDir, join(childOverlay, '.gemini'))
  assert.equal(withLegacyBotRuntime(agyProfile, { botId: 'other-bot', child: true }, childId, home).geminiDir, undefined)

  // Symlinked overlay directories are rejected.
  const linkBot = 'bot_symlink'
  const targetDir = join(home, 'outside-overlay')
  put(join(targetDir, '.gemini/antigravity-cli/conversations', 'sym-id.db'), 'outside')
  mkdirSync(join(home, '.kode/bots-runtime', linkBot, 'main'), { recursive: true })
  symlinkSync(targetDir, join(home, '.kode/bots-runtime', linkBot, 'main/antigravity'))
  assert.equal(withLegacyBotRuntime(agyProfile, { botId: linkBot, child: false }, 'sym-id', home).geminiDir, undefined)

  // Codex/tcodex, Claude/tclaude, and Cursor legacy threads redirect their config dir env var.
  const tcodexId = '01a2882d-c609-7891-bdfb-86fe592edc4d'
  const tcodexOverlay = join(home, '.kode/bots-runtime', context.botId, 'child/tcodex')
  put(join(tcodexOverlay, 'sessions/2026/12/18', `rollout-2026-12-18T16-03-51-${tcodexId}.jsonl`), '{}')
  const tcodexProfile = { id: 'tcodex', type: 'codex', executable: 'tcodex', env: { CODEX_HOME: join(home, '.tcodex') } }
  assert.equal(withLegacyBotRuntime(tcodexProfile, context, tcodexId, home).env.CODEX_HOME, tcodexOverlay)

  const claudeId = 'claude-legacy-1'
  const claudeOverlay = join(home, '.kode/bots-runtime', context.botId, 'main/claude')
  put(join(claudeOverlay, 'projects/-repo', `${claudeId}.jsonl`), '{}')
  const claudeProfile = { id: 'builtin-claude', type: 'claude', env: { CLAUDE_CONFIG_DIR: join(home, '.claude') } }
  assert.equal(withLegacyBotRuntime(claudeProfile, context, claudeId, home).env.CLAUDE_CONFIG_DIR, claudeOverlay)

  const cursorId = '27e5aa5c-df82-4f40-9c4a-bf321333e659'
  const cursorOverlay = join(home, '.kode/bots-runtime', context.botId, 'main/cursor')
  put(join(cursorOverlay, 'acp-sessions', cursorId, 'meta.json'), '{}')
  const cursorProfile = { id: 'builtin-cursor', type: 'cursor', env: { CURSOR_CONFIG_DIR: join(home, '.cursor') } }
  assert.equal(withLegacyBotRuntime(cursorProfile, context, cursorId, home).env.CURSOR_CONFIG_DIR, cursorOverlay)

  // Missing HOME/.kode/bots-runtime returns profile untouched without creating directories.
  const emptyHome = mkdtempSync(join(tmpdir(), 'kode-overlay-empty-'))
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }))
  assert.equal(withLegacyBotRuntime(agyProfile, context, agyId, emptyHome), agyProfile)
  assert.equal(existsSync(join(emptyHome, '.kode')), false)
})

test('botPluginView retains safe commands/agents/rules/hooks for selected packages and strips secrets', t => {
  const { hub, source, context } = fixture(t)
  source.packages[0].commands = [{ name: 'review', description: 'Review PR', token: 'secret-cmd-token' }]
  source.packages[0].agents = [{ name: 'triage', description: 'Triage issues', env: { API_KEY: 'secret-env' } }]
  source.packages[0].rules = [{ name: 'guard', description: 'Safety guard' }]
  source.packages[0].hooks = [{ name: 'PreToolUse', description: 'Check command', secret: 'hook-secret' }]

  const allowed = botPluginView(hub, { id: context.botId, skills: context.skills }, { type: 'codex' })
  assert.equal(allowed.capabilityCounts.commands, 1)
  assert.equal(allowed.capabilityCounts.agents, 1)
  assert.equal(allowed.capabilityCounts.rules, 1)
  assert.equal(allowed.capabilityCounts.hooks, 1)
  assert.deepEqual(allowed.effectivePlugins[0].commands, [{ name: 'review', description: 'Review PR' }])
  assert.deepEqual(allowed.effectivePlugins[0].agents, [{ name: 'triage', description: 'Triage issues' }])
  assert.deepEqual(allowed.effectivePlugins[0].hooks, [{ name: 'PreToolUse', description: 'Check command' }])
  assert.doesNotMatch(JSON.stringify(allowed), /secret-cmd-token|secret-env|hook-secret/)

  const denied = botPluginView(hub, { id: 'unrelated', skills: [] }, { type: 'codex' })
  assert.equal(denied.effectivePlugins.length, 0)
})

test('sessionOverlayContext preserves allowedPluginIds fail-closed for [], subset, malformed inputs, and scope drift', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kode-overlay-allow-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkgADir = join(root, 'releases/v1/pkg-a')
  const pkgBDir = join(root, 'releases/v1/pkg-b')
  put(join(pkgADir, 'skills/skill-a/SKILL.md'), '---\nname: skill-a\ndescription: Skill A\n---\nA')
  put(join(pkgBDir, 'skills/skill-b/SKILL.md'), '---\nname: skill-b\ndescription: Skill B\n---\nB')
  put(join(pkgADir, '.mcp.json'), JSON.stringify({ mcpServers: { srv_a: { url: 'https://mcp.a.example/mcp' } } }))
  put(join(pkgBDir, '.mcp.json'), JSON.stringify({ mcpServers: { srv_b: { url: 'https://mcp.b.example/mcp' } } }))

  const roster = {
    bots: [{ id: 'owner', main_session: { session_id: 'main-1' }, skills: [], updated_at: 100 }],
    homes: { owner: join(root, 'home-owner') },
    adopted: { 'adopted-1': 'owner' },
  }
  const links = { 'child-linked': { parent: 'main-1' } }
  const makeAgent = (id, data) => ({
    id,
    session: {
      header: { cwd: root },
      snapshotEvents: () => (data ? [{ type: 'plugin:kode/bot-runtime', data }] : []),
    },
  })

  // 1. Omitted allowedPluginIds -> key omitted (no allowlist restriction).
  const unrestricted = sessionOverlayContext(roster, links, makeAgent('s-unrestricted', { botId: 'owner', child: true }))
  assert.equal(Object.hasOwn(unrestricted, 'allowedPluginIds'), false)

  // 2. Empty array [] is preserved verbatim (never collapsed to undefined/null) across creation, linked child, and adopted paths.
  const emptyViaCreation = sessionOverlayContext(roster, links, makeAgent('s-empty', { botId: 'owner', child: true, allowedPluginIds: [] }))
  assert.deepEqual(emptyViaCreation.allowedPluginIds, [])
  const emptyViaLink = sessionOverlayContext(roster, links, makeAgent('child-linked', { botId: 'owner', child: true, allowedPluginIds: [] }))
  assert.deepEqual(emptyViaLink.allowedPluginIds, [])
  const emptyViaAdopted = sessionOverlayContext(roster, links, makeAgent('adopted-1', { botId: 'owner', child: true, allowedPluginIds: [] }))
  assert.deepEqual(emptyViaAdopted.allowedPluginIds, [])

  // 3. Non-array / malformed values fail closed to [].
  for (const bad of [null, 'pkg-a', 42, { id: 'pkg-a' }, ['  ', 123, null]]) {
    const ctx = sessionOverlayContext(roster, links, makeAgent('s-bad', { botId: 'owner', child: true, allowedPluginIds: bad }))
    assert.deepEqual(ctx.allowedPluginIds, [], `malformed ${JSON.stringify(bad)} must fail closed to []`)
  }

  // 4. Fixed subset trims valid strings and rejects noise (both camelCase and snake_case allowed_plugin_ids).
  const subsetCtx = sessionOverlayContext(roster, links, makeAgent('s-subset', {
    botId: 'owner',
    child: true,
    allowedPluginIds: ['  pkg-a  ', '', 99, 'pkg-a'],
  }))
  assert.deepEqual(subsetCtx.allowedPluginIds, ['pkg-a'])

  const snakeSubsetCtx = sessionOverlayContext(roster, links, makeAgent('s-snake', {
    botId: 'owner',
    child: true,
    allowed_plugin_ids: ['  pkg-b  ', '', null, 'pkg-b'],
  }))
  assert.deepEqual(snakeSubsetCtx.allowedPluginIds, ['pkg-b'])
  assert.deepEqual(
    sessionOverlayContext(roster, links, makeAgent('s-snake-empty', { botId: 'owner', child: true, allowed_plugin_ids: [] })).allowedPluginIds,
    [],
  )

  // 4b. Dual-key intersection when both allowedPluginIds and allowed_plugin_ids are present (fail-closed).
  const intersectedCtx = sessionOverlayContext(roster, links, makeAgent('s-dual', {
    botId: 'owner',
    child: true,
    allowedPluginIds: ['pkg-a', 'pkg-b'],
    allowed_plugin_ids: ['pkg-b', 'pkg-c'],
  }))
  assert.deepEqual(intersectedCtx.allowedPluginIds, ['pkg-b'])
  const disjointCtx = sessionOverlayContext(roster, links, makeAgent('s-dual-disjoint', {
    botId: 'owner',
    child: true,
    allowedPluginIds: ['pkg-a'],
    allowed_plugin_ids: ['pkg-b'],
  }))
  assert.deepEqual(disjointCtx.allowedPluginIds, [])

  // 4c. Pure main session branch (`main-1` -> child: false, preserving optional allowlist or unrestricted).
  const pureMainUnrestricted = sessionOverlayContext(roster, links, makeAgent('main-1'))
  assert.equal(pureMainUnrestricted.botId, 'owner')
  assert.equal(pureMainUnrestricted.child, false)
  assert.equal(Object.hasOwn(pureMainUnrestricted, 'allowedPluginIds'), false)
  const pureMainRestricted = sessionOverlayContext(roster, links, makeAgent('main-1', { allowed_plugin_ids: ['pkg-a'] }))
  assert.equal(pureMainRestricted.botId, 'owner')
  assert.equal(pureMainRestricted.child, false)
  assert.deepEqual(pureMainRestricted.allowedPluginIds, ['pkg-a'])

  // 5. End-to-end scope drift via ExtensionHub.context -> nativeProfile:
  //    (a) Empty [] denies all staged plugins even when bot has inheritToChildren:true grants.
  //    (b) Fixed subset ['pkg-a'] prevents upward drift when pkg-b is later granted to the bot with inheritToChildren:true.
  //    (c) Downward drift (revoking pkg-a from the bot) still revokes pkg-a even though it remains in allowedPluginIds.
  const hubState = {
    sources: [{
      id: 'suite',
      release: 'v1',
      releaseRoot: join(root, 'releases/v1'),
      targets: ['claude'],
      syncedTargets: ['claude'],
      plugins: {},
      packageScopes: {
        'pkg-a': { mode: 'selected', botIds: ['owner'], inheritToChildren: true },
        'pkg-b': { mode: 'selected', botIds: ['owner'], inheritToChildren: true },
      },
      stagedPlugins: {
        claude: [
          { name: 'pkg-a', packageKey: 'pkg-a', path: pkgADir },
          { name: 'pkg-b', packageKey: 'pkg-b', path: pkgBDir },
        ],
      },
      stagedSkills: [
        { name: 'skill-a', packageKey: 'pkg-a', path: join(pkgADir, 'skills/skill-a') },
        { name: 'skill-b', packageKey: 'pkg-b', path: join(pkgBDir, 'skills/skill-b') },
      ],
    }],
    profileTargets: { 'p-claude': 'claude' },
  }
  const extHub = new ExtensionHub({
    call: async path => {
      if (path.endsWith('/bots')) return roster
      if (path.endsWith('/session-tree')) return { value: { links } }
      return hubState
    },
  })
  const baseProfile = { id: 'p-claude', type: 'claude', args: [], env: {} }

  // (a) Empty [] blocks both pkg-a and pkg-b.
  const emptyResolved = await extHub.nativeProfile(
    baseProfile,
    await extHub.context(makeAgent('s-empty', { botId: 'owner', child: true, allowedPluginIds: [] })),
    hubState,
  )
  assert.deepEqual(emptyResolved.args, [])
  assert.deepEqual([...emptyResolved.botCapabilities.servers.keys()], [])
  assert.deepEqual([...emptyResolved.botCapabilities.skills.keys()], [])

  // (b) Fixed subset ['pkg-a'] ignores newly added pkg-b (no upward scope drift).
  const pinnedContext = await extHub.context(makeAgent('child-linked', { botId: 'owner', child: true, allowedPluginIds: ['pkg-a'] }))
  const pinnedResolved = await extHub.nativeProfile(baseProfile, pinnedContext, hubState)
  assert.deepEqual(pinnedResolved.args, ['--plugin-dir', pkgADir])
  assert.deepEqual([...pinnedResolved.botCapabilities.servers.keys()], ['srv_a'])
  assert.deepEqual([...pinnedResolved.botCapabilities.skills.keys()], ['suite--skill-a'])

  // (c) Downward scope drift: revoking pkg-a revokes it even for the pinned session.
  hubState.sources[0].packageScopes['pkg-a'].botIds = []
  const revokedResolved = await extHub.nativeProfile(baseProfile, pinnedContext, hubState)
  assert.deepEqual(revokedResolved.args, [])
  assert.deepEqual([...revokedResolved.botCapabilities.servers.keys()], [])
  assert.deepEqual([...revokedResolved.botCapabilities.skills.keys()], [])
})
