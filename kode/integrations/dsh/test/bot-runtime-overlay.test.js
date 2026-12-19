import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { botPluginView } from '../src/bot-runtime-overlay.js'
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
