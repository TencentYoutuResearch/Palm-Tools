/** Tests for DSH host media cache, gallery snapshot coalescing, URL dedup, thumbnail downsampling, ETag/304, and client smooth image loading. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import vm from 'node:vm'
import { deflateSync } from 'node:zlib'
import { SessionAppearance, registerAvatarApi } from '../src/session-appearance.js'
import {
  MAX_OPEN_RANGE_BYTES,
  detectImageFormatAndSize,
  pruneMediaCache,
  resolveBackgroundVideo,
  resolveOptimizedMedia,
  videoRemuxStats,
} from '../src/avatar-background.js'

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i]
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length, 0)
  header.write(type, 4, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0)
  return Buffer.concat([header, data, crc])
}

/** Build a valid, non-trivial RGBA PNG of arbitrary dimensions using Node's built-in zlib. */
function makeSyntheticPng(width, height) {
  const stride = width * 4 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 4
      raw[px] = (x * 17 + y * 31) & 0xff
      raw[px + 1] = (x * 43 + y * 13) & 0xff
      raw[px + 2] = ((x ^ y) * 29) & 0xff
      raw[px + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

async function startAvatarServer(t, appearance, options) {
  let route
  const unregister = registerAvatarApi({
    webServer: { register(value) { route = value; return () => {} } },
  }, appearance, options)
  const server = createServer((req, res) => route.handler(req, res, { principal: { kind: 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    unregister()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, unregister, get: (path, options) => fetch(`${base}${path}`, options) }
}

test('thumbnail idle pass fills both background widths and four first frames, yielding to a same-key request', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-thumb-prewarm-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const avatar = join(root, 'gallery', '01-hero')
  const bundledRoot = join(root, 'bundle')
  const bundled = join(bundledRoot, 'gallery', 'Kode娘')
  const compact = Buffer.alloc(150 * 1024)
  compact.write('RIFF', 0)
  compact.write('WEBPVP8X', 8)
  compact.writeUIntLE(1399, 24, 3)
  compact.writeUIntLE(699, 27, 3)
  await mkdir(join(bundled, 'idle'), { recursive: true })
  await writeFile(join(bundled, 'idle', 'frame-01.png'), makeSyntheticPng(320, 180))
  await writeFile(join(bundled, 'background.webp'), compact)
  for (const state of ['idle', 'running', 'awaiting', 'error']) {
    const directory = join(avatar, state)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'frame-01.png'), makeSyntheticPng(320, 180))
    await writeFile(join(directory, 'frame-02.png'), makeSyntheticPng(320, 180))
  }
  await writeFile(join(avatar, 'background.png'), makeSyntheticPng(1400, 700))
  const started = Promise.withResolvers()
  const calls = []
  let active = 0
  let peak = 0
  let aborted = false
  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: bundledRoot,
    thumbCacheDirectory: join(root, 'thumbs'),
    thumbTools: {
      cwebp: 'mock-cwebp',
      async execFile(_bin, args, { signal }) {
        assert.equal(args[args.indexOf('-m') + 1], '2')
        const width = Number(args[args.indexOf('-resize') + 1])
        const source = args.at(-3)
        const label = basename(source).startsWith('background.') ? basename(source) : basename(dirname(source))
        calls.push([label, width, Boolean(signal)])
        active += 1
        peak = Math.max(peak, active)
        try {
          if (calls.length === 1) {
            started.resolve()
            try {
              await delay(4000, undefined, { signal })
            } catch (error) {
              aborted = signal.aborted
              throw error
            }
          }
          await writeFile(args.at(-1), Buffer.from('thumbnail'))
        } finally {
          active -= 1
        }
      },
    },
  })
  const idleDeliveries = t.mock.method(appearance, 'resolveMediaDelivery')
  const { get } = await startAvatarServer(t, appearance, { thumbIdleMs: 30 })
  const { avatars } = await (await get('/api/kode/avatars')).json()
  const hero = avatars.find(row => row.id === 'gallery/01-hero')
  const bundle = avatars.find(row => row.id === 'gallery/Kode娘')
  await started.promise
  assert.deepEqual(calls, [['background.png', 1280, true]])
  const foreground = await get(hero.background + '&w=1280')
  assert.equal(await foreground.text(), 'thumbnail')
  assert.equal(aborted, true)
  assert.equal((await get('/api/kode/avatars')).status, 200)

  const cacheDir = join(root, 'thumbs')
  while ((await readdir(cacheDir)).filter(name => /^[a-f0-9]{32}\.webp$/.test(name)).length < 8) {
    await delay(10, undefined, { signal: t.signal })
  }
  assert.equal(peak, 1)
  assert.deepEqual(calls, [
    ['background.png', 1280, true],
    ['background.png', 1280, false],
    ['background.png', 960, true],
    ['idle', 160, true],
    ['running', 160, true],
    ['awaiting', 160, true],
    ['error', 160, true],
    ['background.webp', 1280, true],
    ['idle', 160, true],
  ])
  const warmCalls = () => idleDeliveries.mock.calls.filter(call => call.arguments[2].warmSignal)
  await delay(60)
  // Six user variants, three unique bundle variants, and one retry after preemption.
  assert.equal(warmCalls().length, 10)
  const compactResponse = await get(bundle.background + '&w=960')
  assert.deepEqual(Buffer.from(await compactResponse.arrayBuffer()), compact)
  for (const [state, [url]] of Object.entries(hero.animations)) {
    assert.equal(await (await get(url + '&w=160')).text(), 'thumbnail', state)
  }
  assert.equal(await (await get(hero.background + '&w=960')).text(), 'thumbnail')
  assert.equal(calls.length, 9)
})

test('unregister cancels thumbnail prewarm before the idle window', async t => {
  const mediaIndex = new Map([['hero', { states: { idle: ['/some/avatar.png'] } }]])
  const appearance = {
    gallerySnapshot: async () => ({ avatars: [{ id: 'hero' }], mediaIndex, etag: '"gallery"', payload: '{}' }),
    indexedMedia: t.mock.fn(),
  }
  const { get, unregister } = await startAvatarServer(t, appearance, { thumbIdleMs: 100 })
  assert.equal((await get('/api/kode/avatars')).status, 200)
  unregister()
  await delay(150)
  assert.equal(appearance.indexedMedia.mock.callCount(), 0)
})

