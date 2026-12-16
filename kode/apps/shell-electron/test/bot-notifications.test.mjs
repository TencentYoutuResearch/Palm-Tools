import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBotNotifications, keyedAvatar } from '../bot-notifications.mjs'

test('live partner notices queue clicks and do not treat unread snapshots as toasts', () => {
  const native = [], wakes = []
  const inbox = createBotNotifications(options => {
    const notice = new EventEmitter()
    notice.show = () => native.push({ notice, options })
    return notice
  }, route => wakes.push(route))
  const message = { extension: 'kode', type: 'notify', bot: 'kit', notification_id: 'notice-1',
    session_id: 'old-session', title: 'Kit', body: 'Done' }
  inbox.show({ ...message, extension: 'third-party' })
  inbox.show({ ...message, type: 'bot-notifications-snapshot' })
  inbox.show({ ...message, session_id: 42 })
  inbox.show(message)
  inbox.show(message)
  assert.equal(native.length, 1)
  assert.deepEqual(native[0].options, { title: 'Kit', body: 'Done' })

  native[0].notice.emit('click')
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
      show(title, body, bytes, click) { submissions.push({ title, body, bytes, click }); return true },
    } }
  })
  const first = inbox.show(message)
  await inbox.show(message)
  await inbox.show({ ...message, notification_id: undefined, desktop_only: true })
  assert.equal(requests, 1)
  lookup.resolve('data:image/webp;base64,UklGRg==')
  await first
  await inbox.show(message)
  assert.equal(submissions.length, 1)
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
    icon, attachments: { show(_title, _body, _png, _click, fallback) { rejected = fallback; return true } },
  }))
  const message = { extension: 'kode', type: 'notify', bot: 'rex', notification_id: 'bn_1', title: 'Rex', body: 'Done' }
  await inbox.show(message)
  assert.equal(native.length, 0)
  rejected()
  await inbox.show(message)
  assert.equal(native.length, 1)
  assert.equal(native[0].options.icon, icon)
  native[0].notice.emit('click')
  assert.deepEqual(wakes, [{ bot: 'rex', session_id: null, notification_id: 'bn_1' }])
})
