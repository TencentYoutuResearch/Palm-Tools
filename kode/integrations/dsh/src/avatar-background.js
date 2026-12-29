/** Store and stream MP4 scenery without loading the whole video into memory, plus isolated media thumbnail caching and HTTP ETag helpers. */
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const MAX_BACKGROUND_VIDEO_BYTES = 100 * 1024 * 1024
export const MAX_OPEN_RANGE_BYTES = 4 * 1024 * 1024
export const MAX_NO_VIDEO_REMUX_CACHE = 256
export const THUMB_WIDTH_BUCKETS = [80, 160, 320, 480, 640, 960, 1280]
export const DEFAULT_THUMB_CONCURRENCY = 4
export const DEFAULT_BACKGROUND_THUMB_CONCURRENCY = 2
export const BACKGROUND_THUMB_MIN_WIDTH = 640
const THUMB_EXEC_TIMEOUT_MS = 8000
const COMPACT_WEBP_SKIP_BYTES = 128 * 1024
const REENCODE_MIN_BYTES = 24 * 1024
export const VIDEO_REMUX_VERSION = 'proxy-v2-copy'

export function buildEntityTag(seed) {
  return `"${createHash('sha256').update(String(seed)).digest('hex').slice(0, 24)}"`
}

export function ifNoneMatchMatches(header, etag) {
  if (!header || !etag) return false
  const raw = String(header).trim()
  if (!raw) return false
  if (raw === '*') return true
  const normalize = token => token.trim().replace(/^W\//i, '')
  const target = normalize(etag)
  return raw.split(',').some(part => normalize(part) === target)
}

export function mediaCacheControl(hasVersion) {
  return hasVersion ? 'private, max-age=31536000, immutable' : 'private, no-cache'
}

export function normalizeTargetWidth(rawWidth) {
  if (rawWidth === undefined || rawWidth === null || rawWidth === '') return null
  const parsed = Number(rawWidth)
  if (!Number.isFinite(parsed) || parsed <= 0) return null
  const clamped = Math.min(Math.max(Math.round(parsed), 32), 1920)
  for (const bucket of THUMB_WIDTH_BUCKETS) {
    if (clamped <= bucket) return bucket
  }
  return THUMB_WIDTH_BUCKETS[THUMB_WIDTH_BUCKETS.length - 1]
}

function parsePngDimensions(buf) {
  if (buf.length < 24) return null
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47
    || buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a) return null
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  return width > 0 && height > 0 ? { format: 'png', width, height } : null
}

function parseWebpDimensions(buf) {
  if (buf.length < 30) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16))
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16))
    return width > 0 && height > 0 ? { format: 'webp', width, height } : null
  }
  if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff
    const height = buf.readUInt16LE(28) & 0x3fff
    return width > 0 && height > 0 ? { format: 'webp', width, height } : null
  }
  if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return width > 0 && height > 0 ? { format: 'webp', width, height } : null
  }
  return null
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) { offset++; continue }
    while (offset < buf.length && buf[offset] === 0xff) offset++
    if (offset >= buf.length) break
    const marker = buf[offset++]
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > buf.length) break
    const length = buf.readUInt16BE(offset)
    if (length < 2 || offset + length > buf.length) break
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    if (isSof && length >= 7) {
      const height = buf.readUInt16BE(offset + 3)
      const width = buf.readUInt16BE(offset + 5)
      return width > 0 && height > 0 ? { format: 'jpeg', width, height } : null
    }
    offset += length
  }
  return null
}