test('gallery snapshot coalesces concurrent scans, reuses cached snapshot, and invalidates on external and API writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-gallery-snap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ['01-alpha', '02-beta', '03-gamma']) {
    for (const state of ['idle', 'running']) {
      await mkdir(join(root, 'gallery', name, state), { recursive: true })
      await writeFile(join(root, 'gallery', name, state, 'frame-01.png'), `${name}:${state}:1`)
      await writeFile(join(root, 'gallery', name, state, 'frame-02.png'), `${name}:${state}:2`)
    }
  }

  let docValue = { version: 1 }
  let docRev = 0
  const client = {
    async call(_path, body) {
      if (body) { docValue = structuredClone(body.value); docRev++ }
      return { value: structuredClone(docValue), revision: docRev }
    },
  }
  const appearance = new SessionAppearance(client, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
  })

  // 10 concurrent callers coalesce into 1 scan.
  const burst = await Promise.all(Array.from({ length: 10 }, () => appearance.gallery()))
  assert.equal(appearance.galleryStats().scans, 1, 'concurrent gallery() calls coalesce into one scan')
  assert.equal(burst[0].length, 3)

  // 10 sequential reads reuse the warm snapshot with 0 extra scans.
  for (let i = 0; i < 10; i++) {
    const rows = await appearance.gallery()
    assert.equal(rows.length, 3)
  }
  assert.equal(appearance.galleryStats().scans, 1, 'unchanged directory reuses snapshot without rescanning')

  // External file addition (banner.png) invalidates fingerprint and rescans once.
  await writeFile(join(root, 'gallery', '01-alpha', 'banner.png'), 'banner-bytes')
  const withBanner = await appearance.gallery()
  assert.equal(appearance.galleryStats().scans, 2)
  assert.match(withBanner.find(r => r.id === 'gallery/01-alpha').banner, /variant=banner/)

  // In-place redraw of idle/frame-01.png invalidates fingerprint and updates version stamp.
  const framePath = join(root, 'gallery', '01-alpha', 'idle', 'frame-01.png')
  const beforeUrl = withBanner.find(r => r.id === 'gallery/01-alpha').url
  await writeFile(framePath, 'redrawn-alpha-frame-content')
  await utimes(framePath, new Date(), new Date(Date.now() + 5000))
  const afterRedraw = await appearance.gallery()
  assert.equal(appearance.galleryStats().scans, 3)
  assert.notEqual(afterRedraw.find(r => r.id === 'gallery/01-alpha').url, beforeUrl)

  // Explicit renameAvatar invalidates snapshot immediately.
  await appearance.renameAvatar('gallery/02-beta', '02-beta-renamed')
  const afterRename = await appearance.gallery()
  assert.equal(appearance.galleryStats().scans, 4)
  assert.ok(afterRename.some(r => r.id === 'gallery/02-beta-renamed' && r.aliases.includes('gallery/02-beta')))

  // Catalog hide (.dsh-gallery.json) invalidates snapshot automatically.
  await writeFile(join(root, '.dsh-gallery.json'), JSON.stringify({ version: 1, hidden: ['gallery/03-gamma'] }))
  const afterHide = await appearance.gallery()
  assert.equal(appearance.galleryStats().scans, 5)
  assert.equal(afterHide.some(r => r.id === 'gallery/03-gamma'), false)
})

test('canonical frame-1 URL is unified across gallery().url, animations.idle[0], and avatarForSession (including aliases)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-canonical-url-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'gallery', '01-kit', 'idle'), { recursive: true })
  await writeFile(join(root, 'gallery', '01-kit', 'idle', 'frame-01.png'), 'kit-frame-1')
  await writeFile(join(root, '.dsh-gallery.json'), JSON.stringify({
    version: 1,
    renamed: { 'gallery/old-kit': 'gallery/01-kit' },
  }))

  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
  })
  const rows = await appearance.gallery()
  const kit = rows.find(r => r.id === 'gallery/01-kit')
  assert.ok(kit)
  assert.equal(kit.url, kit.animations.idle[0], 'gallery().url must exactly match animations.idle[0]')
  assert.match(kit.url, /avatar=gallery%2F01-kit&state=idle&frame=1&v=\d+-\d+$/)

  const index = {
    presentation: {
      sessionAvatars: {
        'sess-direct': 'gallery/01-kit',
        'sess-alias': 'gallery/old-kit',
        'sess-unknown': 'gallery/missing-id',
      },
    },
  }
  const direct = appearance.avatarForSession('sess-direct', 'codex', index)
  const aliased = appearance.avatarForSession('sess-alias', 'codex', index)
  const unknown = appearance.avatarForSession('sess-unknown', 'codex', index)
  const fallback = appearance.avatarForSession('sess-default', 'codex', { presentation: {} })

  assert.equal(direct.url, kit.url, 'avatarForSession must match canonical versioned frame=1 URL')
  assert.equal(aliased.url, kit.url, 'aliased avatarForSession must resolve to the same canonical URL')
  assert.equal(unknown.url, '/api/kode/avatars/media?avatar=gallery%2Fmissing-id&state=idle')
  assert.equal(fallback.url, '/api/kode/avatars/media?type=codex&state=idle')
})

