import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeComReplyStreams, installWeComReplyStreams } from '../src/wecom-reply-stream.js'
import { WeComBridge } from '../src/wecom-bridge.js'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

function connection() {
  const frames = []
  const sent = []
  return {
    frames, sent,
    async replyStream(frame, streamId, content, finish) { frames.push({ req: frame.headers.req_id, streamId, content, finish }) },
    async send(chatId, content) { sent.push({ chatId, content }) },
  }
}

const frame = req => ({ headers: { req_id: req }, body: {} })
const mention = (chat, extra = {}) => ({ bot_id: 'aib-a', chat_id: chat, msg_id: `m-${chat}`, ...extra })

function bind(streams, route, id, source = 'kode:notice:watch:w') {
  streams.bindInput('agent-1', { source: { session_id: source }, content: '[WeCom reply] ' + JSON.stringify(route) + '\nwatch' }, id)
}

function driver(streams, owner = async () => ({ bot: {}, wecomBot: 'aib-a' })) {
  const handlers = new Map()
  const agent = { id: 'agent-1' }
  const events = []
  const session = { ...agent, snapshotEvents: () => events }
  const ctx = { on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) } }
  const dispose = installWeComReplyStreams(ctx, streams, { owner })
  const event = (type, turn) => handlers.get('session/event')(session, { type, data: { turn } })
  const stream = frame => handlers.get('agent/assistant-stream')({ agent, frame })
  return {
    dispose,
    start: turn => event('turn/start', turn),
    claim: (turn, id) => handlers.get('agent/inbox/claimed')({ agent, message: { id }, turn }),
    chunk(turn, text) {
      stream({ type: 'start', turn, attemptId: String(turn) })
      stream({ type: 'chunk', attemptId: String(turn), chunk: { type: 'text-delta', text } })
    },
    end(turn, content) {
      events.push({ type: 'assistant/message', data: { turn, message: { content } } })
      event('turn/end', turn)
    },
  }
}

test('a linked stream acknowledges at once, refreshes while generating and finishes with the answer', async () => {
  const streams = new WeComReplyStreams({ throttleMs: 0 })
  const link = connection()
  const record = streams.open(link, frame('r1'), mention('wr-1'))
  await tick()
  assert.deepEqual(link.frames.map(row => [row.content, row.finish]), [['收到，正在处理…', false]])

  streams.progress(record, '第一段')
  await tick(5)
  streams.progress(record, '', { working: true })
  await tick(5)
  await streams.complete(record, '最终答复', '兜底')
  assert.deepEqual(link.frames.map(row => [row.content, row.finish]), [
    ['收到，正在处理…', false], ['第一段', false], ['第一段\n\n> ⏳ 处理中…', false], ['最终答复', true],
  ])
  assert.equal(new Set(link.frames.map(row => row.streamId)).size, 1)
  assert.deepEqual(link.sent, [])
  streams.stop()
})

test('a tool reply finishes the stream once, and a slow run answers after the window as a message', async () => {
  let now = 0
  const streams = new WeComReplyStreams({ throttleMs: 0, now: () => now, windowMs: 1000 })
  const link = connection()
  const record = streams.open(link, frame('r1'), mention('wr-1'))
  const slow = streams.open(link, frame('r2'), mention('wr-2'))
  const d = driver(streams)
  bind(streams, mention('wr-1'), 'first')
  bind(streams, mention('wr-2'), 'second')
  d.start(1); d.claim(1, 'first')
  await tick()
  assert.equal(streams.active('agent-1'), record)
  assert.equal(await streams.answer('agent-1', 'aib-a', 'wr-1', '工具发的结论'), true)
  assert.equal(await streams.answer('agent-2', 'aib-a', 'wr-2', '别人的会话'), false)

  d.end(1, 'duplicate')
  d.start(2); d.claim(2, 'second')
  await tick()
  streams.progress(slow, '写到一半')
  await tick(5)
  now = 1000
  streams.sweep()
  await tick()
  await streams.complete(slow, '慢慢写完了', '兜底')
  const finals = link.frames.filter(row => row.finish)
  assert.deepEqual(finals.map(row => [row.req, row.content]), [
    ['r1', '工具发的结论'],
    ['r2', '写到一半\n\n> 内容还在生成，完成后会单独发给你。'],
  ])
  assert.deepEqual(link.sent, [{ chatId: 'wr-2', content: '慢慢写完了' }])
  streams.stop()
})

test('an unclaimed mention closes honestly instead of promising a queued answer', async () => {
  let now = 0
  const streams = new WeComReplyStreams({ throttleMs: 0, now: () => now, windowMs: 1000 })
  const link = connection()
  const record = streams.open(link, frame('r1'), mention('wr-1'))
  assert.equal(record.agentId, null)
  now = 1000
  streams.sweep()
  await tick()
  assert.deepEqual(link.frames, [
    { req: 'r1', streamId: link.frames[0].streamId, content: '收到，正在处理…', finish: false },
    { req: 'r1', streamId: link.frames[0].streamId, content: '已收到，但暂时没有伙伴接手；请检查机器人的关注任务或主对话绑定。', finish: true },
  ])
  assert.deepEqual(link.sent, [])
  streams.stop()
})

test('a draft 伙伴 streams nothing and turns its answer into a draft', async () => {
  const streams = new WeComReplyStreams({ throttleMs: 0 })
  const link = connection()
  const drafts = []
  const record = streams.open(link, frame('r1'), mention('wr-1'))
  record.draft = async (chatId, content) => drafts.push({ chatId, content })
  streams.progress(record, '内部草稿')
  await tick(5)
  await streams.complete(record, '给对方的回复', '兜底')
  assert.deepEqual(drafts, [{ chatId: 'wr-1', content: '给对方的回复' }])
  assert.deepEqual(link.frames.map(row => row.content), ['收到，正在处理…', '收到，回复整理好后需要管理员确认，确认后会发给你。'])
  streams.stop()
})

