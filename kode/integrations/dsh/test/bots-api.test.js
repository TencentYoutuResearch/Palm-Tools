import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { launchBot, agentFor, botAgentTypes, botRoutines, botsView, botWorkspaceCandidates, botTemplates, greetingPrompt, registerBotsApi, runBotForWatch, storedBot, syncBotConfig } from '../src/bots-api.js'
import { tonePrompt } from '../src/bot-voice.js'
import { botMainPromptProjection } from '../src/bot-main-prompt.js'
import { invalidateSessionList } from '../src/session-list-read.js'
import { installSessionCreator } from '../src/session-create.js'
import { createTestSession } from './session-fixture.js'

test('partner workspace candidates exclude canonical descendants of an aliased internal root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bot-workspaces-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = join(root, 'bots')
  const alias = join(root, 'bot-root-alias')
  const project = join(root, 'project')
  const builder = join(bots, '.builder')
  const home = join(bots, 'bot_fixture')
  await Promise.all([mkdir(builder, { recursive: true }), mkdir(home, { recursive: true }), mkdir(project)])
  await symlink(bots, alias, 'junction')
  const pa = join(root, '.kode', 'pa')
  await mkdir(pa, { recursive: true })
  const rows = [builder, home, pa, join(root, 'deleted-worktree'), project].map(path => ({ path }))
  assert.deepEqual(botWorkspaceCandidates({ root: alias }, rows), [{ path: project }])
})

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
  const roster = { bots: [
    { id: 'b1', name: 'Kit', backend_key: 'tclaude', main_session: { runtime: 'dsh', session_id: 'live' } },
    { id: 'b2', name: 'Rex', backend_key: 'codex', main_session: { runtime: 'dsh', session_id: 'archived' } },
    { id: 'b3', name: 'Ann', backend_key: 'claude', main_session: { runtime: 'gui', session_id: 'live' } },
  ] }
  const view = botsView(roster, { runtime, sessions: [{ sessionId: 'live' }, { sessionId: 'archived' }], archived: new Set(['archived']), workspaces: [{ id: 'w', title: 'kode', path: tmpdir(), extra: 1 }] })
  assert.equal(Object.hasOwn(view, 'default_bot'), false)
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

function harness({ owner = true, mainSession, listed = [], archived = [], published = [] } = {}) {
  const calls = [], created = []
  let handler
  const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'plan', default_cwd: '/p/kode', model: null, main_session: mainSession, notification_unread: 3 }], workspaces: { b1: '/p/kode' }, persona_prompts: { b1: '<kode-agent-persona name="Kit">…</kode-agent-persona>' } }
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: 'session-new' } } } },
    sessionController: { list: async () => ({ items: listed }) },
    workspaceRegistry: { list: () => [], archivedSessionIds: archived, unarchiveSession: async id => archived.splice(archived.indexOf(id), 1) },
  }
  const ctx = {
    get: name => services[name],
    connection: { admit: () => ({ peer: { principal: { kind: owner ? 'owner' : 'guest' } } }) },
    webServer: { register: route => { handler = route.handler; return () => {} } },
  }
  registerBotsApi(ctx, { call: async (path, body) => {
    calls.push(body)
    if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: published }
    if (path.endsWith('/runtime/command')) return { accepted: true }
    if (body?.action === 'set_main_session') roster.bots[0].main_session = body.session
    if (body?.action === 'set_pinned') Object.assign(roster.bots[0], { pinned: body.pinned, pinned_at: body.pinned ? 42 : null })
    if (body?.action === 'mark_notifications_read') roster.bots[0].notification_unread = 0
    return roster
  } })
  const request = async (method, body) => {
    const req = { method, headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body) } }
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.body = JSON.parse(text) } }
    await handler(req, res)
    return res
  }
  return { request, calls, created, roster }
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
  const { request, calls } = harness({ owner: false })
  assert.equal((await request('GET')).statusCode, 403)
  for (const action of ['mark_notifications_read', 'set_pinned', 'open_for_notification']) {
    assert.equal((await request('POST', { action, id: 'b1', pinned: true })).statusCode, 403)
  }
  assert.deepEqual(calls, [])
})

test('the owner can pin and clear notifications, and old set_default is rejected', async () => {
  const { request, calls } = harness()
  const pin = { action: 'set_pinned', id: 'b1', pinned: true }
  const pinned = await request('POST', pin)
  assert.equal(pinned.statusCode, 200)
  assert.equal(pinned.body.bots[0].pinned, true)
  assert.equal(pinned.body.bots[0].pinned_at, 42)
  assert.equal(pinned.body.bots[0].notification_unread, 3)
  const mark = { action: 'mark_notifications_read', id: 'b1' }
  const marked = await request('POST', mark)
  assert.equal(marked.statusCode, 200)
  assert.equal(marked.body.bots[0].notification_unread, 0)
  assert.deepEqual(calls.filter(Boolean), [pin, mark])
  assert.equal((await request('POST', { action: 'set_default', id: 'b1' })).statusCode, 400)
})

test('partner sidebar keeps pinned and creation order while activity changes, and activity still labels the cards', () => {
  const main = { text: 'Main', role: 'assistant', ts: 40 }
  const side = { text: 'Do not show this work session', role: 'user', ts: 90 }
  const bots = [
    { id: 'main', main_session: { runtime: 'dsh', session_id: 'chat' }, updated_at: 80, notification_unread: 2 },
    { id: 'p1', pinned: true, pinned_at: 100, updated_at: 110 },
    { id: 'p2', pinned: true, pinned_at: 200, updated_at: 30 },
    { id: 'none' }, { id: 'profile', updated_at: 60 }, { id: 'owned', updated_at: 20 },
    { id: 'cleared', main_session: { runtime: 'dsh', session_id: 'blank' }, updated_at: 15 },
  ]
  const adopted = { other: 'main', worker: 'owned' }
  const details = sessions => ({ runtime, archived: new Set(), workspaces: [], sessions })
  const before = botsView({ bots, adopted }, details([
    { sessionId: 'chat', updatedAt: 40, projections: { values: { kodeMessagePreview: main } }, preview: side },
    { sessionId: 'other', updatedAt: 90, preview: side },
    { sessionId: 'worker', updated_at: 70, preview: side },
    { sessionId: 'blank', updated_at: 10, projections: { values: { kodeMessagePreview: null } }, preview: side },
  ]))
  // Explicit pins come first (pinned_at newest first); every other partner keeps
  // its roster/creation order instead of jumping to the top as activity changes.
  assert.deepEqual(before.bots.map(bot => [bot.id, bot.last_active_at, bot.last_message_preview, bot.notification_unread]), [
    ['p2', 30, null, 0], ['p1', 110, null, 0],
    ['main', 40, main, 2], ['none', null, null, 0], ['profile', 60, null, 0],
    ['owned', 70, null, 0], ['cleared', 10, null, 0],
  ])
  // A later refresh derives newer main/owned/roster activity stamps but must not
  // reorder the sidebar; `last_active_at` remains display-only.
  const after = botsView({ bots: bots.map(bot => ({ ...bot, updated_at: (bot.updated_at ?? 0) + 5000 })), adopted }, details([
    { sessionId: 'chat', updatedAt: 9000, projections: { values: { kodeMessagePreview: main } }, preview: side },
    { sessionId: 'other', updatedAt: 9100, preview: side },
    { sessionId: 'worker', updated_at: 9200, preview: side },
    { sessionId: 'blank', updated_at: 9300, projections: { values: { kodeMessagePreview: null } }, preview: side },
  ]))
  assert.deepEqual(after.bots.map(bot => bot.id), before.bots.map(bot => bot.id))
  assert.ok(after.bots.find(bot => bot.id === 'main').last_active_at > before.bots.find(bot => bot.id === 'main').last_active_at)
})

test('an explicit partner order survives activity changes and legacy rows without order keep roster order', () => {
  const bots = [
    { id: 'a', order: 2, updated_at: 1 },
    { id: 'b', updated_at: 2 },
    { id: 'c', order: 1, updated_at: 3 },
    { id: 'd', sidebar_order: 0, updated_at: 4 },
    { id: 'e', updated_at: 5 },
  ]
  const details = { runtime, sessions: [], archived: new Set(), workspaces: [] }
  const expected = ['d', 'c', 'a', 'b', 'e']
  assert.deepEqual(botsView({ bots }, details).bots.map(bot => bot.id), expected)
  const later = botsView({ bots: bots.map((bot, index) => ({ ...bot, updated_at: 9000 - index })) }, details)
  assert.deepEqual(later.bots.map(bot => bot.id), expected, 'time fields never move an explicitly ordered or legacy partner')
  const pinned = botsView({ bots: [...bots, { id: 'z', order: 99, pinned: true, pinned_at: 1, updated_at: 10 }] }, details)
  assert.equal(pinned.bots[0].id, 'z', 'an explicit pin still outranks the stored order')
})