test('HTTP routes emit immutable cache for versioned URLs, ETag + 304 for catalog/unversioned media, and 206 Range for video', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-http-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const avatarDir = join(root, 'gallery', '01-hero')
  await mkdir(join(avatarDir, 'idle'), { recursive: true })
  await writeFile(join(avatarDir, 'idle', 'frame-01.png'), 'hero-idle-1')
  await writeFile(join(avatarDir, 'background.png'), 'hero-bg')
  await writeFile(join(avatarDir, 'banner.png'), 'hero-banner')
  const videoBytes = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom0123456789abcdef')])
  await writeFile(join(avatarDir, 'background.mp4'), videoBytes)

  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
  })
  const { get } = await startAvatarServer(t, appearance)

  // 1. /api/kode/avatars supports ETag + 304 and never sends no-store.
  const catalog1 = await get('/api/kode/avatars')
  assert.equal(catalog1.status, 200)
  const catalogEtag = catalog1.headers.get('etag')
  assert.ok(catalogEtag, 'catalog response must include ETag')
  assert.doesNotMatch(catalog1.headers.get('cache-control') ?? '', /no-store/i)
  const { avatars } = await catalog1.json()
  assert.equal(avatars.length, 1)

  const catalog304 = await get('/api/kode/avatars', { headers: { 'if-none-match': catalogEtag } })
  assert.equal(catalog304.status, 304)
  assert.equal(await catalog304.text(), '')

  // 2. Versioned media URL returns private immutable + ETag + 304.
  const hero = avatars[0]
  const vMedia = await get(hero.url)
  assert.equal(vMedia.status, 200)
  assert.equal(vMedia.headers.get('cache-control'), 'private, max-age=31536000, immutable')
  const vMediaEtag = vMedia.headers.get('etag')
  assert.ok(vMediaEtag)
  const vMedia304 = await get(hero.url, { headers: { 'if-none-match': vMediaEtag } })
  assert.equal(vMedia304.status, 304)

  // 3. Unversioned media URL returns private no-cache (no no-store) + ETag + 304.
  const unversionedUrl = '/api/kode/avatars/media?avatar=gallery%2F01-hero&state=idle'
  const uMedia = await get(unversionedUrl)
  assert.equal(uMedia.status, 200)
  assert.equal(uMedia.headers.get('cache-control'), 'private, no-cache')
  const uMediaEtag = uMedia.headers.get('etag')
  assert.ok(uMediaEtag)
  const uMedia304 = await get(unversionedUrl, { headers: { 'if-none-match': uMediaEtag } })
  assert.equal(uMedia304.status, 304)

  // 4. Versioned banner & background return immutable + ETag + 304.
  for (const bgUrl of [hero.background, hero.banner]) {
    const res = await get(bgUrl)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    const tag = res.headers.get('etag')
    assert.ok(tag)
    const notMod = await get(bgUrl, { headers: { 'if-none-match': tag } })
    assert.equal(notMod.status, 304)
  }

  // 5. Video supports immutable when versioned, ETag + 304 when full GET, and Range 206 streaming.
  const vVideo = await get(hero.backgroundVideo)
  assert.equal(vVideo.status, 200)
  assert.equal(vVideo.headers.get('cache-control'), 'private, max-age=31536000, immutable')
  const videoEtag = vVideo.headers.get('etag')
  assert.ok(videoEtag)
  assert.deepEqual(Buffer.from(await vVideo.arrayBuffer()), videoBytes)

  const vVideo304 = await get(hero.backgroundVideo, { headers: { 'if-none-match': videoEtag } })
  assert.equal(vVideo304.status, 304)

  const vRange = await get(hero.backgroundVideo, { headers: { range: 'bytes=4-11' } })
  assert.equal(vRange.status, 206)
  assert.equal(vRange.headers.get('content-range'), `bytes 4-11/${videoBytes.length}`)
  assert.equal(vRange.headers.get('etag'), videoEtag)
  assert.equal(await vRange.text(), 'ftypisom')

  const vHead = await get(hero.backgroundVideo, { method: 'HEAD' })
  assert.equal(vHead.status, 200)
  assert.equal(Number(vHead.headers.get('content-length')), videoBytes.length)
})

test('on-demand downsampling caches thumbnails in isolated .cache/media-thumbs, preserves ?orig=1, and degrades gracefully without tools', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-thumbs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const avatarDir = join(root, 'gallery', '01-large')
  await mkdir(join(avatarDir, 'idle'), { recursive: true })

  const avatarPng = makeSyntheticPng(960, 960)
  const bgPng = makeSyntheticPng(1280, 720)
  await writeFile(join(avatarDir, 'idle', 'frame-01.png'), avatarPng)
  await writeFile(join(avatarDir, 'background.png'), bgPng)

  // A. Full tool path (cwebp / sips when available on this host).
  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
  })
  const { get } = await startAvatarServer(t, appearance)
  const [hero] = await appearance.gallery()

  // Default avatar frame downsamples to <= 160px and caches inside .cache/media-thumbs.
  const thumbRes = await get(hero.url)
  assert.equal(thumbRes.status, 200)
  const thumbBytes = Buffer.from(await thumbRes.arrayBuffer())
  const thumbCacheDir = join(root, '.cache', 'media-thumbs')
  if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
    assert.ok(thumbBytes.length < avatarPng.length / 4, `expected compact thumbnail (<25% of ${avatarPng.length}), got ${thumbBytes.length}`)
    const cacheFiles = await readdir(thumbCacheDir)
    assert.ok(cacheFiles.length >= 1, 'thumbnail written into isolated .cache/media-thumbs/')
    const thumbFile = join(thumbCacheDir, cacheFiles[0])
    const dims = await detectImageFormatAndSize(thumbFile)
    assert.ok(dims && dims.width <= 160 && dims.height <= 160, `expected <=160px thumb, got ${JSON.stringify(dims)}`)

    // Banner fallback from 1280x720 background downsamples to <= 480px.
    const bannerRes = await get(`/api/kode/avatars/background?avatar=${encodeURIComponent(hero.id)}&variant=banner&v=1`)
    assert.equal(bannerRes.status, 200)
    const bannerBytes = Buffer.from(await bannerRes.arrayBuffer())
    const assertBackgroundSize = async (response, bytes, name, width, ratio) => {
      // The lossless sips fallback can compress synthetic image data less
      // efficiently than the original PNG. Check dimensions for both encoders.
      const file = join(root, name)
      await writeFile(file, bytes)
      const dimensions = await detectImageFormatAndSize(file)
      assert.equal(dimensions?.width, width)
      if (response.headers.get('content-type') === 'image/webp') {
        assert.ok(bytes.length < bgPng.length * ratio)
      }
    }
    await assertBackgroundSize(bannerRes, bannerBytes, 'test-banner', 480, 1 / 4)

    // Static background default downsamples to <= 640px.
    const bgRes = await get(hero.background)
    assert.equal(bgRes.status, 200)
    const bgBytes = Buffer.from(await bgRes.arrayBuffer())
    await assertBackgroundSize(bgRes, bgBytes, 'test-background', 640, 1 / 2)

    // Isolated .cache directory must never appear in gallery() results.
    assert.deepEqual((await appearance.gallery()).map(r => r.id), ['gallery/01-large'])
  }

  // ?orig=1 always returns untouched full-resolution original PNG.
  const origAvatar = await get(`${hero.url}&orig=1`)
  assert.equal(origAvatar.status, 200)
  assert.equal(origAvatar.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await origAvatar.arrayBuffer()), avatarPng)

  const origBg = await get(`${hero.background}&orig=1`)
  assert.equal(origBg.status, 200)
  assert.equal(origBg.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await origBg.arrayBuffer()), bgPng)

  // B. sips-only fallback on macOS (simulating cwebp absent).
  if (process.platform === 'darwin' && existsSync('/usr/bin/sips')) {
    const sipsCache = join(root, '.cache', 'sips-only')
    const sipsAppearance = new SessionAppearance({}, { list: () => [] }, {
      avatarDirectory: root,
      bundledAvatarDirectory: '',
      thumbCacheDirectory: sipsCache,
      thumbTools: { cwebp: null, sips: '/usr/bin/sips' },
    })
    const sipsSrv = await startAvatarServer(t, sipsAppearance)
    const sipsRes = await sipsSrv.get(hero.url)
    assert.equal(sipsRes.status, 200)
    assert.equal(sipsRes.headers.get('content-type'), 'image/png')
    const sipsBytes = Buffer.from(await sipsRes.arrayBuffer())
    assert.ok(sipsBytes.length < avatarPng.length, 'sips-only fallback still shrinks 960x960 PNG')
    const sipsFiles = await readdir(sipsCache)
    const sipsDims = await detectImageFormatAndSize(join(sipsCache, sipsFiles[0]))
    assert.ok(sipsDims && sipsDims.width <= 160 && sipsDims.height <= 160)
  }

  // C. Cross-platform zero-tool graceful degradation (no cwebp, no sips).
  const noToolAppearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
    thumbCacheDirectory: join(root, '.cache', 'no-tools'),
    thumbTools: { cwebp: null, sips: null },
  })
  const noToolSrv = await startAvatarServer(t, noToolAppearance)
  const fallbackRes = await noToolSrv.get(hero.url)
  assert.equal(fallbackRes.status, 200)
  assert.equal(fallbackRes.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await fallbackRes.arrayBuffer()), avatarPng)
})

