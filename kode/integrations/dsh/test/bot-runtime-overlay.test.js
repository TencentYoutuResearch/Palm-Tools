import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { localSkills } from '../src/bot-skills.js'
import { botPluginView, materializeBotOverlay, prepareClaudeResume } from '../src/bot-runtime-overlay.js'
import { ExtensionHub, sessionOverlayContext } from '../src/extension-hub.js'
import { apply as applyHost } from '../src/host.js'
import { withNativePlugins } from '../src/native-extensions.js'
import { lookupReviews } from '../src/review-status-api.js'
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
  const launch = (id, owner) => {
    const type = id === 'tclaude' ? 'claude' : id === 'tcodex' ? 'codex' : id
    const profile = withNativePlugins({ type, id }, hub.sources, hub.profileTargets, {}, owner)
    return materializeBotOverlay(profile, hub, owner, home)
  }
  return { home, hub, source, context, launch, path, skill }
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

test('all seven CLIs and DSH isolate main, child, unselected and ordinary sessions; overlays preserve global skills', t => {
  const { home, hub, source, context, launch, path } = fixture(t)
  put(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'), 'placeholder')
  put(join(home, '.gemini/antigravity-cli/mcp/palm-device-toolkit_fixture/marker'), 'placeholder')
  for (const [id, variable] of Object.entries({
    claude: 'CLAUDE_CONFIG_DIR', tclaude: 'CLAUDE_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR',
    codebuddy: 'CODEBUDDY_CONFIG_DIR', codex: 'CODEX_HOME', tcodex: 'CODEX_HOME', antigravity: null, dsh: 'DSH_AGENTS_HOME',
  })) {
    const global = join(home, id === 'dsh' ? '.agents' : variable ? `.${id}` : '.gemini/config')
    put(join(global, 'skills/global/SKILL.md'))
    const config = profile => variable ? profile.env[variable] : join(profile.geminiDir, 'config')
    const check = (owner, enabled) => {
      const profile = launch(id, owner)
      const root = config(profile)
      const overlayRoot = variable ? root : dirname(profile.geminiDir)
      const marker = join(overlayRoot, '.kode-overlay-kind')
      assert.ok(root.startsWith(join(home, '.kode/bots-runtime', owner.botId)))
      if (id === 'dsh') {
        assert.ok(!existsSync(marker))
      } else {
        assert.ok(lstatSync(marker).isFile() && !lstatSync(marker).isSymbolicLink())
        assert.equal(readFileSync(marker, 'utf8'), id)
      }
      assert.ok(existsSync(join(root, 'skills/personal/SKILL.md')))
      assert.ok(existsSync(join(root, 'skills/global/SKILL.md')))
      if (variable) assert.equal(existsSync(join(root, 'skills/palm-device-toolkit--private/SKILL.md')), enabled)
      if (variable === 'CODEX_HOME') {
        assert.equal(readFileSync(join(root, 'config.toml'), 'utf8').includes('sample@kode-bot-'), enabled)
        assert.equal(existsSync(join(root, 'plugins/cache/kode-bot-palm-device-toolkit/sample/1.2.3/.codex-plugin/plugin.json')), enabled)
      } else if (!variable) {
        assert.equal(existsSync(join(root, 'plugins/sample/plugin.json')), enabled)
        for (const entry of ['antigravity-oauth-token', 'mcp/palm-device-toolkit_fixture/marker']) {
          assert.equal(realpathSync(join(profile.geminiDir, 'antigravity-cli', entry)), realpathSync(join(home, '.gemini/antigravity-cli', entry)))
        }
      } else if (id !== 'dsh') assert.deepEqual(profile.args ?? [], enabled ? ['--plugin-dir', path] : [])
      return root
    }
    const main = check(context, true)
    const child = { ...context, child: true }
    assert.notEqual(main, check(child, false))
    check({ ...context, botId: 'unselected' }, false)
    source.packageScopes = { '.': { ...source.installScope, inheritToChildren: true } }
    check(child, true)
    source.packageScopes = {}
    check(child, false)
    const ordinary = launch(id)
    assert.ok(!ordinary.args && !ordinary.geminiDir && !ordinary.env)
    assert.ok(!existsSync(join(global, 'skills/palm-device-toolkit--private')))
  }
  assert.equal(botPluginView(hub, { id: context.botId, skills: context.skills }, { id: 'claude' }).capabilityCounts.skills, 2)
  assert.deepEqual(botPluginView(hub, { id: 'other' }, { id: 'claude' }).effectivePlugins, [])
})

test('dynamic directory-<hash> overlays write normalized non-symlink .kode-overlay-kind markers', t => {
  const { home, context } = fixture(t)
  const victim = join(home, 'victim-marker')
  put(victim, 'untouched')
  const cases = [
    {
      id: 'dyn-codex', target: 'directory-codex', expected: 'codex',
      profile: { id: 'dyn-codex', type: 'codex', env: { CODEX_HOME: join(home, 'custom-codex') } },
    },
    {
      id: 'dyn-tcodex', target: 'directory-tcodex', expected: 'tcodex',
      profile: { id: 'dyn-tcodex', type: 'codex', executable: '/usr/local/bin/tcodex', env: { CODEX_HOME: join(home, 'custom-tcodex') } },
    },
    {
      id: 'dyn-custom-tcodex', target: 'directory-custom-tcodex', expected: 'tcodex',
      profile: { id: 'dyn-custom-tcodex', type: 'custom', protocol: 'codex', executable: 'C:\\tools\\tcodex.exe', env: { CODEX_HOME: join(home, 'custom-win-tcodex') } },
    },
    {
      id: 'dyn-claude', target: 'directory-claude', expected: 'claude',
      skillsDir: join(home, 'custom-claude/skills'),
      profile: { id: 'dyn-claude', type: 'claude', env: { CLAUDE_CONFIG_DIR: join(home, 'custom-claude') } },
    },
    {
      id: 'dyn-tclaude', target: 'directory-tclaude', expected: 'tclaude',
      skillsDir: join(home, 'custom-tclaude/skills'),
      profile: { id: 'dyn-tclaude', type: 'claude', executable: '/opt/bin/tclaude', env: { CLAUDE_CONFIG_DIR: join(home, 'custom-tclaude') } },
    },
    {
      id: 'dyn-codebuddy', target: 'directory-codebuddy', expected: 'codebuddy',
      skillsDir: join(home, 'custom-codebuddy/skills'),
      profile: { id: 'dyn-codebuddy', type: 'codebuddy', env: { CODEBUDDY_CONFIG_DIR: join(home, 'custom-codebuddy') } },
    },
    {
      id: 'dyn-antigravity', target: 'directory-antigravity', expected: 'antigravity',
      profile: { id: 'dyn-antigravity', type: 'antigravity', env: { HOME: join(home, 'custom-agy-home') } },
    },
  ]
  const profileTargets = Object.fromEntries(cases.map(row => [row.id, row.target]))
  const targets = Object.fromEntries(cases.filter(row => row.skillsDir).map(row => [row.target, row.skillsDir]))
  const dynamicHub = { sources: [], profileTargets, targets }

  for (const child of [false, true]) {
    const owner = { ...context, child }
    for (const row of cases) {
      const overlayRoot = join(home, '.kode/bots-runtime', owner.botId, child ? 'child' : 'main', row.target)
      mkdirSync(overlayRoot, { recursive: true })
      const marker = join(overlayRoot, '.kode-overlay-kind')
      symlinkSync(victim, marker)

      const materialized = materializeBotOverlay(row.profile, dynamicHub, owner, home)
      const actualRoot = row.expected === 'antigravity'
        ? dirname(materialized.geminiDir)
        : materialized.env.CODEX_HOME ?? materialized.env.CLAUDE_CONFIG_DIR ?? materialized.env.CODEBUDDY_CONFIG_DIR
      assert.equal(actualRoot, overlayRoot)
      assert.equal(readFileSync(victim, 'utf8'), 'untouched')
      assert.ok(lstatSync(marker).isFile() && !lstatSync(marker).isSymbolicLink())
      assert.equal(readFileSync(marker, 'utf8'), row.expected)
    }
  }
})

test('agent-hub links cannot be copied back via localSkills; stale bot skill links disappear', async t => {
  const { home, context, launch, skill } = fixture(t)
  const root = join(home, '.claude/skills')
  put(join(root, 'local/SKILL.md'))
  symlinkSync(skill, join(root, 'managed'))
  assert.deepEqual((await localSkills({ home })).map(row => row.slug), ['local'])
  const config = launch('claude', context).env.CLAUDE_CONFIG_DIR
  assert.equal(realpathSync(join(config, 'skills/personal')), realpathSync(join(context.home, '.kode/skills/personal')))
  launch('claude', { ...context, skills: [] })
  assert.ok(!existsSync(join(config, 'skills/personal')))
  assert.ok(existsSync(join(root, 'local/SKILL.md')))
})

test('Codex migrates legacy overlay links and prunes its copies without following global cache links', t => {
  const { home, context, launch, source, path } = fixture(t)
  const root = join(home, '.kode/bots-runtime', context.botId, 'main/codex')
  const market = 'kode-bot-palm-device-toolkit'
  const versions = join(root, 'plugins/cache', market, 'sample')
  const version = join(versions, '1.2.3')
  const marketRoot = join(root, 'bot-marketplaces', market)
  const local = join(marketRoot, 'plugins/sample')
  const global = join(home, '.codex/plugins/cache/global/sample/1.0.0/authored.txt')
  put(global, 'global')
  const foreign = join(versions, '0.0.1/user-file')
  put(foreign, 'local')
  mkdirSync(version, { recursive: true })
  mkdirSync(dirname(local), { recursive: true })
  symlinkSync(join(path, '.codex-plugin'), join(version, '.codex-plugin'))
  symlinkSync(join(path, '.mcp.json'), join(version, '.mcp.json'))
  symlinkSync(path, local)
  symlinkSync(join(path, 'skills'), join(path, 'linked-skills'))

  launch('codex', context)
  for (const dir of [version, local]) {
    assert.ok(lstatSync(dir).isDirectory())
    assert.ok(lstatSync(join(dir, '.codex-plugin')).isDirectory())
    for (const file of ['.codex-plugin/plugin.json', '.mcp.json']) {
      assert.ok(lstatSync(join(dir, file)).isFile())
      assert.equal(realpathSync(join(dir, file)), join(realpathSync(dir), file))
      assert.equal(readFileSync(join(dir, file), 'utf8'), readFileSync(join(path, file), 'utf8'))
    }
    assert.equal(realpathSync(join(dir, 'linked-skills')), join(realpathSync(dir), 'skills'))
  }
  const inode = lstatSync(version).ino
  launch('codex', context)
  assert.equal(lstatSync(version).ino, inode)

  for (const [release, versionName] of [['replacement', '1.2.3'], ['upgrade', '1.2.4']]) {
    const replacement = join(dirname(path), release)
    put(join(replacement, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'sample', version: versionName }))
    put(join(replacement, '.mcp.json'), JSON.stringify({ release }))
    source.stagedPlugins.codex[0] = { ...source.stagedPlugins.codex[0], path: replacement }
    launch('codex', context)
    for (const dir of [join(versions, versionName), local]) {
      assert.deepEqual(JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')), { release })
    }
  }
  assert.ok(!existsSync(version))
  source.installScope = { ...source.installScope, botIds: [] }
  launch('codex', context)
  assert.ok(!existsSync(marketRoot))
  assert.ok(!existsSync(join(versions, '1.2.4')))
  assert.equal(readFileSync(foreign, 'utf8'), 'local')
  assert.equal(readFileSync(global, 'utf8'), 'global')
  assert.ok(lstatSync(join(root, 'plugins/cache/global')).isSymbolicLink())
  assert.ok(existsSync(join(path, '.codex-plugin/plugin.json')))
})

test('overlay catalog families differ; invalidate closes idle only and retires active on completion', async () => {
  const adapter = new AgentRuntimeAdapter({}, {})
  const key = (botId, child) => adapter.catalogKey('x', { type: 'codex', overlayContext: { botId, child } }, 1)
  assert.equal(new Set([key('a', false), key('a', true), key('b', false)]).size, 3)
  const closed = []
  for (const id of ['idle', 'busy', 'other']) adapter.live.set(id, { profile: { botRuntime: { botId: id === 'other' ? 'b' : 'a' } }, close: () => closed.push(id) })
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

test('reviewCodexHomes and Host kodeExtensionHub expose tapd_taihu-only authorized main homes while excluding unauthorized, disabled, and child homes', async t => {
  const home = mkdtempSync(join(tmpdir(), 'kode-hub-homes-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  put(join(home, '.codex/config.toml'), '')

  const makeRelease = name => {
    const dir = join(home, 'releases', name)
    put(join(dir, '.codex-plugin/plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
    put(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { tapd_taihu: { command: 'true' } } }))
    return dir
  }
  const tapdRelease = makeRelease('tapd-helper')
  const disabledPkgRelease = makeRelease('disabled-pkg-helper')
  const sourceDisabledRelease = makeRelease('source-disabled-helper')
  const disabledPluginRelease = makeRelease('disabled-plugin-helper')
  const unrelatedRelease = makeRelease('unrelated-helper')

  for (const id of [
    'allowed_tapd', 'unauthorized', 'revoked', 'deleted_bot',
    'disabled_pkg_bot', 'source_disabled_bot', 'disabled_plugin_bot', 'unrelated_mcp_bot',
  ]) {
    put(join(home, `.kode/bots-runtime/${id}/main/codex/config.toml`), '')
  }
  for (const id of ['allowed_tapd', 'child_only']) {
    put(join(home, `.kode/bots-runtime/${id}/child/codex/config.toml`), '')
  }

  const roster = {
    bots: [
      'allowed_tapd', 'child_only', 'unauthorized', 'revoked',
      'disabled_pkg_bot', 'source_disabled_bot', 'disabled_plugin_bot', 'unrelated_mcp_bot',
    ].map(id => ({ id })),
  }
  const hubSnapshot = {
    sources: [{
      id: 'tapd-suite',
      targets: ['codex'],
      disabledPackages: ['source-disabled-pkg'],
      installScope: { mode: 'selected', botIds: ['revoked'], inheritToChildren: true },
      packageScopes: {
        'tapd-only': { mode: 'selected', botIds: ['allowed_tapd', 'child_only', 'deleted_bot', 'missing_local'], inheritToChildren: true },
        'disabled-pkg': { mode: 'selected', botIds: ['disabled_pkg_bot'] },
        'source-disabled-pkg': { mode: 'selected', botIds: ['source_disabled_bot'] },
        'disabled-plugin-pkg': { mode: 'selected', botIds: ['disabled_plugin_bot'] },
        'unrelated-pkg': { mode: 'selected', botIds: ['unrelated_mcp_bot'] },
      },
      packages: [
        { key: 'tapd-only', mcp: [{ name: 'tapd_taihu' }] },
        { key: 'disabled-pkg', enabled: false, mcp: [{ name: 'tapd_taihu' }] },
        { key: 'source-disabled-pkg', mcp: [{ name: 'tapd_taihu' }] },
        { key: 'disabled-plugin-pkg', mcp: [{ name: 'tapd_taihu' }] },
        { key: 'unrelated-pkg', mcp: [{ name: 'other_mcp' }] },
      ],
      stagedPlugins: {
        codex: [
          { name: 'tapd-helper', packageKey: 'tapd-only', path: tapdRelease },
          { name: 'disabled-pkg-helper', packageKey: 'disabled-pkg', path: disabledPkgRelease },
          { name: 'source-disabled-helper', packageKey: 'source-disabled-pkg', path: sourceDisabledRelease },
          { name: 'disabled-plugin-helper', packageKey: 'disabled-plugin-pkg', enabled: false, path: disabledPluginRelease },
          { name: 'unrelated-helper', packageKey: 'unrelated-pkg', path: unrelatedRelease },
        ],
      },
    }],
  }

  const collect = async iterable => {
    const out = []
    for await (const item of iterable) out.push(item)
    return out
  }
  const expectedHome = join(home, '.kode/bots-runtime/allowed_tapd/main/codex')

  const directHub = new ExtensionHub({
    async call(path) {
      return path.endsWith('/bots') ? roster : hubSnapshot
    },
  })
  assert.deepEqual(await collect(directHub.reviewCodexHomes({ home })), [expectedHome])
  assert.match(readFileSync(join(expectedHome, 'config.toml'), 'utf8'), /tapd-helper@kode-bot-/)
  assert.equal(readFileSync(join(home, '.kode/bots-runtime/allowed_tapd/child/codex/config.toml'), 'utf8'), '')
  assert.equal(readFileSync(join(home, '.kode/bots-runtime/child_only/child/codex/config.toml'), 'utf8'), '')

  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/v1/messaging/node') return res.end(JSON.stringify({ node_id: 'local-test' }))
    if (req.url === '/api/v1/messaging/workbench/bots') return res.end(JSON.stringify(roster))
    if (req.url === '/api/v1/messaging/workbench/agent-hub') return res.end(JSON.stringify(hubSnapshot))
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not found' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())

  const tokenFile = join(home, 'bridge.token')
  put(tokenFile, 'fixture-token\n')
  const provided = new Map()
  const disposers = []
  const ctx = {
    agents: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect: fn => { disposers.push(fn()) },
    provide: (key, value) => { provided.set(key, value) },
    logger: { info() {}, warn() {} },
  }
  try {
    await applyHost(ctx, {
      url: `http://127.0.0.1:${server.address().port}`,
      tokenFile,
      stateFile: join(home, 'state.json'),
      autoProvision: false,
      sharedBackendState: false,
      publishWorkbenchConnection: false,
      wecomBridge: false,
      tapdBridge: false,
      agentRuntime: false,
      runtimeBridge: false,
      resumeInactive: false,
    })
    const exposedHub = provided.get('kodeExtensionHub')
    assert.ok(exposedHub)
    assert.deepEqual(Object.keys(exposedHub), ['reviewCodexHomes'])
    assert.equal('prepareMcp' in exposedHub, false)
    assert.equal('change' in exposedHub, false)
    assert.deepEqual(await collect(exposedHub.reviewCodexHomes({ home })), [expectedHome])
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
  }
})

test('real agy and Codex detect only authorized native plugins in disposable homes', { skip: !process.env.KODE_TEST_OVERLAY_CLI }, async t => {
  const { home, context, launch } = fixture(t)
  for (const child of [false, true]) {
    const agy = launch('antigravity', { ...context, child })
    const codex = launch('codex', { ...context, child })
    const list = (exe, env) => JSON.parse(execFileSync(exe, ['plugin', 'list', '--json'], { cwd: home, env: { PATH: process.env.PATH, HOME: home, ...env } }))
    assert.equal(list('agy', { HOME: dirname(agy.geminiDir) }).some(p => p.name === 'sample' && p.enabled), !child)
    assert.equal(list('codex', codex.env).installed.some(p => p.name === 'sample' && p.enabled), !child)
    const servers = JSON.parse(execFileSync('codex', ['mcp', 'list', '--json'], { cwd: home, env: { PATH: process.env.PATH, HOME: home, ...codex.env } }))
    for (const name of ['gongfeng', 'tapd_taihu']) assert.equal(servers.some(server => server.name === name && server.enabled), !child)
    if (!child) {
      const url = 'https://git.woa.com/example/project/-/merge_requests/119'
      const hub = { async *reviewCodexHomes() { yield codex.env.CODEX_HOME } }
      assert.deepEqual(await lookupReviews([url], { hub, home }), { [url]: 'merged' })
    }
  }
})

test('Claude imports only the requested bot thread and preserves overlay writes', t => {
  const { home, launch, context } = fixture(t)
  const profile = launch('tclaude', context)
  const slug = home.replace(/[^a-zA-Z0-9]/g, '-')
  const src = join(home, '.tclaude/projects', slug)
  const dest = join(profile.env.CLAUDE_CONFIG_DIR, 'projects', slug)
  put(join(src, 'old.jsonl'))
  put(join(src, 'old/subagents/log'))
  put(join(src, 'other.jsonl'))
  put(join(src, '../unrelated/old.jsonl'))
  put(join(src, 'new.jsonl'))
  put(join(dest, 'new.jsonl'), 'local')
  if (process.platform !== 'win32') symlinkSync(join(src, 'gone'), join(dest, 'old.jsonl'))
  for (const id of ['old', 'new', 'old']) assert.equal(prepareClaudeResume(profile, home, id), true)
  assert.equal(readFileSync(join(dest, 'new.jsonl'), 'utf8'), 'local')
  assert.equal(readFileSync(join(dest, 'old.jsonl'), 'utf8'), 'example')
  assert.equal(realpathSync(join(dest, 'old')), realpathSync(join(src, 'old')))
  if (process.platform !== 'win32') assert.ok(lstatSync(join(dest, 'old.jsonl')).isSymbolicLink())
  assert.equal(existsSync(join(dest, 'other.jsonl')), false)
  assert.equal(existsSync(join(dest, '../unrelated')), false)
  assert.equal(prepareClaudeResume(profile, home, '../unrelated/old'), false)
})