test('notice click resolves the current main conversation, including an archived DSH or live GUI original', async () => {
  const open = { action: 'open_for_notification', id: 'b1', notification_id: 'bn_x' }
  const dsh = harness({ mainSession: { runtime: 'dsh', session_id: 'main' }, listed: [{ sessionId: 'main' }], archived: ['main'] })
  assert.deepEqual((await dsh.request('POST', open)).body, { sessionId: 'main', resume: true })
  assert.equal(dsh.created.length, 0)
  const gui = harness({ mainSession: { runtime: 'gui', session_id: 'native-main' }, published: [
    { runtime: 'gui', session_uuid: 'native-main', id: 12, status: 'idle', owner_alive: true },
  ] })
  assert.deepEqual((await gui.request('POST', open)).body, { guiSessionId: 'native-main' })
  const { request_id: requestId, ...focus } = gui.calls.find(call => call?.kind === 'focus')
  assert.equal(typeof requestId, 'string')
  assert.deepEqual(focus, { session_id: 12, kind: 'focus', payload: {} })
  assert.equal(gui.created.length, 0)
  const handedOff = harness({
    mainSession: { runtime: 'dsh', session_id: 'main' },
    listed: [{ sessionId: 'main', nativeThreadId: 'native-main', agentAvailable: true }],
    published: [{ runtime: 'gui', session_uuid: 'native-main', id: 12, status: 'idle', owner_alive: true }],
  })
  assert.deepEqual((await handedOff.request('POST', open)).body, { guiSessionId: 'native-main' })
  assert.equal(handedOff.created.length, 0, 'the stale DSH copy must not take over an active native thread')
  const gone = harness({ mainSession: { runtime: 'gui', session_id: 'missing-main' } })
  assert.equal((await gone.request('POST', open)).statusCode, 400)
  assert.equal(gone.created.length, 0, 'an unavailable main binding must not be overwritten')
  const fresh = harness()
  assert.equal((await fresh.request('POST', open)).body.sessionId, 'session-new')
  assert.equal(fresh.created.length, 1)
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
  const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'default', model: null }], workspaces: { b1: own }, persona_prompts: { b1: 'P' } }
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
  assert.equal(created[0].initial_message_source, 'kode-watch')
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
  const session = createTestSession('main-1', [])
  const roster = { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'acceptEdits', main_session: { runtime: 'dsh', session_id: 'main-1' } }], workspaces: { b1: '/bots/b1' } }
  let archived = [], listed = [{ sessionId: 'main-1' }]
  const signal = new AbortController().signal
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: 'fresh' } } } },
    sessionController: { resolveAgent: async () => ({ agent: { session, ctx: { sessions: { flush: async () => {} } } } }), list: async () => ({ items: listed }), prompt: async (input, given) => { prompted.push([input, given]); return { accepted: true } } },
    workspaceRegistry: { get archivedSessionIds() { return archived }, list: () => [], resolveByPath: async () => ({}), create: async () => {} },
  }
  const ctx = { get: name => services[name] }
  const backend = { call: async () => roster }
  assert.equal(await runBotForWatch(ctx, backend, { bot_id: 'b1', task: '企微新消息', workspace: '/repo' }, 'watch.run-1', signal), 'main-1')
  assert.deepEqual(created, [])
  assert.deepEqual(session.snapshotEvents().map(({ type, data }) => ({ type, data })), [{ type: 'plugin:kode/browser-external-input', data: { kind: 'watch' } }])
  assert.deepEqual(prompted[0][0], { sessionId: 'main-1', requestId: 'watch.run-1', mode: 'queue', content: [{ type: 'text', text: '企微新消息' }] })
  assert.equal(prompted[0][1], signal)
  archived = ['main-1']
  assert.equal(await runBotForWatch(ctx, backend, { bot_id: 'b1', task: 'x', workspace: '/repo' }, 'watch.run-2'), 'fresh', 'an archived main conversation is not revived')
  archived = []; listed = []
  invalidateSessionList(services.sessionController)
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

test('a bot greets with its permission ceiling and /new keeps the effective prompt', async t => {
  const botHome = await mkdtemp(join(tmpdir(), 'kode-greet-home-'))
  t.after(() => rm(botHome, { recursive: true, force: true }))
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
  assert.match(prompt, /盯进度和汇总汇报/)
  assert.match(prompt, /企业微信（在研发群发消息）/)
  assert.match(prompt, /每日站会（当前暂停）/)
  assert.match(prompt, /不要改文件/)
  const stripped = storedBot({ id: 'b1', name: '大管家', connectors: [{ id: 'c1' }], tone: 'direct', tone_note: '简短' })
  assert.equal(stripped.connectors, undefined, 'view-only connectors are stripped before saving to Rust Bot')
  assert.equal(stripped.tone, undefined, 'view-only tone is stripped before saving to Rust Bot')
  assert.equal(stripped.tone_note, undefined, 'view-only tone_note is stripped before saving to Rust Bot')

  const created = [], calls = []
  const greeted = Promise.withResolvers(), releaseGreeting = Promise.withResolvers()
  let mainSession = null
  const sessions = []
  let voiceDoc = { version: 1, voices: {} }
  let ceiling = 'acceptEdits'
  const connector = { id: 'c1', bot_id: 'b1', type: 'mcp', name: 'Docs', config: { url: 'https://docs.example/mcp', notes: 'Fixture docs' } }
  let handler
  const roster = () => ({
    bots: [{ id: 'b1', name: '大管家', tagline: '盯进度', backend_key: 'claude', permission_ceiling: ceiling, default_cwd: '/repo', main_session: mainSession }],
    workspaces: { b1: '/repo' },
    ...(mainSession ? { homes: { b1: botHome } } : {}),
    persona_prompts: { b1: '你是大管家。' },
  })
  const services = {
    kodeAgents: runtime,
    kodeSessionCreator: {
      create: async input => {
        created.push(input)
        const sessionId = 'greet-' + created.length
        if (created.length === 1) { greeted.resolve(); await releaseGreeting.promise }
        sessions.push({ sessionId, title: '大管家', cwd: input.workspace, projections: { values: { kodeBotMainPrompt: input.bot_main_prompt } } })
        return { address: { session_id: sessionId } }
      },
    },
    sessionController: { list: async () => ({ items: sessions }) },
    workspaceRegistry: { list: () => [{ id: 'w1', title: '大管家', path: '/repo' }], archivedSessionIds: [] },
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
        const snapshot = roster()
        if (mainSession) {
          const voice = voiceDoc.voices.b1
          snapshot.effective_prompts = { b1: ['你是大管家。', '伙伴定位：盯进度', tonePrompt(voice?.tone, voice?.tone_note), 'Docs（mcp）：Fixture docs', 'kode_dispatch_task'].join('\n\n') }
        }
        return snapshot
      }
      if (path === '/api/v1/messaging/workbench/watches') return { watches: [], runs: [] }
      if (path === '/api/v1/messaging/workbench/documents/bot-voice') {
        if (body?.value) voiceDoc = body.value
        return { revision: 1, value: voiceDoc }
      }
      if (path.endsWith('/bot-connectors')) return { value: { version: 1, connectors: [connector] } }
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

  const firstRequest = post({ action: 'greet', id: 'b1', idempotency_key: 'chat' })
  await greeted.promise
  const duplicateRequest = post({ action: 'greet', id: 'b1', idempotency_key: 'settings' })
  const saving = post({ action: 'upsert', bot: stored })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(created.length, 1)
  assert.equal(mainSession, null)
  releaseGreeting.resolve()
  const [first, duplicate, savedWhileGreeting] = await Promise.all([firstRequest, duplicateRequest, saving])
  assert.deepEqual(duplicate.body, first.body)
  assert.equal(savedWhileGreeting.statusCode, 200, savedWhileGreeting.body.error)
  assert.equal(mainSession.session_id, 'greet-1')
  assert.equal(calls.filter(([, body]) => body?.action === 'set_main_session').length, 1)
  assert.deepEqual(first.body, { sessionId: 'greet-1' })
  assert.equal(created.length, 1)
  assert.equal(created[0].permission, 'workspace-write')
  assert.match(created[0].task, /你是大管家。/)
  assert.match(created[0].task, /干脆利落/)
  assert.match(created[0].task, /少说废话/)
  assert.match(created[0].task, /严禁人机味/)
  assert.match(created[0].task, /本轮只聊天打招呼，不要改文件/)
  assert.match(created[0].task, /盯进度/)
  assert.match(created[0].task, /Docs（mcp）：直接通过 MCP 地址/)

  const second = await post({ action: 'greet', id: 'b1' })
  assert.deepEqual(second.body, { sessionId: 'greet-1', alreadyStarted: true })
  assert.equal(created.length, 1, 'second greet reuses the live main session')

  // `/new` in the main conversation replaces it with a fresh main conversation that keeps the persona.
  const fresh = await post({ action: 'greet', id: 'b1', force: true, fresh: true })
  assert.deepEqual(fresh.body, { sessionId: 'greet-2' })
  assert.equal(created.length, 2)
  assert.equal(created[1].permission, 'workspace-write')
  // Once Kode reports the bot home, the main conversation moves there and the
  // persona lives in AGENTS.md instead of being repeated in the first message.
  assert.equal(created[1].workspace, botHome, 'a main conversation always runs in the bot home, never default_cwd')
  const agentsMd = await readFile(join(botHome, 'AGENTS.md'), 'utf8')
  assert.match(agentsMd, /^<!-- kode:bot-persona:start -->/)
  assert.match(agentsMd, /你是大管家。/)
  assert.match(agentsMd, /少说废话/)
  assert.match(agentsMd, /Docs（mcp）：Fixture docs/)
  assert.match(agentsMd, /kode_dispatch_task/)
  assert.doesNotMatch(agentsMd, /不会自动加载到当前工作区/)
  assert.match(await readFile(join(botHome, 'CLAUDE.md'), 'utf8'), /\n@AGENTS\.md\n/)
  assert.doesNotMatch(created[1].task, /你是大管家。|少说废话|kode_dispatch_task/, 'the persona is not duplicated in the first user message')
  assert.match(created[1].task, /AGENTS\.md/)
  assert.ok(created[1].task.length < 400, created[1].task)
  assert.match(created[1].bot_main_prompt.hash, /^[a-f0-9]{64}$/)
  assert.match(created[1].task, /\/new/)
  assert.doesNotMatch(created[1].task, /第一次碰面/)
  assert.deepEqual(mainSession, { runtime: 'dsh', session_id: 'greet-2' })

  sessions.push({ sessionId: 'old-main', cwd: botHome }, { sessionId: 'foreign', cwd: '/unrelated' })
  services.workspaceRegistry.archivedSessionIds.push('archived')
  sessions.push({ sessionId: 'archived', cwd: botHome })
  for (const session of ['foreign', 'archived']) {
    const rejected = await post({ action: 'restore_main', id: 'b1', session })
    assert.equal(rejected.statusCode, 400)
    assert.equal(mainSession.session_id, 'greet-2')
  }
  const restored = await post({ action: 'restore_main', id: 'b1', session: 'old-main' })
  assert.equal(restored.body.sessionId, 'old-main')
  assert.equal(restored.body.bots[0].main_session_id, 'old-main')
  assert.deepEqual(mainSession, { runtime: 'dsh', session_id: 'old-main' })
  assert.equal(created.length, 2)
  for (const [configured, expected] of [['plan', 'read-only'], ['default', 'workspace-write'], ['acceptEdits', 'workspace-write'], ['bypassPermissions', 'danger-full-access']]) {
    ceiling = configured
    assert.equal((await post({ action: 'greet', id: 'b1', force: true })).statusCode, 200)
    assert.equal(created.at(-1).permission, expected)
  }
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

const botsPath = '/api/v1/messaging/workbench/bots'
const voicePath = '/api/v1/messaging/workbench/documents/bot-voice'
const connectorPath = '/api/v1/messaging/workbench/documents/bot-connectors'
const tick = () => new Promise(resolve => setImmediate(resolve))

function botsRequest(services, backend) {
  let handler
  registerBotsApi({
    get: name => services[name],
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { if (route.path === '/api/kode/bots') handler = route.handler } },
  }, backend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  return async body => {
    const req = { method: body ? 'POST' : 'GET', url: '/api/kode/bots', async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body) } }
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
    await handler(req, res)
    return res
  }
}

