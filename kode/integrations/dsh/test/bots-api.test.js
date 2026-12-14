import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { agentFor, botAgentTypes, botRoutines, botsView, botTemplates, greetingPrompt, registerBotsApi, runBotForWatch, storedBot } from '../src/bots-api.js'

const runtime = {
  hasRuntime: type => type !== 'missing',
  profiles: {
    list: () => [{ id: 'p-claude', name: 'Claude Code', type: 'claude' }, { id: 'p-tclaude', name: 'TClaude', type: 'claude' }, { id: 'p-x', name: 'Gone', type: 'missing' }],
    sharedState: { desktop_ids: { 'p-claude': 'claude', 'p-tclaude': 'tclaude' } },
  },
}

test('a bot never picks a built-in Agent that dsh hides behind its desktop twin', () => {
  const twins = {
    hasRuntime: () => true,
    appearance: { profilesView: () => [{ id: 'p-desk', name: 'Cursor', type: 'cursor' }] },
    profiles: { list: () => [{ id: 'builtin-cursor', name: 'Cursor', type: 'cursor', origin: 'builtin' }, { id: 'p-desk', name: 'Cursor', type: 'cursor' }], sharedState: { desktop_ids: {} } },
  }
  assert.equal(agentFor(twins, 'cursor').id, 'p-desk')
})

test('bots map to the dsh Agent that runs their backend and only keep live main sessions', () => {
  assert.equal(agentFor(runtime, 'tclaude').id, 'p-tclaude', 'the desktop key wins over the Agent family')
  assert.equal(agentFor(runtime, 'codex'), null)
  const roster = { default_bot: 'b1', bots: [
    { id: 'b1', name: 'Kit', backend_key: 'tclaude', main_session: { runtime: 'dsh', session_id: 'live' } },
    { id: 'b2', name: 'Rex', backend_key: 'codex', main_session: { runtime: 'dsh', session_id: 'archived' } },
    { id: 'b3', name: 'Ann', backend_key: 'claude', main_session: { runtime: 'gui', session_id: 'live' } },
  ] }
  const view = botsView(roster, { runtime, sessions: [{ sessionId: 'live' }, { sessionId: 'archived' }], archived: new Set(['archived']), workspaces: [{ id: 'w', title: 'kode', path: tmpdir(), extra: 1 }] })
  assert.deepEqual(view.bots.map(bot => [bot.agent, bot.agent_type, bot.main_session_id]), [['TClaude', 'claude', 'live'], [null, null, null], ['Claude Code', 'claude', null]])
  assert.deepEqual(view.agents.map(agent => agent.backend_key), ['claude', 'tclaude'])
  assert.deepEqual(view.workspaces, [{ id: 'w', title: 'kode', name: 'kode', path: tmpdir(), updatedAt: undefined }])
  const mismatched = botsView(roster, {
    runtime: { ...runtime, profiles: { ...runtime.profiles, binding: () => ({ profile: { id: 'p-claude' } }) } },
    sessions: [{ sessionId: 'live' }], archived: new Set(), workspaces: [],
  })
  assert.equal(mismatched.bots[0].main_session_id, 'live')
  assert.equal(mismatched.bots[0].main_agent_mismatch, true)
})

function harness({ owner = true } = {}) {
  const calls = [], created = []
  let handler
  const roster = { default_bot: 'b1', bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'plan', default_cwd: '/p/kode', model: null }], workspaces: { b1: '/p/kode' }, persona_prompts: { b1: '<kode-agent-persona name="Kit">…</kode-agent-persona>' } }
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: 'session-new' } } } },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceRegistry: { list: () => [], archivedSessionIds: [] },
  }
  const ctx = {
    get: name => services[name],
    connection: { admit: () => ({ peer: { principal: { kind: owner ? 'owner' : 'guest' } } }) },
    webServer: { register: route => { handler = route.handler; return () => {} } },
  }
  registerBotsApi(ctx, { call: async (path, body) => { calls.push(body); return roster } })
  const request = async (method, body) => {
    const req = { method, headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body) } }
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.body = JSON.parse(text) } }
    await handler(req, res)
    return res
  }
  return { request, calls, created }
}