test('client loadAvatarLibrary coalesces in-flight force calls, bounds image pre-decode concurrency, builds sized URLs, and retains previous image until new image decodes', async () => {
  const clientSource = await readFile(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')

  // 1. loadAvatars / loadAvatarLibrary in-flight coalescing + cooldown + cache: no-cache + 304 handling.
  const loaderSlice = clientSource.slice(0, clientSource.indexOf('  function kodeInterfaceService('))
  let fetchCalls = []
  let releaseFirstFetch
  let nextStatus = 200
  const loaderScope = {
    setTimeout,
    clearTimeout,
    Date,
    useEffect() {},
    useSyncExternalStore: (_sub, get) => get(),
    window: { addEventListener() {}, removeEventListener() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetchHost: async (url, opts) => {
      fetchCalls.push({ url, opts })
      if (fetchCalls.length === 1) {
        await new Promise(resolve => { releaseFirstFetch = resolve })
      }
      if (nextStatus === 304) return { ok: false, status: 304, json: async () => { throw new Error('no body') } }
      return { ok: true, status: 200, json: async () => ({ avatars: [{ id: 'gallery/kit', url: '/api/kode/avatars/media?avatar=gallery%2Fkit&state=idle&frame=1&v=1-1' }], canRename: true }) }
    },
    parseHostJson: async res => res.json(),
  }
  vm.runInNewContext(`${loaderSlice}\nglobalThis.__load = loadAvatars; globalThis.__loadLib = loadAvatarLibrary`, loaderScope)

  const p1 = loaderScope.__load()
  const p2 = loaderScope.__loadLib(true) // force=true while cold fetch is in flight
  releaseFirstFetch()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(fetchCalls.length, 1, 'force=true during in-flight cold fetch must reuse the settling result instead of rescanning')
  assert.equal(fetchCalls[0].opts.cache, 'no-cache', 'must use cache: no-cache (not no-store) for ETag/304 validation')
  assert.equal(r1.loaded, true)
  assert.equal(r2.avatars.length, 1)

  // Immediate follow-up force=true inside cooldown window reuses snapshot.
  const r3 = await loaderScope.__load(true)
  assert.equal(fetchCalls.length, 1, 'immediate follow-up force=true inside cooldown reuses snapshot')
  assert.equal(r3.loaded, true)

  // Explicit bypassCooldown fetches ?force=1 and handles 304 gracefully.
  nextStatus = 304
  const r4 = await loaderScope.__load({ force: true, bypassCooldown: true })
  assert.equal(fetchCalls.length, 2)
  assert.equal(fetchCalls[1].url, '/api/kode/avatars?force=1')
  assert.equal(r4.loaded, true)
  assert.equal(r4.avatars.length, 1)

  // 2. artworkMediaUrl + bounded concurrency pre-decode queue + smooth old-image retention in AgentAvatar.
  const states = []
  const effects = []
  const refs = []
  let sIdx = 0
  let eIdx = 0
  let rIdx = 0
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const hooks = {
    useState(initial) {
      const idx = sIdx++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
    },
    useEffect(fn, deps) {
      const idx = eIdx++
      const prev = effects[idx]
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        effects[idx] = { deps, cleanup: fn() }
      }
    },
    useRef(initial) {
      const idx = rIdx++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    reset() { sIdx = 0; eIdx = 0; rIdx = 0 },
  }

  let activeLoads = 0
  let peakLoads = 0
  const pendingImages = new Map()
  class MockImage {
    set src(url) {
      this._src = url
      activeLoads += 1
      peakLoads = Math.max(peakLoads, activeLoads)
      pendingImages.set(url, {
        complete: ok => {
          pendingImages.delete(url)
          activeLoads -= 1
          if (ok) this.onload?.()
          else this.onerror?.()
        },
      })
    }
    get src() { return this._src }
    decode() { return Promise.resolve() }
  }

  const avatarAndHelpers = [
    clientSource.slice(clientSource.indexOf('  const emptyAvatarStatuses'), clientSource.indexOf('  async function stageAvatarPrompt')),
    clientSource.slice(clientSource.indexOf('  const ARTWORK_WIDTH_BUCKETS'), clientSource.indexOf('  function BackgroundVideo(')),
  ].join('\n')

  const uiScope = {
    URL,
    Image: MockImage,
    React: { useRef: hooks.useRef },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useSyncExternalStore: (_sub, get) => get(),
    useAvatarLibrary: () => ({ avatars: [] }),
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
  }
  vm.runInNewContext(avatarAndHelpers, uiScope)

  // Verify artworkMediaUrl size assembly & dedup rules.
  const canonical = '/api/kode/avatars/media?avatar=gallery%2Fkit&state=idle&frame=1&v=10-20'
  assert.equal(uiScope.artworkMediaUrl(canonical, { width: 160 }), canonical, 'default server width stays canonical for browser cache dedup')
  assert.equal(uiScope.artworkMediaUrl(canonical, { width: 200 }), '/api/kode/avatars/media?avatar=gallery%2Fkit&state=idle&frame=1&v=10-20&w=320')
  assert.equal(uiScope.artworkMediaUrl(canonical, { orig: true }), '/api/kode/avatars/media?avatar=gallery%2Fkit&state=idle&frame=1&v=10-20&orig=1')
  assert.equal(uiScope.artworkMediaUrl('/api/kode/avatars/media?type=codex&state=idle', { width: 320 }), '/api/kode/avatars/media?type=codex&state=idle')
  assert.equal(uiScope.artworkMediaUrl('/api/kode/avatars/background?avatar=gallery%2Fkit&variant=video&v=1', { width: 480 }), '/api/kode/avatars/background?avatar=gallery%2Fkit&variant=video&v=1')

  // Verify pre-decode queue concurrency limit (max 3).
  const urls = Array.from({ length: 8 }, (_, i) => `/api/kode/avatars/media?avatar=gallery%2Fkit&state=running&frame=${i + 1}&v=1-1`)
  const decodePromises = uiScope.preloadAnimationFrames(urls, 8)
  assert.equal(peakLoads, 3, 'pre-decode concurrency must be capped at 3')
  assert.equal(uiScope.imageDecodeQueueStats().active, 3)
  assert.equal(uiScope.imageDecodeQueueStats().queued, 5)
  while (pendingImages.size > 0) {
    const firstKey = pendingImages.keys().next().value
    pendingImages.get(firstKey).complete(true)
    await new Promise(resolve => setImmediate(resolve))
  }
  const results = await Promise.all(decodePromises)
  assert.ok(results.every(Boolean))
  assert.equal(peakLoads, 3, 'peak concurrent image decodes never exceeded 3')

  // Verify smooth old-image retention in AgentAvatar when switching from urlA -> urlB.
  const urlA = '/api/kode/avatars/media?avatar=gallery%2Falpha&state=idle&frame=1&v=1-1'
  const urlB = '/api/kode/avatars/media?avatar=gallery%2Fbeta&state=idle&frame=1&v=2-2'
  hooks.reset()
  const renderA = uiScope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/alpha', url: urlA } }, size: 32 })
  const imgA = renderA.children[0].children[0]
  assert.equal(imgA.props.src, urlA)
  assert.equal(imgA.props.decoding, 'async')
  imgA.props.onLoad()

  // Switch to undecoded urlB -> must retain urlA until urlB finishes pre-decoding!
  hooks.reset()
  const switching = uiScope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/beta', url: urlB } }, size: 32 })
  assert.equal(switching.children[0].children[0].props.src, urlA, 'retains already-displayed old image while new image decodes')
  assert.ok(pendingImages.has(urlB), 'new image started pre-decoding in background')

  pendingImages.get(urlB).complete(true)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  hooks.reset()
  const settledB = uiScope.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/beta', url: urlB } }, size: 32 })
  assert.equal(settledB.children[0].children[0].props.src, urlB, 'atomically swaps to new image once decoded')

  // Small/static avatars (size <= 32 or !animated) render frame 0 immediately without waiting for IntersectionObserver,
  // while large animated offscreen avatars (size > 32 && animated) must not request a frame until observed.
  const element = {}
  let intersection, unobserved
  uiScope.IntersectionObserver = class {
    constructor(callback) { intersection = callback }
    observe(target) { assert.equal(target, element) }
    unobserve(target) { unobserved = target }
  }
  states.length = effects.length = refs.length = 0
  refs[0] = { current: element }
  hooks.reset()
  const immediateSmallImg = uiScope.AgentAvatar({ profile: { avatar: { id: 'gallery/alpha', url: urlA } } }).children[0].children[0]
  assert.equal(immediateSmallImg.props.src, urlA, 'small static avatar renders frame 0 immediately without IntersectionObserver gate')
  assert.equal(immediateSmallImg.props.loading, 'eager')
  for (const effect of effects) effect.cleanup?.()

  const prevLib = uiScope.useAvatarLibrary
  uiScope.setInterval = () => 1
  uiScope.clearInterval = () => {}
  uiScope.useAvatarLibrary = () => ({
    avatars: [{ id: 'gallery/alpha', animations: { idle: [urlA, urlB] } }],
    loaded: true,
    error: '',
  })
  states.length = effects.length = refs.length = 0
  refs[0] = { current: element }
  const render = () => {
    hooks.reset()
    return uiScope.AgentAvatar({ profile: { avatar: { id: 'gallery/alpha', url: urlA } }, size: 48, preview: true }).children[0].children[0]
  }
  assert.equal(render().props.src, null, 'large animated offscreen avatar waits for IntersectionObserver')
  intersection([{ target: element, isIntersecting: true }])
  assert.equal(render().props.src, urlA)
  for (const effect of effects) effect.cleanup?.()
  assert.equal(unobserved, element)
  uiScope.useAvatarLibrary = prevLib

  // The global speculative budget is six frames, even with many visible rows.
  const releases = Array.from({ length: 12 }, (_, i) => uiScope.warmVisibleAvatar(`next-${i}`))
  assert.equal(releases.filter(Boolean).length, 6)
  assert.equal(uiScope.imageDecodeQueueStats().active, 3)
  assert.equal(uiScope.imageDecodeQueueStats().queued, 3)
  releases[0]()
  assert.equal(typeof uiScope.warmVisibleAvatar('newly-visible'), 'function')
  while (pendingImages.size) pendingImages.values().next().value.complete(false)
})

test('catalog revalidates an in-place overwrite of running frame 2 and media uses the index', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-running-frame-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = 'gallery/runner'
  const frame = join(root, id, 'running', 'frame-02.png')
  for (const state of ['idle', 'running']) {
    await mkdir(join(root, id, state), { recursive: true })
    await writeFile(join(root, id, state, 'frame-01.png'), 'frame one')
  }
  await writeFile(frame, 'old frame')
  const appearance = new SessionAppearance({}, {}, { avatarDirectory: root, bundledAvatarDirectory: '' })
  const { get } = await startAvatarServer(t, appearance)
  const before = await get('/api/kode/avatars')
  const oldUrl = (await before.json()).avatars[0].animations.running[1]
  const directory = join(root, id, 'running')
  const parent = await stat(directory, { bigint: true })
  await writeFile(frame, 'new frame')
  assert.equal((await stat(directory, { bigint: true })).mtimeNs, parent.mtimeNs)
  const after = await get('/api/kode/avatars', { headers: { 'if-none-match': before.headers.get('etag') } })
  assert.equal(after.status, 200)
  const url = (await after.json()).avatars[0].animations.running[1]
  assert.notEqual(url, oldUrl)
  t.mock.method(appearance, 'animationPaths', () => assert.fail('unexpected directory enumeration'))
  assert.equal(await appearance.imagePath(id, 'running', 2), await realpath(frame))
  assert.equal(await (await get(url)).text(), 'new frame')
})

test('sharp takes precedence over cwebp and a hot thumbnail survives removal from disk', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-thumb-sharp-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourcePath = join(root, 'source.png')
  await writeFile(sourcePath, makeSyntheticPng(256, 256))
  let sharpCalls = 0
  const sharp = () => {
    sharpCalls++
    const pipeline = {
      resize: () => pipeline,
      webp: () => pipeline,
      toFile: path => writeFile(path, 'test thumbnail'),
    }
    return pipeline
  }
  const options = {
    sourcePath, sourceInfo: await stat(sourcePath), mime: 'image/png', targetWidth: 80,
    cacheDir: join(root, 'thumbs'),
    tools: { sharp, cwebp: 'mock', execFile: () => assert.fail('external encoder invoked') },
  }
  const cold = await resolveOptimizedMedia(options)
  assert.equal(cold.mime, 'image/webp')
  assert.equal(cold.cacheHit, false)
  await unlink(cold.path)
  await unlink(sourcePath)
  const warm = await resolveOptimizedMedia(options)
  assert.equal(warm.cacheHit, true)
  assert.equal(warm.etag, cold.etag)
  assert.equal(warm.buffer.toString(), 'test thumbnail')
  assert.equal(sharpCalls, 1)
})