test('upsert syncs alias-bound title, permission and model, and sync_main queues one config update', async () => {
  const id = 'session-imported'
  let bot = { id: 'b1', name: 'Old', backend_key: 'claude', model: 'old-model', permission_ceiling: 'acceptEdits', main_session: { runtime: 'gui', session_id: 'native-main' } }
  let voice = { tone: 'warm', tone_note: '' }, mode = 'workspace-write'
  const profile = runtime.profiles.list()[0]
  const binding = { profile, threadId: 'native-main' }
  const row = { sessionId: id, cwd: '/repo/old', title: 'Old', projections: { values: { modelSelection: { next: { model: 'old-model' } } } } }
  const session = createTestSession(id)
  const viewOfPrompt = () => session.snapshotEvents().reduce(botMainPromptProjection.apply, botMainPromptProjection.init())
  const prompted = [], renames = [], picks = [], presets = []
  const agent = {
    session, followup: message => prompted.push(message),
    ctx: { sessionProjections: { stateOf: () => viewOfPrompt() }, sessions: { flush: async () => {} } },
  }
  const services = {
    kodeAgents: {
      ...runtime, profiles: { ...runtime.profiles, binding: () => binding },
      selectConversation: async (input, options) => {
        picks.push([input, options])
        binding.profile = runtime.profiles.list().find(row => row.id === input.profileId)
        row.projections.values.modelSelection.next.model = input.model
      },
    },
    permissionPresets: { current: () => mode, set: (_session, value) => { presets.push(value); mode = value } },
    sessionController: {
      list: async () => ({ items: [{ ...row, projections: { values: { ...row.projections.values, kodeBotMainPrompt: viewOfPrompt().applied } } }] }),
      rename: async input => { renames.push(input); row.title = input.title },
      resolveAgent: async sessionId => { assert.equal(sessionId, id); return { agent } },
    },
  }
  const backend = { call: async (path, body) => {
    if (path === botsPath) {
      if (body?.action === 'upsert') {
        bot = { ...body.bot, main_session: bot.main_session }
        return { saved_id: bot.id }
      }
      return {
        bots: [bot], main_aliases: { b1: ['native-main', id] }, workspaces: { b1: bot.default_cwd ?? row.cwd },
        effective_prompts: { b1: [bot.name, bot.persona, tonePrompt(voice.tone, voice.tone_note)].join('\n\n') },
      }
    }
    if (path === voicePath) {
      if (body) voice = body.value.voices.b1
      return { revision: 1, value: { voices: { b1: voice } } }
    }
    return {}
  } }
  const request = botsRequest(services, backend)
  const saved = await request({ action: 'upsert', bot: { ...bot, name: 'New', backend_key: 'tclaude', model: 'new-model', permission_ceiling: 'plan', default_cwd: '/repo/new', persona: 'Updated persona', tone: 'direct', tone_note: 'Keep it short' } })
  assert.equal(saved.statusCode, 200)
  const cfg = saved.body.bots[0]
  assert.equal(cfg.main_session_id, id)
  assert.equal(cfg.main_prompt_mismatch, true, 'a legacy main starts without a prompt fingerprint')
  assert.equal(cfg.main_workspace_mismatch, true)
  assert.equal(cfg.main_agent_mismatch, false)
  assert.equal(cfg.main_model_mismatch, false)
  assert.deepEqual(presets, ['read-only'])
  assert.deepEqual(renames, [{ sessionId: id, title: 'New' }])
  assert.deepEqual(picks, [[{ sessionId: id, profileId: 'p-tclaude', model: 'new-model' }, { allowAgentSwitch: true, resetModel: false }]])
  assert.deepEqual(prompted, [])

  const wrongTarget = await request({ action: 'sync_main', id: 'b1', session_id: 'session-old' })
  assert.equal(wrongTarget.statusCode, 400)
  assert.equal(prompted.length, 0)

  const action = { action: 'sync_main', id: 'b1', session_id: id }
  const synced = await request(action)
  assert.equal(synced.body.sessionId, id)
  assert.equal(synced.body.bots[0].main_prompt_mismatch, false)
  assert.equal(synced.body.bots[0].main_workspace_mismatch, true)
  assert.equal(prompted[0].source.kind, 'kode-config-sync')
  assert.match(prompted[0].content[0].text, /Updated persona[\s\S]*Keep it short/)
  assert.ok(viewOfPrompt().applied.hash)
  assert.equal((await request(action)).statusCode, 200)
  assert.equal(prompted.length, 1)

  row.projections.values.modelSelection.next.model = 'drifted-model'
  const modelSync = await request(action)
  assert.equal(modelSync.body.bots[0].main_model_mismatch, false)
  assert.equal(picks.length, 2)
  assert.equal(prompted.length, 1)

  for (const patch of [{ name: 'Renamed' }, { persona: 'A new role' }]) {
    Object.assign(bot, patch)
    const view = await request({ action: 'upsert', bot })
    assert.equal(view.body.bots[0].main_prompt_mismatch, true)
    assert.equal((await request(action)).body.bots[0].main_prompt_mismatch, false)
  }
  voice = { tone: 'humorous', tone_note: 'Another voice' }
  const refreshed = await request({ action: 'upsert', bot })
  assert.equal(refreshed.body.bots[0].main_prompt_mismatch, true)

  bot.main_session = { runtime: 'dsh', session_id: id }
  bot.persona = 'Updated from the CLI'
  bot.name = 'CLI partner'
  bot.permission_ceiling = 'default'
  row.projections.values.modelSelection.next.model = 'running-model'
  const prior = { prompts: prompted.length, presets: presets.length, picks: picks.length, renames: renames.length }
  assert.deepEqual(await syncBotConfig(backend, { bot_id: 'b1', session_id: 'stale' }), { synced: false })
  assert.deepEqual(await syncBotConfig(backend, { bot_id: 'b1', session_id: id }), { synced: true })
  assert.deepEqual(await syncBotConfig(backend, { bot_id: 'b1', session_id: id }), { synced: true })
  assert.equal(prompted.length, prior.prompts + 1)
  assert.match(prompted.at(-1).content[0].text, /Updated from the CLI/)
  assert.equal(presets.length, prior.presets)
  assert.equal(picks.length, prior.picks)
  assert.equal(renames.length, prior.renames)
})

test('retrying a committed bot profile edit repairs a main session after a runtime failure', async () => {
  const id = 'session-main'
  let bot = { id: 'b1', name: 'Before', backend_key: 'claude', permission_ceiling: 'acceptEdits', main_session: { runtime: 'dsh', session_id: id } }
  let mode = 'workspace-write', title = 'Before', failResolve = true, failRename = true
  const session = createTestSession(id)
  const agent = { session, ctx: { sessions: { flush: async () => {} } } }
  const services = {
    kodeAgents: runtime,
    permissionPresets: { current: () => mode, set: (_session, next) => { mode = next } },
    sessionController: {
      list: async () => ({ items: [{ sessionId: id, projections: { values: { title, permissions: { currentValue: mode } } } }] }),
      resolveAgent: async () => {
        if (failResolve) { failResolve = false; return { error: { message: 'Session is not ready' } } }
        return { agent }
      },
      rename: async input => {
        if (failRename) { failRename = false; throw new Error('Rename failed') }
        title = input.title
      },
    },
  }
  const backend = { call: async (path, body) => {
    if (path !== botsPath) return {}
    if (!body) return { bots: [bot] }
    bot = { ...body.bot, main_session: bot.main_session }
    return { saved_id: bot.id }
  } }
  const request = botsRequest(services, backend)
  const edit = { action: 'upsert', bot: { ...bot, name: 'After', permission_ceiling: 'plan' } }
  assert.equal((await request(edit)).body.error, 'Session is not ready')
  assert.equal(bot.name, 'After', 'the roster edit was already committed')
  assert.equal(mode, 'workspace-write')
  assert.equal((await request(edit)).body.error, 'Rename failed')
  assert.equal(mode, 'read-only', 'retry tightens permissions even when the saved ceiling is unchanged')
  assert.equal(title, 'Before')
  assert.equal((await request(edit)).statusCode, 200)
  assert.equal(title, 'After', 'retry compares the actual session title with the roster')
})

test('bots API returns saved_id and invalidates an older details read before a voice or connector write', async () => {
  const bots = [{ id: 'unrelated', name: 'Other', backend_key: 'claude' }]
  const connectors = [{ id: 'c1', bot_id: 'saved', type: 'mcp', name: 'Docs', enabled: true, config: { url: 'https://docs.example/mcp' } }]
  let voices = {}, holdWatches = true
  const gate = Promise.withResolvers()
  const backend = { call: async (path, body) => {
    if (path === botsPath) {
      if (body?.action === 'upsert') {
        bots.push({ ...body.bot, id: 'saved' })
        return { saved_id: 'saved' }
      }
      return { bots }
    }
    if (path.endsWith('/watches') && holdWatches) {
      holdWatches = false
      await gate.promise
    }
    if (path === voicePath) {
      if (body) voices = body.value.voices
      return { revision: 1, value: { voices } }
    }
    if (path === connectorPath) {
      if (body) connectors.splice(0, connectors.length, ...body.value.connectors)
      return { revision: 1, value: { connectors: structuredClone(connectors) } }
    }
    return {}
  } }
  const request = botsRequest({ kodeAgents: runtime }, backend)
  const first = await request()
  assert.equal(first.body.partial, true)
  const written = await request({ action: 'upsert', bot: { name: 'New', backend_key: 'claude', tone: 'custom', tone_note: 'Test note' } })
  assert.equal(written.statusCode, 200)
  assert.equal(written.body.saved_id, 'saved')
  assert.equal(written.body.bots.find(bot => bot.id === 'saved').tone_note, 'Test note')
  assert.deepEqual(Object.keys(voices), ['saved'])
  assert.equal(written.body.partial, undefined)
  const disabled = await request({ action: 'connector_toggle', id: 'c1', enabled: false })
  assert.equal(disabled.statusCode, 200)
  assert.equal(disabled.body.bots.find(bot => bot.id === 'saved').connectors[0].enabled, false)
  gate.resolve()
  await tick()
  const latest = await request()
  assert.equal(latest.body.bots.find(bot => bot.id === 'saved').tone_note, 'Test note')
  assert.equal(latest.body.bots.find(bot => bot.id === 'saved').connectors[0].enabled, false)
})