test('starting a bot conversation sends the persona first, caps permissions and records the main session', async () => {
  const { request, calls, created } = harness()
  const res = await request('POST', { action: 'start', id: 'b1', message: 'Review src/lib.rs', idempotency_key: 'k1' })
  assert.deepEqual(res.body, { sessionId: 'session-new' })
  assert.equal(created[0].agent, 'p-claude')
  assert.equal(created[0].workspace, '/p/kode')
  assert.equal(created[0].permission, 'read-only', 'a plan-only bot starts read-only')
  assert.ok(created[0].task.startsWith('<kode-agent-persona') && created[0].task.endsWith('\n\nReview src/lib.rs'))
  assert.deepEqual(calls.at(-1), { action: 'set_main_session', id: 'b1', session: { runtime: 'dsh', session_id: 'session-new' } })
  assert.equal((await request('POST', { action: 'start', id: 'b1', message: '  ' })).statusCode, 400)
  assert.equal((await request('POST', { action: 'start', id: 'nope', message: 'hi' })).body.error, '这个伙伴已不存在')
  assert.equal((await request('POST', { action: 'drop_tables' })).statusCode, 400)
})

test('only the Host owner reaches bots', async () => {
  const { request } = harness({ owner: false })
  assert.equal((await request('GET')).statusCode, 403)
})

test('a bot owner can resolve unregistered directories and home-relative paths', async t => {
  const { mkdtemp, realpath, rm, symlink, writeFile } = await import('node:fs/promises')
  const { homedir, tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const folder = await mkdtemp(join(tmpdir(), 'kode-bot-workspace-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const alias = join(folder, 'alias'), file = join(folder, 'file')
  await symlink(folder, alias, 'junction')
  await writeFile(file, '')
  const { request, calls } = harness()
  const resolve = path => request('POST', { action: 'resolve_workspace_path', path })
  assert.deepEqual((await resolve(` ${alias} `)).body, { path: await realpath(folder) })
  assert.deepEqual((await resolve('~/')).body, { path: await realpath(homedir()) })
  for (const path of [file, join(folder, 'missing'), 'relative', '']) assert.equal((await resolve(path)).statusCode, 400)
  assert.equal(calls.length, 0)
  const guest = await harness({ owner: false }).request('POST', { action: 'resolve_workspace_path', path: folder })
  assert.equal(guest.statusCode, 403)
})

test("a bot without a chosen workspace starts in its own folder, created and registered on first use", async () => {
  const { mkdtemp, stat } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'kode-bots-'))
  const own = join(root, 'b1')
  const registered = [], created = []
  let handler
  const roster = { default_bot: 'b1', bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'default', model: null }], workspaces: { b1: own }, persona_prompts: { b1: 'P' } }
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: 's' } } } },
    workspaceRegistry: { list: () => registered, resolveByPath: async path => registered.find(row => row.path === path), create: async (path, title) => { registered.push({ path, title }) } },
  }
  registerBotsApi({ get: name => services[name], connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, webServer: { register: route => { handler = route.handler } } }, { call: async () => roster })
  const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
  await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify({ action: 'start', id: 'b1', message: 'hi' }) } }, res)
  assert.deepEqual(res.body, { sessionId: 's' })
  assert.ok((await stat(own)).isDirectory())
  assert.deepEqual(registered, [{ path: own, title: 'Kit' }])
  assert.equal(created[0].workspace, own)
})

