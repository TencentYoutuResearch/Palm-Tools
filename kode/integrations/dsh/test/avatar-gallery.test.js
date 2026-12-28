import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, writeFile, utimes, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionAppearance, registerAvatarApi } from '../src/session-appearance.js'

test('explicit bundle is allowlisted, respects aliases and cannot double as the write root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-avatar-roots-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bundled = join(root, 'bundle'), user = join(root, 'user')
  for (const [base, name] of [[bundled, 'GPT娘'], [bundled, 'other'], [user, 'mine']]) {
    const idle = join(base, 'gallery', name, 'idle')
    await mkdir(idle, { recursive: true })
    await writeFile(join(idle, 'frame-01.png'), name)
  }
  const previous = process.env.KODE_BUNDLED_AVATAR_DIR
  process.env.KODE_BUNDLED_AVATAR_DIR = bundled
  t.after(() => {
    if (previous == null) delete process.env.KODE_BUNDLED_AVATAR_DIR
    else process.env.KODE_BUNDLED_AVATAR_DIR = previous
  })
  const appearance = new SessionAppearance({}, {}, { avatarDirectory: user })
  assert.equal((await appearance.gallery()).length, 2)
  assert.equal(await appearance.imagePath('gallery/other', 'idle'), undefined)
  assert.equal((await appearance.modelSeed()).length, 1)
  await writeFile(join(user, '.dsh-gallery.json'), JSON.stringify({ renamed: { 'gallery/GPT娘': 'gallery/mine' } }))
  assert.deepEqual((await appearance.gallery()).map(row => row.id), ['gallery/mine'])
  assert.equal((await appearance.modelSeed())[0].avatarId, 'gallery/mine')
  const same = new SessionAppearance({}, {}, { avatarDirectory: bundled })
  await assert.rejects(same.renameAvatar('gallery/GPT娘', 'renamed'), /只读/)
  await assert.rejects(same.importBackground('gallery/GPT娘', {}), /只读/)
})

test('bundled gallery serves all states, posters and ranged video without populating user storage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bundled-gallery-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const appearance = new SessionAppearance({}, {}, { avatarDirectory: root })
  const requests = []
  const deliver = appearance.resolveMediaDelivery.bind(appearance)
  appearance.resolveMediaDelivery = (path, mime, options) => {
    requests.push(options)
    return deliver(path, mime, options)
  }
  let route
  registerAvatarApi({ webServer: { register(value) { route = value } } }, appearance)
  const server = createServer((req, res) => route.handler(req, res, { principal: { kind: 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const get = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  const { avatars } = await (await get('/api/kode/avatars')).json()
  assert.equal(avatars.length, 12)
  assert.ok(avatars.some(row => row.id === 'gallery/Kode娘' && row.readOnly === true))
  assert.equal((await appearance.modelSeed()).length, 11, 'Kode娘 is not seeded as an LLM model-family rule')
  assert.equal(requests.length, 0, 'catalog reads do not start speculative thumbnail jobs')
  for (const row of avatars) {
    assert.equal(row.readOnly, true)
    for (const state of ['idle', 'running', 'awaiting', 'error']) {
      assert.equal(row.animations[state].length, 4)
      for (const url of row.animations[state]) {
        const response = await get(url)
        assert.equal(requests.at(-1).firstFrame, url === row.animations[state][0])
        assert.equal(response.headers.get('content-type'), 'image/webp')
        assert.equal(Buffer.from(await response.arrayBuffer()).toString('ascii', 8, 12), 'WEBP')
      }
    }
    const poster = await get(row.background)
    assert.equal(poster.headers.get('content-type'), 'image/webp')
    assert.equal(Buffer.from(await poster.arrayBuffer()).toString('ascii', 8, 12), 'WEBP')
    const video = await get(row.backgroundVideo, { headers: { range: 'bytes=4-7' } })
    assert.equal(video.status, 206)
    assert.equal(video.headers.get('content-type'), 'video/mp4')
    assert.equal(await video.text(), 'ftyp')
  }
  const id = 'gallery/GPT娘'
  await assert.rejects(appearance.renameAvatar(id, 'renamed'), /内置头像/)
  assert.deepEqual(await readdir(root), [])
  const upload = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisomfixture-video')])
  const url = `/api/kode/avatars/background?avatar=${encodeURIComponent(id)}`
  assert.equal((await get(url, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: upload })).status, 200)
  assert.deepEqual(await readFile(join(root, id, 'background.mp4')), upload)
  assert.deepEqual(await readdir(join(root, id)), ['background.mp4'])
  await mkdir(join(root, id, 'idle'))
  await writeFile(join(root, id, 'idle/frame-01.png'), 'user')
  await writeFile(join(root, id, 'background.jpg'), 'poster')
  const rows = (await appearance.gallery()).filter(row => row.id === id)
  assert.equal(rows.length, 1)
  assert.ok(!rows[0].readOnly)
  assert.equal(await (await get(rows[0].url)).text(), 'user')
  assert.equal(await (await get(rows[0].background)).text(), 'poster')
  assert.deepEqual(Buffer.from(await (await get(rows[0].backgroundVideo)).arrayBuffer()), upload)
  assert.equal(rows[0].animations.running.length, 4)
  await writeFile(join(root, '.dsh-gallery.json'), JSON.stringify({ hidden: [id] }))
  assert.equal((await appearance.gallery()).length, 11)
  assert.equal((await appearance.modelSeed()).length, 10)
})

test('redrawn avatar frames get new URLs, so no view keeps a cached picture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-avatars-'))
  const idle = join(root, 'gallery', '01-kit', 'idle')
  await mkdir(idle, { recursive: true })
  await writeFile(join(idle, 'frame-01.png'), 'a')
  const appearance = new SessionAppearance({}, { list: () => [] }, { avatarDirectory: root })
  const before = (await appearance.gallery()).find(row => row.id === 'gallery/01-kit')
  assert.match(before.url, /&state=idle&frame=1&v=\d+-1$/)
  assert.equal(before.url, before.animations.idle[0])
  assert.match(before.animations.idle[0], /&frame=1&v=\d+-1$/)
  await writeFile(join(idle, 'frame-01.png'), 'redrawn')
  await utimes(join(idle, 'frame-01.png'), new Date(), new Date(Date.now() + 5000))
  const after = (await appearance.gallery()).find(row => row.id === 'gallery/01-kit')
  assert.notEqual(after.url, before.url)
  assert.notEqual(after.animations.idle[0], before.animations.idle[0])
})

