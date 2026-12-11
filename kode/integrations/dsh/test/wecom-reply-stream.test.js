import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeComReplyStreams, installWeComReplyStreams, mentionedChats } from '../src/wecom-reply-stream.js'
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

test('run text names the mentioned chats', () => {
  const text = '【关注 · 企微】\n- 企业微信「研发群」（chat_id=wr-1）收到 alice 的消息：看下\n- 企业微信「owner」（chat_id=owner）收到 owner 的消息：hi'
  assert.deepEqual(mentionedChats({ content: [{ type: 'text', text }] }), ['wr-1', 'owner'])
  assert.deepEqual(mentionedChats({ content: '没有企微' }), [])
})

test('a linked stream acknowledges at once, refreshes while generating and finishes with the answer', async () => {
  const streams = new WeComReplyStreams({ throttleMs: 0 })
  const link = connection()
  streams.open(link, frame('r1'), mention('wr-1'))
  await tick()
  assert.deepEqual(link.frames.map(row => [row.content, row.finish]), [['收到，正在处理…', false]])

  assert.equal(streams.waiting(['wr-1']), true)
  assert.equal(streams.link('agent-1', ['wr-1'], 'aib-other').length, 0, 'another bot never takes the stream')
  assert.equal(streams.link('agent-1', ['wr-1'], 'aib-a').length, 1)
  streams.progress('agent-1', '第一段')
  await tick(5)
  streams.progress('agent-1', '', { working: true })
  await tick(5)
  await streams.complete('agent-1', '最终答复', '兜底')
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
  streams.open(link, frame('r1'), mention('wr-1'))
  streams.open(link, frame('r2'), mention('wr-2'))
  streams.link('agent-1', ['wr-1', 'wr-2'], 'aib-a')
  assert.equal(await streams.answer('agent-1', 'aib-a', 'wr-1', '工具发的结论'), true)
  assert.equal(await streams.answer('agent-2', 'aib-a', 'wr-2', '别人的会话'), false)

  streams.progress('agent-1', '写到一半')
  await tick(5)
  now = 1000
  streams.sweep()
  await tick()
  await streams.complete('agent-1', '慢慢写完了', '兜底')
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
  streams.open(link, frame('r1'), mention('wr-1'))
  assert.equal(streams.waiting(['wr-1']), true)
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
  streams.open(link, frame('r1'), mention('wr-1'))
  streams.link('agent-1', ['wr-1'], 'aib-a', { draft: async (chatId, content) => drafts.push({ chatId, content }) })
  streams.progress('agent-1', '内部草稿')
  await tick(5)
  await streams.complete('agent-1', '给对方的回复', '兜底')
  assert.deepEqual(drafts, [{ chatId: 'wr-1', content: '给对方的回复' }])
  assert.deepEqual(link.frames.map(row => row.content), ['收到，正在处理…', '收到，回复整理好后需要管理员确认，确认后会发给你。'])
  streams.stop()
})

test('dsh session events drive the stream from the claimed run to the end of its turn', async () => {
  const handlers = new Map()
  const ctx = { on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name) } }
  const streams = new WeComReplyStreams({ throttleMs: 0 })
  const link = connection()
  const dispose = installWeComReplyStreams(ctx, streams, { owner: async () => ({ bot: { id: 'bot-a' }, wecomBot: 'aib-a' }) })
  streams.open(link, frame('r1'), mention('wr-1'))
  const events = []
  const agent = { id: 'agent-1' }
  const session = { id: 'agent-1', snapshotEvents: () => events }

  handlers.get('agent/inbox/claimed')({ agent, message: { content: [{ type: 'text', text: '- 企业微信「研发群」（chat_id=wr-1）收到 alice 的消息：看下' }] }, turn: 3 })
  handlers.get('agent/assistant-stream')({ agent, frame: { type: 'start', attemptId: 'a1', turn: 3, step: 1 } })
  handlers.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '我查' } } })
  await tick(5)
  handlers.get('agent/assistant-stream')({ agent, frame: { type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '一下' } } })
  await tick(5)
  events.push({ type: 'turn/start', data: { turn: 3 } })
  events.push({ type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '我查一下' }] } } })
  events.push({ type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: 'PR 已合入。' }] } } })
  handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  await tick(5)
  assert.ok(link.frames.some(row => row.content === '我查一下' && !row.finish))
  assert.deepEqual(link.frames.at(-1), { req: 'r1', streamId: link.frames[0].streamId, content: 'PR 已合入。', finish: true })
  assert.equal(streams.records.size, 0)
  dispose()
  assert.equal(handlers.size, 0)
  streams.stop()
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

    bridge.replyStreams.link('agent-1', ['wr-1'], 'aib-a')
    assert.deepEqual(await bridge.sendMessage({ chat_id: 'wr-1', content: '结论', owner_bot_id: 'bot-a', session_id: 'agent-1' }), { ok: true, via: 'reply_stream', bot_id: 'aib-a' })
    assert.deepEqual(frames.at(-1), { botId: 'aib-a', req: 'req-1', content: '结论', finish: true })
    await bridge.sendMessage({ chat_id: 'wr-1', content: '再补一句', owner_bot_id: 'bot-a', session_id: 'agent-1' })
    assert.deepEqual(sent, [{ botId: 'aib-a', chatId: 'wr-1', content: '再补一句' }])
  } finally {
    bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