function liveBotsHarness() {
  const reads = { directory: 0, tree: 0, watches: 0, voices: 0 }
  const data = {
    items: [{ sessionId: 'main' }, { sessionId: 'child', running: true }],
    links: { child: { parent: 'main', kind: 'subtask' } },
    runs: [],
  }
  const controller = { list: async () => {
    reads.directory++
    await data.directoryGate
    return { items: structuredClone(data.items) }
  } }
  const request = botsRequest({ kodeAgents: runtime, sessionController: controller }, { call: async path => {
    if (path === botsPath) return { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'main' } }] }
    if (path.endsWith('/documents/session-tree')) {
      reads.tree++
      const links = structuredClone(data.links)
      await data.treeGate
      return { value: { links } }
    }
    if (path.endsWith('/watches')) {
      reads.watches++
      if (data.failWatches) throw new Error('watches unavailable')
      return { runs: structuredClone(data.runs) }
    }
    if (path === voicePath) reads.voices++
    return {}
  } })
  const get = async () => {
    const { statusCode, body } = await request()
    assert.equal(statusCode, 200)
    return body
  }
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      const view = await get()
      if (!view.partial) return view
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('bots view never settled')
  }
  return { get, settled, data, reads, controller }
}

test('bots GET refreshes children on revision and TTL, sharing one read per dynamic stage', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { get, settled, data, reads, controller } = liveBotsHarness()
  const child = view => view.bots[0].sessions.find(row => row.id === 'child')
  assert.equal(child(await settled()).status, 'busy')
  data.items[1].running = false
  data.items.push({ sessionId: 'new' })
  data.links.new = { parent: 'main', kind: 'helper' }
  invalidateSessionList(controller)
  const views = await Promise.all(Array.from({ length: 8 }, get))
  for (const view of views) {
    assert.equal(view.partial, undefined)
    assert.equal(child(view).status, 'idle')
    assert.equal(view.bots[0].sessions.find(row => row.id === 'new').kind, 'helper')
  }
  await get()
  assert.deepEqual(reads, { directory: 2, tree: 2, watches: 2, voices: 1 })

  data.items[1].running = true
  data.runs.push({ bot: 'b1', session_uuid: 'new' })
  now += 2001
  const refreshed = await get()
  assert.equal(child(refreshed).status, 'busy')
  assert.equal(refreshed.bots[0].sessions.find(row => row.id === 'new').kind, 'watch')
  assert.deepEqual(reads, { directory: 3, tree: 3, watches: 3, voices: 1 })
})

test('bots GET times out to a partial snapshot and fences a late tree from a previous revision', async () => {
  const { get, settled, data, reads, controller } = liveBotsHarness()
  await settled()
  const oldTree = Promise.withResolvers()
  data.treeGate = oldTree.promise
  data.links.old = { parent: 'main', kind: 'helper' }
  invalidateSessionList(controller)
  const slow = await get()
  assert.equal(slow.partial, true)
  assert.equal(slow.bots[0].sessions.find(row => row.id === 'child').status, 'busy')

  data.treeGate = null
  data.links = { latest: { parent: 'main', kind: 'helper' } }
  invalidateSessionList(controller)
  const latest = await get()
  assert.equal(latest.partial, undefined)
  assert.ok(latest.bots[0].sessions.some(row => row.id === 'latest'))
  oldTree.resolve()
  await tick()
  assert.deepEqual((await get()).bots[0].sessions, latest.bots[0].sessions)
  assert.deepEqual(reads, { directory: 3, tree: 3, watches: 3, voices: 1 })
})

test('bots GET stays partial while a timed-out tree is enriched and retries failed enrichment', async () => {
  const { get, settled, data, reads } = liveBotsHarness()
  const directory = Promise.withResolvers(), enrichment = Promise.withResolvers()
  data.directoryGate = directory.promise
  await get()
  await new Promise(resolve => setTimeout(resolve, 80))
  const fallback = await get()
  assert.equal(fallback.partial, true)
  assert.ok(fallback.bots[0].sessions.some(row => row.id === 'child'))
  data.treeGate = enrichment.promise
  directory.resolve()
  await tick()
  const enriching = await get()
  assert.equal(enriching.bots[0].main_session_id, 'main')
  assert.equal(reads.tree, 2)
  assert.equal(enriching.partial, true)
  enrichment.reject(new Error('temporary tree failure'))
  await tick()
  data.treeGate = null
  const complete = await settled()
  assert.equal(complete.bots[0].sessions.find(row => row.id === 'child').status, 'busy')
  assert.deepEqual(reads, { directory: 1, tree: 3, watches: 1, voices: 1 })
})

test('bots GET retries failed watches without reloading successful stages or losing previous runs', async () => {
  const { get, settled, data, reads, controller } = liveBotsHarness()
  data.runs.push({ bot: 'b1', session_uuid: 'child' })
  await settled()
  data.failWatches = true
  invalidateSessionList(controller)
  const failed = await get()
  assert.equal(failed.partial, true)
  assert.equal(failed.bots[0].sessions.find(row => row.id === 'child').kind, 'watch')
  data.failWatches = false
  data.runs = []
  const recovered = await get()
  assert.equal(recovered.partial, undefined)
  assert.equal(recovered.bots[0].sessions.find(row => row.id === 'child').kind, 'subtask')
  assert.deepEqual(reads, { directory: 2, tree: 2, watches: 3, voices: 1 })
})

test('bots API lists linked descendants from DSH and Rust with agent/model fields', async () => {
  const roster = {
    bots: [
      { id: 'b1', name: 'Kit', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'main' } },
      { id: 'b2', name: 'Other', backend_key: 'tclaude' },
    ],
    adopted: { 'other-agent': 'b2' },
    main_aliases: { b1: ['main', 'native-main'] },
  }
  const services = {
    workspaceRegistry: { archivedSessionIds: ['archived-gui'], list: () => [] },
    kodeAgents: {
      ...runtime, profiles: { ...runtime.profiles, binding: id => id === 'local-helper' ? { profile: runtime.profiles.list()[1], threadId: 'native-helper' } : undefined },
      appearance: {
        profilesView: runtime.profiles.list, gallery: async () => [],
        avatarForSession: (id, type, index, profileId, model) => ({ id: `gallery/${model}`, url: `/image/${id}` }),
      },
    },
    sessionController: { list: async () => ({ items: [
      { sessionId: 'main' },
      { sessionId: 'local-helper', blank: true, projections: { values: { modelSelection: { pending: { model: 'local-model' } } } } },
      { sessionId: 'other-agent' },
    ] }) },
  }
  const backend = { call: async path => {
    if (path === botsPath) return roster
    if (path.endsWith('/documents/session-tree')) return { value: { links: {
      'kode:runtime:gui:91': { parent: 'native-helper', kind: 'helper', created: 3, child_id: 91 },
      'cold-helper': { parent: 'kode:codex:gui-thread', kind: 'helper', created: 6, agent: 'Cold Worker', model: 'cold-model' },
      'native-helper': { parent: 'native-main', kind: 'subtask', created: 2 },
      'archived-gui': { parent: 'native-main', kind: 'watch', created: 4 },
      'other-agent': { parent: 'local-helper', kind: 'helper', created: 5 },
    } } }
    if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: [
      { id: 91, runtime: 'gui', runtime_session_id: 'gui-helper', session_uuid: 'gui-thread', title: 'Rust helper', backend_key: 'codex', model: 'remote-model', status: 'failed' },
    ] }
    return {}
  } }
  const { body } = await botsRequest(services, backend)({ action: 'adopt', session: 'other-agent', id: 'b2' })
  const data = body.bots
  assert.deepEqual(data[0].sessions.map(row => [row.id, row.kind, row.agent, row.agent_type, row.model, row.status]), [
    ['cold-helper', 'helper', 'Cold Worker', 'custom', 'cold-model', undefined],
    ['kode:runtime:gui:91', 'helper', 'codex', 'codex', 'remote-model', 'failed'],
    ['local-helper', 'subtask', 'TClaude', 'claude', 'local-model', 'idle'],
    ['main', 'main', null, null, null, undefined],
  ])
  const local = data[0].sessions.find(row => row.id === 'local-helper')
  assert.equal(local.agent_id, 'p-tclaude')
  assert.deepEqual(local.avatar, { id: 'gallery/local-model', url: '/image/local-helper' })
  assert.deepEqual(data[1].sessions.map(row => row.id), ['other-agent'])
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

test('bypassPermissions keeps danger-full-access on upsert, mainConfig sync, and child inheritance', async () => {
  const id = 'session-bypass-main'
  let bot = { id: 'b1', name: '小奏', backend_key: 'claude', permission_ceiling: 'bypassPermissions', main_session: { runtime: 'dsh', session_id: id } }
  let mode = 'workspace-write'
  const presetHistory = []
  const session = createTestSession(id)
  const agent = { session, ctx: { sessions: { flush: async () => {} } } }
  const services = {
    kodeAgents: runtime,
    permissionPresets: { current: () => mode, set: (_target, next) => { presetHistory.push(next); mode = next } },
    sessionController: {
      list: async () => ({ items: [{ sessionId: id, projections: { values: { title: '小奏', permissions: { currentValue: mode } } } }] }),
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
  }
  const backend = { call: async (path, body) => {
    if (path !== botsPath) return {}
    if (!body) return { bots: [bot] }
    bot = { ...body.bot, main_session: bot.main_session }
    return { saved_id: bot.id }
  } }
  const request = botsRequest(services, backend)
  const firstWrite = await request({ action: 'upsert', bot })
  assert.equal(firstWrite.statusCode, 200)
  assert.equal(firstWrite.body.saved_id, 'b1')
  assert.deepEqual(presetHistory, ['danger-full-access'])
  assert.equal(mode, 'danger-full-access')

  // Saving another unrelated field does not silently downgrade danger-full-access back to workspace-write.
  const secondWrite = await request({ action: 'upsert', bot: { ...bot, tagline: 'updated' } })
  assert.equal(secondWrite.statusCode, 200)
  assert.equal(mode, 'danger-full-access')
})

test('bypassPermissions bot start and greet succeed through real installSessionCreator with danger-full-access', async () => {
  const { installSessionCreator } = await import('../src/session-create.js')
  const { createTestSession } = await import('./session-fixture.js')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'kode-bots-real-create-'))
  const ws = join(root, 'bot-home')
  let creatorState = null, creatorRev = 0, nextSeq = 0
  const permissions = [], registered = [], createdSessions = []
  const profile = { id: 'kode-claude', name: 'Claude', type: 'claude', executable: process.execPath }
  const agent = { id: '', session: createTestSession('seed'), selectModel() {}, followup() {}, ctx: { sessions: { flush: async () => {} } } }
  let creator
  const services = {
    agents: { get: id => createdSessions.includes(id) ? agent : undefined },
    kodeAgents: { profiles: { list: () => [profile], binding: () => undefined, bind: async () => ({ profile }) }, hasRuntime: () => true, recordBinding() {}, adapter: { listModels: async () => [{ id: 'real-model', isDefault: true }] } },
    workspaceRegistry: { list: () => registered, get: id => registered.find(row => row.id === id), resolveByPath: async p => registered.find(row => row.path === p), create: async (path, title) => { const w = { id: `ws-${registered.length}`, path, title }; registered.push(w); return w } },
    sessionController: { list: async () => ({ items: [] }), create: async req => {
      createdSessions.push(req.sessionId)
      agent.id = req.sessionId
      const base = createTestSession(req.sessionId)
      agent.session = createTestSession(req.sessionId, [], { ...base.header, cwd: ws })
      return { sessionId: req.sessionId }
    }, resolveAgent: async () => ({ agent }), selectModel: async () => {}, rename: async () => {} },
    permissionPresets: { set: (_s, next) => permissions.push(next) },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }
  let bot = { id: 'b1', name: '小奏', backend_key: 'claude', permission_ceiling: 'bypassPermissions', default_cwd: null }
  const client = {
    call: async (path, body) => {
      if (path.endsWith('/delegation-roles')) return { revision: 1, value: { version: 1, roles: [] } }
      if (path === botsPath) {
        if (!body) return { bots: [bot], workspaces: { b1: ws }, persona_prompts: { b1: 'Persona' } }
        if (body.action === 'set_main_session') bot = { ...bot, main_session: { runtime: 'dsh', session_id: body.session_id } }
        return { saved_id: bot.id }
      }
      if (!body) return { value: creatorState && structuredClone(creatorState), revision: creatorRev }
      creatorState = structuredClone(body.value)
      return { value: creatorState, revision: ++creatorRev }
    },
  }
  installSessionCreator({ get: k => services[k], provide: (_k, v) => { creator = v }, effect() {} }, client, 'local.example')
  services.kodeSessionCreator = creator
  const request = botsRequest(services, client)
  const started = await request({ action: 'start', id: 'b1', message: 'hello', idempotency_key: `s-${++nextSeq}` })
  assert.equal(started.statusCode, 200, JSON.stringify(started.body))
  const greeted = await request({ action: 'greet', id: 'b1', fresh: true, force: true, idempotency_key: `g-${++nextSeq}` })
  assert.equal(greeted.statusCode, 200, JSON.stringify(greeted.body))
  assert.deepEqual(permissions, ['danger-full-access', 'danger-full-access'])
})

