import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeComLongConnection } from '../src/wecom-long-connection.js'

function fixture() {
  const client = new EventEmitter()
  client.connect = () => client.emit('authenticated')
  client.disconnect = () => client.emit('disconnected')
  client.downloadFile = async (url, aeskey) => {
    if (url === 'bad') throw new Error('decrypt failed')
    return { buffer: Buffer.from(`bytes:${url}:${aeskey}`), filename: 'report.csv' }
  }
  return client
}

const settle = () => new Promise(resolve => setImmediate(resolve))
async function waitFor(predicate, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('media frames are downloaded into the inbox and published with absolute paths', async () => {
  const { mkdtemp: tmp } = await import('node:fs/promises')
  const dir = await tmp(join(tmpdir(), 'kode-wecom-media-'))
  const events = []
  const client = fixture()
  const connection = new WeComLongConnection(join(dir, 'credentials'), e => events.push(e), () => client, { inboxDir: join(dir, 'inbox') })
  try {
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    await connection.start()
    assert.equal(connection.state.phase, 'connected')

    const base = { chattype: 'group', chatid: 'group-a', from: { userid: 'owner' } }
    client.emit('message.file', { body: { ...base, msgid: 'm-file', file: { url: 'https://x/f', aeskey: 'k1' } } })
    client.emit('message.image', { body: { ...base, msgid: 'm-image', image: { url: 'https://x/i', aeskey: 'k2' } } })
    client.emit('message.video', { body: { ...base, msgid: 'm-video', video: { url: 'https://x/v', aeskey: 'k3' } } })
    await waitFor(() => events.length === 3)

    assert.equal(events.length, 3)
    assert.deepEqual(events.map(e => e.msg_type).sort(), ['file', 'image', 'video'])
    for (const event of events) {
      assert.equal(event.chat_id, 'group-a')
      assert.equal(event.chat_type, 'group')
      assert.equal(event.sender, 'owner')
      assert.equal(event.attachments.length, 1)
      const attachment = event.attachments[0]
      assert.equal(attachment.filename, 'report.csv')
      assert.match(attachment.path, /\/inbox\//)
      assert.equal((await stat(attachment.path)).mode & 0o777, 0o600)
      assert.match(await readFile(attachment.path, 'utf8'), /^bytes:https:\/\/x\//)
    }
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('mixed frames keep the @ text and attach downloaded images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-mixed-'))
  const events = []
  const client = fixture()
  const connection = new WeComLongConnection(join(dir, 'credentials'), e => events.push(e), () => client, { inboxDir: join(dir, 'inbox') })
  try {
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    await connection.start()
    client.emit('message.mixed', { body: {
      chattype: 'group', chatid: 'group-a', msgid: 'm-mixed', from: { userid: 'owner' },
      mixed: { msg_item: [
        { msgtype: 'text', text: { content: '@企微连接器 看下这个报表' } },
        { msgtype: 'image', image: { url: 'https://x/chart', aeskey: 'k' } },
      ] },
    } })
    await waitFor(() => events.length === 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].msg_type, 'mixed')
    assert.match(events[0].content, /看下这个报表/)
    assert.match(events[0].content, /report\.csv/)
    assert.equal(events[0].attachments.length, 1)
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('outbound media uploads and sends through the bot long connection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-outbound-media-'))
  const uploaded = []
  const sent = []
  const client = fixture()
  client.uploadMedia = async (buffer, options) => {
    uploaded.push({ buffer: buffer.toString('utf8'), options })
    return { media_id: `media-${uploaded.length}`, type: options.type, created_at: '2026-12-17 12:00:00' }
  }
  client.sendMediaMessage = async (chatId, kind, mediaId, options) => {
    sent.push({ chatId, kind, mediaId, options })
  }
  const connection = new WeComLongConnection(join(dir, 'credentials'), () => {}, () => client, { inboxDir: join(dir, 'inbox') })
  try {
    await assert.rejects(connection.uploadMedia('file', Buffer.from('x'), 'x.txt'), /未连接/)
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    await connection.start()
    assert.deepEqual(await connection.uploadMedia('file', Buffer.from('report-bytes'), 'report.csv'), {
      media_id: 'media-1',
      type: 'file',
      created_at: '2026-12-17 12:00:00',
    })
    await connection.sendMedia('group-a', 'file', 'media-1')
    await connection.sendMedia('group-a', 'video', 'media-2', { title: '演示', description: '录屏' })
    assert.deepEqual(uploaded, [{ buffer: 'report-bytes', options: { type: 'file', filename: 'report.csv' } }])
    assert.deepEqual(sent, [
      { chatId: 'group-a', kind: 'file', mediaId: 'media-1', options: undefined },
      { chatId: 'group-a', kind: 'video', mediaId: 'media-2', options: { title: '演示', description: '录屏' } },
    ])
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('voice transcription is published without a download', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-voice-'))
  const events = []
  const client = fixture()
  const connection = new WeComLongConnection(join(dir, 'credentials'), e => events.push(e), () => client, { inboxDir: join(dir, 'inbox') })
  try {
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    await connection.start()
    client.emit('message.voice', { body: { chattype: 'single', msgid: 'm-voice', from: { userid: 'owner' }, voice: { content: '帮我看下构建' } } })
    await settle()
    assert.equal(events.length, 1)
    assert.equal(events[0].msg_type, 'voice')
    assert.equal(events[0].content, '帮我看下构建')
    assert.equal(events[0].chat_id, 'owner')
    assert.deepEqual(events[0].attachments, [])
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed download still publishes the message with an explicit note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-fail-'))
  const events = []
  const client = fixture()
  const connection = new WeComLongConnection(join(dir, 'credentials'), e => events.push(e), () => client, { inboxDir: join(dir, 'inbox') })
  try {
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    await connection.start()
    client.emit('message.file', { body: { chattype: 'group', chatid: 'group-a', msgid: 'm-bad', from: { userid: 'owner' }, file: { url: 'bad' } } })
    await waitFor(() => events.length === 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].msg_type, 'file')
    assert.match(events[0].content, /下载失败/)
    assert.deepEqual(events[0].attachments, [])
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('text frames keep their original shape and stop() still silences delivery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-wecom-text-'))
  const events = []
  const client = fixture()
  const connection = new WeComLongConnection(join(dir, 'credentials'), e => events.push(e), () => client, { inboxDir: join(dir, 'inbox') })
  try {
    await connection.configure({ bot_id: 'aib-test', secret: 'local-test-secret' })
    await connection.start()
    const body = { chattype: 'group', chatid: 'group-a', msgid: 'm-1', from: { userid: 'owner' }, text: { content: 'PR 状态' } }
    client.emit('message.text', { body })
    await settle()
    assert.equal(events.length, 1)
    assert.equal(events[0].content, 'PR 状态')
    assert.equal(events[0].msg_type, 'text')
    assert.equal(events[0].attachments.length, 0)
    assert.doesNotMatch(JSON.stringify(connection.state), /local-test-secret|PR 状态/)
    connection.stop()
    client.emit('message.text', { body: { ...body, msgid: 'm-2' } })
    await settle()
    assert.equal(events.length, 1)
  } finally {
    connection.stop()
    await rm(dir, { recursive: true, force: true })
  }
})
