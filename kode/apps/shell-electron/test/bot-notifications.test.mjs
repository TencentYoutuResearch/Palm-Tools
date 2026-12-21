import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBotNotifications, keyedAvatar, notificationContent } from '../bot-notifications.mjs'

test('live partner notices replace by id, queue clicks, and ignore unread snapshots', async () => {
  const native = [], wakes = []
  const inbox = createBotNotifications(options => {
    const notice = new EventEmitter()
    notice.show = () => native.push({ notice, options })
    notice.close = () => notice.emit('close')
    return notice
  }, route => wakes.push(route))
  const message = { extension: 'kode', type: 'notify', bot: 'kit', notification_id: 'notice-1',
    session_id: 'old-session', title: 'Kit', body: 'Done' }
  inbox.show({ ...message, extension: 'third-party' })
  inbox.show({ ...message, type: 'bot-notifications-snapshot' })
  inbox.show({ ...message, session_id: 42 })
  await inbox.show(message)
  await inbox.show({ ...message, body: 'Updated' })
  assert.equal(native.length, 2)
  assert.deepEqual(native[1].options, {
    title: 'Kit', body: 'Updated', silent: false, id: 'notice-1', threadIdentifier: 'bot:kit',
  })

  native[0].notice.emit('click')
  native[1].notice.emit('click')
  const route = { bot: 'kit', session_id: 'old-session', notification_id: 'notice-1' }
  assert.deepEqual(wakes, [route])
  assert.deepEqual(inbox.takeClicks(), [route])
  assert.deepEqual(inbox.takeClicks(), [])
})

test('keyed alerts reserve their id during avatar lookup and route attachment clicks once', async () => {
  const wakes = [], submissions = []
  const lookup = Promise.withResolvers()
  const message = { extension: 'kode', type: 'notify', bot: 'kit', bot_id: 'kit', avatar: 'gallery/kit',
    bot_agent_type: 'claude', notification_id: 'digest-kit', session_id: 'main', title: 'Kit', body: 'Done' }
  let requests = 0
  const inbox = createBotNotifications(assert.fail, route => wakes.push(route), async msg => {
    requests++
    const png = await keyedAvatar(msg, id => {
      assert.equal(id, 'gallery/kit')
      return lookup.promise
    }, (source, fallback) => {
      assert.equal(source, 'data:image/webp;base64,UklGRg==')
      assert.equal(fallback, '/backend-icons/claudecode.png')
      return Buffer.from('png')
    })
    return { icon: { toPNG: () => png }, attachments: {
      submit(content, bytes, click) { submissions.push({ content, bytes, click }); return { close() {} } },
    } }
  })
  const first = inbox.show(message)
  const latest = inbox.show({ ...message, body: 'Updated' })
  await inbox.show({ ...message, notification_id: undefined, desktop_only: true })
  assert.equal(requests, 2)
  lookup.resolve('data:image/webp;base64,UklGRg==')
  await Promise.all([first, latest])
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0].content.body, 'Updated')
  assert.deepEqual(submissions[0].bytes, Buffer.from('png'))
  submissions[0].click()
  const route = { bot: 'kit', notification_id: 'digest-kit', session_id: 'main' }
  assert.deepEqual(wakes, [route])
  assert.deepEqual(inbox.takeClicks(), [route])
})

test('a missing gallery frame or explicit agent preset picks a bundled fallback', async () => {
  const sources = (...args) => args
  assert.deepEqual(await keyedAvatar({ avatar: 'gallery/gone', bot_agent_type: 'builtin-codex' },
    async () => null, sources), [null, '/backend-icons/codex.png'])
  assert.deepEqual(await keyedAvatar({ avatar: 'agent:cursor', bot_agent_type: 'codex' },
    assert.fail, sources), [null, '/backend-icons/cursor.png'])
  assert.match((await keyedAvatar({ bot_agent_type: '../unknown' }, assert.fail, sources))[1], /^data:image\/svg/)
})

test('local partner artwork is passed to the rasterizer as bounded image data only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-avatar-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sources = avatar => keyedAvatar({ avatar, bot_agent_type: 'tcodex' }, assert.fail, (...args) => args)
  for (const [ext, type] of [['PNG', 'png'], ['jpeg', 'jpeg'], ['jpg', 'jpeg'], ['webp', 'webp'], ['svg', 'svg+xml']]) {
    const path = join(dir, `partner.${ext}`)
    await writeFile(path, 'bytes')
    assert.deepEqual(await sources(path), [`data:image/${type};base64,Ynl0ZXM=`, '/backend-icons/codex.png'])
  }
  await mkdir(join(dir, 'directory.png'))
  await writeFile(join(dir, 'big.png'), Buffer.alloc(1024 * 1024 + 1))
  await writeFile(join(dir, 'big.svg'), Buffer.alloc(512 * 1024 + 1))
  await writeFile(join(dir, 'file.txt'), 'text')
  const invalid = ['big.png', 'big.svg', 'directory.png', 'file.txt', 'missing.png', 'bad\0.png']
  if (process.platform !== 'win32') {
    await symlink(join(dir, 'file.txt'), join(dir, 'link.png'))
    invalid.push('link.png')
  }
  for (const path of ['relative.png', ...invalid.map(name => join(dir, name))]) {
    assert.deepEqual(await sources(path), [null, '/backend-icons/codex.png'])
  }
})