test('directory and opening agree across repeated archive and return cycles', async () => {
  const archived = ['old-main']
  const listed = [{ sessionId: 'old-main', nativeThreadId: 'native-main', updatedAt: 42 }]
  const { request, calls, created, roster } = harness({
    mainSession: { runtime: 'gui', session_id: 'native-main' }, listed, archived,
  })
  const view = () => botsView(roster, { runtime, sessions: listed, archived: new Set(archived), workspaces: [] }).bots[0]
  for (let cycle = 0; cycle < 2; cycle++) {
    const before = view()
    assert.equal(before.main_session_id, null)
    assert.equal(before.main_session_recoverable, true)
    assert.equal(before.last_active_at, 42)
    assert.deepEqual((await request('POST', { action: 'greet', id: 'b1' })).body,
      { sessionId: 'old-main', alreadyStarted: true })
    assert.deepEqual(archived, [])
    const after = view()
    assert.equal(after.main_session_id, 'old-main')
    assert.equal(after.main_session_recoverable, false)
    archived.push('old-main')
  }
  assert.deepEqual(calls.filter(call => call?.action === 'set_main_session'), [{
    action: 'set_main_session', id: 'b1', session: { runtime: 'dsh', session_id: 'old-main' },
  }])
  assert.equal(created.length, 0)
})

test('a missing known main blocks both ordinary start and greet', async () => {
  const { request, created } = harness({ mainSession: { runtime: 'gui', session_id: 'missing' } })
  for (const action of ['start', 'greet']) {
    const result = await request('POST', { action, id: 'b1', message: 'Hello' })
    assert.equal(result.statusCode, 400)
    assert.match(result.body.error, /找不到这个伙伴的主会话/)
  }
  assert.equal(created.length, 0)
})

test('a main conversation runs in the bot home with AGENTS.md/CLAUDE.md and a short first message; other paths keep the persona', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bothome-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'b1'), cbHome = join(root, 'b2'), brokenHome = join(root, 'b3')
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'AGENTS.md'), '# Handwritten\n')
  await mkdir(join(brokenHome, 'AGENTS.md'), { recursive: true })
  const persona = name => `<kode-agent-persona name="${name}">\n${name} persona\n</kode-agent-persona>\n\n伙伴定位：盯进度`
  const roster = {
    bots: [
      { id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'default', default_cwd: '/legacy/repo', workspaces: ['/p/linked'] },
      { id: 'b2', name: 'Cody', backend_key: 'codebuddy', permission_ceiling: 'default' },
      { id: 'b3', name: 'Ann', backend_key: 'claude', permission_ceiling: 'default' },
    ],
    homes: { b1: home, b2: cbHome, b3: brokenHome },
    workspaces: { b1: home, b2: cbHome, b3: brokenHome },
    effective_prompts: { b1: persona('Kit'), b2: persona('Cody'), b3: persona('Ann') },
    prompt_documents: { voice: true, connectors: true },
  }
  const rt = {
    hasRuntime: () => true,
    profiles: { list: () => [{ id: 'p-claude', name: 'Claude Code', type: 'claude' }, { id: 'p-cb', name: 'CodeBuddy', type: 'codebuddy' }], sharedState: { desktop_ids: {} } },
  }
  const registered = [], created = []
  const services = {
    kodeAgents: rt,
    kodeSessionCreator: { create: async input => { created.push(input); return { address: { session_id: `s${created.length}` } } } },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceRegistry: { list: () => registered, archivedSessionIds: [], resolveByPath: async path => registered.find(row => row.path === path), create: async (path, title) => { registered.push({ path, title }); return { id: `w${registered.length}` } } },
  }
  const backend = { call: async (path, body) => {
    if (body?.action === 'set_main_session') { roster.bots.find(row => row.id === body.id).main_session = body.session; return roster }
    return path === '/api/v1/messaging/workbench/bots' ? roster : {}
  } }
  const request = botsRequest(services, backend)

  // The requested project and the legacy default_cwd never move a main conversation.
  const started = await request({ action: 'start', id: 'b1', message: 'Review src/lib.rs', workspace: '/elsewhere', idempotency_key: 'k1' })
  assert.deepEqual(started.body, { sessionId: 's1' })
  assert.equal(created[0].workspace, home)
  assert.deepEqual(registered[0], { path: home, title: 'Kit' })
  assert.doesNotMatch(created[0].task, /kode-agent-persona|Kit persona/, 'the persona is not repeated in the first user message')
  assert.match(created[0].task, /^你是 Kode 伙伴「Kit」。请遵循本工作区 AGENTS\.md/)
  assert.ok(created[0].task.endsWith('\n\nReview src/lib.rs'))
  assert.match(created[0].bot_main_prompt.hash, /^[a-f0-9]{64}$/)
  const agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.ok(agentsMd.startsWith('<!-- kode:bot-persona:start -->') && agentsMd.endsWith('\n\n# Handwritten\n'), agentsMd)
  assert.match(agentsMd, /<kode-agent-persona name="Kit">[\s\S]*伙伴定位：盯进度/)
  assert.match(await readFile(join(home, 'CLAUDE.md'), 'utf8'), /\n@AGENTS\.md\n/)

  // The fingerprint covers the full prompt AGENTS.md carries, so a matching main reports no drift.
  const view = botsView(roster, { runtime: rt, sessions: [{ sessionId: 's1', cwd: home, projections: { values: { kodeBotMainPrompt: created[0].bot_main_prompt } } }], archived: new Set(), workspaces: [] })
  assert.deepEqual([view.bots[0].workspace, view.bots[0].home, view.bots[0].main_prompt_mismatch, view.bots[0].main_workspace_mismatch], [home, home, false, false])
  assert.deepEqual(view.bots[0].workspaces, ['/p/linked'], 'associated workspaces are kept')

  // An explicit watch workspace is unchanged and still carries the persona inline.
  await runBotForWatch({ get: name => services[name] }, backend, { bot_id: 'b3', task: 'Check docs', workspace: '/repo', permission: 'plan' }, 'watch.run-explicit')
  assert.equal(created.at(-1).workspace, '/repo')
  assert.ok(created.at(-1).task.startsWith('<kode-agent-persona name="Ann">'))
  // A watch run without a folder keeps a legacy default_cwd.
  await runBotForWatch({ get: name => services[name] }, backend, { bot_id: 'b1', task: 'Look', permission: 'plan', isolated_watch: true }, 'watch.run-legacy')
  assert.equal(created.at(-1).workspace, '/legacy/repo')
  assert.ok(created.at(-1).task.startsWith('<kode-agent-persona name="Kit">'))

  // Agents without project rule files keep the persona even in the home.
  await request({ action: 'start', id: 'b2', message: 'hi', idempotency_key: 'k2' })
  assert.equal(created.at(-1).workspace, cbHome)
  assert.ok(created.at(-1).task.startsWith('<kode-agent-persona name="Cody">'))
  assert.match(await readFile(join(cbHome, 'AGENTS.md'), 'utf8'), /Cody persona/, 'the file is still written for later Agents')

  // A home whose rule files cannot be written falls back to the inline persona.
  await request({ action: 'start', id: 'b3', message: 'hi', idempotency_key: 'k3' })
  assert.equal(created.at(-1).workspace, brokenHome)
  assert.ok(created.at(-1).task.startsWith('<kode-agent-persona name="Ann">'))

  // The home action reports the rule files.
  const prepared = await request({ action: 'home', id: 'b1' })
  assert.equal(prepared.body.path, home)
  assert.deepEqual(prepared.body.rules, { agents_written: false, claude_written: false, ready: true })
})

