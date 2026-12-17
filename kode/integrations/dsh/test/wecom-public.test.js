import test from 'node:test'
import assert from 'node:assert/strict'
import { createKodeWeComBridge, normalizeKodeWeComMessage, normalizeKodeWeComTime } from '../src/wecom-public.js'

function fakeWecom() {
  const calls = []
  let listener
  return {
    calls,
    emit(event, frame) { listener?.(event, frame) },
    async listSessions(options, signal) {
      calls.push(['sessions', options, signal])
      return { sessions: [{ chat_id: 'room-1', name: '研发群', chat_type: 'group' }] }
    },
    async listMessages(options, signal) {
      calls.push(['messages', options, signal])
      if (options.chat_id === 'denied') return { messages: [], errcode: 853006, error: 'this tool is not available for your corporation' }
      if (options.chat_id === 'auth-expired') return { messages: [], errcode: 850003, error: 'authorization expired' }
      return { messages: [{ msg_id: 'm1', sender: 'alice', content: 'hi', msg_type: 'text' }], next_cursor: null }
    },
    async sendMessage(options, signal) {
      calls.push(['send', options, signal])
      return { ok: true, via: 'long_connection' }
    },
    async sendMedia(options, signal) {
      calls.push(['sendMedia', options, signal])
      return { ok: true, via: 'long_connection', media_id: 'media-1' }
    },
    onMessage(fn) {
      listener = fn
      return () => { listener = undefined }
    },
  }
}

test('normalizes live WeCom events into a credential-free public message', () => {
  const millis = new Date(normalizeKodeWeComTime(1796958048)).getTime()
  assert.equal(millis, 1796958048000)
  const message = normalizeKodeWeComMessage({
    bot_id: 'aib-local',
    chat_id: 'group-a',
    chat_type: 'group',
    msg_id: 'm-1',
    sender: 'gavinxqguo',
    msg_type: 'image',
    content: '图片描述',
    attachments: [{ kind: 'image', path: '/tmp/image.png', filename: 'image.png', size: 12 }],
  }, {
    body: {
      create_time: 1796958048,
      quote: { text: { content: '被引用的消息' } },
    },
  })
  assert.deepEqual(message, {
    chat_id: 'group-a',
    chat_type: 'group',
    msg_id: 'm-1',
    sender: 'gavinxqguo',
    sender_name: 'gavinxqguo',
    msg_type: 'image',
    content: '图片描述',
    sent_at: new Date(1796958048000).toISOString(),
    attachments: [{ kind: 'image', path: '/tmp/image.png', filename: 'image.png', size: 12 }],
    bot_id: 'aib-local',
    reply_to: '被引用的消息',
  })
  assert.doesNotMatch(JSON.stringify(message), /secret|token/i)
})

test('public bridge forwards sessions/send, normalizes live events, isolates listener failures, and tracks 853006', async () => {
  const wecom = fakeWecom()
  const bridge = createKodeWeComBridge(wecom)
  assert.deepEqual(bridge.capabilities(), {
    available: true,
    listSessions: true,
    send: true,
    sendMedia: true,
    liveReceive: true,
    fetchHistory: true,
    receiveAllGroupMessages: false,
  })
  const signal = new AbortController().signal
  assert.deepEqual(await bridge.listSessions({ includeGroups: true }, signal), {
    sessions: [{ chat_id: 'room-1', name: '研发群', chat_type: 'group' }],
  })
  assert.deepEqual(await bridge.sendMessage({ chat_id: 'room-1', content: 'hi' }, signal), { ok: true, via: 'long_connection' })
  assert.deepEqual(await bridge.sendMedia({ chat_id: 'room-1', path: '/tmp/report.pdf', kind: 'file' }, signal), { ok: true, via: 'long_connection', media_id: 'media-1' })
  assert.deepEqual(wecom.calls.map(([kind, options, passed]) => [kind, options, passed]), [
    ['sessions', { includeGroups: true }, signal],
    ['send', { chat_id: 'room-1', content: 'hi' }, signal],
    ['sendMedia', { chat_id: 'room-1', path: '/tmp/report.pdf', kind: 'file' }, signal],
  ])

  const received = []
  const stop1 = bridge.onMessage(message => received.push(message))
  bridge.onMessage(() => { throw new Error('plugin listener failure') })
  wecom.emit({ chat_id: 'room-1', chat_type: 'single', msg_id: 'm2', sender: 'alice', content: '你好' }, { body: { create_time: 1796958049 } })
  assert.equal(received.length, 1)
  assert.equal(received[0].chat_id, 'room-1')
  assert.equal(received[0].content, '你好')
  stop1()
  wecom.emit({ chat_id: 'room-1', chat_type: 'single', msg_id: 'm3', sender: 'alice', content: 'bye' })
  assert.equal(received.length, 1)

  const denied = await bridge.listMessages({ chat_id: 'denied' })
  assert.equal(denied.errcode, 853006)
  assert.equal(bridge.capabilities().fetchHistory, false)
  assert.equal(bridge.capabilities().history_error.errcode, 853006)
  await bridge.listMessages({ chat_id: 'auth-expired' })
  assert.equal(bridge.capabilities().fetchHistory, false)
  assert.equal(bridge.capabilities().history_error.errcode, 850003)
  const ok = await bridge.listMessages({ chat_id: 'room-1' })
  assert.equal(ok.messages.length, 1)
  assert.equal(bridge.capabilities().fetchHistory, true)
  bridge.dispose()
})