test('queued mentions in one chat follow exact input IDs in reverse order, never desktop turns', async () => {
  const streams = new WeComReplyStreams({ throttleMs: 0 })
  const link = connection()
  const d = driver(streams)
  for (const id of ['a', 'b']) {
    const route = mention('group', { msg_id: id })
    streams.open(link, frame(id), route)
    bind(streams, route, 'desktop', 'peer')
    bind(streams, route, id)
  }
  d.start(1); d.claim(1, 'desktop'); d.end(1, 'private')
  d.start(2); d.claim(2, 'b'); d.chunk(2, 'checking')
  await tick(5)
  d.chunk(1, 'stale'); d.end(1, 'old')
  d.end(2, 'B')
  d.start(3); d.claim(3, 'a'); d.end(3, 'A')
  d.start(4); d.claim(4, 'desktop'); d.chunk(4, 'private'); d.end(4, 'private')
  await tick(5)
  assert.deepEqual(link.frames.slice(2).map(row => [row.req, row.content]), [['b', 'checking\n\n> ⏳ 处理中…'], ['b', 'B'], ['a', 'A']])
  assert.equal(streams.records.size, 0)
  d.dispose()
  streams.stop()
})

test('mixed claims in either order and steering cancel pending refreshes and finals', async () => {
  for (const ids of [['desktop', 'a'], ['a', 'callback'], ['a', 'b']]) {
    const streams = new WeComReplyStreams({ throttleMs: 100 })
    const link = connection()
    const d = driver(streams)
    for (const id of ids.filter(id => id.length === 1)) {
      const route = mention(id)
      streams.open(link, frame(id), route)
      bind(streams, route, id)
    }
    d.start(1); d.claim(1, ids[0]); await tick()
    const guard = streams.sendGuard('agent-1')
    d.chunk(1, 'pending'); d.claim(1, ids[1]); d.chunk(1, 'private')
    assert.throws(guard, /mixed/)
    assert.equal(await streams.answer('agent-1', 'aib-a', 'a', 'private'), false)
    d.end(1, 'private')
    await tick(5)
    assert.ok(link.frames.every(row => row.finish ? row.content.includes('停止自动回复') : row.content === '收到，正在处理…'))
    assert.equal(streams.records.size, 0)
    streams.stop()
  }
})

test('late owner lookup cannot follow the next turn or claim a different bot', async () => {
  for (const bot of ['aib-a', 'other']) {
    const streams = new WeComReplyStreams()
    const link = connection()
    const lookup = Promise.withResolvers()
    const d = driver(streams, () => lookup.promise)
    streams.open(link, frame('r'), mention('group'))
    bind(streams, mention('group'), 'input')
    d.start(1); d.claim(1, 'input')
    const guard = streams.sendGuard('agent-1')
    d.end(1, '367')
    d.start(2); d.claim(2, 'desktop'); d.chunk(2, 'private'); d.end(2, 'private')
    assert.throws(guard, /superseded/)
    lookup.resolve({ wecomBot: bot })
    await tick()
    assert.deepEqual(link.frames.slice(1).map(row => row.content), bot === 'aib-a' ? ['367'] : [])
    streams.stop()
  }
})

test('the bridge opens a stream for a connector bot mention and lets the linked session answer on it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-stream-'))
  const clients = new Map()
  const frames = []
  const sent = []
  const createLongClient = ({ botId }) => {
    const client = new EventEmitter()
    client.connect = () => client.emit('authenticated')
    client.disconnect = () => client.emit('disconnected')
    client.sendMessage = async (chatId, body) => { sent.push({ botId, chatId, content: body.markdown.content }) }
    client.replyStream = async (frame, streamId, content, finish) => { frames.push({ botId, req: frame.headers.req_id, content, finish }) }
    clients.set(botId, client)
    return client
  }
  const published = []
  const bridge = new WeComBridge({ async call(path, body) { published.push(body) } }, { storageFile: join(dir, 'bridge.json'), createLongClient })
  bridge.acceptMention = async () => true
  bridge.botIdForOwner = async owner => owner === 'bot-a' ? 'aib-a' : null
  try {
    await bridge.ensureBotSecret('aib-a', 'a-secret')
    await bridge.syncBots(['aib-a'])
    await tick()
    clients.get('aib-a').emit('message.text', { headers: { req_id: 'req-1' }, body: { chattype: 'group', chatid: 'wr-1', msgid: 'm1', from: { userid: 'alice' }, text: { content: '@a 看下' } } })
    await tick(5)
    assert.equal(published.length, 1)
    assert.equal(published[0].payload.frame, undefined, 'the frame never leaves dsh')
    assert.deepEqual(frames.map(row => [row.req, row.content, row.finish]), [['req-1', '收到，正在处理…', false]])

    const d = driver(bridge.replyStreams)
    bind(bridge.replyStreams, published[0].payload, 'input')
    d.start(1); d.claim(1, 'input')
    await tick()
    assert.deepEqual(await bridge.sendMessage({ chat_id: 'wr-1', content: '结论', owner_bot_id: 'bot-a', session_id: 'agent-1' }), { ok: true, via: 'reply_stream', bot_id: 'aib-a' })
    assert.deepEqual(frames.at(-1), { botId: 'aib-a', req: 'req-1', content: '结论', finish: true })
    await bridge.sendMessage({ chat_id: 'wr-1', content: '再补一句', owner_bot_id: 'bot-a', session_id: 'agent-1' })
    assert.deepEqual(sent, [{ botId: 'aib-a', chatId: 'wr-1', content: '再补一句' }])
  } finally {
    bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