test('avatar gallery exposes optional banner alongside background and falls back cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-avatar-banner-'))
  const dir = join(root, 'gallery', '01-kit')
  await mkdir(join(dir, 'idle'), { recursive: true })
  await writeFile(join(dir, 'idle', 'frame-01.png'), 'a')
  await writeFile(join(dir, 'background.png'), 'bg')
  const appearance = new SessionAppearance({}, { list: () => [] }, { avatarDirectory: root })
  const withoutBanner = (await appearance.gallery()).find(row => row.id === 'gallery/01-kit')
  assert.ok(withoutBanner.background)
  assert.equal(withoutBanner.banner, undefined)
  assert.equal(await appearance.bannerPath(withoutBanner.id), undefined)
  assert.equal(await appearance.backgroundPath(withoutBanner.id), await realpath(join(dir, 'background.png')))
  await writeFile(join(dir, 'banner.png'), 'banner-img')
  const withBanner = (await appearance.gallery()).find(row => row.id === 'gallery/01-kit')
  assert.match(withBanner.banner, /variant=banner/)
  assert.equal(await appearance.bannerPath(withBanner.id), await realpath(join(dir, 'banner.png')))
})

test('a single SVG gallery frame is served as a sandboxed image', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-avatar-svg-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'gallery', 'kit', 'idle')
  await mkdir(dir, { recursive: true })
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>'
  await writeFile(join(dir, 'frame-01.svg'), svg)
  const appearance = new SessionAppearance({}, { list: () => [] }, { avatarDirectory: root })
  const avatar = (await appearance.gallery()).find(row => row.id === 'gallery/kit')
  assert.equal(avatar.animations.idle.length, 1)
  let route
  registerAvatarApi({ webServer: { register(value) { route = value } } }, appearance)
  let status, headers, body
  await route.handler({ url: avatar.url, method: 'GET', headers: {} }, {
    writeHead(code, values) { status = code; headers = values },
    end(value) { body = value },
  }, { principal: { kind: 'owner' } })
  assert.equal(status, 200)
  assert.equal(headers['content-type'], 'image/svg+xml')
  assert.match(headers['content-security-policy'], /sandbox/)
  assert.equal(body.toString(), svg)
})
