import test from 'node:test'
import assert from 'node:assert/strict'
import { WeComBridge, extractMediaId, isBotMessagePermissionError, registerWeComApi, runWeComTool } from '../src/wecom-bridge.js'

test('WeComBridge probes auth, lists sessions/messages, sends markdown, and publishes new wecom/message events without replaying history', async () => {
  const calls = [], events = []
  let pollRound = 0
  const runner = async args => {
    calls.push(args)
    if (args[0] === 'auth') return { stdout: 'Status: authorized\nBot ID: aib-bot-1\n', stderr: '' }
    if (args[0] === 'message' && args[1] === 'aibot' && args[2] === 'sessions') {
      return { stdout: JSON.stringify({ sessions: [{ chat_id: 'wr-room-1', name: '研发群', chat_type: 'group' }] }), stderr: '' }
    }
    if (args[0] === 'chat' && args[1] === 'messages') {
      pollRound++
      const msgs = pollRound === 1
        ? [{ msg_id: 'm-old', sender: 'alice', sender_name: 'Alice', content: '历史消息', msg_type: 'text', send_time: '2026-11-25 16:00:00' }]
        : [
            { msg_id: 'm-old', sender: 'alice', sender_name: 'Alice', content: '历史消息', msg_type: 'text', send_time: '2026-11-25 16:00:00' },
            { msg_id: 'm-bot', sender: 'aib-bot-1', sender_name: 'Bot', content: '机器人自己的回复', msg_type: 'text', send_time: '2026-11-25 16:01:00' },
            { msg_id: 'm-new', sender: 'bob', sender_name: 'Bob', content: '请帮我查一下今天的构建失败原因', msg_type: 'text', send_time: '2026-11-25 16:02:00' },
          ]
      return { stdout: JSON.stringify({ messages: msgs }), stderr: '' }
    }
    if (args[0] === 'message' && args[1] === 'aibot' && args[2] === 'send') {
      return { stdout: JSON.stringify({ errcode: 0, errmsg: 'ok' }), stderr: '' }
    }
    return { stdout: '{}', stderr: '' }
  }
  const backend = {
    async call(path, body) {
      if (path === '/api/v1/messaging/workbench/events') { events.push(body); return { topic: body.topic } }
      return { revision: 0, value: null }
    },
  }
  const bridge = new WeComBridge(backend, { runner, binary: 'wecom-cli' })
  const status = await bridge.status()
  assert.equal(status.installed, true)
  assert.equal(status.authorized, true)
  assert.equal(status.bot_id, 'aib-bot-1')

  // First poll seeds existing history without triggering bots
  const seeded = await bridge.pollOnce({ seed: true })
  assert.equal(seeded.published, 0)
  assert.equal(events.length, 0)

  // Second poll publishes only the new user message (ignores old and bot-authored messages)
  const second = await bridge.pollOnce()
  assert.equal(second.published, 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].topic, 'wecom/message')
  assert.equal(events[0].payload.chat_id, 'wr-room-1')
  assert.equal(events[0].payload.sender_name, 'Bob')
  assert.match(events[0].payload.content, /构建失败/)

  // Agent tool send
  const sent = await runWeComTool(bridge, 'wecom_message_send', { chat_id: 'wr-room-1', content: '**已定位根因**' })
  assert.equal(sent.ok, true)
  const sendCall = calls.at(-1)
  assert.deepEqual(sendCall.slice(0, 5), ['message', 'aibot', 'send', '--chat-id', 'wr-room-1'])
})

test('WeComBridge returns 850003 to callers without a global permission notice and registerWeComApi enforces owner auth', async () => {
  const help = '当前机器人「消息」使用权限已过期\n请点击授权链接重新授权'
  const bridge = new WeComBridge(null, {
    binary: 'wecom-cli',
    runner: async args => args[0] === 'auth'
      ? { stdout: 'Status: authorized\nBot ID: b1\n', stderr: '' }
      : { stdout: JSON.stringify({ errcode: 850003, errmsg: 'authorization expired', help_message: help }), stderr: '' },
  })
  const sessions = await bridge.listSessions()
  assert.equal(sessions.errcode, 850003)
  assert.equal(sessions.help_message, help)
  assert.equal(bridge.authNotice, null)
  assert.equal(isBotMessagePermissionError({ errcode: 850003, errmsg: 'authorization expired', help_message: help }), true)
  assert.equal(isBotMessagePermissionError({ errcode: 50001, errmsg: 'network down', help_message: 'retry later' }), false)

  let handler, owner = false
  registerWeComApi({
    webServer: { register(route) { handler = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: owner ? 'owner' : 'session' } } }) },
  }, bridge)
  const callApi = async (method = 'GET', body = null) => {
    let statusCode = 200, text = ''
    const req = { method, url: '/api/kode/wecom', async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body) } }
    const res = { set statusCode(c) { statusCode = c }, get statusCode() { return statusCode }, setHeader() {}, end(v) { text = v } }
    await handler(req, res)
    return { statusCode, body: JSON.parse(text) }
  }
  assert.equal((await callApi()).statusCode, 403)
  owner = true
  const ok = await callApi('GET')
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.body.auth_notice, null)
})