test('a watch run starts the bot in the watched folder at the capped mode, keyed by the Kode request', async () => {
  const registered = [], created = []
  const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'acceptEdits', model: 'm' }], workspaces: { b1: '/bots/b1' }, persona_prompts: { b1: 'P' } }
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: `s${created.length}` } } } },
    workspaceRegistry: { list: () => registered, resolveByPath: async path => registered.find(row => row.path === path), create: async (path, title) => { registered.push({ path, title }) } },
  }
  const ctx = { get: name => services[name] }
  const backend = { call: async () => roster }
  const id = await runBotForWatch(ctx, backend, { bot_id: 'b1', task: 'Check docs', workspace: '/repo', permission: 'plan', title: 'Kit · Docs' }, 'watch.run-1')
  assert.equal(id, 's1')
  assert.deepEqual(registered, [{ path: '/repo', title: undefined }], 'a watched folder joins dsh as itself')
  assert.equal(created[0].permission, 'read-only')
  assert.equal(created[0].title, 'Kit · Docs')
  assert.equal(created[0].model, 'm')
  assert.ok(created[0].task.startsWith('P\n\n'))
  assert.match(created[0].task, /沟通语气与表达风格（靠谱同事）/)
  assert.ok(created[0].task.endsWith('\n\nCheck docs'))
  await runBotForWatch(ctx, backend, { bot_id: 'b1', task: 'again', workspace: '/repo', permission: 'acceptEdits' }, 'watch.run-1')
  assert.equal(created[1].idempotency_key, created[0].idempotency_key, 'a retried Kode request reuses its creation')
  assert.equal(created[1].permission, 'workspace-write')
  await assert.rejects(runBotForWatch(ctx, backend, { bot_id: 'gone', task: 'x' }, 'r'), /不存在/)
})

test('a watch run goes into the bot main conversation while it exists instead of a new session', async () => {
  const created = [], prompted = []
  const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'acceptEdits', main_session: { runtime: 'dsh', session_id: 'main-1' } }], workspaces: { b1: '/bots/b1' } }
  let archived = [], listed = [{ sessionId: 'main-1' }]
  const signal = new AbortController().signal
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: 'fresh' } } } },
    sessionController: { list: async () => ({ items: listed }), prompt: async (input, given) => { prompted.push([input, given]); return { accepted: true } } },
    workspaceRegistry: { get archivedSessionIds() { return archived }, list: () => [], resolveByPath: async () => ({}), create: async () => {} },
  }
  const ctx = { get: name => services[name] }
  const backend = { call: async () => roster }
  assert.equal(await runBotForWatch(ctx, backend, { bot_id: 'b1', task: '企微新消息', workspace: '/repo' }, 'watch.run-1', signal), 'main-1')
  assert.deepEqual(created, [])
  assert.deepEqual(prompted[0][0], { sessionId: 'main-1', requestId: 'watch.run-1', mode: 'queue', content: [{ type: 'text', text: '企微新消息' }] })
  assert.equal(prompted[0][1], signal)
  archived = ['main-1']
  assert.equal(await runBotForWatch(ctx, backend, { bot_id: 'b1', task: 'x', workspace: '/repo' }, 'watch.run-2'), 'fresh', 'an archived main conversation is not revived')
  archived = []; listed = []
  assert.equal(await runBotForWatch(ctx, backend, { bot_id: 'b1', task: 'x', workspace: '/repo' }, 'watch.run-3'), 'fresh')
  assert.equal(prompted.length, 1)
})

test('watch actions pass through to Kode as its own actions', async () => {
  let handler
  const calls = []
  registerBotsApi({ get: () => undefined, connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, webServer: { register: route => { handler = route.handler } } }, { call: async (path, body) => { calls.push([path, body]); return { revision: 3 } } })
  const res = () => ({ setHeader() {}, end(text) { this.body = JSON.parse(text) } })
  const post = res()
  await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify({ action: 'watch_toggle', id: 'w1', enabled: false }) } }, post)
  assert.deepEqual(calls.at(-1), ['/api/v1/messaging/workbench/watches', { action: 'toggle', id: 'w1', enabled: false }])
  await handler({ method: 'GET', url: '/api/kode/bots?watches=1&after=2' }, res())
  assert.deepEqual(calls.at(-1), ['/api/v1/messaging/workbench/watches?after=2', undefined])
  await handler({ method: 'GET', url: '/api/kode/bots?watches=1&after=x' }, res())
  assert.deepEqual(calls.at(-1), ['/api/v1/messaging/workbench/watches', undefined])
})