function mp4Box(type, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(header.length + body.length)
  header.write(type, 4)
  return Buffer.concat([header, body])
}

const tailMoovVideo = Buffer.concat([mp4Box('ftyp'), mp4Box('mdat', Buffer.alloc(128)), mp4Box('moov')])

test('video remux is generated once in the background and changes on source revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-remux-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'background.mp4')
  await writeFile(path, tailMoovVideo)
  const cacheDir = join(root, 'thumbs')
  await mkdir(cacheDir)
  const info = await stat(path, { bigint: true })
  const revision = [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
  const legacyKey = createHash('sha256').update(JSON.stringify(['proxy-v1', path, revision])).digest('hex')
  const legacy = join(cacheDir, `${legacyKey}.mp4`)
  await writeFile(legacy, 'old lossy proxy')
  let release
  const blocked = new Promise(resolve => { release = resolve })
  const invocations = []
  const exec = async (tool, args) => {
    invocations.push([tool, ...args.slice(0, -1)])
    await blocked
    // Equal-size output still improves startup when moov moves ahead of mdat.
    await writeFile(args.at(-1), Buffer.concat([tailMoovVideo.subarray(0, 8), tailMoovVideo.subarray(-8), tailMoovVideo.subarray(8, -8)]))
  }
  const cold = await resolveBackgroundVideo(path, cacheDir, exec)
  assert.equal(cold.path, path)
  assert.match(cold.version, /^source-/)
  assert.deepEqual(await resolveBackgroundVideo(path, cacheDir, exec), cold)
  release()
  async function ready() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const delivery = await resolveBackgroundVideo(path, cacheDir, exec)
      if (delivery.path !== path) return delivery
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('remux never became ready')
  }
  const proxy = await ready()
  assert.notEqual(proxy.path, legacy)
  assert.match(proxy.version, /^proxy-v2-copy-/)
  assert.deepEqual(invocations, [[
    'ffmpeg', '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
    '-f', 'mov', '-enable_drefs', '0', '-i', path,
    '-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart',
  ]])
  assert.deepEqual(await readFile(path), tailMoovVideo)
  await writeFile(path, Buffer.concat([tailMoovVideo, mp4Box('free')]))
  assert.equal((await resolveBackgroundVideo(path, cacheDir, exec)).path, path)
  assert.notEqual((await ready()).path, proxy.path)
  assert.equal(invocations.length, 2)
})