test('a config update rewrites AGENTS.md first and asks the home main to re-read it; a main elsewhere gets the full prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bothome-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'b1'), id = 'session-main'
  let bot = { id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'default', persona: 'v1 persona', main_session: { runtime: 'dsh', session_id: id } }
  const session = createTestSession(id)
  const viewOfPrompt = () => session.snapshotEvents().reduce(botMainPromptProjection.apply, botMainPromptProjection.init())
  const prompted = []
  const agent = { session, followup: message => prompted.push(message), ctx: { sessionProjections: { stateOf: () => viewOfPrompt() }, sessions: { flush: async () => {} } } }
  const row = { sessionId: id, cwd: home, title: 'Kit', projections: { values: {} } }
  const services = {
    kodeAgents: { ...runtime, profiles: { ...runtime.profiles, binding: () => ({ profile: runtime.profiles.list()[0] }) } },
    sessionController: {
      list: async () => ({ items: [{ ...row, projections: { values: { kodeBotMainPrompt: viewOfPrompt().applied } } }] }),
      rename: async () => {},
      resolveAgent: async () => ({ agent }),
    },
  }
  const backend = { call: async (path, body) => {
    if (path !== botsPath) return {}
    if (body?.action === 'upsert') { bot = { ...body.bot, main_session: bot.main_session }; return { saved_id: bot.id } }
    return { bots: [bot], main_aliases: { b1: [id] }, homes: { b1: home }, workspaces: { b1: home }, effective_prompts: { b1: `<kode-agent-persona name="Kit">\n${bot.persona}\n</kode-agent-persona>` } }
  } }
  const request = botsRequest(services, backend)
  const sync = () => request({ action: 'sync_main', id: 'b1', session_id: id })

  assert.equal((await sync()).statusCode, 200)
  assert.equal(prompted.length, 1)
  assert.equal(prompted[0].source.kind, 'kode-config-sync')
  assert.match(prompted[0].content[0].text, /重新读取 AGENTS\.md/)
  assert.doesNotMatch(prompted[0].content[0].text, /v1 persona/, 'the full persona is not resent')
  assert.match(await readFile(join(home, 'AGENTS.md'), 'utf8'), /v1 persona/)
  assert.equal((await sync()).statusCode, 200)
  assert.equal(prompted.length, 1, 'an unchanged configuration sends nothing')

  // Saving the profile rewrites AGENTS.md right away; the sync only notifies.
  const saved = await request({ action: 'upsert', bot: { ...bot, persona: 'v2 persona' } })
  assert.equal(saved.statusCode, 200, saved.body.error)
  assert.equal(saved.body.bots[0].main_prompt_mismatch, true)
  assert.match(await readFile(join(home, 'AGENTS.md'), 'utf8'), /v2 persona/)
  await sync()
  assert.equal(prompted.length, 2)
  assert.doesNotMatch(prompted[1].content[0].text, /v2 persona/)

  // A legacy main conversation outside the home still receives the full prompt.
  row.cwd = '/legacy/repo'
  await request({ action: 'upsert', bot: { ...bot, persona: 'v3 persona' } })
  await sync()
  assert.equal(prompted.length, 3)
  assert.match(prompted[2].content[0].text, /^Kode 已更新这个伙伴的配置。[\s\S]*v3 persona/)
})

test('connector upsert, toggle, delete, wecom member updates, and admitWeComSender all refresh botHome AGENTS.md with redacted MCP URLs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bothome-connectors-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'b1')
  await mkdir(home, { recursive: true })

  const bot = { id: 'b1', name: 'Kit', backend_key: 'claude', permission_ceiling: 'default', persona: 'Ops partner' }
  const docs = new Map()
  const watches = new Map()
  let watchSeq = 1
  const wecom = {
    ensureBotSecret: async () => {},
    syncBots: async () => {},
    notifyMembers: async () => {},
  }
  const services = {
    kodeAgents: runtime,
    sessionController: { list: async () => ({ items: [] }) },
    workspaceRegistry: { list: () => [], archivedSessionIds: [] },
  }
  const backend = {
    call: async (path, body) => {
      if (path === botsPath) {
        return {
          bots: [bot],
          homes: { b1: home },
          workspaces: { b1: home },
          persona_prompts: { b1: '<kode-agent-persona name="Kit">\nOps partner\n</kode-agent-persona>' },
        }
      }
      if (path.startsWith('/api/v1/messaging/workbench/documents/')) {
        const key = decodeURIComponent(path.split('/').pop())
        const entry = docs.get(key) ?? { revision: 0, value: null }
        if (!body) return entry
        const next = { revision: entry.revision + 1, value: body.value }
        docs.set(key, next)
        return next
      }
      if (path === '/api/v1/messaging/workbench/watches') {
        if (!body) return { watches: [...watches.values()], runs: [] }
        if (body.action === 'upsert') {
          const id = body.id ?? `w_${watchSeq++}`
          watches.set(id, { id, bot: body.bot, enabled: body.enabled, spec: body.spec })
          return { saved: id, watches: [...watches.values()] }
        }
        if (body.action === 'toggle') {
          const w = watches.get(body.id)
          if (w) w.enabled = body.enabled
          return { watches: [...watches.values()] }
        }
        if (body.action === 'delete') {
          watches.delete(body.id)
          return { watches: [...watches.values()] }
        }
      }
      return {}
    },
  }

  let handler
  const ctx = {
    get: name => services[name],
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { if (route.path === '/api/kode/bots') handler = route.handler; return () => {} } },
  }
  registerBotsApi(ctx, backend, { wecom, storageDir: root, execFile: async () => ({ stdout: '', stderr: '' }) })
  const request = async body => {
    const req = { method: 'POST', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield JSON.stringify(body) } }
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(text) { this.body = JSON.parse(text) } }
    await handler(req, res)
    return res
  }

  // 1. Custom MCP connector with userinfo + token query writes sanitized URL to AGENTS.md
  const mcpRes = await request({
    action: 'connector_upsert',
    bot_id: 'b1',
    connector: {
      type: 'mcp',
      name: 'PrivateMCP',
      config: {
        app_id: 'custom',
        url: 'https://alice:topsecret@mcp.internal.example/sse?token=tok_leak&api_key=key_leak&env=prod',
      },
    },
  })
  assert.equal(mcpRes.statusCode, 200)
  const mcpId = mcpRes.body.connector.id
  let agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.match(agentsMd, /https:\/\/mcp\.internal\.example\/sse\?env=prod/)
  assert.doesNotMatch(agentsMd, /alice|topsecret|tok_leak|key_leak/)

  // 2. WeCom bot connector upsert -> auto-admit first sender -> admin command -> card member update -> toggle -> delete
  const wecomRes = await request({
    action: 'connector_upsert',
    bot_id: 'b1',
    connector: {
      type: 'wecom',
      name: '研发企微',
      config: { bot_id: 'aib-team1', secret: 'wecom-sec' },
    },
  })
  assert.equal(wecomRes.statusCode, 200)
  const wecomId = wecomRes.body.connector.id
  agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.match(agentsMd, /第一个发消息的人会自动成为允许的成员/)

  // First WeCom mention auto-admits sender 'alice' and refreshes AGENTS.md via callback
  assert.equal(await wecom.acceptMention({ bot_id: 'aib-team1', chat_id: 'chat-1', sender: 'alice', content: 'hi' }), true)
  agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.match(agentsMd, /已允许 1 位成员/)

  // Admin 'alice' allows 'bob' in WeCom chat -> refreshes AGENTS.md to 2 members
  assert.equal(await wecom.acceptMention({ bot_id: 'aib-team1', chat_id: 'chat-1', sender: 'alice', content: '允许 bob' }), false)
  agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.match(agentsMd, /已允许 2 位成员/)

  // connector_wecom_members adds 'carol' -> refreshes AGENTS.md to 3 members
  const membersRes = await request({ action: 'connector_wecom_members', id: wecomId, allow: ['carol'] })
  assert.equal(membersRes.statusCode, 200)
  agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.match(agentsMd, /已允许 3 位成员/)

  // connector_toggle false -> removes 研发企微 from AGENTS.md
  assert.equal((await request({ action: 'connector_toggle', id: wecomId, enabled: false })).statusCode, 200)
  agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.doesNotMatch(agentsMd, /研发企微/)
  assert.match(agentsMd, /PrivateMCP/)

  // connector_delete removes PrivateMCP -> no connectors section left in AGENTS.md
  assert.equal((await request({ action: 'connector_delete', id: mcpId })).statusCode, 200)
  agentsMd = await readFile(join(home, 'AGENTS.md'), 'utf8')
  assert.doesNotMatch(agentsMd, /PrivateMCP/)
})

test('sync_main switching Agent across rule-file support boundaries recomputes rulesSupported from target Agent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bothome-switch-agent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'b1')
  await mkdir(home, { recursive: true })

  const id = 'session-switch-main'
  const claudeProfile = { id: 'p-claude', name: 'Claude Code', type: 'claude' }
  const codebuddyProfile = { id: 'p-cb', name: 'CodeBuddy', type: 'codebuddy' }
  let currentBoundProfile = codebuddyProfile
  const switchedTo = []

  const crossRuntime = {
    hasRuntime: () => true,
    profiles: {
      list: () => [claudeProfile, codebuddyProfile],
      sharedState: { desktop_ids: { 'p-claude': 'claude', 'p-cb': 'codebuddy' } },
      binding: () => ({ profile: currentBoundProfile }),
    },
    selectConversation: async ({ profileId }) => {
      switchedTo.push(profileId)
      currentBoundProfile = profileId === 'p-claude' ? claudeProfile : codebuddyProfile
    },
  }

  let bot = {
    id: 'b1',
    name: 'Kit',
    backend_key: 'claude',
    permission_ceiling: 'default',
    persona: 'v1 cross-agent persona',
    main_session: { runtime: 'dsh', session_id: id },
  }
  const session = createTestSession(id)
  const viewOfPrompt = () => session.snapshotEvents().reduce(botMainPromptProjection.apply, botMainPromptProjection.init())
  const prompted = []
  const agent = {
    session,
    followup: message => prompted.push(message),
    ctx: {
      sessionProjections: { stateOf: () => viewOfPrompt() },
      sessions: { flush: async () => {} },
    },
  }
  const services = {
    kodeAgents: crossRuntime,
    sessionController: {
      // Simulate stale row captured before selectConversation switches the session.
      list: async () => ({
        items: [{
          sessionId: id,
          cwd: home,
          title: 'Kit',
          projections: { values: { kodeBotMainPrompt: viewOfPrompt().applied } },
        }],
      }),
      rename: async () => {},
      resolveAgent: async () => ({ agent }),
    },
  }
  const backend = {
    call: async (path) => {
      if (path !== botsPath) return {}
      return {
        bots: [bot],
        main_aliases: { b1: [id] },
        homes: { b1: home },
        workspaces: { b1: home },
        effective_prompts: { b1: `<kode-agent-persona name="Kit">\n${bot.persona}\n</kode-agent-persona>` },
      }
    },
  }
  const request = botsRequest(services, backend)

  // 1. Switching FROM CodeBuddy (no rule files) TO Claude (supports rule files):
  // Even though pre-switch execution.profile was codebuddy, target is claude -> writes AGENTS.md & sends CONFIG_RELOAD_NOTICE.
  const res1 = await request({ action: 'sync_main', id: 'b1', session_id: id })
  assert.equal(res1.statusCode, 200)
  assert.deepEqual(switchedTo, ['p-claude'])
  assert.equal(prompted.length, 1)
  assert.match(prompted[0].content[0].text, /重新读取 AGENTS\.md/)
  assert.doesNotMatch(prompted[0].content[0].text, /v1 cross-agent persona/)
  assert.match(await readFile(join(home, 'AGENTS.md'), 'utf8'), /v1 cross-agent persona/)

  // 2. Switching FROM Claude (supports rule files) TO CodeBuddy (no rule files), EVEN WITHOUT changing persona:
  // Target is codebuddy -> must send full inline persona rather than CONFIG_RELOAD_NOTICE.
  bot = { ...bot, backend_key: 'codebuddy' }
  const res2 = await request({ action: 'sync_main', id: 'b1', session_id: id })
  assert.equal(res2.statusCode, 200)
  assert.deepEqual(switchedTo, ['p-claude', 'p-cb'])
  assert.equal(prompted.length, 2)
  assert.doesNotMatch(prompted[1].content[0].text, /重新读取 AGENTS\.md/)
  assert.match(prompted[1].content[0].text, /v1 cross-agent persona/)
})