test("each bot lists only its own sessions: main, ones in its folder and its watch runs", () => {
  const roster = {
    bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'main' } }, { id: 'b2', name: 'Rex', backend_key: 'claude' }],
    homes: { b1: '/bots/b1', b2: '/bots/b2' },
    adopted: { old: 'b2', stray: 'gone-bot' },
  }
  const sessions = [
    { sessionId: 'main', cwd: '/repo', title: 'Kit', updatedAt: 3 },
    { sessionId: 'art', cwd: '/bots/b1', title: 'Kit · 生成头像与背景', updatedAt: 5 },
    { sessionId: 'deep', cwd: '/bots/b1/sub', title: 'x', updatedAt: 1 },
    { sessionId: 'run', cwd: '/repo', title: 'Kit · Docs', updatedAt: 4 },
    { sessionId: 'rex', cwd: '/bots/b2', title: 'Rex side', updatedAt: 2 },
    { sessionId: 'b10', cwd: '/bots/b10', title: 'not b1', updatedAt: 9 },
    { sessionId: 'gone', cwd: '/bots/b1', title: 'archived', updatedAt: 9 },
    { sessionId: 'old', cwd: '/repo', title: 'made before the folder', updatedAt: 0 },
    { sessionId: 'stray', cwd: '/repo', title: 'its bot was deleted', updatedAt: 0 },
  ]
  const view = botsView(roster, { runtime, sessions, archived: new Set(['gone']), workspaces: [], runs: [{ bot: 'b1', session_uuid: 'run' }, { bot: 'b2', session_uuid: 'main' }] })
  assert.deepEqual(view.bots[0].sessions.map(row => [row.id, row.kind]), [['art', 'side'], ['run', 'watch'], ['main', 'main'], ['deep', 'side']])
  assert.deepEqual(view.bots[1].sessions.map(row => [row.id, row.kind, row.adopted]), [['rex', 'side', false], ['old', 'subtask', true]], 'another bot never sees them; filed sessions join their bot as subtasks')
  assert.equal(view.bots[0].home, '/bots/b1')
  assert.equal(view.bots[0].agent_id, 'p-claude')
})

test('templates ship with real skill slugs and valid presets', async () => {
  const templates = await botTemplates(), routines = await botRoutines()
  assert.ok(templates.length >= 6)
  assert.deepEqual(routines.map(row => row.id), ['standup', 'weekly', 'replies', 'patrol'])
  for (const template of templates) {
    assert.match(template.id, /^[a-z0-9-]+$/)
    assert.match(template.banner, /^preset:(blurple|aurora|cyber|sunset|forest|sakura|ocean|amber)$/)
    assert.ok(['plan', 'default', 'acceptEdits'].includes(template.permission_ceiling))
    assert.ok(template.tagline.length <= 120 && template.persona.length > 20)
    for (const skill of template.skills) assert.ok(/^[A-Za-z0-9_.-]+$/.test(skill.slug) && skill.source === 'skillhub' && skill.name)
    assert.ok(['direct', 'draft'].includes(template.outbound))
    for (const id of template.routines) assert.ok(routines.some(row => row.id === id), `${template.id} uses unknown routine ${id}`)
  }
  for (const routine of routines) {
    assert.match(routine.cron, /^\S+( \S+){4}$/)
    assert.ok(routine.instructions.includes('kode_progress_snapshot') || routine.instructions.includes('bot_tasks_list'), routine.id)
  }
})