test('public bridge resolves the session owner bot before sending and keeps explicit owners', async () => {
  const wecom = fakeWecom()
  const bridge = createKodeWeComBridge(wecom, {
    resolveOwnerBotId: async sessionId => sessionId === 'session-1' ? 'partner-1' : null,
  })
  await bridge.sendMessage({ chat_id: 'room-1', content: 'hello', session_id: 'session-1' })
  assert.deepEqual(wecom.calls.at(-1)[1], {
    chat_id: 'room-1',
    content: 'hello',
    session_id: 'session-1',
    owner_bot_id: 'partner-1',
  })
  await bridge.sendMedia({ chat_id: 'room-1', path: '/tmp/report.pdf', session_id: 'session-1' })
  assert.deepEqual(wecom.calls.at(-1)[1], {
    chat_id: 'room-1',
    path: '/tmp/report.pdf',
    session_id: 'session-1',
    owner_bot_id: 'partner-1',
  })
  await bridge.sendMessage({ chat_id: 'room-1', content: 'explicit', session_id: 'session-1', owner_bot_id: 'explicit-bot' })
  assert.equal(wecom.calls.at(-1)[1].owner_bot_id, 'explicit-bot')
  await bridge.sendMedia({ chat_id: 'room-1', path: '/tmp/report.pdf', session_id: 'session-1', bot_id: 'explicit-bot' })
  assert.equal(wecom.calls.at(-1)[1].bot_id, 'explicit-bot')
  await bridge.sendMessage({ chat_id: 'room-1', content: 'default', session_id: 'unknown' })
  assert.equal(Object.hasOwn(wecom.calls.at(-1)[1], 'owner_bot_id'), false)
  bridge.dispose()
})

test('public bridge resolves the session owner bot when listing sessions', async () => {
  const calls = []
  const wecom = {
    botId: 'aib-default',
    status: async () => ({ authorized: true, bot_id: 'aib-default' }),
    botStates: () => [{ bot_id: 'aib-partner', phase: 'disconnected' }],
    cliEnabled: id => id === 'aib-partner',
    botIdForOwner: async owner => owner === 'partner-1' ? 'aib-partner' : null,
    async listSessions(options, signal) {
      calls.push(['default', options, signal])
      return { sessions: [{ chat_id: 'default-room', name: '默认群', chat_type: 'group' }] }
    },
    async listBotSessions(botId, options, signal) {
      calls.push(['bot', botId, options, signal])
      return { sessions: [{ chat_id: 'partner-room', name: '伙伴群', chat_type: 'group' }], bot_id: botId, help_message: null }
    },
    onMessage: () => () => {},
  }
  const bridge = createKodeWeComBridge(wecom, {
    resolveOwnerBotId: async sessionId => sessionId === 'session-1' ? 'partner-1' : null,
  })
  const signal = new AbortController().signal
  const listForSession = await bridge.listSessions({ includeGroups: true, session_id: 'session-1' }, signal)
  assert.equal(listForSession.bot_id, 'aib-partner')
  assert.deepEqual(listForSession.sessions.map(row => row.chat_id), ['partner-room'])
  assert.deepEqual(calls.at(-1), ['bot', 'aib-partner', { includeGroups: true }, signal])

  const fallback = await bridge.listSessions({ includeGroups: true, session_id: 'session-without-bot' }, signal)
  assert.deepEqual(fallback.sessions.map(row => row.chat_id), ['default-room'])
  assert.deepEqual(calls.at(-1), ['default', { includeGroups: true }, signal])
  bridge.dispose()
})

