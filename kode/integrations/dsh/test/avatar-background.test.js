/** Tests for decoupled background WebP thumbnail queue, bounded concurrency, in-flight dedup, cache-hit fast path, and video Range/ETag streaming. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { SessionAppearance, registerAvatarApi } from '../src/session-appearance.js'
import {
  DEFAULT_BACKGROUND_THUMB_CONCURRENCY,
  DEFAULT_THUMB_CONCURRENCY,
  detectImageFormatAndSize,
  isBackgroundThumbRequest,
  prewarmBackgroundVideos,
  resolveBackgroundVideo,
  resolveOptimizedMedia,
  streamBackgroundVideo,
  thumbQueueStats,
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
