import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotConnectors, CONNECTOR_CATALOG, MCP_APP_CATALOG, resolveMcpAppUrl, buildWatchSpecForConnector, connectorHowToAsk, connectorsPrompt, sanitizeMcpPromptUrl } from '../src/bot-connectors.js'

function mockBackend() {
  const docs = new Map()
  const watches = new Map()
  const events = []
  let watchSeq = 1
  return {
    docs,
    watches,
    events,
    async call(path, body) {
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
        if (body.action === 'run') {
          events.push({ kind: 'watch_run', id: body.id })
          return { started: true }
        }
      }
      if (path === '/api/v1/messaging/workbench/events') {
        events.push(body)
        return { accepted: true }
      }
      throw new Error(`unexpected backend path: ${path}`)
    },
  }
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(text) { this.body = JSON.parse(text) },
  }
}

test('webhook connector binds watch, verifies Bearer secret, publishes event, and rotates secret', async () => {
  const backend = mockBackend()
  const store = new BotConnectors(backend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  const bot = { id: 'b1', name: '值班助手' }
  const saved = await store.upsert(bot, { type: 'webhook', name: 'CI 告警', config: { events_hint: 'build fail' } })
  assert.ok(saved.id.startsWith('conn_'))
  assert.ok(saved.secret && saved.secret.length >= 32)
  assert.equal(saved.webhook_path, `/api/kode/bot-webhooks/${saved.id}`)
  assert.equal(backend.watches.size, 1)
  const watch = [...backend.watches.values()][0]
  assert.equal(watch.spec.on.topic, 'webhook/event')
  assert.equal(watch.spec.on.match.connector_id, saved.id)

  const post = async (path, headers, payload) => {
    const res = mockRes()
    await store.handleWebhook({
      method: 'POST',
      url: path,
      headers,
      async *[Symbol.asyncIterator]() { if (payload !== undefined) yield typeof payload === 'string' ? payload : JSON.stringify(payload) },
    }, res)
    return res
  }

  // Wrong secret -> 401
  assert.equal((await post(saved.webhook_path, { authorization: 'Bearer wrong' }, { ok: 1 })).statusCode, 401)

  // Valid secret -> 202 and publishes webhook/event
  const ok = await post(saved.webhook_path, { authorization: `Bearer ${saved.secret}` }, { repo: 'palm', status: 'failed' })
  assert.equal(ok.statusCode, 202)
  assert.equal(backend.events.length, 1)
  assert.equal(backend.events[0].topic, 'webhook/event')
  assert.equal(backend.events[0].payload.connector_id, saved.id)
  assert.equal(backend.events[0].payload.data.repo, 'palm')

  // Paused connector -> 409 and watch toggled off
  await store.toggle(saved.id, false)
  assert.equal(backend.watches.get(saved.watch_id).enabled, false)
  assert.equal((await post(saved.webhook_path, { authorization: `Bearer ${saved.secret}` }, {})).statusCode, 409)

  // Re-enable + rotate secret -> old secret fails, new secret succeeds
  await store.toggle(saved.id, true)
  const rotated = await store.rotateSecret(saved.id)
  assert.notEqual(rotated.secret, saved.secret)
  assert.equal((await post(saved.webhook_path, { authorization: `Bearer ${saved.secret}` }, {})).statusCode, 401)
  assert.equal((await post(saved.webhook_path, { 'x-kode-webhook-secret': rotated.secret }, { ping: true })).statusCode, 202)

  // Delete cleans up both record and backing watch
  await store.remove(saved.id)
  assert.equal(backend.watches.size, 0)
  assert.equal((await store.readAll()).length, 0)
})

test('wecom, github, and team connectors bind matching Kode watch specs and sync WeCom chats', async () => {
  const backend = mockBackend()
  const wecomConfig = { enabled: true, watched_chats: [] }
  const wecom = {
    config: wecomConfig,
    status: async () => ({ installed: true, authorized: true, bot_id: 'bot_wx' }),
    configure: async patch => { Object.assign(wecomConfig, patch) },
  }
  const store = new BotConnectors(backend, {
    wecom,
    execFile: async () => ({ stdout: 'Logged in to github.com account marxwang (keyring)\n', stderr: '' }),
  })
  const env = await store.environment()
  assert.equal(env.wecom.authorized, true)
  assert.equal(env.github.authenticated, true)
  assert.equal(env.github.account, 'marxwang')

  const bot = { id: 'b2', name: '大管家', default_cwd: '/repo' }
  const wx = await store.upsert(bot, { type: 'wecom', config: { chat_id: 'wr_group_1', chat_name: '研发群' } })
  assert.equal(wecomConfig.watched_chats.length, 1)
  assert.equal(wecomConfig.watched_chats[0].chat_id, 'wr_group_1')
  assert.equal(backend.watches.get(wx.watch_id).spec.on.topic, 'wecom/message')
  assert.equal(backend.watches.get(wx.watch_id).spec.on.match.chat_id, 'wr_group_1')

  const gh = await store.upsert(bot, { type: 'github', config: { repo: 'acme/app', workspace: '/repo', branch: 'main', watch_commits: true } })
  assert.equal(backend.watches.get(gh.watch_id).spec.on.topic, 'git.commit')
  assert.equal(backend.watches.get(gh.watch_id).spec.on.match.workspace, '/repo')
  assert.match(connectorHowToAsk(gh, bot.name), /acme\/app/)

  const team = await store.upsert(bot, { type: 'team', config: { room: 'ops', mode: 'mention' } })
  assert.equal(backend.watches.get(team.watch_id).spec.on.topic, 'kode.team/mention')
  assert.equal(backend.watches.get(team.watch_id).spec.on.match.room, 'ops')
  assert.ok(CONNECTOR_CATALOG.some(row => row.type === 'slack'))
  assert.ok(CONNECTOR_CATALOG.some(row => row.type === 'discord'))
  assert.ok(CONNECTOR_CATALOG.some(row => row.type === 'linear'))
  assert.ok(CONNECTOR_CATALOG.some(row => row.type === 'google'))
  assert.ok(CONNECTOR_CATALOG.some(row => row.type === 'mcp'))
  assert.equal(buildWatchSpecForConnector({ id: 'c1', type: 'slack', name: 'Slack', config: { instructions: 'hi' } }).on.topic, 'webhook/event')
  assert.equal(buildWatchSpecForConnector({ id: 'c2', type: 'discord', name: 'Discord', config: { channel: '#ops' } }).on.topic, 'webhook/event')
})

test('environment isolates stalled providers, coalesces probes and keeps successful values on refresh failure', async () => {
  let attempts = 0
  const wecom = { status: async () => {
    attempts++
    return new Promise(() => {})
  } }
  const store = new BotConnectors(mockBackend(), {
    wecom, readTimeoutMs: 20,
    tapd: { status: async () => ({ ready: true }) },
    execFile: async () => ({ stdout: 'Logged in to github.com account fixture' }),
  })
  const [first, second] = await Promise.all([store.environment(), store.environment()])
  assert.equal(attempts, 1)
  assert.equal(first.partial, true)
  assert.equal(second.tapd.ready, true)
  assert.equal(first.github.account, 'fixture')
  wecom.status = async () => ({ installed: true, authorized: true })
  assert.equal((await store.environment()).wecom.authorized, true)
  store.reads.get('wecom').at -= 5000
  wecom.status = async () => { throw new Error('unavailable') }
  const result = await store.environment()
  assert.equal(result.stale, true)
  assert.equal(result.partial, true)
  assert.equal(result.wecom.authorized, true)
})

test('connector view serves stale rows until refresh resolves; writes never use the view fallback', async () => {
  const backend = mockBackend()
  const store = new BotConnectors(backend, { readTimeoutMs: 500 })
  const row = { id: 'one', type: 'wecom', name: 'original', config: {} }
  backend.docs.set('bot-connectors', { revision: 2, value: { connectors: [row] } })
  const rows = await store.readAll()
  rows[0].name = 'caller mutation'
  let release
  backend.call = () => new Promise(resolve => { release = resolve })
  const [stale] = await store.readAll()
  assert.equal(stale.name, 'original')
  assert.equal(store.publicView(stale).stale, true)
  release({ revision: 3, value: { connectors: [{ ...row, name: 'new' }] } })
  await new Promise(resolve => setImmediate(resolve))
  backend.call = async () => { throw new Error('offline') }
  assert.equal((await store.readAll())[0].name, 'new')
  await assert.rejects(store.toggle('one', false), /offline/)
  assert.equal(store.doc.revision, 0, 'background reads do not modify the write revision')
})

test('Orca official MCP app catalog resolves region/host variables and custom MCP URLs', async () => {
  assert.ok(MCP_APP_CATALOG.length >= 19, 'includes Orca official MCP apps')
  assert.equal(resolveMcpAppUrl('datadog', { site: 'datadoghq.eu' }), 'https://mcp.datadoghq.eu/v1/mcp')
  assert.equal(resolveMcpAppUrl('gitlab', { host: 'https://git.corp.example/' }), 'https://git.corp.example/api/v4/mcp')
  assert.equal(resolveMcpAppUrl('notion', {}), 'https://mcp.notion.com/mcp')

  const backend = mockBackend()
  const store = new BotConnectors(backend, { execFile: async () => { throw new Error('no gh') } })
  const bot = { id: 'b3', name: '值班助手' }
  const savedApp = await store.upsert(bot, { type: 'mcp', config: { app_id: 'sentry' } })
  assert.equal(savedApp.name, 'Sentry')
  assert.equal(savedApp.config.app_id, 'sentry')
  assert.equal(savedApp.config.url, 'https://mcp.sentry.dev/mcp')
  assert.equal(savedApp.watch_id, null, 'MCP apps do not need a background watch')
  assert.match(connectorHowToAsk(savedApp, bot.name), /mcp\.sentry\.dev/)

  const custom = await store.upsert(bot, { type: 'mcp', name: '内部工具', config: { url: 'https://tools.internal.example/mcp' } })
  assert.equal(custom.config.url, 'https://tools.internal.example/mcp')

  await assert.rejects(() => store.upsert(bot, { type: 'mcp', config: { url: 'ftp://bad.example' } }), /http/)
})

test('BotConnectors falls back to local file when older kode-bridge rejects bot-connectors document with 400', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-bot-connectors-'))
  const storageFile = join(dir, 'dsh-bot-connectors.json')
  try {
    const watches = new Map()
    let watchSeq = 1
    const oldBackend = {
      async call(path, body) {
        if (path.startsWith('/api/v1/messaging/workbench/documents/')) {
          throw Object.assign(new Error('kode backend (400): unknown workbench document'), { status: 400 })
        }
        if (path === '/api/v1/messaging/workbench/watches') {
          if (body?.action === 'upsert') {
            const id = body.id ?? `w_${watchSeq++}`
            watches.set(id, { id, bot: body.bot, enabled: body.enabled, spec: body.spec })
            return { saved: id, watches: [...watches.values()] }
          }
          if (body?.action === 'toggle') {
            const w = watches.get(body.id)
            if (w) w.enabled = body.enabled
            return { watches: [...watches.values()] }
          }
          if (body?.action === 'delete') {
            watches.delete(body.id)
            return { watches: [...watches.values()] }
          }
        }
        throw new Error(`unexpected path: ${path}`)
      },
    }
    const wecomConfig = { enabled: false, watched_chats: [] }
    const wecom = {
      config: wecomConfig,
      status: async () => ({ installed: true, authorized: true, bot_id: 'bot_wx' }),
      saveConfig: async patch => { Object.assign(wecomConfig, patch); return wecomConfig },
    }
    const store1 = new BotConnectors(oldBackend, { wecom, storageFile, execFile: async () => ({ stdout: '', stderr: '' }) })
    const bot = { id: 'b_old', name: '测试伙伴', default_cwd: '/repo' }
    const saved = await store1.upsert(bot, { type: 'wecom', config: { chat_id: 'wr_1', chat_name: '测试群' } })
    assert.equal(wecomConfig.watched_chats.length, 1)
    assert.equal(wecomConfig.watched_chats[0].chat_id, 'wr_1')

    // Explicit empty workspace on github connector should not fall back to bot.default_cwd.
    const gh = await store1.upsert(bot, { type: 'github', config: { repo: 'org/repo', workspace: '', watch_commits: true } })
    assert.equal(gh.config.workspace, '')
    assert.equal(watches.get(gh.watch_id).spec.on.topic, 'webhook/event')

    // Fresh store instance reads persisted connectors from fallback file and toggles cleanly.
    const store2 = new BotConnectors(oldBackend, { wecom, storageFile, execFile: async () => ({ stdout: '', stderr: '' }) })
    const loaded = await store2.readAll()
    assert.equal(loaded.length, 2)
    await store2.toggle(saved.id, false)
    assert.equal((await store2.readAll()).find(row => row.id === saved.id).enabled, false)

    // After upgrading to a backend that accepts workbench documents, migration preserves local records.
    const upgradedBackend = mockBackend()
    const store3 = new BotConnectors(upgradedBackend, { wecom, storageFile, execFile: async () => ({ stdout: '', stderr: '' }) })
    assert.equal((await store3.readAll()).length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('test() dispatches watch_run for git.commit/schedule connectors, validates Google cron, enables WeCom polling, and removeForBot cleans watches', async () => {
  const backend = mockBackend()
  const wecomConfig = { enabled: false, watched_chats: [] }
  const wecom = {
    config: wecomConfig,
    status: async () => ({ installed: true, authorized: true, bot_id: 'bot_wx' }),
    saveConfig: async patch => { Object.assign(wecomConfig, patch); return wecomConfig },
  }
  const store = new BotConnectors(backend, { wecom, execFile: async () => ({ stdout: '', stderr: '' }) })
  const bot = { id: 'b_audit', name: '巡检助手', default_cwd: '/repo' }

  // Adding an enabled WeCom connector enables polling automatically
  const wx = await store.upsert(bot, { type: 'wecom', config: { chat_id: 'wr_ops', chat_name: '运维群' } })
  assert.equal(wecomConfig.enabled, true)

  // GitHub with local git.commit watch does not expose a dead webhook URL and test() runs the watch directly
  const gh = await store.upsert(bot, { type: 'github', config: { repo: 'org/app', workspace: '/repo', watch_commits: true } })
  assert.equal(gh.webhook_path, undefined)
  const ghTest = await store.test(gh.id)
  assert.equal(ghTest.mode, 'watch_run')
  assert.equal(backend.events.at(-1).kind, 'watch_run')
  assert.equal(backend.events.at(-1).id, gh.watch_id)
  assert.equal((await store.readAll()).find(row => row.id === gh.id).event_count, 1)

  // Invalid Google cron is rejected clearly instead of silently dropped
  await assert.rejects(() => store.upsert(bot, { type: 'google', config: { schedule_cron: '每天9点' } }), /Cron/)

  // Valid Google schedule connector uses watch_run on test()
  const gg = await store.upsert(bot, { type: 'google', config: { schedule_cron: '0 9 * * 1-5' } })
  assert.equal(gg.webhook_path, undefined)
  assert.equal((await store.test(gg.id)).mode, 'watch_run')

  // Paused connector cannot be test-triggered
  await store.toggle(gg.id, false)
  await assert.rejects(() => store.test(gg.id), /已暂停/)

  // Deleting the backing watch manually and re-saving the connector recreates a fresh watch
  backend.watches.delete(wx.watch_id)
  const origCall = backend.call.bind(backend)
  backend.call = async (path, body) => {
    if (path === '/api/v1/messaging/workbench/watches' && body?.action === 'upsert' && body.id && !backend.watches.has(body.id)) {
      throw Object.assign(new Error('这个关注已不存在'), { status: 404 })
    }
    return origCall(path, body)
  }
  const wxEdited = await store.upsert(bot, { id: wx.id, type: 'wecom', name: '运维群2', config: { chat_id: 'wr_ops' } })
  assert.ok(wxEdited.watch_id && wxEdited.watch_id !== wx.watch_id)
  assert.ok(backend.watches.has(wxEdited.watch_id))

  // removeForBot deletes all backing watches for that bot
  assert.equal(backend.watches.size, 3)
  await store.removeForBot(bot.id)
  assert.equal(backend.watches.size, 0)
  assert.equal((await store.readAll()).length, 0)
})

test('deduplicates identical connector targets, normalizes GitHub URLs, prunes orphan connector watches, and syncs watch toggle/delete', async () => {
  const backend = mockBackend()
  const store = new BotConnectors(backend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  const bot = { id: 'b_dedup', name: '柚子PM', default_cwd: '/repo' }

  const gh1 = await store.upsert(bot, { type: 'github', config: { repo: 'https://github.com/TencentYoutuResearch/Palm-Tools.git', workspace: '/repo', watch_commits: true, instructions: 'v1' } })
  assert.equal(gh1.config.repo, 'TencentYoutuResearch/Palm-Tools')
  assert.equal(backend.watches.size, 1)

  // Re-adding the exact same GitHub repo + workspace updates the existing connector & watch instead of creating a duplicate
  const gh2 = await store.upsert(bot, { type: 'github', config: { repo: 'TencentYoutuResearch/Palm-Tools', workspace: '/repo', watch_commits: true, instructions: 'v2' } })
  assert.equal(gh2.id, gh1.id)
  assert.equal(gh2.watch_id, gh1.watch_id)
  assert.equal(backend.watches.size, 1)
  assert.equal(backend.watches.get(gh2.watch_id).spec.do, 'v2')

  // Simulate orphaned `连接器 · ...` watches left over from earlier failed requests + one manual user watch
  backend.watches.set('w_orphan_1', { id: 'w_orphan_1', bot: bot.id, enabled: true, spec: { name: '连接器 · 企业微信', on: { topic: 'wecom/message' }, do: 'x' } })
  backend.watches.set('w_orphan_2', { id: 'w_orphan_2', bot: bot.id, enabled: true, spec: { name: '连接器 · GitHub', on: { topic: 'git.commit' }, do: 'x' } })
  backend.watches.set('w_manual', { id: 'w_manual', bot: bot.id, enabled: true, spec: { name: 'kode代码', on: { topic: 'session.exited' }, do: 'summary' } })

  const pruned = await store.pruneOrphanWatches([...backend.watches.values()])
  assert.deepEqual(pruned.sort(), ['w_orphan_1', 'w_orphan_2'])
  assert.equal(backend.watches.has('w_manual'), true, 'manual watch is untouched')
  assert.equal(backend.watches.has(gh2.watch_id), true, 'active connector watch is kept')

  // Toggling or deleting from the Watches tab syncs back to the connector store
  await store.syncByWatchToggle(gh2.watch_id, false)
  assert.equal((await store.readAll())[0].enabled, false)
  await store.removeByWatchId(gh2.watch_id)
  assert.equal((await store.readAll()).length, 0)
})

test('WeCom long connection separates inbound routing from the CLI reply destination', async () => {
  const backend = mockBackend()
  const wecom = { config: { enabled: false, receive_mode: 'long_connection' }, async saveConfig() { assert.fail('must not enable legacy polling') } }
  const store = new BotConnectors(backend, { wecom })
  const bot = { id: 'bot-test', name: 'Test' }
  const config = { chat_id: 'wr-reply', inbound_chat_id: 'group-test', sender_id: 'allowed-member', permission: 'acceptEdits' }
  const row = await store.upsert(bot, { type: 'wecom', config })
  const spec = backend.watches.get(row.watch_id).spec
  assert.deepEqual(spec.on, { topic: 'wecom/mention', match: { chat_id: 'group-test', sender: 'allowed-member' } })
  assert.equal(spec.policy.permission, 'acceptEdits', 'the connector permission is honoured, not forced to plan')
  assert.equal(spec.policy.post_to_wecom, 'wr-reply')
  assert.equal(await store.acceptsWeComMention({ chat_id: 'group-test', sender: 'allowed-member' }), true)
  assert.equal(await store.acceptsWeComMention({ chat_id: 'group-other', sender: 'allowed-member' }), false)
  assert.equal(await store.acceptsWeComMention({ chat_id: 'group-test', sender: 'other-member' }), false)

  // Same bot can bind a single-chat long connection alongside a group binding
  const dm = await store.upsert(bot, { type: 'wecom', config: { chat_id: 'dm-reply', inbound_chat_id: 'allowed-member', sender_id: 'allowed-member', permission: 'plan' } })
  assert.notEqual(dm.id, row.id)
  assert.equal(await store.acceptsWeComMention({ chat_id: 'allowed-member', sender: 'allowed-member' }), true)
  assert.equal(await store.acceptsWeComMention({ chat_id: 'group-test', sender: 'allowed-member' }), true)

  await assert.rejects(store.upsert(bot, { type: 'wecom', config: { ...config, sender_id: '*' } }), /成员 ID/)
})

test('each 伙伴 binds its own WeCom bot: routing by bot, first sender adopted, others held for approval', async () => {
  const backend = mockBackend()
  const secrets = new Map()
  let synced = []
  const wecom = {
    config: { enabled: true, receive_mode: 'long_connection' },
    async saveConfig() { assert.fail('must not enable legacy polling') },
    async ensureBotSecret(botId, secret) {
      if (!secret && !secrets.has(botId)) throw new Error('请填写这个机器人的长连接 Secret')
      if (secret) secrets.set(botId, secret)
    },
    async syncBots(ids) { synced = ids },
    botStates: () => synced.map(bot_id => ({ bot_id, phase: 'connected' })),
    botState: bot_id => ({ bot_id, phase: synced.includes(bot_id) ? 'connected' : 'disabled' }),
    notices: [],
    async notifyMembers(botId, notice) { this.notices.push({ botId, ...notice }) },
  }
  const store = new BotConnectors(backend, { wecom })
  const alpha = { id: 'bot-alpha', name: 'Alpha' }
  const beta = { id: 'bot-beta', name: 'Beta' }

  await assert.rejects(store.upsert(alpha, { type: 'wecom', config: { bot_id: 'aib-alpha' } }), /Secret/)
  await assert.rejects(store.upsert(alpha, { type: 'wecom', config: { bot_id: 'ww-not-a-bot', secret: 's' } }), /aib/)
  const a = await store.upsert(alpha, { type: 'wecom', config: { bot_id: 'aib-alpha', secret: 'alpha-secret' } })
  const b = await store.upsert(beta, { type: 'wecom', config: { bot_id: 'aib-beta', secret: 'beta-secret', allowed_senders: 'boss, lead' } })
  assert.deepEqual(synced, ['aib-alpha', 'aib-beta'])
  assert.doesNotMatch(JSON.stringify(backend.docs.get('bot-connectors')), /alpha-secret|beta-secret/, 'secrets never reach the connector document')
  assert.deepEqual(b.config.allowed_senders, ['boss', 'lead'])
  await assert.rejects(store.upsert(beta, { type: 'wecom', config: { bot_id: 'aib-alpha', secret: 'x' } }), /只能对应一个伙伴/)

  const spec = backend.watches.get(a.watch_id).spec
  assert.deepEqual(spec.on, { topic: 'wecom/mention', match: { bot_id: 'aib-alpha' } })
  assert.equal(spec.policy.permission, 'default')
  assert.equal(spec.policy.coalesce_secs, 0)
  assert.equal(spec.policy.carry_last_summary, false)
  assert.match(spec.do, /仅回答当前企微消息/)
  assert.equal(spec.policy.post_to_wecom, undefined, 'replies go back to the chat the message came from')
  assert.equal(a.wecom.phase, 'connected')

  // Empty allow-list: the first sender is adopted, later strangers are held for one-click approval.
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'owner' }), true)
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'owner', sender: 'owner' }), true)
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'stranger' }), false)
  let row = (await store.readAll()).find(item => item.id === a.id)
  assert.deepEqual(row.config.allowed_senders, ['owner'])
  assert.equal(row.event_count, 2)
  assert.deepEqual(row.pending_senders.map(item => [item.sender, item.chat_id, item.count]), [['stranger', 'group-1', 1]])
  assert.deepEqual(wecom.notices.map(item => [item.botId, item.kind, item.admin, item.sender]), [['aib-alpha', 'pending', 'owner', 'stranger']])
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'stranger' }), false)
  assert.equal(wecom.notices.length, 1, 'repeat calls within a minute neither write nor re-notify')
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-beta', chat_id: 'group-1', sender: 'owner' }), false, 'each bot keeps its own allow-list')
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-unknown', chat_id: 'group-1', sender: 'owner' }), false)

  // Approving the stranger keeps the stored secret and clears the notice.
  backend.watches.get(a.watch_id).spec.policy.max_runs_per_hour = 30
  const approved = await store.upsert(alpha, { id: a.id, type: 'wecom', config: { ...row.config, allowed_senders: [...row.config.allowed_senders, 'stranger'] } })
  assert.deepEqual(approved.config.allowed_senders, ['owner', 'stranger'])
  assert.deepEqual(approved.wecom.pending, [])
  assert.equal(backend.watches.get(a.watch_id).spec.policy.max_runs_per_hour, 30, 'a connector save keeps policy tuned on the 关注 page')
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'stranger' }), true)
  assert.equal(await store.wecomBotFor('bot-alpha'), 'aib-alpha')

  // The admin manages members straight from WeCom; nobody else can.
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'stranger', content: '允许 intruder' }), true, 'a non-admin command is just a message')
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'owner', sender: 'owner', content: '允许 newbie' }), false, 'commands do not start a run')
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'owner', content: '@机器人 移除 stranger' }), false)
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'owner', sender: 'owner', content: '移除 owner' }), false)
  row = (await store.readAll()).find(item => item.id === a.id)
  assert.deepEqual(row.config.allowed_senders, ['owner', 'newbie'])
  assert.deepEqual(wecom.notices.slice(-3).map(item => item.text), ['已允许 newbie，TA 现在可以呼叫我了。', '已移除 stranger。', '不能移除管理员自己。'])

  // Card actions: allow, dismiss, remove — but never empty the list.
  await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-2', sender: 'guest', content: 'hi' })
  await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-2', sender: 'spammer', content: 'buy' })
  await store.updateWeComMembers(a.id, { allow: ['guest'], dismiss: ['spammer'], remove: ['newbie'] })
  row = (await store.readAll()).find(item => item.id === a.id)
  assert.deepEqual(row.config.allowed_senders, ['owner', 'guest'])
  assert.deepEqual(row.pending_senders, [])
  await assert.rejects(store.updateWeComMembers(a.id, { remove: ['owner', 'guest'] }), /至少保留一位/)
  await assert.rejects(store.upsert(alpha, { id: a.id, type: 'wecom', config: { ...row.config, allowed_senders: '' } }), /至少保留一位/)

  // Pausing a connector drops its bot connection and stops routing.
  await store.toggle(a.id, false)
  assert.deepEqual(synced, ['aib-beta'])
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-alpha', chat_id: 'group-1', sender: 'owner' }), false)
  assert.equal(await store.wecomBotFor('bot-alpha'), null)
  await store.remove(b.id)
  assert.deepEqual(synced, [])
})