export async function detectImageFormatAndSize(filePath) {
  let handle
  try {
    handle = await open(filePath, 'r')
    const head = Buffer.allocUnsafe(64)
    const first = await handle.read(head, 0, 64, 0)
    if (first.bytesRead < 12) return null
    const slice = head.subarray(0, first.bytesRead)
    const png = parsePngDimensions(slice)
    if (png) return png
    const webp = parseWebpDimensions(slice)
    if (webp) return webp
    if (slice[0] === 0xff && slice[1] === 0xd8) {
      const large = Buffer.allocUnsafe(65536)
      const full = await handle.read(large, 0, large.length, 0)
      return parseJpegDimensions(large.subarray(0, full.bytesRead))
    }
    return null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

let cachedToolsPromise
async function discoverThumbTools() {
  if (!cachedToolsPromise) {
    cachedToolsPromise = (async () => {
      const envCwebp = process.env.KODE_CWEBP_PATH?.trim()
      const cwebpCandidates = [
        envCwebp,
        '/opt/homebrew/bin/cwebp',
        '/usr/local/bin/cwebp',
        '/usr/bin/cwebp',
        'cwebp',
      ].filter(Boolean)
      let cwebp = null
      for (const candidate of cwebpCandidates) {
        if (candidate.includes('/') && !existsSync(candidate)) continue
        try {
          await execFileAsync(candidate, ['-version'], { timeout: 2000 })
          cwebp = candidate
          break
        } catch { /* try next candidate */ }
      }
      const sips = process.platform === 'darwin' && existsSync('/usr/bin/sips') ? '/usr/bin/sips' : null
      return { cwebp, sips }
    })()
  }
  return cachedToolsPromise
}

function fitDimensions(width, height, targetMax) {
  if (Math.max(width, height) <= targetMax) return { width, height, scaled: false }
  if (width >= height) {
    return { width: targetMax, height: Math.max(1, Math.round((height * targetMax) / width)), scaled: true }
  }
  return { width: Math.max(1, Math.round((width * targetMax) / height)), height: targetMax, scaled: true }
}

function clampThumbConcurrency(limit, fallback) {
  return Math.max(1, Math.min(8, Number(limit) || fallback))
}

export function isBackgroundThumbRequest({ kind = null, sourcePath = '', targetWidth = null, firstFrame = false } = {}) {
  if (typeof kind === 'string' && kind.trim().length > 0) {
    return kind.trim().toLowerCase() === 'background'
  }
  const width = Number(targetWidth)
  if (!(width >= BACKGROUND_THUMB_MIN_WIDTH)) return false
  const fileName = typeof sourcePath === 'string' ? basename(sourcePath) : ''
  if (/^background\.(?:png|jpe?g|webp)$/i.test(fileName)) return true
  if (firstFrame || /^frame-\d+\./i.test(fileName) || /^banner\./i.test(fileName)) return false
  return true
}

function createThumbPool(defaultConcurrency) {
  const priorityWaiters = []
  const normalWaiters = []
  let activeJobs = 0

  function drain() {
    while (priorityWaiters.length > 0 || normalWaiters.length > 0) {
      const queue = priorityWaiters.length > 0 ? priorityWaiters : normalWaiters
      if (activeJobs >= queue[0].cap) break
      const waiter = queue.shift()
      waiter.start()
    }
  }

  function run(limit, highPriority, fn, signal) {
    if (signal?.aborted) return Promise.resolve(null)
    const cap = clampThumbConcurrency(limit, defaultConcurrency)
    const execute = async () => {
      try {
        return await fn()
      } finally {
        activeJobs = Math.max(0, activeJobs - 1)
        drain()
      }
    }
    if (activeJobs < cap) {
      activeJobs += 1
      return execute()
    }
    return new Promise((resolve, reject) => {
      const queue = highPriority ? priorityWaiters : normalWaiters
      const cancel = () => {
        queue.splice(queue.indexOf(waiter), 1)
        resolve(null)
        drain()
      }
      const waiter = {
        cap,
        start() {
          signal?.removeEventListener('abort', cancel)
          activeJobs += 1
          execute().then(resolve, reject)
        },
      }
      queue.push(waiter)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  function stats() {
    return {
      active: activeJobs,
      queued: priorityWaiters.length + normalWaiters.length,
      priorityQueued: priorityWaiters.length,
      normalQueued: normalWaiters.length,
    }
  }

  return { run, stats }
}

const thumbInflight = new Map()
const avatarThumbPool = createThumbPool(DEFAULT_THUMB_CONCURRENCY)
const backgroundThumbPool = createThumbPool(DEFAULT_BACKGROUND_THUMB_CONCURRENCY)

export function thumbQueueStats() {
  return {
    inflight: thumbInflight.size,
    avatar: avatarThumbPool.stats(),
    background: backgroundThumbPool.stats(),
  }
}

const thumbnailCache = new Map()
const MAX_THUMB_BUFFER = 64 * 1024
const MAX_THUMB_MEMORY = 32 * 1024 * 1024
let thumbnailBytes = 0
let sharpLoader

const cacheSweeps = new Map()
const activeCacheFiles = new Set()

export async function pruneMediaCache(dir, {
  maxBytes = 512 * 1024 * 1024, maxEntries = 4096, maxAge = 30 * 86400_000,
  protectedPath,
} = {}) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = (await Promise.all(entries.filter(entry => entry.isFile()
    && /^[a-f0-9]{32,64}\.(webp|png|jpg|mp4)$/.test(entry.name)).map(async entry => {
    const path = join(dir, entry.name)
    const info = await stat(path).catch(() => null)
    return info && { path, size: info.size, time: info.mtimeMs }
  }))).filter(Boolean).sort((a, b) => a.time - b.time)
  let bytes = files.reduce((total, file) => total + file.size, 0)
  let count = files.length
  const cutoff = Date.now() - maxAge
  for (const file of files) {
    if (file.path === protectedPath || activeCacheFiles.has(file.path)) continue
    if (file.time >= cutoff && bytes <= maxBytes && count <= maxEntries) break
    if (await unlink(file.path).then(() => true, error => error.code === 'ENOENT')) {
      bytes -= file.size
      count--
    }
  }
}

function scheduleMediaCacheSweep(dir, path) {
  const now = Date.now()
  const sweep = cacheSweeps.get(dir)
  if (sweep && now - sweep.at < 60_000) {
    sweep.current = path
    return
  }
  const next = { at: now, current: path }
  cacheSweeps.set(dir, next)
  const timer = setTimeout(() => {
    void pruneMediaCache(dir, { protectedPath: next.current }).catch(() => {})
  }, 1000)
  timer.unref()
}

async function rememberThumbnail(key, result) {
  const buffer = result.size <= MAX_THUMB_BUFFER ? await readFile(result.path).catch(() => undefined) : undefined
  if (result.size <= MAX_THUMB_BUFFER && buffer?.length !== result.size) return result
  if (thumbnailCache.has(key)) return { ...thumbnailCache.get(key), cacheHit: result.cacheHit }
  const entry = { ...result, buffer }
  thumbnailCache.set(key, entry)
  thumbnailBytes += buffer?.length ?? 0
  while (thumbnailBytes > MAX_THUMB_MEMORY || thumbnailCache.size > 4096) {
    const [oldKey, oldEntry] = thumbnailCache.entries().next().value
    thumbnailCache.delete(oldKey)
    thumbnailBytes -= oldEntry.buffer?.length ?? 0
  }
  return entry
}

function sourceRevision(info) {
  return [info.ino, info.size, info.mtimeNs ?? info.mtimeMs, info.ctimeNs ?? info.ctimeMs].join(':')
}

async function generateThumbFile({ sourcePath, meta, targetWidth, outPath, outExt, tools, signal }) {
  const exec = typeof tools?.execFile === 'function' ? tools.execFile : execFileAsync
  const tmpPath = `${outPath}.${randomUUID().slice(0, 8)}.tmp.${outExt}`
  try {
    signal?.throwIfAborted()
    const fitted = fitDimensions(meta.width, meta.height, targetWidth)
    if (tools.sharp) {
      await tools.sharp(sourcePath).resize(targetWidth, targetWidth, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 }).toFile(tmpPath)
    } else if (outExt === 'webp' && tools.cwebp) {
      const args = ['-q', '82', '-m', '2', '-quiet']
      if (fitted.scaled) args.push('-resize', String(fitted.width), String(fitted.height))
      args.push(sourcePath, '-o', tmpPath)
      await exec(tools.cwebp, args, { timeout: THUMB_EXEC_TIMEOUT_MS, ...(signal && { signal }) })
    } else if (tools.sips && (outExt === 'png' || outExt === 'jpg')) {
      const args = ['-Z', String(targetWidth), '-s', 'format', outExt === 'jpg' ? 'jpeg' : 'png']
      if (outExt === 'jpg') args.push('-s', 'formatOptions', '82')
      args.push(sourcePath, '--out', tmpPath)
      await exec(tools.sips, args, { timeout: THUMB_EXEC_TIMEOUT_MS, ...(signal && { signal }) })
    } else {
      return null
    }
    const info = await stat(tmpPath).catch(() => null)
    if (!info || !info.isFile() || info.size <= 0) return null
    signal?.throwIfAborted()
    await rename(tmpPath, outPath)
    return { path: outPath, size: info.size, mtimeMs: info.mtimeMs }
  } catch {
    return null
  } finally {
    await unlink(tmpPath).catch(() => {})
  }
}

export async function resolveOptimizedMedia({
  sourcePath,
  sourceInfo,
  mime,
  targetWidth = null,
  orig = false,
  cacheDir = null,
  skipCompactWebp = false,
  firstFrame = false,
  kind = null,
  tools: customTools = null,
  maxConcurrency,
  maxBackgroundConcurrency,
  warmSignal,
}) {
  warmSignal?.throwIfAborted()
  const info = sourceInfo ?? await stat(sourcePath)
  const originalResult = () => ({
    path: sourcePath,
    mime,
    size: info.size,
    mtimeMs: info.mtimeMs,
    etag: buildEntityTag(`orig:${sourcePath}:${info.size}:${sourceRevision(info)}:${mime}`),
    downsampled: false,
    cacheHit: false,
  })

  if (orig || !targetWidth || !cacheDir || mime === 'image/svg+xml') return originalResult()
  if (skipCompactWebp && mime === 'image/webp' && info.size <= COMPACT_WEBP_SKIP_BYTES) return originalResult()

  const sourceKey = JSON.stringify([cacheDir, sourcePath, sourceRevision(info), targetWidth, mime])
  const memory = thumbnailCache.get(sourceKey)
  if (memory) {
    thumbnailCache.delete(sourceKey)
    thumbnailCache.set(sourceKey, memory)
    if (memory.buffer || (await stat(memory.path).catch(() => null))?.size === memory.size) {
      scheduleMediaCacheSweep(cacheDir, memory.path)
      return { ...memory, cacheHit: true }
    }
    thumbnailCache.delete(sourceKey)
  }
  const meta = await detectImageFormatAndSize(sourcePath)
  if (!meta) return originalResult()

  const sharp = customTools ? customTools.sharp : await (sharpLoader ??= import('sharp').then(module => module.default, () => null))
  const tools = sharp ? { sharp } : customTools ?? await discoverThumbTools()
  const needsResize = meta.width > targetWidth || meta.height > targetWidth
  const canWebp = Boolean(tools?.sharp || tools?.cwebp)
  const canSips = Boolean(tools?.sips) && (meta.format === 'png' || meta.format === 'jpeg')
  const needsWebpSavings = canWebp && meta.format !== 'webp' && info.size > REENCODE_MIN_BYTES
  if (!needsResize && !needsWebpSavings) return originalResult()

  let outExt = null
  let outMime = null
  if (canWebp) {
    outExt = 'webp'
    outMime = 'image/webp'
  } else if (canSips && needsResize) {
    outExt = meta.format === 'jpeg' ? 'jpg' : 'png'
    outMime = outExt === 'jpg' ? 'image/jpeg' : 'image/png'
  } else {
    return originalResult()
  }

  const key = createHash('sha256')
    .update(JSON.stringify(['v2', sourcePath, sourceRevision(info), targetWidth, outExt]))
    .digest('hex')
    .slice(0, 32)
  const cachedPath = join(cacheDir, `${key}.${outExt}`)

  const existing = await stat(cachedPath).catch(() => null)
  if (existing?.isFile() && existing.size > 0) {
    scheduleMediaCacheSweep(cacheDir, cachedPath)
    return rememberThumbnail(sourceKey, {
      path: cachedPath,
      mime: outMime,
      size: existing.size,
      mtimeMs: existing.mtimeMs,
      etag: buildEntityTag(`thumb:${key}:${existing.size}`),
      downsampled: true,
      cacheHit: true,
    })
  }

  const inflightKey = `${cacheDir}\0${key}.${outExt}`
  let entry = thumbInflight.get(inflightKey)
  if (!entry) {
    const isBackground = isBackgroundThumbRequest({ kind, sourcePath, targetWidth, firstFrame })
    const pool = isBackground ? backgroundThumbPool : avatarThumbPool
    const concurrencyLimit = isBackground
      ? (maxBackgroundConcurrency ?? maxConcurrency ?? DEFAULT_BACKGROUND_THUMB_CONCURRENCY)
      : (maxConcurrency ?? DEFAULT_THUMB_CONCURRENCY)
    activeCacheFiles.add(cachedPath)
    const job = pool.run(concurrencyLimit, !warmSignal && Boolean(firstFrame), async () => {
      await mkdir(cacheDir, { recursive: true })
      const recheck = await stat(cachedPath).catch(() => null)
      if (recheck?.isFile() && recheck.size > 0) {
        return { path: cachedPath, size: recheck.size, mtimeMs: recheck.mtimeMs, cacheHit: true }
      }
      const generated = await generateThumbFile({ sourcePath, meta, targetWidth, outPath: cachedPath, outExt, tools, signal: warmSignal })
      if (!generated) return null
      if (!needsResize && generated.size >= info.size) {
        await unlink(cachedPath).catch(() => {})
        return null
      }
      return { ...generated, cacheHit: false }
    }, warmSignal).finally(() => {
      activeCacheFiles.delete(cachedPath)
      thumbInflight.delete(inflightKey)
    })
    entry = { job, warmSignal }
    thumbInflight.set(inflightKey, entry)
  }

  const resolved = await entry.job
  if (!resolved && !warmSignal && entry.warmSignal?.aborted) {
    return resolveOptimizedMedia({
      sourcePath, sourceInfo, mime, targetWidth, orig, cacheDir, skipCompactWebp,
      firstFrame, kind, tools: customTools, maxConcurrency, maxBackgroundConcurrency,
    })
  }
  if (!resolved) return originalResult()
  scheduleMediaCacheSweep(cacheDir, resolved.path)
  return rememberThumbnail(sourceKey, {
    path: resolved.path,
    mime: outMime,
    size: resolved.size,
    mtimeMs: resolved.mtimeMs,
    etag: buildEntityTag(`thumb:${key}:${resolved.size}`),
    downsampled: true,
    cacheHit: Boolean(resolved.cacheHit),
  })
}

function uploadError(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

export async function importBackgroundVideo(directory, request) {
  if (request.headers['content-type']?.split(';', 1)[0] !== 'video/mp4') {
    throw uploadError('请选择 MP4 视频。', 415)
  }
  if (Number(request.headers['content-length']) > MAX_BACKGROUND_VIDEO_BYTES) {
    throw uploadError('背景视频不能超过 100 MB。', 413)
  }

  const temporary = join(directory, `.background-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    let size = 0
    let signature = Buffer.alloc(0)
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > MAX_BACKGROUND_VIDEO_BYTES) throw uploadError('背景视频不能超过 100 MB。', 413)
      if (signature.length < 12) {
        signature = Buffer.concat([signature, chunk.subarray(0, 12 - signature.length)])
        if (signature.length === 12 && signature.toString('ascii', 4, 8) !== 'ftyp') {
          throw uploadError('无法识别 MP4 视频。', 415)
        }
      }
      await file.writeFile(chunk)
    }
    if (signature.length < 12) throw uploadError('MP4 视频文件不完整。', 415)
    await file.close()
    await rename(temporary, join(directory, 'background.mp4'))
  } finally {
    await file.close()
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

function videoByteRange(header, size) {
  if (!header) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return
  const first = Number(match[1]), last = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return
  const start = match[1] ? first : Math.max(0, size - last)
  const end = match[1]
    ? Math.min(size - 1, match[2] ? last : start + MAX_OPEN_RANGE_BYTES - 1)
    : size - 1
  if (start <= end && start < size) return { start, end }
}

function requestHasVersion(request, options) {
  if (typeof options?.immutable === 'boolean') return options.immutable
  if (!request?.url) return false
  try {
    const parsed = new URL(request.url, 'http://localhost')
    return Boolean(parsed.searchParams.get('v')?.trim())
  } catch {
    return false
  }
}

class InvalidMp4BoxError extends Error {}

// Inspect only MP4 box headers, skipping media payloads by offset.
async function* mp4Boxes(file, start, end, budget) {
  const header = Buffer.alloc(16)
  while (start < end) {
    if (--budget.remaining < 0 || end - start < 8
      || (await file.read(header, 0, 8, start)).bytesRead !== 8) throw new InvalidMp4BoxError('Invalid MP4 box')
    let size = header.readUInt32BE()
    let headerSize = 8
    if (size === 1) {
      if (end - start < 16 || (await file.read(header, 8, 8, start + 8)).bytesRead !== 8) {
        throw new InvalidMp4BoxError('Invalid MP4 box length')
      }
      size = Number(header.readBigUInt64BE(8))
      headerSize = 16
    } else if (size === 0) {
      size = end - start
    }
    if (size < headerSize || size > end - start) throw new InvalidMp4BoxError('Invalid MP4 box length')
    yield { type: header.toString('latin1', 4, 8), start: start + headerSize, end: start + size }
    start += size
  }
}

const noVideoRemuxCache = new Map()
const videoProbes = new Map()
let videoBoxScanCount = 0
let noVideoRemuxHitCount = 0

function hasNoVideoRemux(path, revision, recordHit = false) {
  const cached = noVideoRemuxCache.get(path)
  if (cached !== revision) {
    if (cached !== undefined && recordHit) noVideoRemuxCache.delete(path)
    return false
  }
  noVideoRemuxCache.delete(path)
  noVideoRemuxCache.set(path, revision)
  if (recordHit) noVideoRemuxHitCount += 1
  return true
}

function rememberNoVideoRemux(path, revision) {
  noVideoRemuxCache.delete(path)
  noVideoRemuxCache.set(path, revision)
  while (noVideoRemuxCache.size > MAX_NO_VIDEO_REMUX_CACHE) {
    noVideoRemuxCache.delete(noVideoRemuxCache.keys().next().value)
  }
}

export function videoRemuxStats() {
  return {
    boxScans: videoBoxScanCount,
    noRemuxHits: noVideoRemuxHitCount,
    noRemuxEntries: noVideoRemuxCache.size,
  }
}

async function inspectVideoRemux(path, source, revision) {
  const file = await open(path, 'r')
  try {
    if (sourceRevision(await file.stat({ bigint: true })) !== revision) return 'changed'
    videoBoxScanCount += 1
    const budget = { remaining: 1024 }
    let movie, media
    for await (const box of mp4Boxes(file, 0, Number(source.size), budget)) {
      if (box.type === 'moov') movie ??= box
      if (box.type === 'mdat') media ??= box
      if (movie && media) break
    }
    if (!movie || !media) return 'no-remux'
    if (movie.start > media.start) return 'remux'
    const handler = Buffer.alloc(4)
    for await (const track of mp4Boxes(file, movie.start, movie.end, budget)) {
      if (track.type !== 'trak') continue
      for await (const metadata of mp4Boxes(file, track.start, track.end, budget)) {
        if (metadata.type !== 'mdia') continue
        for await (const box of mp4Boxes(file, metadata.start, metadata.end, budget)) {
          if (box.type === 'hdlr' && box.end - box.start >= 12
            && (await file.read(handler, 0, 4, box.start + 8)).bytesRead === 4
            && handler.toString('latin1') === 'soun') return 'remux'
        }
      }
    }
    return 'no-remux'
  } catch (error) {
    if (error instanceof InvalidMp4BoxError
      && sourceRevision(await file.stat({ bigint: true }).catch(() => ({}))) === revision) {
      return 'no-remux'
    }
    return 'error'
  } finally {
    await file.close()
  }
}

function videoRemuxPath(path, cacheDir, source) {
  const key = createHash('sha256').update(JSON.stringify([VIDEO_REMUX_VERSION, path, sourceRevision(source)])).digest('hex')
  return join(cacheDir, `${key}.mp4`)
}

function validRemux(info, source) {
  return info?.isFile() && info.size > 0n && info.size <= source.size
}

export function backgroundVideoVersion(info, remux = false) {
  const kind = remux ? VIDEO_REMUX_VERSION : 'source'
  return `${kind}-${buildEntityTag(sourceRevision(info)).slice(1, -1)}`
}

export async function cachedBackgroundVideo(path, cacheDir, source) {
  const proxy = videoRemuxPath(path, cacheDir, source)
  if (hasNoVideoRemux(path, sourceRevision(source))) return { path: proxy, info: null, version: undefined }
  const info = await stat(proxy, { bigint: true }).catch(() => null)
  return { path: proxy, info, version: validRemux(info, source) ? backgroundVideoVersion(info, true) : undefined }
}

const videoPool = createThumbPool(1)
const videoJobs = new Map()
const videoRetryAfter = new Map()
let videoPrewarm
let videoLastRequestAt = 0
const VIDEO_IDLE_MS = 5000

export async function prewarmBackgroundVideos(candidates, signal, exec = execFileAsync) {
  for await (const { path, cacheDir } of candidates) {
    signal.throwIfAborted()
    while (videoPrewarm || videoPool.stats().active || Date.now() - videoLastRequestAt < VIDEO_IDLE_MS) {
      await delay(VIDEO_IDLE_MS, undefined, { signal, ref: false })
    }
    const controller = new AbortController()
    const warmSignal = AbortSignal.any([signal, controller.signal])
    videoPrewarm = { path, controller }
    try {
      await resolveBackgroundVideo(path, cacheDir, exec, warmSignal)
    } catch {
      // The gallery may change while idle work is scheduled.
    } finally {
      videoPrewarm = undefined
    }
    await delay(VIDEO_IDLE_MS, undefined, { signal, ref: false })
  }
}

export async function resolveBackgroundVideo(path, cacheDir, execOrOptions = execFileAsync, warmSignal, sourceInfo) {
  const options = typeof execOrOptions === 'object' && execOrOptions !== null ? execOrOptions : null
  const exec = typeof execOrOptions === 'function' ? execOrOptions : (options?.exec ?? execFileAsync)
  const signal = options ? options.warmSignal : warmSignal
  const providedSource = options ? options.source : sourceInfo
  if (!signal) {
    videoLastRequestAt = Date.now()
    if (videoPrewarm?.path !== path) videoPrewarm?.controller.abort()
  }
  signal?.throwIfAborted()
  const source = typeof providedSource?.size === 'bigint' ? providedSource : await stat(path, { bigint: true })
  if (!source.isFile() || source.size > BigInt(MAX_BACKGROUND_VIDEO_BYTES) || source.size <= 0n) throw new Error('Invalid video file')
  const revision = sourceRevision(source)
  if (hasNoVideoRemux(path, revision, true)) {
    return { path, version: backgroundVideoVersion(source) }
  }
  const cached = await cachedBackgroundVideo(path, cacheDir, source)
  const proxy = cached.path
  if (cached.version) {
    scheduleMediaCacheSweep(cacheDir, proxy)
    return cached
  }
  if (!videoJobs.has(proxy) && Date.now() >= (videoRetryAfter.get(proxy) ?? 0)) {
    let probe = videoProbes.get(proxy)
    if (!probe) {
      probe = inspectVideoRemux(path, source, revision)
        .catch(() => 'error')
        .then(verdict => {
          if (verdict === 'no-remux') rememberNoVideoRemux(path, revision)
          return verdict
        })
        .finally(() => {
          videoProbes.delete(proxy)
        })
      videoProbes.set(proxy, probe)
    }
    const verdict = await probe
    signal?.throwIfAborted()
    if (verdict === 'remux' && !videoJobs.has(proxy) && videoJobs.size < 8 && Date.now() >= (videoRetryAfter.get(proxy) ?? 0)) {
      activeCacheFiles.add(proxy)
      const job = videoPool.run(1, !signal, async () => {
        const temporary = `${proxy.slice(0, -4)}.${randomUUID()}.tmp.mp4`
        let published = false
        try {
          signal?.throwIfAborted()
          await mkdir(cacheDir, { recursive: true })
          signal?.throwIfAborted()
          await exec('ffmpeg', ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
            '-f', 'mov', '-enable_drefs', '0', '-i', path,
            '-map', '0:v:0', '-c:v', 'copy', '-an', '-movflags', '+faststart', temporary],
          { timeout: 120_000, signal })
          signal?.throwIfAborted()
          const output = await stat(temporary, { bigint: true })
          if (validRemux(output, source) && sourceRevision(await stat(path, { bigint: true })) === revision) {
            await rename(temporary, proxy)
            published = true
            scheduleMediaCacheSweep(cacheDir, proxy)
          }
        } catch {
          // Keep serving the source when remuxing fails.
        } finally {
          activeCacheFiles.delete(proxy)
          await unlink(temporary).catch(() => {})
          videoJobs.delete(proxy)
          videoRetryAfter.delete(proxy)
          if (!published && !signal?.aborted) {
            videoRetryAfter.set(proxy, Date.now() + 60_000)
            if (videoRetryAfter.size > 256) videoRetryAfter.delete(videoRetryAfter.keys().next().value)
          }
        }
      })
      videoJobs.set(proxy, job)
    }
  }
  if (signal) await videoJobs.get(proxy)
  return { path, version: backgroundVideoVersion(source) }
}

export async function streamBackgroundVideo(request, response, path, options = {}) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat({ bigint: true })
    const size = Number(info.size)
    if (!info.isFile() || size > MAX_BACKGROUND_VIDEO_BYTES || size <= 0) throw new Error('Invalid video file')
    if (options.version && options.version !== backgroundVideoVersion(info, options.remux)) {
      throw new Error('Background version unavailable')
    }
    const etag = buildEntityTag(`video:${path}:${sourceRevision(info)}`)
    const cacheControl = mediaCacheControl(requestHasVersion(request, options))
    const headers = {
      'accept-ranges': 'bytes',
      'content-type': 'video/mp4',
      'cache-control': cacheControl,
      etag,
      'x-content-type-options': 'nosniff',
    }
    if (!request.headers?.range && ifNoneMatchMatches(request.headers?.['if-none-match'], etag)) {
      response.writeHead(304, {
        'accept-ranges': 'bytes',
        'cache-control': cacheControl,
        etag,
        'x-content-type-options': 'nosniff',
      })
      response.end()
      return
    }
    const rangeHeader = !request.headers?.['if-range'] || request.headers['if-range'] === etag
      ? request.headers?.range : undefined
    const range = videoByteRange(rangeHeader, size)
    if (!range) {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${size}` })
      response.end()
      return
    }
    const { start, end } = range
    headers['content-length'] = end - start + 1
    if (rangeHeader) headers['content-range'] = `bytes ${start}-${end}/${size}`
    response.writeHead(rangeHeader ? 206 : 200, headers)
    if (request.method === 'HEAD') response.end()
    else await pipeline(file.createReadStream({ start, end, autoClose: false }), response)
  } catch (error) {
    if (!response.headersSent) throw error
    // A client that switches conversations may close a video stream early.
    response.destroy()
  } finally {
    await file.close()
  }
}