test('a 创建伙伴 conversation starts in the builder folder with the skill and this Host\'s choices', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'kode-builder-'))
  const registered = [], created = []
  let handler
  const roster = { bots: [], root, workspaces: {} }
  const services = {
    kodeAgents: { ...runtime, profiles: { ...runtime.profiles, defaultProfileId: 'p-tclaude' }, appearance: { profilesView: () => runtime.profiles.list(), gallery: async () => [{ id: 'gallery/03-violet', name: 'violet', url: '/x' }] } },
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: 'builder-1' } } } },
    workspaceRegistry: { list: () => registered, resolveByPath: async path => registered.find(row => row.path === path), create: async (path, title) => { registered.push({ path, title }) } },
  }
  registerBotsApi({ get: name => services[name], connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, webServer: { register: route => { handler = route.handler } } }, { call: async () => roster })
  const post = async body => { const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }; await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify(body) } }, res); return res }
  try {
    assert.deepEqual((await post({ action: 'builder', template: 'code-reviewer', idempotency_key: 'k' })).body, { sessionId: 'builder-1' })
    assert.equal(created[0].agent, 'p-tclaude', "the user's default Agent runs the conversation")
    assert.equal(created[0].workspace, join(root, '.builder'))
    assert.deepEqual(registered, [{ path: join(root, '.builder'), title: '创建伙伴' }])
    assert.equal(created[0].title, '创建伙伴 · 代码审查员')
    assert.match(created[0].task, /kode-bot/)
    assert.match(created[0].task, /"backend_key": "tclaude"/)
    assert.match(created[0].task, /gallery\/03-violet/)
    assert.match(created[0].task, /从模板「代码审查员」开始/)
    assert.match(created[0].task, /"id": "standup"/, 'the builder knows the routines it may offer')
    assert.match(created[0].task, /日常节奏/)
    assert.doesNotMatch(created[0].task, /^---/, 'the skill front matter is not sent')
    assert.equal((await post({ action: 'builder', template: 'nope' })).statusCode, 400)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a bot never runs on DeepSeek Harness itself, which needs its own model provider', () => {
  assert.equal(botAgentTypes({ type: 'dsh' }), false)
  assert.equal(botAgentTypes({ type: 'claude' }), true)
  const withDsh = {
    hasRuntime: () => true,
    profiles: { list: () => [{ id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' }, { id: 'builtin-codex', name: 'Codex', type: 'codex' }], sharedState: { desktop_ids: {} } },
  }
  assert.equal(agentFor(withDsh, 'dsh'), null, 'the in-process dsh Agent is not offered to bots')
  assert.equal(agentFor(withDsh, 'codex').id, 'builtin-codex')
  const view = botsView({ bots: [], workspaces: {}, homes: {} }, { runtime: withDsh, sessions: [], archived: new Set(), workspaces: [] })
  assert.deepEqual(view.agents.map(row => row.backend_key), ['codex'], 'the picker and the builder see the same list')
})

test('a newly configured bot greets the user in read-only mode with its tone, skills and connectors, and greet is idempotent', async () => {
  const prompt = greetingPrompt(
    { id: 'b1', name: '大管家', tagline: '盯进度和汇总汇报', tone: 'humorous', tone_note: '叫我老王', skills: [{ slug: 'standup', name: '每日站会' }] },
    {
      connectors: [{ id: 'c1', name: '企业微信', enabled: true, how_to_ask: '在研发群发消息' }],
      watches: [{ bot: 'b1', enabled: false, spec: { name: '每日站会' } }],
    },
  )
  assert.match(prompt, /轻松风趣/)
  assert.match(prompt, /去人机味底线/)
  assert.match(prompt, /严禁人机味/)
  assert.match(prompt, /叫我老王/)
  assert.match(prompt, /大管家/)
  assert.match(prompt, /企业微信（在研发群发消息）/)
  assert.match(prompt, /每日站会（当前暂停）/)
  assert.match(prompt, /不要改文件/)
  const stripped = storedBot({ id: 'b1', name: '大管家', connectors: [{ id: 'c1' }], tone: 'direct', tone_note: '简短' })
  assert.equal(stripped.connectors, undefined, 'view-only connectors are stripped before saving to Rust Bot')
  assert.equal(stripped.tone, undefined, 'view-only tone is stripped before saving to Rust Bot')
  assert.equal(stripped.tone_note, undefined, 'view-only tone_note is stripped before saving to Rust Bot')

  const created = [], calls = []
  let mainSession = null
  const sessions = []
  let voiceDoc = { version: 1, voices: {} }
  let handler
  const roster = () => ({
    bots: [{ id: 'b1', name: '大管家', tagline: '盯进度', backend_key: 'claude', permission_ceiling: 'acceptEdits', main_session: mainSession }],
    homes: { b1: '/bots/b1' },
    workspaces: { b1: '/bots/b1' },
    persona_prompts: { b1: '你是大管家。' },
  })
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: {
      create: async input => {
        created.push(input)
        sessions.push({ sessionId: 'greet-1', cwd: input.workspace })
        return { address: { session_id: 'greet-1' } }
      },
    },
    sessionController: { list: async () => ({ items: sessions }) },
    workspaceRegistry: { list: () => [{ id: 'w1', title: '大管家', path: '/bots/b1' }], archivedSessionIds: [] },
  }
  const backend = {
    call: async (path, body) => {
      calls.push([path, body])
      if (path === '/api/v1/messaging/workbench/bots') {
        if (body?.action === 'set_main_session') { mainSession = body.session; return { ok: true } }
        if (body?.action === 'upsert') {
          assert.equal(body.bot.tone, undefined, 'Rust Bot upsert never receives unknown tone field')
          assert.equal(body.bot.tone_note, undefined, 'Rust Bot upsert never receives unknown tone_note field')
          return { ok: true }
        }
        return roster()
      }
      if (path === '/api/v1/messaging/workbench/watches') return { watches: [], runs: [] }
      if (path === '/api/v1/messaging/workbench/documents/bot-voice') {
        if (body?.value) voiceDoc = body.value
        return { revision: 1, value: voiceDoc }
      }
      if (path.startsWith('/api/v1/messaging/workbench/documents/')) return { value: { version: 1, connectors: [] } }
      return {}
    },
  }
  const routes = []
  registerBotsApi({ get: name => services[name], connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, webServer: { register: route => { routes.push(route); if (route.path === '/api/kode/bots') handler = route.handler } } }, backend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  const webhookRoute = routes.find(route => route.path === '/api/kode/bot-webhooks')
  assert.equal(webhookRoute?.auth, 'anonymous', 'external webhook callbacks bypass browser cookie auth and use per-connector Bearer secret')
  const post = async body => { const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }; await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify(body) } }, res); return res }

  const stored = { id: 'b1', name: '大管家', backend_key: 'claude', permission_ceiling: 'acceptEdits', workspaces: ['/bots/b1'] }
  for (const sync_agent of [true, false]) {
    const saved = await post({
      action: 'upsert', sync_agent,
      bot: { ...stored, main_agent_mismatch: true, tone: 'direct', tone_note: '少说废话' },
    })
    assert.equal(saved.statusCode, 200)
    const upsert = calls.findLast(([, body]) => body?.action === 'upsert')
    assert.deepEqual(upsert, ['/api/v1/messaging/workbench/bots', { action: 'upsert', bot: stored }])
    assert.equal(saved.body.bots[0].tone, 'direct')
    assert.equal(saved.body.bots[0].tone_note, '少说废话')
    assert.ok(saved.body.tone_presets.some(item => item.id === 'humorous'))
  }

  const first = await post({ action: 'greet', id: 'b1' })
  assert.deepEqual(first.body, { sessionId: 'greet-1' })
  assert.equal(created.length, 1)
  assert.equal(created[0].permission, 'read-only', 'proactive greeting never runs write tools')
  assert.match(created[0].task, /你是大管家。/)
  assert.match(created[0].task, /干脆利落/)
  assert.match(created[0].task, /少说废话/)
  assert.match(created[0].task, /严禁人机味/)

  const second = await post({ action: 'greet', id: 'b1' })
  assert.deepEqual(second.body, { sessionId: 'greet-1', alreadyStarted: true })
  assert.equal(created.length, 1, 'second greet reuses the live main session')

  // `/new` in the main conversation replaces it with a fresh main conversation that keeps the persona.
  const fresh = await post({ action: 'greet', id: 'b1', force: true, fresh: true })
  assert.deepEqual(fresh.body, { sessionId: 'greet-1' })
  assert.equal(created.length, 2)
  assert.match(created[1].task, /你是大管家。/)
  assert.match(created[1].task, /\/new/)
  assert.doesNotMatch(created[1].task, /第一次碰面/)
  assert.deepEqual(mainSession, { runtime: 'dsh', session_id: 'greet-1' })

  sessions.push({ sessionId: 'old-main', cwd: '/bots/b1' }, { sessionId: 'foreign', cwd: '/unrelated' })
  services.workspaceRegistry.archivedSessionIds.push('archived')
  sessions.push({ sessionId: 'archived', cwd: '/bots/b1' })
  for (const session of ['foreign', 'archived']) {
    const rejected = await post({ action: 'restore_main', id: 'b1', session })
    assert.equal(rejected.statusCode, 400)
    assert.equal(mainSession.session_id, 'greet-1')
  }
  const restored = await post({ action: 'restore_main', id: 'b1', session: 'old-main' })
  assert.equal(restored.body.sessionId, 'old-main')
  assert.equal(restored.body.bots[0].main_session_id, 'old-main')
  assert.deepEqual(mainSession, { runtime: 'dsh', session_id: 'old-main' })
  assert.equal(created.length, 2)
})