test('catalog gives remux bytes their own immutable URL and preserves the original Range identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-representation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const avatarDir = join(root, 'gallery', '01-hero')
  await mkdir(join(avatarDir, 'idle'), { recursive: true })
  await writeFile(join(avatarDir, 'idle', 'frame-01.png'), 'idle')
  const path = join(await realpath(avatarDir), 'background.mp4')
  await writeFile(path, tailMoovVideo)
  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
  })
  const { get } = await startAvatarServer(t, appearance)
  const catalog = async () => (await (await get('/api/kode/avatars')).json()).avatars[0].backgroundVideo
  const sourceUrl = await catalog()
  const remuxBytes = Buffer.concat([mp4Box('moov'), mp4Box('mdat', Buffer.alloc(32, 1))])
  const { cacheDir } = await appearance.mediaCacheLocation(path)
  await resolveBackgroundVideo(path, cacheDir, async (_command, args) => {
    await writeFile(args.at(-1), remuxBytes)
  }, new AbortController().signal)
  const remuxUrl = await catalog()
  assert.notEqual(remuxUrl, sourceUrl)
  assert.match(remuxUrl, /v=proxy-v2-copy-/)
  const source = await get(sourceUrl)
  const remux = await get(remuxUrl)
  const sourceTag = source.headers.get('etag')
  const remuxTag = remux.headers.get('etag')
  assert.notEqual(sourceTag, remuxTag)
  for (const [response, bytes] of [[source, tailMoovVideo], [remux, remuxBytes]]) {
    assert.equal(response.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  }
  const partial = await get(remuxUrl, { headers: { range: 'bytes=0-7', 'if-range': remuxTag } })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-range'), `bytes 0-7/${remuxBytes.length}`)
  assert.equal(partial.headers.get('etag'), remuxTag)
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), remuxBytes.subarray(0, 8))
  const staleRange = await get(remuxUrl, { headers: { range: 'bytes=0-7', 'if-range': sourceTag } })
  assert.equal(staleRange.status, 200)
  assert.deepEqual(Buffer.from(await staleRange.arrayBuffer()), remuxBytes)
  assert.equal((await get(remuxUrl, { headers: { 'if-none-match': remuxTag } })).status, 304)

  const cached = await resolveBackgroundVideo(path, cacheDir)
  await unlink(cached.path)
  for (const method of ['GET', 'HEAD']) {
    const redirect = await get(remuxUrl, { method, redirect: 'manual', headers: { range: 'bytes=0-7' } })
    assert.equal(redirect.status, 307)
    assert.equal(redirect.headers.get('cache-control'), 'no-store')
    assert.equal(redirect.headers.get('location'), sourceUrl)
    assert.equal(await redirect.text(), '')
  }
  const redirectedHead = await get(remuxUrl, { method: 'HEAD' })
  assert.equal(redirectedHead.status, 200)
  assert.equal(redirectedHead.headers.get('etag'), sourceTag)
  assert.equal(await redirectedHead.text(), '')
  const redirectedRange = await get(remuxUrl, { headers: { range: 'bytes=0-7' } })
  assert.equal(redirectedRange.status, 206)
  assert.equal(redirectedRange.headers.get('etag'), sourceTag)
  assert.deepEqual(Buffer.from(await redirectedRange.arrayBuffer()), tailMoovVideo.subarray(0, 8))
  const redirectedStaleRange = await get(remuxUrl, { headers: { range: 'bytes=0-7', 'if-range': remuxTag } })
  assert.equal(redirectedStaleRange.status, 200)
  assert.deepEqual(Buffer.from(await redirectedStaleRange.arrayBuffer()), tailMoovVideo)
  assert.equal(await catalog(), sourceUrl)
})