test('saving a partner refuses a role route its Agent does not advertise, before anything is written', async () => {
  const profile = runtime.profiles.list()[0]
  const saved = { id: 'review', name: 'Review', description: 'Check changes', profileId: profile.id, model: 'model-a', reasoningEffort: 'high', enabled: true }
  let bot = { id: 'b1', name: 'Kit', backend_key: 'claude', delegation: { roles: [saved] } }
  const upserts = [], probes = []
  const services = { kodeAgents: { ...runtime, adapter: {
    freshModels: async (...args) => { probes.push(args); return [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }] },
  } } }
  const request = botsRequest(services, { call: async (_path, body) => {
    if (body?.action === 'upsert') { upserts.push(body); bot = { ...body.bot }; return { saved_id: bot.id } }
    return { bots: [bot], workspaces: {}, effective_prompts: {} }
  } })
  // An effort this model never published is refused with the Agent's own reason.
  const refused = await request({ action: 'upsert', bot: { ...bot, delegation: { roles: [{ ...saved, reasoningEffort: 'xhigh' }] } } })
  assert.equal(refused.statusCode, 400)
  assert.match(refused.body.error, /未公布该推理强度/)
  assert.equal(upserts.length, 0)
  assert.deepEqual(probes, [[`kode-agent-${profile.id}`, profile, 'model-a']])
  // An Agent whose catalog cannot be read right now is not a reason to pin an unverified route.
  services.kodeAgents.adapter.freshModels = async () => { throw new Error('spawn claude ENOENT') }
  const unreadable = await request({ action: 'upsert', bot: { ...bot, delegation: { roles: [{ ...saved, reasoningEffort: 'medium' }] } } })
  assert.equal(unreadable.statusCode, 400)
  assert.match(unreadable.body.error, /暂时无法读取「Claude Code」当前公布的模型目录/)
  assert.equal(upserts.length, 0)
  // Editing the partner without touching its roles neither probes nor blocks the save.
  probes.length = 0
  services.kodeAgents.adapter.freshModels = async () => { probes.push('probe'); return [] }
  await request({ action: 'upsert', bot: { ...bot, name: 'Renamed' } })
  assert.equal(upserts.length, 1, 'the save reaches the Kode service')
  assert.deepEqual(probes, [])
})

test('delegation_editor uses valid read-only permission across real session-create boundary and fails closed when readDelegationRoles rejects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-delegation-editor-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const builderDir = join(root, '.builder')

  const ALLOWED_PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']
  let indexState = null
  let indexRevision = 0
  let rolesMode = 'ok'
  const creatorInputs = []
  const appliedPermissions = []
  const bootMessages = []
  const registeredWorkspaces = []

  const profile = { id: 'p-claude', name: 'Claude Code', type: 'claude', executable: process.execPath }
  const bindings = {}
  const createdIds = []
  const agent = {
    id: '',
    session: { header: { cwd: builderDir } },
    selectModel() {},
    followup: msg => bootMessages.push(msg),
    ctx: { sessions: { flush: async () => {} } },
  }

  const services = {
    agents: { get: id => (createdIds.includes(id) ? agent : undefined) },
    kodeAgents: {
      hasRuntime: () => true,
      recordBinding() {},
      profiles: {
        defaultProfileId: 'p-claude',
        list: () => [profile],
        sharedState: { desktop_ids: { 'p-claude': 'claude' } },
        binding: id => bindings[id],
        bind: async id => { bindings[id] = { profile }; return bindings[id] },
      },
      adapter: {
        listModels: async () => [{ id: 'claude-sonnet-4.6', isDefault: true }],
      },
    },
    workspaceRegistry: {
      list: () => registeredWorkspaces,
      resolveByPath: async path => registeredWorkspaces.find(row => row.path === path),
      create: async (path, title) => {
        const entry = { id: `ws-${registeredWorkspaces.length + 1}`, path, title }
        registeredWorkspaces.push(entry)
        return entry
      },
    },
    sessionController: {
      create: async req => {
        createdIds.push(req.sessionId)
        agent.id = req.sessionId
        agent.session = { header: { cwd: builderDir } }
        return { sessionId: req.sessionId }
      },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
    permissionPresets: {
      set: (_session, mode) => appliedPermissions.push(mode),
    },
  }

  const backend = {
    call: async (path, update) => {
      if (path === '/api/v1/messaging/workbench/bots') {
        return { bots: [{ id: 'b1', name: 'Kit', backend_key: 'claude' }], root, workspaces: {} }
      }
      if (path === '/api/v1/messaging/workbench/documents/delegation-roles') {
        if (rolesMode === 'reject') throw new Error('delegation-roles backend read failed')
        if (rolesMode === 'corrupt') return { revision: 3, value: { version: 99 } }
        if (rolesMode === '404') throw Object.assign(new Error('unknown workbench document'), { status: 404 })
        return {
          revision: 9,
          value: {
            version: 1,
            roles: [{ id: 'sec-audit', name: '安全审计', description: '只读审计', profileId: 'p-claude', enabled: true }],
          },
        }
      }
      if (path === '/api/v1/messaging/workbench/documents/session-index') {
        if (!update) return { value: indexState && structuredClone(indexState), revision: indexRevision }
        indexState = structuredClone(update.value)
        return { value: indexState, revision: ++indexRevision }
      }
      return {}
    },
  }

  installSessionCreator({
    get: name => services[name],
    provide: (name, value) => {
      const realCreate = value.create.bind(value)
      services[name] = {
        ...value,
        create: input => {
          creatorInputs.push(input)
          return realCreate(input)
        },
      }
    },
    effect() {},
  }, backend, 'local.node')

  const request = botsRequest(services, backend)

  // P2-1: readDelegationRoles failures must fail closed and never invoke creator.create
  rolesMode = 'reject'
  const rejected = await request({ action: 'delegation_editor', idempotency_key: 'de-fail-1' })
  assert.equal(rejected.statusCode, 502)
  assert.match(rejected.body.error, /delegation-roles backend read failed/)
  assert.equal(creatorInputs.length, 0)
  assert.equal(createdIds.length, 0)

  rolesMode = 'corrupt'
  const corrupted = await request({ action: 'delegation_editor', idempotency_key: 'de-fail-2' })
  assert.equal(corrupted.statusCode, 502)
  assert.match(corrupted.body.error, /无法读取职责配置/)
  assert.equal(creatorInputs.length, 0)

  rolesMode = '404'
  const outdated = await request({ action: 'delegation_editor', idempotency_key: 'de-fail-3' })
  assert.equal(outdated.statusCode, 503)
  assert.equal(outdated.body.code, 'KODE_SERVICE_UPDATE_REQUIRED')
  assert.equal(creatorInputs.length, 0)

  // P1-1: delegation_editor passes 'read-only' through real installSessionCreator permission validation
  rolesMode = 'ok'
  const okRes = await request({ action: 'delegation_editor', idempotency_key: 'de-ok-1' })
  assert.equal(okRes.statusCode, 200, okRes.body?.error)
  assert.match(okRes.body.sessionId, /^session-/)
  assert.equal(creatorInputs.length, 1)
  assert.ok(ALLOWED_PERMISSIONS.includes(creatorInputs[0].permission))
  assert.equal(creatorInputs[0].permission, 'read-only')
  assert.deepEqual(appliedPermissions, ['read-only'])
  assert.equal(bootMessages.length, 1)
  assert.match(bootMessages[0].content[0].text, /"revision":\s*9/)
  assert.match(bootMessages[0].content[0].text, /"id":\s*"sec-audit"/)
})

