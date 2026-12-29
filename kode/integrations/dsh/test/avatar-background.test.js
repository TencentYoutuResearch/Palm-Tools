/** Tests for decoupled background WebP thumbnail queue, bounded concurrency, in-flight dedup, cache-hit fast path, and video Range/ETag streaming. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { SessionAppearance, registerAvatarApi } from '../src/session-appearance.js'
import {
  DEFAULT_BACKGROUND_THUMB_CONCURRENCY,
  DEFAULT_THUMB_CONCURRENCY,
  MAX_NO_VIDEO_REMUX_CACHE,
  MAX_OPEN_RANGE_BYTES,
  detectImageFormatAndSize,
  isBackgroundThumbRequest,
  prewarmBackgroundVideos,
  resolveBackgroundVideo,
  resolveOptimizedMedia,
  streamBackgroundVideo,
  thumbQueueStats,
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

function makeSyntheticPng(width, height, seed = 0) {
  const stride = width * 4 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 4
      raw[px] = (x * 17 + y * 31 + seed) & 0xff
      raw[px + 1] = (x * 43 + y * 13 + seed * 3) & 0xff
      raw[px + 2] = ((x ^ y) * 29 + seed * 7) & 0xff
      raw[px + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makeSyntheticWebp(width, height) {
  const buf = Buffer.alloc(38)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(buf.length - 8, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8X', 12, 'ascii')
  buf.writeUInt32LE(10, 16)
  const wMinus1 = Math.max(0, width - 1)
  const hMinus1 = Math.max(0, height - 1)
  buf[24] = wMinus1 & 0xff
  buf[25] = (wMinus1 >> 8) & 0xff
  buf[26] = (wMinus1 >> 16) & 0xff
  buf[27] = hMinus1 & 0xff
  buf[28] = (hMinus1 >> 8) & 0xff
  buf[29] = (hMinus1 >> 16) & 0xff
  return buf
}

function createDeferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

async function waitForCondition(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms: ${JSON.stringify(thumbQueueStats())}`)
    }
    await new Promise(resolve => setImmediate(resolve))
  }
}

async function startHttpServer(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, get: (path, options) => fetch(`${base}${path}`, options) }
}

test('isBackgroundThumbRequest classifies explicit kind and 640px+ backgrounds without promoting avatar frames or 480px banners', () => {
  assert.equal(isBackgroundThumbRequest({ kind: 'background', sourcePath: '/a/custom.png', targetWidth: 320 }), true)
  assert.equal(isBackgroundThumbRequest({ kind: 'avatar', sourcePath: '/a/background.png', targetWidth: 640 }), false)
  assert.equal(isBackgroundThumbRequest({ kind: 'banner', sourcePath: '/a/background.png', targetWidth: 640 }), false)

  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/background.png', targetWidth: 640 }), true)
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/background.jpg', targetWidth: 960 }), true)
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/wallpaper.png', targetWidth: 640 }), true)

  // 160px/320px avatars and 480px banners (including banner fallback to background.png) stay in ordinary queue.
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/idle/frame-01.png', targetWidth: 160, firstFrame: true }), false)
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/running/frame-02.png', targetWidth: 640, firstFrame: false }), false)
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/banner.png', targetWidth: 480 }), false)
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/banner.png', targetWidth: 640 }), false)
  assert.equal(isBackgroundThumbRequest({ sourcePath: '/a/gallery/hero/background.png', targetWidth: 480 }), false)
})

test('6 avatar cache misses saturating ordinary queue do not delay 640px background WebP generation (HTTP & direct)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bg-priority-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cacheDir = join(root, '.cache', 'media-thumbs')

  const avatarPng = makeSyntheticPng(512, 512, 1)
  const bgPng = makeSyntheticPng(1280, 720, 2)

  for (let i = 1; i <= 6; i++) {
    const dir = join(root, 'gallery', `0${i}-bot`, 'idle')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'frame-01.png'), makeSyntheticPng(512, 512, i))
  }
  const heroDir = join(root, 'gallery', '01-bot')
  await writeFile(join(heroDir, 'background.png'), bgPng)
  const extraBgPath = join(root, 'direct-scene.png')
  await writeFile(extraBgPath, makeSyntheticPng(1280, 720, 99))

  const avatarGate = createDeferred()
  let activeAvatarExecs = 0
  let peakAvatarExecs = 0
  let activeBgExecs = 0
  let peakBgExecs = 0
  const finishedOrder = []

  const mockTools = {
    cwebp: 'mock-cwebp',
    sips: null,
    async execFile(_bin, args) {
      const outIndex = args.indexOf('-o')
      const outPath = args[outIndex + 1]
      const srcPath = args[outIndex - 1]
      const resizeIndex = args.indexOf('-resize')
      const outW = resizeIndex >= 0 ? Number(args[resizeIndex + 1]) : 640
      const outH = resizeIndex >= 0 ? Number(args[resizeIndex + 2]) : 360
      const isBg = outW >= 640 || basename(srcPath).startsWith('background.') || basename(srcPath) === 'direct-scene.png'

      if (isBg) {
        activeBgExecs += 1
        peakBgExecs = Math.max(peakBgExecs, activeBgExecs)
        try {
          await writeFile(outPath, makeSyntheticWebp(outW, outH))
          finishedOrder.push(`bg:${basename(srcPath)}`)
        } finally {
          activeBgExecs -= 1
        }
      } else {
        activeAvatarExecs += 1
        peakAvatarExecs = Math.max(peakAvatarExecs, activeAvatarExecs)
        try {
          await avatarGate.promise
          await writeFile(outPath, makeSyntheticWebp(outW, outH))
          finishedOrder.push(`avatar:${basename(srcPath)}`)
        } finally {
          activeAvatarExecs -= 1
        }
      }
    },
  }

  const appearance = new SessionAppearance({}, { list: () => [] }, {
    avatarDirectory: root,
    bundledAvatarDirectory: '',
    thumbCacheDirectory: cacheDir,
    thumbTools: mockTools,
  })
  let route
  registerAvatarApi({ webServer: { register(value) { route = value; return () => {} } } }, appearance)
  const { get } = await startHttpServer(t, (req, res) => route.handler(req, res, { principal: { kind: 'owner' } }))

  const avatars = await appearance.gallery()
  assert.equal(avatars.length, 6)

  // Fire 6 concurrent avatar frame=1 (firstFrame=true) cache misses to completely saturate the ordinary queue.
  const avatarPromises = avatars.map(row => get(row.url))
  await waitForCondition(() => activeAvatarExecs === DEFAULT_THUMB_CONCURRENCY && thumbQueueStats().avatar.queued === 2)

  assert.equal(thumbQueueStats().avatar.active, 4)
  assert.equal(thumbQueueStats().avatar.queued, 2)
  assert.equal(thumbQueueStats().background.active, 0)
  assert.equal(finishedOrder.length, 0, 'none of the 6 avatar jobs have completed yet')

  // While all 6 avatar jobs are blocked, fire both an HTTP 640px background request and a direct kind="background" request.
  const hero = avatars.find(row => row.id === 'gallery/01-bot')
  const [bgRes, directBg] = await Promise.all([
    get(hero.background),
    resolveOptimizedMedia({
      sourcePath: extraBgPath,
      mime: 'image/png',
      targetWidth: 640,
      kind: 'background',
      cacheDir,
      tools: mockTools,
    }),
  ])

  // Both background thumbnails MUST finish immediately before avatarGate is released!
  assert.equal(bgRes.status, 200)
  assert.equal(bgRes.headers.get('content-type'), 'image/webp')
  const bgBytes = Buffer.from(await bgRes.arrayBuffer())
  assert.equal(bgBytes.toString('ascii', 8, 12), 'WEBP')
  assert.equal(directBg.downsampled, true)
  assert.equal(directBg.cacheHit, false)
  assert.equal(directBg.mime, 'image/webp')
  const cachedDims = await detectImageFormatAndSize(directBg.path)
  assert.deepEqual(cachedDims, { format: 'webp', width: 640, height: 360 })

  assert.deepEqual(
    finishedOrder.every(item => item.startsWith('bg:')),
    true,
    `background jobs finished ahead of all 6 blocked avatars: ${JSON.stringify(finishedOrder)}`,
  )
  assert.equal(finishedOrder.length, 2)
  assert.equal(thumbQueueStats().avatar.active, 4, '4 avatars still occupying ordinary slots')
  assert.equal(thumbQueueStats().avatar.queued, 2, '2 avatars still queued in ordinary queue')

  // Now release the 6 avatar jobs and confirm all complete with bounded concurrency <= 4.
  avatarGate.resolve()
  const avatarResponses = await Promise.all(avatarPromises)
  for (const res of avatarResponses) {
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'image/webp')
  }
  assert.equal(peakAvatarExecs, DEFAULT_THUMB_CONCURRENCY, 'ordinary avatar concurrency never exceeded 4')
  assert.ok(peakBgExecs <= DEFAULT_BACKGROUND_THUMB_CONCURRENCY, 'background concurrency stayed bounded')
  assert.equal(avatarPng.length > 0, true)
  assert.deepEqual(thumbQueueStats(), {
    inflight: 0,
    avatar: { active: 0, queued: 0, priorityQueued: 0, normalQueued: 0 },
    background: { active: 0, queued: 0, priorityQueued: 0, normalQueued: 0 },
  })
})

test('background queue enforces bounded concurrency, coalesces same-key in-flight requests, and serves cache hits with zero queueing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bg-dedup-cap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cacheDir = join(root, '.cache', 'thumbs')
  await mkdir(root, { recursive: true })

  const bgPaths = []
  for (let i = 0; i < 4; i++) {
    const p = join(root, `bg-${i}.png`)
    await writeFile(p, makeSyntheticPng(1280, 720, 10 + i))
    bgPaths.push(p)
  }
  const warmBgPath = join(root, 'bg-warm.png')
  const warmAvatarPath = join(root, 'frame-01.png')
  await writeFile(warmBgPath, makeSyntheticPng(1280, 720, 50))
  await writeFile(warmAvatarPath, makeSyntheticPng(512, 512, 60))

  const coldAvatarPaths = []
  for (let i = 0; i < DEFAULT_THUMB_CONCURRENCY + 1; i++) {
    const p = join(root, `cold-avatar-${i}.png`)
    await writeFile(p, makeSyntheticPng(512, 512, 70 + i))
    coldAvatarPaths.push(p)
  }

  let blockBg = false
  let blockAvatar = false
  const bgGates = []
  const avatarGate = createDeferred()
  let activeBg = 0
  let peakBg = 0
  const execCountBySource = new Map()

  const tools = {
    cwebp: 'mock-cwebp',
    sips: null,
    async execFile(_bin, args) {
      const outIndex = args.indexOf('-o')
      const outPath = args[outIndex + 1]
      const srcPath = args[outIndex - 1]
      const resizeIndex = args.indexOf('-resize')
      const outW = resizeIndex >= 0 ? Number(args[resizeIndex + 1]) : 640
      const outH = resizeIndex >= 0 ? Number(args[resizeIndex + 2]) : 360
      execCountBySource.set(srcPath, (execCountBySource.get(srcPath) ?? 0) + 1)

      if (outW >= 640) {
        activeBg += 1
        peakBg = Math.max(peakBg, activeBg)
        try {
          if (blockBg) {
            const gate = createDeferred()
            bgGates.push(gate)
            await gate.promise
          }
          await writeFile(outPath, makeSyntheticWebp(outW, outH))
        } finally {
          activeBg -= 1
        }
      } else {
        if (blockAvatar) await avatarGate.promise
        await writeFile(outPath, makeSyntheticWebp(outW, outH))
      }
    },
  }

  // 1. Pre-warm one cached background and one cached avatar.
  const warmBgFirst = await resolveOptimizedMedia({
    sourcePath: warmBgPath,
    mime: 'image/png',
    targetWidth: 640,
    kind: 'background',
    cacheDir,
    tools,
  })
  const warmAvatarFirst = await resolveOptimizedMedia({
    sourcePath: warmAvatarPath,
    mime: 'image/png',
    targetWidth: 160,
    firstFrame: true,
    cacheDir,
    tools,
  })
  assert.equal(warmBgFirst.cacheHit, false)
  assert.equal(warmAvatarFirst.cacheHit, false)

  // 2. Same-key in-flight dedup + bounded background concurrency (cap = 2):
  //    Fire 5 concurrent requests for bgPaths[0] (must coalesce into 1 slot & 1 exec),
  //    plus 1 request each for bgPaths[1], bgPaths[2], bgPaths[3] (total 4 distinct background jobs -> 2 active, 2 queued).
  blockBg = true
  blockAvatar = true

  const dedupBatch = Array.from({ length: 5 }, () => resolveOptimizedMedia({
    sourcePath: bgPaths[0],
    mime: 'image/png',
    targetWidth: 640,
    kind: 'background',
    cacheDir,
    tools,
  }))
  const distinctBgs = [bgPaths[1], bgPaths[2], bgPaths[3]].map(sourcePath => resolveOptimizedMedia({
    sourcePath,
    mime: 'image/png',
    targetWidth: 640,
    kind: 'background',
    cacheDir,
    tools,
  }))
  const coldAvatars = coldAvatarPaths.map(sourcePath => resolveOptimizedMedia({
    sourcePath,
    mime: 'image/png',
    targetWidth: 160,
    kind: 'avatar',
    cacheDir,
    tools,
  }))

  await waitForCondition(() => activeBg === DEFAULT_BACKGROUND_THUMB_CONCURRENCY
    && thumbQueueStats().background.queued === 2
    && thumbQueueStats().avatar.active === DEFAULT_THUMB_CONCURRENCY
    && thumbQueueStats().avatar.queued === 1)

  assert.equal(peakBg, DEFAULT_BACKGROUND_THUMB_CONCURRENCY, 'background concurrency capped at 2')
  assert.equal(execCountBySource.get(bgPaths[0]), 1, '5 concurrent same-key misses spawned only 1 encoder job')
  const distinctStartedCount = [bgPaths[1], bgPaths[2], bgPaths[3]]
    .reduce((sum, p) => sum + (execCountBySource.get(p) ?? 0), 0)
  assert.equal(distinctStartedCount, 1, 'another distinct background immediately took the 2nd background slot while the remaining 2 queued')
  assert.equal(thumbQueueStats().inflight, 4 + coldAvatarPaths.length, '4 distinct backgrounds + 5 distinct avatars tracked in-flight')

  // 3. Cache-hit zero-queuing while BOTH background and avatar pools are 100% saturated and blocked!
  const [warmBgHit, warmAvatarHit] = await Promise.all([
    resolveOptimizedMedia({
      sourcePath: warmBgPath,
      mime: 'image/png',
      targetWidth: 640,
      kind: 'background',
      cacheDir,
      tools,
    }),
    resolveOptimizedMedia({
      sourcePath: warmAvatarPath,
      mime: 'image/png',
      targetWidth: 160,
      firstFrame: true,
      cacheDir,
      tools,
    }),
  ])
  assert.equal(warmBgHit.cacheHit, true, 'cached background returns immediately without queueing behind saturated background pool')
  assert.equal(warmBgHit.etag, warmBgFirst.etag)
  assert.equal(warmAvatarHit.cacheHit, true, 'cached avatar returns immediately without queueing behind saturated avatar pool')
  assert.equal(warmAvatarHit.etag, warmAvatarFirst.etag)
  assert.equal(execCountBySource.get(warmBgPath), 1, 'cache hit did not re-invoke encoder')
  assert.equal(execCountBySource.get(warmAvatarPath), 1, 'cache hit did not re-invoke encoder')

  // 4. Release background gates in waves and verify peak concurrency never exceeds 2.
  while (bgGates.length < 4) {
    const nextGate = bgGates.find(g => !g._released)
    if (nextGate) {
      nextGate._released = true
      nextGate.resolve()
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  for (const gate of bgGates) gate.resolve()
  avatarGate.resolve()

  const dedupResults = await Promise.all(dedupBatch)
  await Promise.all([...distinctBgs, ...coldAvatars])

  assert.equal(peakBg, DEFAULT_BACKGROUND_THUMB_CONCURRENCY, 'peak background concurrency never exceeded 2 across drain')
  assert.equal(execCountBySource.get(bgPaths[0]), 1, 'same-key in-flight dedup ran encoder exactly once')
  for (const item of dedupResults) {
    assert.equal(item.path, dedupResults[0].path)
    assert.equal(item.etag, dedupResults[0].etag)
    assert.equal(item.downsampled, true)
  }
  assert.deepEqual(thumbQueueStats(), {
    inflight: 0,
    avatar: { active: 0, queued: 0, priorityQueued: 0, normalQueued: 0 },
    background: { active: 0, queued: 0, priorityQueued: 0, normalQueued: 0 },
  })
})

test('streamBackgroundVideo preserves HTTP Range (206/416), ETag/304, HEAD, and Cache-Control even while thumbnail queue is busy', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bg-video-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const videoPath = join(root, 'background.mp4')
  const payload = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom0123456789ABCDEF')])
  await writeFile(videoPath, payload)

  const { get } = await startHttpServer(t, (req, res) => {
    void streamBackgroundVideo(req, res, videoPath)
  })

  // 1. Versioned full GET -> 200 + immutable cache-control + ETag + full body.
  const fullVersioned = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28')
  assert.equal(fullVersioned.status, 200)
  assert.equal(fullVersioned.headers.get('content-type'), 'video/mp4')
  assert.equal(fullVersioned.headers.get('accept-ranges'), 'bytes')
  assert.equal(fullVersioned.headers.get('cache-control'), 'private, max-age=31536000, immutable')
  const etag = fullVersioned.headers.get('etag')
  assert.ok(etag)
  assert.deepEqual(Buffer.from(await fullVersioned.arrayBuffer()), payload)

  // 2. Unversioned full GET -> private, no-cache + same ETag; If-None-Match -> 304.
  const fullUnversioned = await get('/api/kode/avatars/background?avatar=hero&variant=video')
  assert.equal(fullUnversioned.status, 200)
  assert.equal(fullUnversioned.headers.get('cache-control'), 'private, no-cache')
  assert.equal(fullUnversioned.headers.get('etag'), etag)

  const notModified = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', {
    headers: { 'if-none-match': etag },
  })
  assert.equal(notModified.status, 304)
  assert.equal(notModified.headers.get('etag'), etag)
  assert.equal(await notModified.text(), '')

  // 3. Explicit byte range (even when If-None-Match is also sent) -> 206 Partial Content.
  const partial = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', {
    headers: { range: 'bytes=4-11', 'if-none-match': etag },
  })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-range'), `bytes 4-11/${payload.length}`)
  assert.equal(Number(partial.headers.get('content-length')), 8)
  assert.equal(await partial.text(), 'ftypisom')

  // 4. Open-ended range & suffix range.
  const openEnded = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', {
    headers: { range: 'bytes=22-' },
  })
  assert.equal(openEnded.status, 206)
  assert.equal(openEnded.headers.get('content-range'), `bytes 22-${payload.length - 1}/${payload.length}`)
  assert.equal(await openEnded.text(), 'ABCDEF')

  const suffix = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', {
    headers: { range: 'bytes=-6' },
  })
  assert.equal(suffix.status, 206)
  assert.equal(suffix.headers.get('content-range'), `bytes ${payload.length - 6}-${payload.length - 1}/${payload.length}`)
  assert.equal(await suffix.text(), 'ABCDEF')

  // 5. Unsatisfiable range -> 416.
  const invalidRange = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', {
    headers: { range: 'bytes=999-1200' },
  })
  assert.equal(invalidRange.status, 416)
  assert.equal(invalidRange.headers.get('content-range'), `bytes */${payload.length}`)

  // 6. HEAD request (full and ranged).
  const headFull = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', { method: 'HEAD' })
  assert.equal(headFull.status, 200)
  assert.equal(Number(headFull.headers.get('content-length')), payload.length)
  assert.equal(await headFull.text(), '')

  const headRange = await get('/api/kode/avatars/background?avatar=hero&variant=video&v=123-28', {
    method: 'HEAD',
    headers: { range: 'bytes=0-3' },
  })
  assert.equal(headRange.status, 206)
  assert.equal(Number(headRange.headers.get('content-length')), 4)
  assert.equal(headRange.headers.get('content-range'), `bytes 0-3/${payload.length}`)
})

test('interactive video requests cancel an unrelated idle remux', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-video-prewarm-'))
  const path = join(root, 'background.mp4')
  const interactive = join(root, 'small.mp4')
  const stop = new AbortController()
  let enter
  const started = new Promise(resolve => { enter = resolve })
  const exec = async (_command, _args, { signal }) => {
    enter(signal)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }
  try {
    await writeFile(path, Buffer.concat([
      Buffer.from([0, 0, 0, 8]), Buffer.from('mdat'),
      Buffer.from([0, 0, 0, 8]), Buffer.from('moov'),
    ]))
    await writeFile(interactive, Buffer.alloc(1))
    const warm = prewarmBackgroundVideos([{ path, cacheDir: join(root, 'cache') }], stop.signal, exec)
    const signal = await started
    assert.equal(signal.aborted, false)
    assert.equal((await resolveBackgroundVideo(interactive, join(root, 'cache'))).path, interactive)
    assert.equal(signal.aborted, true)
    stop.abort()
    await assert.rejects(warm, { name: 'AbortError' })
  } finally {
    stop.abort()
    await rm(root, { recursive: true, force: true })
  }
})

function buildMp4Box(type, body = Buffer.alloc(0)) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(header.length + body.length)
  header.write(type, 4, 4, 'latin1')
  return Buffer.concat([header, body])
}

function buildTrackBox(handler) {
  return buildMp4Box('trak', buildMp4Box('mdia', buildMp4Box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from(handler, 'latin1')]))))
}

test('streamBackgroundVideo caps open-ended Range to 4 MiB chunks, serves continuation tail, and preserves explicit bounded ranges', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-bg-video-large-range-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const videoPath = join(root, 'background.mp4')
  const totalSize = 6 * 1024 * 1024
  const payload = Buffer.allocUnsafe(totalSize)
  payload.writeUInt32BE(24, 0)
  payload.write('ftypisom0123456789ABCDEF', 4, 'ascii')
  for (let i = 28; i < totalSize; i++) {
    payload[i] = (i * 31 + (i >>> 12)) & 0xff
  }
  await writeFile(videoPath, payload)

  const { get } = await startHttpServer(t, (req, res) => {
    void streamBackgroundVideo(req, res, videoPath)
  })
  const url = '/api/kode/avatars/background?avatar=hero&variant=video&v=source-large'

  // 1. Open-ended Range: bytes=0- returns 206 capped at MAX_OPEN_RANGE_BYTES (4 MiB).
  const firstChunkRes = await get(url, { headers: { range: 'bytes=0-' } })
  assert.equal(firstChunkRes.status, 206)
  assert.equal(Number(firstChunkRes.headers.get('content-length')), MAX_OPEN_RANGE_BYTES)
  assert.equal(firstChunkRes.headers.get('content-range'), `bytes 0-${MAX_OPEN_RANGE_BYTES - 1}/${totalSize}`)
  const etag = firstChunkRes.headers.get('etag')
  assert.ok(etag)
  const firstChunk = Buffer.from(await firstChunkRes.arrayBuffer())
  assert.equal(firstChunk.length, MAX_OPEN_RANGE_BYTES)
  assert.equal(firstChunk.compare(payload.subarray(0, MAX_OPEN_RANGE_BYTES)), 0)

  // 2. Open-ended continuation Range: bytes=4194304- returns remaining 2 MiB tail.
  const tailChunkRes = await get(url, {
    headers: { range: `bytes=${MAX_OPEN_RANGE_BYTES}-`, 'if-range': etag },
  })
  assert.equal(tailChunkRes.status, 206)
  const expectedTailBytes = totalSize - MAX_OPEN_RANGE_BYTES
  assert.equal(Number(tailChunkRes.headers.get('content-length')), expectedTailBytes)
  assert.equal(tailChunkRes.headers.get('content-range'), `bytes ${MAX_OPEN_RANGE_BYTES}-${totalSize - 1}/${totalSize}`)
  const tailChunk = Buffer.from(await tailChunkRes.arrayBuffer())
  assert.equal(tailChunk.length, expectedTailBytes)
  assert.equal(Buffer.concat([firstChunk, tailChunk]).compare(payload), 0)

  // 3. Open-ended mid-file seek Range: bytes=1048576- returns a 4 MiB window from start.
  const seekStart = 1024 * 1024
  const seekEnd = seekStart + MAX_OPEN_RANGE_BYTES - 1
  const midOpenRes = await get(url, { headers: { range: `bytes=${seekStart}-` } })
  assert.equal(midOpenRes.status, 206)
  assert.equal(Number(midOpenRes.headers.get('content-length')), MAX_OPEN_RANGE_BYTES)
  assert.equal(midOpenRes.headers.get('content-range'), `bytes ${seekStart}-${seekEnd}/${totalSize}`)
  assert.equal(Buffer.from(await midOpenRes.arrayBuffer()).compare(payload.subarray(seekStart, seekEnd + 1)), 0)

  // 4. Explicit bounded Range: bytes=0-1023 returns exact 1024 bytes unmodified.
  const boundedSmallRes = await get(url, { headers: { range: 'bytes=0-1023' } })
  assert.equal(boundedSmallRes.status, 206)
  assert.equal(Number(boundedSmallRes.headers.get('content-length')), 1024)
  assert.equal(boundedSmallRes.headers.get('content-range'), `bytes 0-1023/${totalSize}`)
  assert.equal(Buffer.from(await boundedSmallRes.arrayBuffer()).compare(payload.subarray(0, 1024)), 0)

  // 5. Explicit bounded Range > 4 MiB (bytes=100-5000000) is NOT truncated to 4 MiB.
  const boundedLargeRes = await get(url, { headers: { range: 'bytes=100-5000000' } })
  assert.equal(boundedLargeRes.status, 206)
  assert.equal(Number(boundedLargeRes.headers.get('content-length')), 5000000 - 100 + 1)
  assert.equal(boundedLargeRes.headers.get('content-range'), `bytes 100-5000000/${totalSize}`)
  assert.equal(Buffer.from(await boundedLargeRes.arrayBuffer()).compare(payload.subarray(100, 5000001)), 0)

  // 6. Explicit bounded Range exceeding size - 1 clamps only to size - 1.
  const boundedClampRes = await get(url, { headers: { range: 'bytes=6000000-9999999' } })
  assert.equal(boundedClampRes.status, 206)
  assert.equal(boundedClampRes.headers.get('content-range'), `bytes 6000000-${totalSize - 1}/${totalSize}`)
  assert.equal(Buffer.from(await boundedClampRes.arrayBuffer()).compare(payload.subarray(6000000)), 0)

  // 7. HEAD with open-ended Range reports the 4 MiB chunk headers without body.
  const headOpen = await get(url, { method: 'HEAD', headers: { range: 'bytes=0-' } })
  assert.equal(headOpen.status, 206)
  assert.equal(Number(headOpen.headers.get('content-length')), MAX_OPEN_RANGE_BYTES)
  assert.equal(headOpen.headers.get('content-range'), `bytes 0-${MAX_OPEN_RANGE_BYTES - 1}/${totalSize}`)
  assert.equal(await headOpen.text(), '')
})

test('resolveBackgroundVideo caches needsVideoRemux === false with 256-entry LRU bound and re-inspects when source changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-no-remux-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cacheDir = join(root, 'cache')
  const videoPath = join(root, 'silent-faststart.mp4')
  const silentFaststart = Buffer.concat([
    buildMp4Box('ftyp', Buffer.from('isom0000', 'ascii')),
    buildMp4Box('moov', buildTrackBox('vide')),
    buildMp4Box('mdat', Buffer.alloc(64, 7)),
  ])
  await writeFile(videoPath, silentFaststart)

  const remuxCalls = []
  const exec = async (_tool, args) => {
    remuxCalls.push(args[args.indexOf('-i') + 1])
    await writeFile(args.at(-1), silentFaststart)
  }

  const before = videoRemuxStats()
  // Concurrent cold burst coalesces into a single MP4 box scan.
  const burst = await Promise.all(Array.from({ length: 4 }, () => resolveBackgroundVideo(videoPath, cacheDir, exec)))
  for (const res of burst) {
    assert.equal(res.path, videoPath)
    assert.match(res.version, /^source-/)
  }
  const afterCold = videoRemuxStats()
  assert.equal(afterCold.boxScans - before.boxScans, 1, 'concurrent cold requests scan MP4 boxes only once')
  assert.equal(remuxCalls.length, 0)

  // Follow-up calls hit in-memory no-remux cache with zero additional box scans.
  for (let i = 0; i < 5; i++) {
    const hit = await resolveBackgroundVideo(videoPath, cacheDir, exec)
    assert.equal(hit.version, burst[0].version)
  }
  const afterHits = videoRemuxStats()
  assert.equal(afterHits.boxScans, afterCold.boxScans, 'cached no-remux entries skip MP4 box scanning')
  assert.equal(afterHits.noRemuxHits - afterCold.noRemuxHits, 5)

  // Same-size mtime change invalidates the cached decision and triggers a fresh MP4 box scan.
  await utimes(videoPath, new Date(), new Date(Date.now() + 10_000))
  const afterTouch = await resolveBackgroundVideo(videoPath, cacheDir, exec)
  assert.notEqual(afterTouch.version, burst[0].version)
  assert.equal(videoRemuxStats().boxScans, afterHits.boxScans + 1, 'mtime change invalidates cache and rescans once')
  await resolveBackgroundVideo(videoPath, cacheDir, exec)
  assert.equal(videoRemuxStats().boxScans, afterHits.boxScans + 1, 'new revision is cached after rescan')

  // Replacing the file with an audio-bearing MP4 invalidates no-remux cache and triggers remuxing.
  const withAudio = Buffer.concat([
    buildMp4Box('ftyp', Buffer.from('isom0000', 'ascii')),
    buildMp4Box('moov', Buffer.concat([buildTrackBox('vide'), buildTrackBox('soun')])),
    buildMp4Box('mdat', Buffer.alloc(64, 9)),
  ])
  await writeFile(videoPath, withAudio)
  await resolveBackgroundVideo(videoPath, cacheDir, exec, new AbortController().signal)
  assert.deepEqual(remuxCalls, [videoPath])

  // Verify LRU cap at MAX_NO_VIDEO_REMUX_CACHE (256) entries.
  const hotPath = join(root, 'lru-0.mp4')
  for (let i = 0; i < MAX_NO_VIDEO_REMUX_CACHE + 6; i++) {
    const candidate = join(root, `lru-${i}.mp4`)
    await writeFile(candidate, silentFaststart)
    await resolveBackgroundVideo(candidate, cacheDir, exec)
    if (i === 100) {
      // Touch lru-0 so lru-1 becomes the oldest entry evicted first.
      await resolveBackgroundVideo(hotPath, cacheDir, exec)
    }
  }
  assert.equal(videoRemuxStats().noRemuxEntries, MAX_NO_VIDEO_REMUX_CACHE)
  const scansBeforeLruCheck = videoRemuxStats().boxScans
  await resolveBackgroundVideo(hotPath, cacheDir, exec)
  assert.equal(videoRemuxStats().boxScans, scansBeforeLruCheck, 'recently hit entry stays in bounded LRU cache')
  await resolveBackgroundVideo(join(root, 'lru-1.mp4'), cacheDir, exec)
  assert.equal(videoRemuxStats().boxScans, scansBeforeLruCheck + 1, 'evicted oldest entry rescans on next access')
})