test('faststart without audio skips remux, while faststart with audio is eligible', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-layout-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cacheDir = join(root, 'thumbs')
  const silent = join(root, 'silent.mp4')
  const audio = join(root, 'audio.mp4')
  const track = handler => mp4Box('trak', mp4Box('mdia', mp4Box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from(handler)]))))
  const silentBytes = Buffer.concat([mp4Box('moov', track('vide')), mp4Box('mdat')])
  await writeFile(silent, silentBytes)
  await writeFile(audio, Buffer.concat([mp4Box('moov', Buffer.concat([track('vide'), track('soun')])), mp4Box('mdat')]))
  const signal = new AbortController().signal
  const calls = []
  const exec = async (_tool, args) => {
    calls.push(args[args.indexOf('-i') + 1])
    await writeFile(args.at(-1), silentBytes)
  }
  await resolveBackgroundVideo(silent, cacheDir, exec, signal)
  await resolveBackgroundVideo(audio, cacheDir, exec, signal)
  assert.deepEqual(calls, [audio])
})

test('MP4 box inspection safely skips truncated, terminal, oversized and over-budget layouts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-boxes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const terminalMedia = mp4Box('mdat', mp4Box('moov'))
  terminalMedia.writeUInt32BE(0)
  const extended = Buffer.alloc(16)
  extended.writeUInt32BE(1)
  extended.write('free', 4)
  extended.writeBigUInt64BE(0xffffffffffffffffn, 8)
  const cases = {
    'truncated-header': Buffer.concat([mp4Box('mdat'), Buffer.from([0, 0, 0, 8])]),
    'truncated-body': tailMoovVideo.subarray(0, -1),
    'size-zero': terminalMedia,
    'oversized-extended-box': Buffer.concat([extended, tailMoovVideo]),
    'box-budget': Buffer.concat([...Array(1024).fill(mp4Box('free')), tailMoovVideo]),
  }
  const cacheDir = join(root, 'thumbs')
  const signal = new AbortController().signal
  const invocations = []
  const exec = async (...args) => { invocations.push(args) }
  for (const [name, bytes] of Object.entries(cases)) {
    const path = join(root, `${name}.mp4`)
    await writeFile(path, bytes)
    // Await background completion so the invocation assertion covers the parser.
    assert.equal((await resolveBackgroundVideo(path, cacheDir, exec, signal)).path, path, name)
  }
  assert.deepEqual(invocations, [])
  assert.equal(existsSync(cacheDir), false)
})

test('deleted disk-only thumbnails regenerate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-thumb-disk-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourcePath = join(root, 'source.png')
  await writeFile(sourcePath, makeSyntheticPng(256, 256))
  let calls = 0
  const pipeline = {
    resize: () => pipeline,
    webp: () => pipeline,
    toFile: path => { calls++; return writeFile(path, Buffer.alloc(65 * 1024)) },
  }
  const options = { sourcePath, mime: 'image/png', targetWidth: 80, cacheDir: root, tools: { sharp: () => pipeline } }
  const first = await resolveOptimizedMedia(options)
  assert.equal(first.buffer, undefined)
  assert.equal((await resolveOptimizedMedia(options)).cacheHit, true)
  await unlink(first.path)
  const rebuilt = await resolveOptimizedMedia(options)
  assert.equal(rebuilt.cacheHit, false)
  assert.equal((await stat(rebuilt.path)).size, 65 * 1024)
  assert.equal(calls, 2)
})

test('media cache sweep prunes old files across formats and protects current and temporary files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-thumb-prune-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const old = join(root, 'a'.repeat(32) + '.webp')
  const current = join(root, 'b'.repeat(64) + '.mp4')
  const temporary = join(root, 'c'.repeat(64) + '.tmp.mp4')
  for (const path of [old, current, temporary]) await writeFile(path, 'cache')
  await utimes(old, 0, 0)
  await pruneMediaCache(root, { maxBytes: 5, maxEntries: 1, maxAge: 1000, protectedPath: current })
  await assert.rejects(stat(old), { code: 'ENOENT' })
  assert.equal((await stat(current)).size, 5)
  assert.equal((await stat(temporary)).size, 5)
})