test('public bridge exposes multiple bot identities, known connector chats, and explicit bot sends', async () => {
  const calls = []
  let listener
  const wecom = {
    botId: 'aib-default',
    lastBotByChat: new Map([['room-known', 'aib-connector']]),
    status: async () => ({ authorized: true, bot_id: 'aib-default' }),
    botStates: () => [{ bot_id: 'aib-connector', phase: 'connected', last_mention: { chat_id: 'group-mention', chat_type: 'group', sender: 'alice', at: 123 } }],
    onMessage(fn) {
      listener = fn
      return () => { listener = undefined }
    },
    async listSessions(options, signal) {
      calls.push(['sessions', options, signal])
      return { sessions: [{ chat_id: 'default-room', name: '默认群', chat_type: 'group' }] }
    },
    async sendMessage(options, signal) {
      calls.push(['send', options, signal])
      return { ok: true, via: 'long_connection', bot_id: options.bot_id }
    },
  }
  const bridge = createKodeWeComBridge(wecom, {
    resolveBotInfo: async id => id === 'aib-connector' ? { name: '掌端宝' } : null,
    now: () => 1000,
  })
  const catalog = await bridge.listBots()
  assert.equal(catalog.defaultBotId, 'aib-default')
  assert.deepEqual(catalog.bots.map(bot => [bot.id, bot.name, bot.kind, bot.state, bot.canListSessions]), [
    ['aib-default', '默认企微机器人', 'default', 'connected', true],
    ['aib-connector', '掌端宝', 'connector', 'connected', false],
  ])
  const defaultSessions = await bridge.listSessions({ includeGroups: true })
  assert.equal(defaultSessions.sessions[0].chat_id, 'default-room')

  listener({ bot_id: 'aib-connector', chat_id: 'group-live', chat_type: 'group', msg_id: 'm1', sender: 'bob', sender_name: 'Bob', content: 'hi', sent_at: 1796958048 })
  const connectorSessions = await bridge.listSessions({ bot_id: 'aib-connector' })
  assert.equal(connectorSessions.bot_id, 'aib-connector')
  assert.deepEqual(connectorSessions.sessions.map(row => row.chat_id).sort(), ['group-live', 'group-mention', 'room-known'])
  assert.match(connectorSessions.note, /手填 chat_id/)
  assert.match((await bridge.listSessions({ bot_id: 'aib-missing' })).error, /未找到/)

  const signal = new AbortController().signal
  await bridge.sendMessage({ chat_id: 'group-live', content: 'hello', bot_id: 'aib-connector', session_id: 'session-1' }, signal)
  assert.deepEqual(calls.at(-1), ['send', {
    chat_id: 'group-live',
    content: 'hello',
    session_id: 'session-1',
    bot_id: 'aib-connector',
  }, signal])
  bridge.dispose()
})

test('public bridge exposes connector bot sessions and sends when its isolated wecom-cli auth is available', async () => {
  const wecom = {
    botId: 'aib-default',
    status: async () => ({ authorized: true, bot_id: 'aib-default' }),
    botStates: () => [{ bot_id: 'aib-panda', phase: 'disconnected' }],
    cliEnabled: id => id === 'aib-panda',
    async listSessions() { return { sessions: [{ chat_id: 'default-room', name: '默认群', chat_type: 'group' }] } },
    async listBotSessions(botId) {
      return { sessions: [{ chat_id: 'wrk-panda', name: '掌端宝群', chat_type: 'group' }], bot_id: botId, help_message: null }
    },
    async sendMessage(options) { return { ok: true, via: 'wecom_cli', bot_id: options.bot_id } },
    onMessage: () => () => {},
  }
  const bridge = createKodeWeComBridge(wecom, {
    resolveBotInfo: async id => id === 'aib-panda' ? { name: '掌端宝' } : null,
    now: () => 1000,
  })
  const catalog = await bridge.listBots()
  assert.deepEqual(catalog.bots.find(bot => bot.id === 'aib-panda'), {
    id: 'aib-panda',
    name: '掌端宝',
    kind: 'connector',
    state: 'disconnected',
    canListSessions: true,
    canSend: true,
    knownChats: 0,
  })
  const sessions = await bridge.listSessions({ bot_id: 'aib-panda' })
  assert.equal(sessions.bot_id, 'aib-panda')
  assert.deepEqual(sessions.sessions.map(row => row.chat_id), ['wrk-panda'])
  assert.deepEqual(await bridge.sendMessage({ chat_id: 'wrk-panda', content: 'hi', bot_id: 'aib-panda' }), {
    ok: true,
    via: 'wecom_cli',
    bot_id: 'aib-panda',
  })
  bridge.dispose()
})