test('an asynchronously rejected attachment falls back once and keeps the keyed click route', async () => {
  let rejected
  const native = [], wakes = []
  const icon = { toPNG: () => Buffer.from('png') }
  const inbox = createBotNotifications(options => {
    const notice = new EventEmitter()
    notice.show = () => native.push({ options, notice })
    return notice
  }, route => wakes.push(route), async () => ({
    icon, attachments: { submit(_content, _png, _click, fallback) { rejected = fallback; return { close() {} } } },
  }))
  const message = { extension: 'kode', type: 'notify', bot: 'rex', notification_id: 'bn_1', title: 'Rex', body: 'Done' }
  await inbox.show(message)
  assert.equal(native.length, 0)
  rejected()
  assert.equal(native.length, 1)
  assert.equal(native[0].options.icon, icon)
  native[0].notice.emit('click')
  assert.deepEqual(wakes, [{ bot: 'rex', session_id: null, notification_id: 'bn_1' }])
})

test('limits count graphemes including the ellipsis and strip only display wrappers', () => {
  const emoji = '👩🏽‍💻'
  const title = 'Deploy: (Prod)'
  const long = emoji.repeat(230)
  const expected = limit => emoji.repeat(limit - 1) + '…'
  assert.deepEqual(notificationContent({
    title: long + ' · Kode', subtitle: long, body: '【Report】 ' + long, silent: true,
    id: 'stable', group: 'session', avatar: 'gallery/kit', bot_name: 'Kit', bot_agent_type: 'codex', severity: 'warning',
  }, 'darwin'), {
    title: expected(80), subtitle: expected(80), body: expected(220), silent: true,
    id: 'stable', threadIdentifier: 'session', avatar: 'gallery/kit', bot_name: 'Kit', bot_agent_type: 'codex', severity: 'warning',
  })
  assert.deepEqual(notificationContent({ title, subtitle: 'Kit', body: '【Report】 Done' }, 'win32'),
    { title, body: 'Kit\nDone', silent: false })
  assert.equal(notificationContent({ title, subtitle: 'Kit', body: '' }, 'win32').body, 'Kit')
})

test('keyed notices close by logical id, by group, and when the 64-entry cache evicts', async () => {
  const closed = [], nativeClosed = []
  const inbox = createBotNotifications(options => {
    const note = new EventEmitter()
    note.show = () => {}
    note.close = () => closed.push(options.id)
    return note
  }, assert.fail, undefined, query => nativeClosed.push(query))
  for (let i = 0; i < 65; i++) {
    await inbox.show({ extension: 'kode', type: 'notify', bot: 'kit', notification_id: 'route-' + i,
      id: 'notice-' + i, group: i < 63 ? 'keep' : 'bot:kit', title: 'Kit', body: 'Done' })
  }
  assert.deepEqual(closed, ['notice-0'])
  inbox.close({ id: 'route-3' })
  await inbox.show({ extension: 'kode', type: 'bot-notifications-updated', bot: 'kit', notification_unread: 0 })
  assert.deepEqual(closed, ['notice-0', 'notice-3', 'notice-63', 'notice-64'])
  assert.deepEqual(nativeClosed, [{ id: 'route-3', group: undefined }, { id: undefined, group: 'bot:kit' }])
})

test('notification-close feed withdraws one logical id or the whole group when the id is omitted', async () => {
  const closed = [], nativeClosed = []
  const inbox = createBotNotifications(options => {
    const notice = new EventEmitter()
    notice.show = () => {}
    notice.close = () => closed.push(options.id)
    return notice
  }, assert.fail, undefined, query => nativeClosed.push(query))
  for (const [bot, id] of [['kit', 'notice-42'], ['kit', 'notice-43'], ['rex', 'notice-44']]) {
    await inbox.show({ extension: 'kode', type: 'notify', bot, id, notification_id: `route-${id}`,
      title: 'Title', body: 'Body' })
  }
  const close = { extension: 'kode', type: 'notification-close', bot: 'kit', group: 'bot:kit' }
  for (const target_id of [null, '', ' ', 42, {}]) await inbox.show({ ...close, target_id })
  await inbox.show({ ...close, extension: 'third-party' })
  await inbox.show({ ...close, group: 'bot:rex' })
  assert.deepEqual(closed, [])
  assert.deepEqual(nativeClosed, [])

  await inbox.show({ ...close, target_id: 'notice-42' })
  assert.deepEqual(closed, ['notice-42'])
  assert.deepEqual(nativeClosed, [{ id: 'notice-42', group: undefined }])
  await inbox.show(close)
  assert.deepEqual(closed, ['notice-42', 'notice-43'])
  assert.deepEqual(nativeClosed, [{ id: 'notice-42', group: undefined }, { id: undefined, group: 'bot:kit' }])
})