test('botsView and greet recover the live dsh replacement when an older main copy was retired or bridged from gui', async () => {
  const bindings = {
    'session-retired': { profile: { id: 'p-tclaude', name: 'TClaude', type: 'claude' }, threadId: 'thread-shared' },
    'session-fresh': { profile: { id: 'p-tclaude', name: 'TClaude', type: 'claude' }, threadId: 'thread-shared' },
    'session-from-gui': { profile: { id: 'p-claude', name: 'Claude Code', type: 'claude' }, threadId: 'gui-thread-1' },
  }
  const rt = {
    ...runtime,
    profiles: { ...runtime.profiles, bindings, binding: id => bindings[id] },
  }
  const roster = {
    default_bot: 'b1',
    bots: [
      { id: 'b1', name: '柚子PM', backend_key: 'tclaude', main_session: { runtime: 'dsh', session_id: 'session-retired' } },
      { id: 'b2', name: '刷掌PM', backend_key: 'claude', main_session: { runtime: 'gui', session_id: 'gui-thread-1' } },
    ],
  }
  const sessions = [
    { sessionId: 'session-retired', blank: false },
    { sessionId: 'session-fresh', blank: false },
    { sessionId: 'session-from-gui', blank: false },
  ]
  const archived = new Set(['session-retired'])
  const view = botsView(roster, { runtime: rt, sessions, archived, workspaces: [] })
  assert.equal(view.bots[0].main_session_id, 'session-fresh')
  assert.equal(view.bots[1].main_session_id, 'session-from-gui')

  // Calling greet on b1 heals main_session to session-fresh instead of launching a new greeting session.
  const calls = []
  let handler
  const services = {
    kodeAgents: rt,
    kodeSessionCreator: { create: async () => assert.fail('must reuse existing thread copy instead of creating a greeting session') },
    sessionController: { list: async () => ({ items: sessions }) },
    workspaceRegistry: { list: () => [], archivedSessionIds: ['session-retired'] },
  }
  registerBotsApi(
    { get: name => services[name], connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, webServer: { register: route => { if (route.path === '/api/kode/bots') handler = route.handler; return () => {} } } },
    { call: async (path, body) => { if (body) calls.push(body); return roster } },
  )
  const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
  await handler({ method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify({ action: 'greet', id: 'b1' }) } }, res)
  assert.deepEqual(res.body, { sessionId: 'session-fresh', alreadyStarted: true })
  assert.deepEqual(calls.at(-1), { action: 'set_main_session', id: 'b1', session: { runtime: 'dsh', session_id: 'session-fresh' } })
})