test('long connection exposes only binding metadata and publishes opted-in group mentions and single chats once', async () => {
  const { EventEmitter } = await import('node:events')
  const { mkdtemp, rm, stat } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { WeComLongConnection } = await import('../src/wecom-long-connection.js')
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-test-'))
  const file = join(dir, 'credentials')
  const events = []
  const bridge = new WeComBridge({ async call(path, body) { events.push({ path, body }) } })
  bridge.acceptMention = async event => (event.chat_id === 'group-a' || event.chat_id === 'owner') && event.sender === 'owner'
  const client = new EventEmitter()
  client.connect = () => client.emit('authenticated')
  client.disconnect = () => client.emit('disconnected')
  const connection = new WeComLongConnection(file, event => bridge.publishMention(event), () => client)
  try {
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    await connection.start()
    assert.equal(connection.state.phase, 'connected')
    const message = { chattype: 'group', chatid: 'group-a', msgid: 'msg-1', from: { userid: 'owner' }, text: { content: 'PR 状态' } }
    client.emit('message.text', { body: { ...message, from: { userid: 'visitor' } } })
    client.emit('message.text', { body: message })
    client.emit('message.text', { body: message })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(events.length, 1)
    assert.equal(events[0].body.topic, 'wecom/mention')
    assert.equal(events[0].body.payload.sender, 'owner')
    assert.equal(events[0].body.payload.chat_type, 'group')
    assert.equal(connection.state.last_mention.chat_id, 'group-a')
    assert.equal(connection.state.last_mention.chat_type, 'group')

    // Single chat omits chatid and falls back to from.userid
    const direct = { chattype: 'single', msgid: 'msg-dm-1', from: { userid: 'owner' }, text: { content: '单聊查状态' } }
    client.emit('message.text', { body: { chattype: 'single', msgid: 'msg-dm-0', from: { userid: 'visitor' }, text: { content: 'ignore' } } })
    client.emit('message.text', { body: direct })
    client.emit('message.text', { body: direct })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(events.length, 2)
    assert.equal(events[1].body.topic, 'wecom/mention')
    assert.equal(events[1].body.payload.chat_id, 'owner')
    assert.equal(events[1].body.payload.chat_type, 'single')
    assert.equal(events[1].body.payload.sender, 'owner')
    assert.equal(connection.state.last_mention.chat_id, 'owner')
    assert.equal(connection.state.last_mention.chat_type, 'single')

    // Group message without chatid or unknown chattype is ignored
    client.emit('message.text', { body: { chattype: 'group', msgid: 'msg-bad-1', from: { userid: 'owner' }, text: { content: 'no chatid' } } })
    client.emit('message.text', { body: { chattype: 'unknown', chatid: 'group-a', msgid: 'msg-bad-2', from: { userid: 'owner' }, text: { content: 'bad type' } } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(events.length, 2)

    assert.doesNotMatch(JSON.stringify(connection.state), /local-test-secret|PR 状态|单聊查状态/)
    connection.stop()
    client.emit('message.text', { body: { ...message, msgid: 'msg-2' } })
    assert.equal(events.length, 2)
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the bridge keeps one long connection per connector bot and replies as the owning 伙伴\'s bot', async () => {
  const { EventEmitter } = await import('node:events')
  const { mkdtemp, rm, readFile, stat } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-bots-'))
  const clients = new Map()
  const sent = []
  const events = []
  const createLongClient = ({ botId }) => {
    const client = new EventEmitter()
    client.connect = () => client.emit('authenticated')
    client.disconnect = () => client.emit('disconnected')
    client.sendMessage = async (chatId, body) => { sent.push({ botId, chatId, content: body.markdown.content }) }
    clients.set(botId, client)
    return client
  }
  const cli = []
  const bridge = new WeComBridge({ async call(path, body) { events.push(body) } }, {
    storageFile: join(dir, 'bridge.json'), createLongClient,
    runner: async args => { cli.push(args); return { stdout: '{"errcode":0}' } },
  })
  bridge.acceptMention = async () => true
  bridge.botIdForOwner = async owner => ({ 'bot-alpha': 'aib-alpha', 'bot-beta': 'aib-beta' })[owner] ?? null
  try {
    await bridge.ensureBotSecret('aib-alpha', 'alpha-secret')
    await bridge.ensureBotSecret('aib-beta', 'beta-secret')
    assert.equal((await stat(bridge.botSecretsFile)).mode & 0o777, 0o600)
    await assert.rejects(bridge.ensureBotSecret('aib-gamma', ''), /Secret/)
    await bridge.syncBots(['aib-alpha', 'aib-beta'])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(bridge.botStates().map(row => [row.bot_id, row.phase]), [['aib-alpha', 'connected'], ['aib-beta', 'connected']])
    assert.doesNotMatch(JSON.stringify(bridge.botStates()), /secret/)

    clients.get('aib-beta').emit('message.text', { body: { chattype: 'group', chatid: 'group-1', msgid: 'm1', from: { userid: 'owner' }, text: { content: '@beta 看下' } } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(events.length, 1)
    assert.equal(events[0].payload.bot_id, 'aib-beta')

    assert.deepEqual(await bridge.sendMessage({ chat_id: 'group-1', content: 'alpha 回复', owner_bot_id: 'bot-alpha' }), { ok: true, via: 'long_connection', bot_id: 'aib-alpha' })
    await bridge.sendMessage({ chat_id: 'group-1', content: '未知会话回复' })
    assert.deepEqual(sent.map(row => [row.botId, row.content]), [['aib-alpha', 'alpha 回复'], ['aib-beta', '未知会话回复']])
    sent.length = 0
    assert.deepEqual(await bridge.sendMessage({ chat_id: 'group-1', content: '指定 beta 回复', bot_id: 'aib-beta' }), { ok: true, via: 'long_connection', bot_id: 'aib-beta' })
    assert.deepEqual(sent.map(row => [row.botId, row.content]), [['aib-beta', '指定 beta 回复']])
    await bridge.sendMessage({ chat_id: 'group-1', content: '没绑机器人的伙伴', owner_bot_id: 'bot-plain' })
    assert.equal(cli.length, 1, 'a 伙伴 without its own bot keeps using wecom-cli')

    sent.length = 0
    await bridge.notifyMembers('aib-alpha', { kind: 'pending', admin: 'owner', sender: 'guest', chat_id: 'group-1', chat_type: 'group', preview: '帮我看下' })
    assert.deepEqual(sent.map(row => [row.botId, row.chatId]), [['aib-alpha', 'group-1'], ['aib-alpha', 'owner']])
    assert.match(sent[1].content, /允许 guest/)

    await bridge.syncBots(['aib-alpha'])
    assert.equal(bridge.bots.has('aib-beta'), false)
    bridge.botIdForOwner = async () => 'aib-beta'
    const offline = await bridge.sendMessage({ chat_id: 'group-1', content: 'x', owner_bot_id: 'bot-beta' })
    assert.equal(offline.ok, false)
    assert.match(offline.error, /aib-beta/)
    assert.match(await readFile(bridge.botSecretsFile, 'utf8'), /beta-secret/, 'pausing keeps the stored secret for later')
  } finally {
    bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('offline connector bots send and list sessions through an isolated wecom-cli auth', async () => {
  const { EventEmitter } = await import('node:events')
  const { Readable } = await import('node:stream')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-cli-bot-'))
  const botId = 'aib-panda'
  const calls = []
  let authorized = false
  let typed = ''
  const createLongClient = () => {
    const client = new EventEmitter()
    client.connect = () => client.emit('disconnected')
    client.disconnect = () => {}
    client.sendMessage = async () => {}
    return client
  }
  const spawnTerminal = async spec => {
    const output = new Readable({ read() {} })
    let finish
    const done = new Promise(resolve => { finish = resolve })
    const push = text => setImmediate(() => output.push(text))
    assert.deepEqual(spec.argv.slice(1), ['auth', 'init', '--manual'])
    const handle = {
      output,
      done,
      async write(data) {
        typed += data
        if (data === `${botId}\n`) push('◆ Secret\n')
        if (data === 'panda-secret\n') {
          authorized = true
          push('初始化完成 ✅\n')
          setImmediate(() => { output.push(null); finish({ exitCode: 0, signal: null }) })
        }
      },
      async terminate() {
        output.push(null)
        finish({ exitCode: 0, signal: null })
      },
    }
    push('◆ Bot ID\n')
    return handle
  }
  const runner = async (args, _signal, options = {}) => {
    calls.push({ args, env: options?.env ?? null })
    if (args[0] === 'auth' && args[1] === 'show') {
      if (options?.env?.WECOM_CLI_CONFIG_DIR) {
        return { stdout: authorized ? `Status: authorized\nBot ID: ${botId}\n` : 'Status: unauthorized\n', stderr: '' }
      }
      return { stdout: 'Status: authorized\nBot ID: aib-default\n', stderr: '' }
    }
    if (args[0] === 'message' && args[1] === 'aibot' && args[2] === 'sessions') {
      return { stdout: JSON.stringify({ sessions: [{ chat_id: 'wrk-panda', chat_name: '掌端宝群', chat_type: 'group' }] }), stderr: '' }
    }
    if (args[0] === 'message' && args[1] === 'aibot' && args[2] === 'send') {
      return { stdout: JSON.stringify({ success: true }), stderr: '' }
    }
    return { stdout: '{}', stderr: '' }
  }
  const bridge = new WeComBridge(null, { storageFile: join(dir, 'bridge.json'), createLongClient, spawnTerminal, runner })
  try {
    await bridge.ensureBotSecret(botId, 'panda-secret')
    await bridge.syncBots([botId])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(bridge.botStates()[0].phase, 'disconnected')
    assert.equal(bridge.cliEnabled(botId), true)

    const sent = await bridge.sendMessage({ chat_id: 'wrk-panda', content: '来自 Kode 的消息', bot_id: botId })
    assert.deepEqual(sent, { ok: true, via: 'wecom_cli', bot_id: botId, result: { success: true } })
    assert.equal(typed, `${botId}\npanda-secret\n`)

    const listed = await bridge.listBotSessions(botId)
    assert.deepEqual(listed.sessions, [{ chat_id: 'wrk-panda', name: '掌端宝群', chat_type: 'group', last_msg_time: null }])
    assert.equal(listed.bot_id, botId)

    const cliCalls = calls.filter(row => row.env?.WECOM_CLI_CONFIG_DIR)
    assert.ok(cliCalls.length >= 3)
    assert.ok(cliCalls.every(row => row.env.WECOM_CLI_CONFIG_DIR === join(dir, 'wecom-cli', botId)))
    assert.doesNotMatch(JSON.stringify(cliCalls.map(row => row.args)), /panda-secret/, 'secret stays out of argv')
  } finally {
    bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('connector bot long connections recover after the server closes them for a newer connection', async t => {
  const { EventEmitter } = await import('node:events')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-recover-'))
  const clients = []
  const createLongClient = ({ botId }) => {
    const client = new EventEmitter()
    client.connect = () => client.emit('authenticated')
    client.disconnect = () => client.emit('disconnected')
    client.sendMessage = async () => {}
    clients.push({ botId, client })
    return client
  }
  const bridge = new WeComBridge(null, { storageFile: join(dir, 'bridge.json'), createLongClient })
  try {
    await bridge.ensureBotSecret('aib-alpha', 'alpha-secret')
    await bridge.syncBots(['aib-alpha'])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(clients.length, 1)
    assert.equal(bridge.botStates()[0].phase, 'connected')

    clients[0].client.emit('event.disconnected_event', {})
    clients[0].client.emit('disconnected', 'New connection established, server disconnected this connection')
    assert.equal(bridge.botStates()[0].phase, 'disconnected')

    t.mock.timers.tick(5000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(clients.length, 2)
    assert.equal(bridge.botStates()[0].phase, 'connected')
  } finally {
    bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('WeComBridge sends files and images through wecom-cli and validates attachments before sending', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-media-cli-'))
  const report = join(dir, 'report.txt')
  const photo = join(dir, 'photo.png')
  await writeFile(report, 'report-body')
  await writeFile(photo, 'png-body')
  const calls = []
  const runner = async (args, _signal, options = {}) => {
    calls.push({ args, env: options?.env ?? null })
    if (args[0] === 'auth') return { stdout: 'Status: authorized\nBot ID: aib-bot-1\n', stderr: '' }
    if (args[0] === 'media' && args[1] === 'upload') {
      return { stdout: JSON.stringify({ media_id: args[5] === 'image' ? 'media-image-1' : 'media-file-1', type: args[5] }), stderr: '' }
    }
    if (args[0] === 'message' && args[1] === 'aibot' && args[2] === 'send') {
      return { stdout: JSON.stringify({ success: true }), stderr: '' }
    }
    return { stdout: '{}', stderr: '' }
  }
  const bridge = new WeComBridge(null, { runner, binary: 'wecom-cli' })
  try {
    assert.equal(extractMediaId({ results_json: '{"media_id":"nested-id"}' }), 'nested-id')
    const sent = await bridge.sendMessage({ chat_id: 'group-1', content: '请查收报表', attachments: [report] })
    assert.equal(sent.ok, true)
    assert.equal(sent.via, 'wecom_cli')
    assert.equal(sent.text.ok, true)
    assert.deepEqual(sent.attachments, [{
      ok: true,
      via: 'wecom_cli',
      kind: 'file',
      filename: 'report.txt',
      media_id: 'media-file-1',
      result: { success: true },
    }])
    const uploadCall = calls.find(row => row.args[0] === 'media')
    assert.deepEqual(uploadCall.args, ['media', 'upload', '--file-path', report, '--type', 'file'])
    const fileSend = calls.find(row => row.args.includes('--file'))
    assert.deepEqual(fileSend.args.slice(0, 7), ['message', 'aibot', 'send', '--chat-id', 'group-1', '--msg-type', 'file'])
    assert.equal(fileSend.args[7], '--file')
    assert.deepEqual(JSON.parse(fileSend.args[8]), { media_id: 'media-file-1' })

    const image = await bridge.sendMedia({ chat_id: 'group-1', path: photo })
    assert.equal(image.ok, true)
    assert.equal(image.kind, 'image')
    assert.equal(image.media_id, 'media-image-1')
    const imageSend = calls.find(row => row.args.includes('--image'))
    assert.deepEqual(imageSend.args.slice(0, 7), ['message', 'aibot', 'send', '--chat-id', 'group-1', '--msg-type', 'image'])
    assert.equal(imageSend.args[7], '--image')
    assert.deepEqual(JSON.parse(imageSend.args[8]), { media_id: 'media-image-1' })

    const beforeInvalid = calls.length
    await assert.rejects(bridge.sendMessage({ chat_id: 'group-1', content: '不会发出', attachments: [join(dir, 'missing.txt')] }), /文件不存在/)
    assert.equal(calls.length, beforeInvalid, 'invalid attachments are rejected before the text is sent')
    await assert.rejects(bridge.sendMessage({ chat_id: 'group-1' }), /消息内容不能为空/)
    await assert.rejects(bridge.sendMedia({ chat_id: 'group-1', path: dir }), /不是普通文件/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('WeComBridge sends attachments through a connected bot long connection', async () => {
  const { EventEmitter } = await import('node:events')
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-media-long-'))
  const file = join(dir, 'result.csv')
  await writeFile(file, 'a,b\n1,2\n')
  const uploaded = [], sent = []
  const createLongClient = ({ botId }) => {
    const client = new EventEmitter()
    client.connect = () => client.emit('authenticated')
    client.disconnect = () => client.emit('disconnected')
    client.sendMessage = async () => {}
    client.uploadMedia = async (buffer, options) => {
      uploaded.push({ botId, bytes: buffer.toString('utf8'), options })
      return { media_id: 'media-long-1', type: options.type }
    }
    client.sendMediaMessage = async (chatId, kind, mediaId) => { sent.push({ botId, chatId, kind, mediaId }) }
    return client
  }
  const bridge = new WeComBridge(null, { storageFile: join(dir, 'bridge.json'), createLongClient })
  bridge.botIdForOwner = async owner => owner === 'bot-alpha' ? 'aib-alpha' : null
  try {
    await bridge.ensureBotSecret('aib-alpha', 'alpha-secret')
    await bridge.syncBots(['aib-alpha'])
    await new Promise(resolve => setImmediate(resolve))
    const result = await bridge.sendMessage({ chat_id: 'group-1', content: '结果在附件', owner_bot_id: 'bot-alpha', attachments: [file] })
    assert.equal(result.ok, true)
    assert.equal(result.via, 'long_connection')
    assert.equal(result.bot_id, 'aib-alpha')
    assert.deepEqual(uploaded, [{ botId: 'aib-alpha', bytes: 'a,b\n1,2\n', options: { type: 'file', filename: 'result.csv' } }])
    assert.deepEqual(sent, [{ botId: 'aib-alpha', chatId: 'group-1', kind: 'file', mediaId: 'media-long-1' }])
    assert.equal(result.attachments[0].media_id, 'media-long-1')
  } finally {
    bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