test('GitHub connector default workspace follows unified priority existing -> workspaces[0] -> legacy default_cwd (excluding normalized/realpath botHome) -> fallback', async t => {
  const store = new BotConnectors(mockBackend(), { execFile: async () => ({ stdout: '', stderr: '' }) })

  // 1. workspaces[0] beats legacy default_cwd
  const both = await store.upsert(
    { id: 'b_both', name: '双配置伙伴', home: '/bots/b_both', default_cwd: '/repo/legacy', workspaces: ['/repo/linked', '/repo/other'] },
    { type: 'github', config: { repo: 'org/repo' } },
  )
  assert.equal(both.config.workspace, '/repo/linked')

  // 2. existing workspace beats workspaces[0] when updating without explicit workspace field
  const updatedExisting = await store.upsert(
    { id: 'b_both', name: '双配置伙伴', home: '/bots/b_both', workspaces: ['/repo/other'] },
    { id: both.id, type: 'github', config: { repo: 'org/repo-v2' } },
  )
  assert.equal(updatedExisting.config.workspace, '/repo/linked')

  // 3. legacy default_cwd is used when workspaces is empty and default_cwd != botHome
  const legacyOnly = await store.upsert(
    { id: 'b_old', name: '老伙伴', home: '/bots/b_old', default_cwd: '/repo/legacy', workspaces: [] },
    { type: 'github', config: { repo: 'org/repo-legacy' } },
  )
  assert.equal(legacyOnly.config.workspace, '/repo/legacy')

  // 4. trailing-slash or symlinked default_cwd pointing to botHome is filtered out in favor of fallback workspaces[0]
  const tmp = await mkdtemp(join(tmpdir(), 'kode-gh-home-norm-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const realHome = join(tmp, 'real-bot-home')
  const symHome = join(tmp, 'sym-bot-home')
  await mkdir(realHome, { recursive: true })
  await symlink(realHome, symHome)

  const trailingSlashHome = await store.upsert(
    { id: 'b_slash', name: '尾斜杠伙伴', home: '/bots/b_slash', default_cwd: '/bots/b_slash/', workspaces: [] },
    { type: 'github', config: { repo: 'org/slash' } },
    { workspaces: [{ path: '/repo/fallback' }] },
  )
  assert.equal(trailingSlashHome.config.workspace, '/repo/fallback')

  const symlinkedHome = await store.upsert(
    { id: 'b_sym', name: '软链伙伴', home: realHome, default_cwd: `${symHome}/`, workspaces: [] },
    { type: 'github', config: { repo: 'org/sym' } },
    { workspaces: [{ path: '/repo/fallback-sym' }] },
  )
  assert.equal(symlinkedHome.config.workspace, '/repo/fallback-sym')

  const none = await store.upsert({ id: 'b_home', name: '空伙伴', home: '/bots/b_home', default_cwd: '/bots/b_home/' }, { type: 'github', config: { repo: 'org/none' } })
  assert.equal(none.config.workspace, '')
})

test('sanitizeMcpPromptUrl and connectorsPrompt strip userinfo and sensitive query params and refuse invalid URLs', () => {
  assert.equal(
    sanitizeMcpPromptUrl('https://alice:s3cr3t@mcp.example.com/sse?token=tok123&api_key=k456&access_token=at789&sig=s000&region=ap#frag_secret'),
    'https://mcp.example.com/sse?region=ap',
  )
  assert.equal(
    sanitizeMcpPromptUrl('https://user:pass@mcp.example.com/mcp?secret=xyz'),
    'https://mcp.example.com/mcp',
  )
  assert.equal(sanitizeMcpPromptUrl('not-a-valid-url?token=leak123'), null)
  assert.equal(sanitizeMcpPromptUrl('file:///etc/passwd'), null)

  const howClean = connectorHowToAsk({
    type: 'mcp',
    name: 'InternalMCP',
    config: { url: 'https://admin:pwd123@mcp.internal.example/v1?token=secret_tok&signature=sig_1&team=infra' },
  })
  assert.equal(howClean, '直接通过 MCP 地址 https://mcp.internal.example/v1?team=infra 调用 InternalMCP 工具')

  const howInvalid = connectorHowToAsk({
    type: 'mcp',
    name: 'BrokenMCP',
    config: { url: '://bad-url?token=leak_bad' },
  })
  assert.equal(howInvalid, '通过已配置的 MCP 服务器调用 BrokenMCP')

  const prompt = connectorsPrompt([
    {
      type: 'mcp',
      name: 'InternalMCP',
      enabled: true,
      config: {
        url: 'https://admin:pwd123@mcp.internal.example/v1?api_key=key_secret&env=prod',
        notes: '备用 https://u:p@backup.example/mcp?access_token=note_secret',
      },
    },
    {
      type: 'mcp',
      name: 'BrokenMCP',
      enabled: true,
      config: { url: 'not-a-url?secret=raw_secret' },
    },
  ])
  assert.match(prompt, /https:\/\/mcp\.internal\.example\/v1\?env=prod/)
  assert.match(prompt, /https:\/\/backup\.example\/mcp/)
  assert.match(prompt, /通过已配置的 MCP 服务器调用 BrokenMCP/)
  for (const secret of ['admin', 'pwd123', 'key_secret', 'u:p@', 'note_secret', 'raw_secret', 'not-a-url']) {
    assert.equal(prompt.includes(secret), false, `Prompt leaked ${secret}: ${prompt}`)
  }
})

test('admitWeComSender fires onPromptChange when first sender is auto-admitted or admin updates members', async () => {
  const refreshed = []
  const wecom = { ensureBotSecret: async () => {}, syncBots: async () => {}, notifyMembers: async () => {} }
  const store = new BotConnectors(mockBackend(), {
    wecom,
    execFile: async () => ({ stdout: '', stderr: '' }),
    onPromptChange: async botId => { refreshed.push(botId) },
  })
  const conn = await store.upsert(
    { id: 'bot-wecom', name: '企微伙伴' },
    { type: 'wecom', config: { bot_id: 'aib-refresh', secret: 'sec' } },
  )

  // First sender auto-admitted -> allowed_senders goes 0 -> 1 -> triggers onPromptChange
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-refresh', chat_id: 'c1', sender: 'alice', content: 'hello' }), true)
  assert.deepEqual(refreshed, ['bot-wecom'])

  // Repeat message from already-allowed sender does not mutate allowed_senders -> no redundant refresh
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-refresh', chat_id: 'c1', sender: 'alice', content: 'again' }), true)
  assert.deepEqual(refreshed, ['bot-wecom'])

  // Admin command adding bob -> allowed_senders goes 1 -> 2 -> triggers onPromptChange
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-refresh', chat_id: 'c1', sender: 'alice', content: '允许 bob' }), false)
  assert.deepEqual(refreshed, ['bot-wecom', 'bot-wecom'])

  // Admin command removing bob -> allowed_senders goes 2 -> 1 -> triggers onPromptChange
  assert.equal(await store.acceptsWeComMention({ bot_id: 'aib-refresh', chat_id: 'c1', sender: 'alice', content: '移除 bob' }), false)
  assert.deepEqual(refreshed, ['bot-wecom', 'bot-wecom', 'bot-wecom'])
  assert.ok(conn.id)
})