test('sync_main respects reload_process:true and sync_bot_sessions reloads active main+child sessions without elevating read-only child permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-sync-bot-sessions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'b1')
  await mkdir(home, { recursive: true })

  const mainId = 'sess-main-b1'
  const childIdleId = 'sess-child-idle-b1'
  const childBusyReadOnlyId = 'sess-child-busy-ro-b1'
  const otherBotId = 'sess-main-b2'

  const mainSession = createTestSession(mainId)
  const childRoSession = createTestSession(childBusyReadOnlyId)
  childRoSession.append('plugin:kode/browser-external-input', { kind: 'watch' })
  const viewOfPrompt = s => s.snapshotEvents().reduce(botMainPromptProjection.apply, botMainPromptProjection.init())

  const prompted = []
  const permissionWrites = []
  const mainAgent = {
    id: mainId,
    session: mainSession,
    followup: msg => prompted.push({ sessionId: mainId, msg }),
    ctx: { sessionProjections: { stateOf: () => viewOfPrompt(mainSession) }, sessions: { flush: async () => {} } },
  }
  const childRoAgent = {
    id: childBusyReadOnlyId,
    session: childRoSession,
    followup: msg => prompted.push({ sessionId: childBusyReadOnlyId, msg }),
    ctx: { sessionProjections: { stateOf: () => viewOfPrompt(childRoSession) }, sessions: { flush: async () => {} } },
  }

  const closed = []
  const adapter = new (await import('../src/agent-runtime.js')).AgentRuntimeAdapter(
    { agents: { get: id => ({ [mainId]: mainAgent, [childBusyReadOnlyId]: childRoAgent }[id]) } },
    {},
  )
  adapter.live.set(mainId, { profile: { botContext: { botId: 'b1', child: false } }, close: () => closed.push(mainId) })
  adapter.live.set(childIdleId, { profile: { botContext: { botId: 'b1', child: true } }, close: () => closed.push(childIdleId) })
  adapter.live.set(childBusyReadOnlyId, { profile: { botContext: { botId: 'b1', child: true } }, close: () => closed.push(childBusyReadOnlyId) })
  adapter.live.set(otherBotId, { profile: { botContext: { botId: 'b2', child: false } }, close: () => closed.push(otherBotId) })
  adapter.busy.add(childBusyReadOnlyId)

  const profile = { id: 'p-claude', name: 'Claude Code', type: 'claude' }
  const bot = {
    id: 'b1',
    name: 'Kit',
    backend_key: 'claude',
    permission_ceiling: 'bypassPermissions',
    persona: 'Partner persona',
    main_session: { runtime: 'dsh', session_id: mainId },
  }
  const services = {
    agents: { get: id => ({ [mainId]: mainAgent, [childBusyReadOnlyId]: childRoAgent }[id]) },
    kodeAgents: {
      hasRuntime: () => true,
      adapter,
      profiles: {
        list: () => [profile],
        sharedState: { desktop_ids: { 'p-claude': 'claude' } },
        binding: () => ({ profile }),
      },
      selectConversation: async () => {},
    },
    permissionPresets: {
      current: session => (session === childRoSession ? 'read-only' : 'danger-full-access'),
      set: (session, mode) => permissionWrites.push({ sessionId: session.id, mode }),
    },
    sessionController: {
      list: async () => ({
        items: [
          { sessionId: mainId, cwd: home, title: 'Kit', projections: { values: { kodeBotMainPrompt: viewOfPrompt(mainSession).applied } } },
          { sessionId: childIdleId, cwd: root, title: 'Child Idle' },
          { sessionId: childBusyReadOnlyId, cwd: root, title: 'Child ReadOnly Watch' },
          { sessionId: otherBotId, cwd: root, title: 'Other Bot' },
        ],
      }),
      rename: async () => {},
      resolveAgent: async id => ({ agent: id === mainId ? mainAgent : childRoAgent }),
    },
  }
  const backend = {
    call: async path => {
      if (path === botsPath) {
        return {
          bots: [bot, { id: 'b2', name: 'Other', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: otherBotId } }],
          main_aliases: { b1: [mainId], b2: [otherBotId] },
          homes: { b1: home },
          workspaces: { b1: home },
          effective_prompts: { b1: 'Partner persona' },
        }
      }
      if (path === '/api/v1/messaging/workbench/documents/session-tree') {
        return {
          value: {
            links: {
              [childIdleId]: { parent: mainId, kind: 'subtask' },
              [childBusyReadOnlyId]: { parent: mainId, kind: 'watch' },
            },
          },
        }
      }
      if (path === '/api/v1/messaging/workbench/watches') {
        return { watches: [], runs: [{ bot: 'b1', session_uuid: childBusyReadOnlyId }] }
      }
      return {}
    },
  }

  const request = botsRequest(services, backend)

  // 1. sync_main without reload_process does NOT close main CLI process.
  const noReload = await request({ action: 'sync_main', id: 'b1', session_id: mainId })
  assert.equal(noReload.statusCode, 200)
  assert.deepEqual(closed, [])

  // 2. sync_main with reload_process:true closes ONLY main CLI process (child left untouched by sync_main).
  const mainReload = await request({ action: 'sync_main', id: 'b1', session_id: mainId, reload_process: true })
  assert.equal(mainReload.statusCode, 200)
  assert.deepEqual(closed, [mainId])
  assert.deepEqual(mainReload.body.reloaded, [mainId])
  assert.equal(adapter.live.has(childIdleId), true)

  // Re-attach mainId as live idle to test sync_bot_sessions covering ALL active main + child sessions.
  closed.length = 0
  permissionWrites.length = 0
  prompted.length = 0
  adapter.live.set(mainId, { profile: { botContext: { botId: 'b1', child: false } }, close: () => closed.push(mainId) })

  const syncedAll = await request({ action: 'sync_bot_sessions', id: 'b1', session_id: mainId, reload_process: true })
  assert.equal(syncedAll.statusCode, 200)
  assert.deepEqual([...syncedAll.body.syncedSessionIds].sort(), [childBusyReadOnlyId, childIdleId, mainId].sort())
  assert.deepEqual([...syncedAll.body.reloaded].sort(), [childIdleId, mainId].sort())
  assert.deepEqual(syncedAll.body.stale, [childBusyReadOnlyId])
  assert.equal(adapter.live.get(childBusyReadOnlyId).extensionsStale, true, 'busy read-only child marked extensionsStale')
  assert.equal(adapter.live.has(otherBotId), true, 'other bot session untouched')
  assert.ok(!adapter.live.get(otherBotId).extensionsStale)
  // Fail-closed: read-only / externally triggered child session MUST NOT have permissions widened or main prompt injected!
  assert.equal(permissionWrites.some(w => w.sessionId === childBusyReadOnlyId), false)
  assert.equal(prompted.some(p => p.sessionId === childBusyReadOnlyId), false)
})

test('bots API exposes roster revision, preserves evolution on upsert/delegation-reset, and enforces expected_version with HTTP 409', async () => {
  const evolution = {
    charter: '持续监控代码质量与回归风险',
    signals: [{ kind: 'git', reference: 'main' }],
    trust_overrides: { docs: 'l3' },
    daily_attention_cap: 4,
    category_cooldown_ms: { docs: 600000 },
  }
  let revision = 7
  let bot = {
    id: 'b-evo',
    name: 'Evo Partner',
    backend_key: 'claude',
    delegation: { enabled: true, triggerPrompt: '自定义规则', roles: [] },
    evolution: structuredClone(evolution),
  }
  const forwarded = []
  let forceBackendConflict = false
  const request = botsRequest({ kodeAgents: runtime }, {
    call: async (_path, body) => {
      if (body?.action === 'upsert') {
        forwarded.push(structuredClone(body))
        if (forceBackendConflict || (body.expected_version !== undefined && body.expected_version !== revision)) {
          throw Object.assign(new Error('kode backend (409): configuration changed; reload before saving'), { status: 409 })
        }
        revision++
        bot = { ...body.bot }
        return { saved_id: bot.id }
      }
      return { revision, bots: [structuredClone(bot)], workspaces: {}, effective_prompts: {} }
    },
  })

  // 1) GET /api/kode/bots exposes roster revision and evolution
  const initial = await request(null)
  assert.equal(initial.statusCode, 200)
  assert.equal(initial.body.revision, 7)
  assert.deepEqual(initial.body.bots[0].evolution, evolution)

  // 2) Stale expected_version is rejected with HTTP 409 before overwriting
  const stale = await request({
    action: 'upsert',
    expected_version: 6,
    bot: { ...bot, delegation: null },
  })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.body.revision, 7)
  assert.match(stale.body.error, /伙伴配置已在别处更新/)
  assert.equal(forwarded.length, 0)

  // 3) Matching expected_version resets delegation to null while preserving evolution
  const reset = await request({
    action: 'upsert',
    expected_version: 7,
    bot: { id: bot.id, name: bot.name, backend_key: bot.backend_key, delegation: null, evolution },
  })
  assert.equal(reset.statusCode, 200)
  assert.equal(reset.body.revision, 8)
  assert.equal(forwarded.length, 1)
  assert.equal(forwarded[0].expected_version, 7)
  assert.equal(forwarded[0].bot.delegation, null)
  assert.deepEqual(forwarded[0].bot.evolution, evolution)
  assert.deepEqual(reset.body.bots[0].evolution, evolution)

  // 4) Legacy/partial upsert omitting evolution still preserves existing evolution on the server
  const omitted = await request({
    action: 'upsert',
    expected_version: 8,
    bot: { id: bot.id, name: 'Evo Renamed', backend_key: bot.backend_key },
  })
  assert.equal(omitted.statusCode, 200)
  assert.equal(omitted.body.revision, 9)
  assert.deepEqual(forwarded[1].bot.evolution, evolution)

  // 5) Backend-level 409 race (between pre-read and commit) propagates cleanly as HTTP 409
  forceBackendConflict = true
  const raced = await request({
    action: 'upsert',
    expected_version: 9,
    bot: { id: bot.id, name: 'Race', backend_key: bot.backend_key, evolution },
  })
  assert.equal(raced.statusCode, 409)
  assert.match(raced.body.error, /伙伴配置已在别处更新/)
})

test('partner main and child launches inherit the stored reasoning effort', async () => {
  const ctx = { get: key => ({ kodeAgents: runtime, kodeSessionCreator: { create: input => input } })[key] }
  const bot = { id: 'review', name: 'Review', backend_key: 'claude', model: 'm', reasoning_effort: 'high' }
  for (const main of [true, false]) {
    const input = await launchBot(ctx, { bots: [bot] }, bot, { workspace: '/repo', main, task: 'Review' })
    assert.equal(input.reasoning_effort, 'high')
    assert.equal(input.bot_runtime.child, !main)
  }
})

test('appearance changes reuse warm partner details and return the saved revision', async () => {
  let bot = { id: 'b1', name: 'Kit', main_session: { runtime: 'dsh', session_id: 'main' } }
  let reads = 0
  const services = {
    kodeAgents: runtime,
    sessionController: {
      list: async () => { reads++; return { items: [{ sessionId: 'main', title: 'Main' }] } },
      resolveAgent: async () => assert.fail('appearance save must not resolve the main agent'),
    },
  }
  const backend = { call: async (path, body) => {
    if (path !== botsPath) return {}
    if (!body) return { bots: [bot], revision: 1 }
    bot = body.bot
    return { bots: [bot], saved_id: bot.id, revision: 2 }
  } }
  const request = botsRequest(services, backend)
  await request(null)
  const warm = await request(null)
  const previousReads = reads
  const saved = await request({ action: 'upsert', expected_version: 1, bot: { ...bot, avatar: 'gallery/custom' } })
  assert.equal(saved.statusCode, 200)
  assert.equal(saved.body.revision, 2)
  assert.equal(saved.body.bots[0].avatar, 'gallery/custom')
  assert.equal(warm.body.bots[0].sessions[0]?.id, 'main')
  assert.deepEqual(saved.body.bots[0].sessions, warm.body.bots[0].sessions)
  assert.equal(reads, previousReads)
})

test('saving a partner tagline syncs its main conversation', async () => {
  let bot = { id: 'b1', name: 'Kit', tagline: 'Before', main_session: { runtime: 'dsh', session_id: 'main' } }
  const renamed = []
  const request = botsRequest({
    kodeAgents: runtime,
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'main', title: 'Old title' }] }),
      rename: async input => renamed.push(input),
    },
  }, { call: async (path, body) => {
    if (path !== botsPath) return {}
    if (body) bot = body.bot
    return { bots: [bot], ...(body && { saved_id: bot.id }) }
  } })
  const saved = await request({ action: 'upsert', bot: { ...bot, tagline: 'After' } })
  assert.equal(saved.statusCode, 200)
  assert.deepEqual(renamed, [{ sessionId: 'main', title: 'Kit' }])
})