test('video proxy larger than the source is discarded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-oversize-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'source.mp4')
  const cacheDir = join(root, 'thumbs')
  const size = tailMoovVideo.length
  await writeFile(path, tailMoovVideo)
  let output
  const exec = async (_tool, args) => {
    output = args.at(-1)
    await writeFile(output, Buffer.alloc(size + 1))
  }
  assert.equal((await resolveBackgroundVideo(path, cacheDir, exec)).path, path)
  for (let attempt = 0; attempt < 100; attempt++) {
    if (output && (await readdir(cacheDir)).length === 0) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(output)
  assert.deepEqual(await readdir(cacheDir), [])
  assert.equal((await resolveBackgroundVideo(path, cacheDir, exec)).path, path)
})

test('HTTP source video route caps open-ended Range to 4 MiB, hits no-remux cache across consecutive Range requests, and rechecks on source change', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-range-noremux-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const avatarDir = join(root, 'gallery', '01-hero')
  await mkdir(join(avatarDir, 'idle'), { recursive: true })
  await writeFile(join(avatarDir, 'idle', 'frame-01.png'), 'idle')

  const videTrack = mp4Box('trak', mp4Box('mdia', mp4Box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('vide')]))))
  const mdatPayload = Buffer.allocUnsafe(5 * 1024 * 1024)
  for (let i = 0; i < mdatPayload.length; i++) mdatPayload[i] = (i * 17 + (i >>> 10)) & 0xff
  const largeFaststartSilent = Buffer.concat([
    mp4Box('ftyp', Buffer.from('isom0000')),
    mp4Box('moov', videTrack),
    mp4Box('mdat', mdatPayload),
  ])
  const videoPath = join(avatarDir, 'background.mp4')
  await writeFile(videoPath, largeFaststartSilent)

  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
  })
  const { get } = await startAvatarServer(t, appearance)
  const currentVideoUrl = async () => (await (await get('/api/kode/avatars')).json()).avatars[0].backgroundVideo

  const sourceUrl = await currentVideoUrl()
  assert.match(sourceUrl, /v=source-/)

  const baseline = videoRemuxStats()

  // 1. First open-ended Range: bytes=0- scans MP4 boxes once and returns a 4 MiB 206 chunk.
  const first = await get(sourceUrl, { headers: { range: 'bytes=0-' } })
  assert.equal(first.status, 206)
  assert.equal(Number(first.headers.get('content-length')), MAX_OPEN_RANGE_BYTES)
  assert.equal(first.headers.get('content-range'), `bytes 0-${MAX_OPEN_RANGE_BYTES - 1}/${largeFaststartSilent.length}`)
  const firstBytes = Buffer.from(await first.arrayBuffer())
  assert.equal(firstBytes.length, MAX_OPEN_RANGE_BYTES)
  assert.equal(firstBytes.compare(largeFaststartSilent.subarray(0, MAX_OPEN_RANGE_BYTES)), 0)
  const afterFirst = videoRemuxStats()
  assert.equal(afterFirst.boxScans - baseline.boxScans, 1)

  // 2. Continuation Range: bytes=4194304- returns remaining tail and hits no-remux memory cache (0 new MP4 box scans).
  const second = await get(sourceUrl, {
    headers: { range: `bytes=${MAX_OPEN_RANGE_BYTES}-`, 'if-range': first.headers.get('etag') },
  })
  assert.equal(second.status, 206)
  const tailLength = largeFaststartSilent.length - MAX_OPEN_RANGE_BYTES
  assert.equal(Number(second.headers.get('content-length')), tailLength)
  assert.equal(second.headers.get('content-range'), `bytes ${MAX_OPEN_RANGE_BYTES}-${largeFaststartSilent.length - 1}/${largeFaststartSilent.length}`)
  const secondBytes = Buffer.from(await second.arrayBuffer())
  assert.equal(Buffer.concat([firstBytes, secondBytes]).compare(largeFaststartSilent), 0)
  const afterSecond = videoRemuxStats()
  assert.equal(afterSecond.boxScans, afterFirst.boxScans, 'continuation Range must not rescan MP4 boxes')
  assert.equal(afterSecond.noRemuxHits, afterFirst.noRemuxHits + 1)

  // 3. Explicit bounded Range: bytes=0-1023 returns 1024 bytes as-is and also hits no-remux memory cache.
  const bounded = await get(sourceUrl, { headers: { range: 'bytes=0-1023' } })
  assert.equal(bounded.status, 206)
  assert.equal(Number(bounded.headers.get('content-length')), 1024)
  assert.equal(bounded.headers.get('content-range'), `bytes 0-1023/${largeFaststartSilent.length}`)
  assert.equal(Buffer.from(await bounded.arrayBuffer()).compare(largeFaststartSilent.subarray(0, 1024)), 0)
  const afterBounded = videoRemuxStats()
  assert.equal(afterBounded.boxScans, afterFirst.boxScans, 'bounded Range must not rescan MP4 boxes')
  assert.equal(afterBounded.noRemuxHits, afterSecond.noRemuxHits + 1)

  // 4. Modifying the source video on disk invalidates the cached decision and triggers a fresh MP4 box scan.
  const updatedFaststartSilent = Buffer.concat([largeFaststartSilent, mp4Box('free', Buffer.alloc(32))])
  await writeFile(videoPath, updatedFaststartSilent)
  await utimes(videoPath, new Date(), new Date(Date.now() + 5000))
  const updatedUrl = await currentVideoUrl()
  assert.notEqual(updatedUrl, sourceUrl)
  assert.match(updatedUrl, /v=source-/)

  const rescanned = await get(updatedUrl, { headers: { range: 'bytes=0-1023' } })
  assert.equal(rescanned.status, 206)
  assert.equal(videoRemuxStats().boxScans, afterBounded.boxScans + 1, 'modified source triggers automatic MP4 box recheck')

  const cachedAfterUpdate = await get(updatedUrl, { headers: { range: 'bytes=1024-2047' } })
  assert.equal(cachedAfterUpdate.status, 206)
  assert.equal(videoRemuxStats().boxScans, afterBounded.boxScans + 1, 'subsequent Range on new revision hits cache again')
})