test('partner workspace choices hide internal, temporary and missing directories and sort naturally', async t => {
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'kode-workspace-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rows = [
    ['Project 10', join(root, 'project10')],
    ['Project 2', join(root, 'project2')],
    ['Builder', join(root, 'bots', '.builder')],
    ['Bot', join(root, 'bots', 'bot_example')],
    ['Worktree', join(root, 'worktrees', 'feature')],
    ['Linked worktree', join(root, 'feature')],
    ['Home', homedir()],
  ]
  await Promise.all(rows.slice(0, -1).map(([, path]) => mkdir(path, { recursive: true })))
  const file = join(root, 'file')
  await writeFile(file, '')
  const missing = join(root, 'missing')
  const view = botsView({ bots: [{ id: 'bot_example', workspaces: [missing, missing] }], root: join(root, 'bots') }, {
    workspaces: [...rows, ['Missing', missing], ['File', file]].map(([title, path]) => ({ id: title, title, path })),
    sessions: [], archived: new Set(), worktreeRoot: join(root, 'worktrees'),
    worktreeParents: { 'Linked worktree': 'Project 2' },
  })
  assert.deepEqual(view.workspaces.map(row => row.name), ['Project 2', 'Project 10'])
  assert.deepEqual(view.bots[0].workspaces, [missing])
  assert.deepEqual(view.bots[0].missing_workspaces, [missing])
})
