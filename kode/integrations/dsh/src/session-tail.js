import { constants, createZstdDecompress } from 'node:zlib'
import { open, stat as fsStat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ByteBudgetLruCache } from './byte-lru-cache.js'

export const SESSION_TAIL_MAX_EVENTS = 4096
export const SESSION_TAIL_MAX_BYTES = 8 * 1024 * 1024
export const SESSION_TAIL_MAX_LINE_BYTES = 8 * 1024 * 1024
const COMPRESSED_INITIAL_BYTES = 256 * 1024
const COMPRESSED_MAX_BYTES = 8 * 1024 * 1024
const TAIL_CACHE_MAX_BYTES = 32 * 1024 * 1024
const TAIL_PREFIX_MAX_BYTES = 4096
const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_MAGIC_BYTES = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])

function scanFrameChain(buffer, start) {
  let offset = start
  let frames = 0
  while (offset < buffer.length) {
    const frameStart = offset
    if (buffer.length - offset < 4) return { frames, tornStart: frameStart }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) return null
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: frameStart }
    const descriptor = buffer.readUInt8(offset++)
    if ((descriptor & 0x18) !== 0) return null
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: frameStart }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: frameStart }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) return null
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: frameStart }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: frameStart }
      offset += 4
    }
    frames++
  }
  return { frames, tornStart: undefined }
}

function locateFrameChain(buffer) {
  for (let start = buffer.indexOf(ZSTD_MAGIC_BYTES); start !== -1; start = buffer.indexOf(ZSTD_MAGIC_BYTES, start + 1)) {
    const chain = scanFrameChain(buffer, start)
    if (chain?.frames > 0) return { start, ...chain }
  }
  return null
}

function extractSequence(prefix) {
  const match = /"seq"\s*:\s*(\d+)/.exec(prefix.toString('utf8'))
  if (!match) return null
  const seq = Number(match[1])
  return Number.isSafeInteger(seq) ? seq : null
}

function copyPrefix(fragments, fragmentBytes, piece) {
  const out = Buffer.allocUnsafe(Math.min(TAIL_PREFIX_MAX_BYTES, fragmentBytes + piece.length))
  let offset = 0
  for (const fragment of fragments) {
    const take = Math.min(fragment.length, out.length - offset)
    if (take <= 0) break
    fragment.copy(out, offset, 0, take)
    offset += take
  }
  if (offset < out.length) piece.copy(out, offset, 0, out.length - offset)
  return out
}

class TailLogAccumulator {
  constructor({ maxEvents, maxBytes, maxLineBytes, seed, skipPartialLine = false }) {
    this.maxEvents = maxEvents
    this.maxBytes = maxBytes
    this.maxLineBytes = maxLineBytes
    this.records = seed?.records?.slice() ?? []
    this.retainedBytes = seed?.bytes ?? 0
    this.lastSeq = seed?.lastSeq ?? null
    this.expectedSeq = Number.isSafeInteger(this.lastSeq) ? this.lastSeq + 1 : null
    this.scannedEvents = 0
    this.scannedBytes = 0
    this.header = seed?.header ?? null
    this.skipPartialLine = skipPartialLine
    this.fragments = []
    this.fragmentBytes = 0
    this.overflow = false
    this.overflowPrefix = null
    this.oversizedLines = 0
  }

  write(chunk) {
    let start = 0
    if (this.skipPartialLine) {
      const newline = chunk.indexOf(0x0A)
      if (newline < 0) return
      start = newline + 1
      this.skipPartialLine = false
    }
    while (start < chunk.length) {
      const newline = chunk.indexOf(0x0A, start)
      if (newline < 0) {
        this.appendFragment(chunk.subarray(start))
        break
      }
      const piece = chunk.subarray(start, newline)
      if (this.overflow) {
        this.consumeOversized(this.overflowPrefix)
        this.resetLine()
      } else if (this.fragments.length === 0) {
        if (piece.length <= this.maxLineBytes) this.consumeLine(piece, piece.length + 1)
        else this.consumeOversized(piece.subarray(0, TAIL_PREFIX_MAX_BYTES))
      } else {
        const totalBytes = this.fragmentBytes + piece.length
        if (totalBytes > this.maxLineBytes) {
          this.consumeOversized(copyPrefix(this.fragments, this.fragmentBytes, piece))
        } else {
          this.fragments.push(Buffer.from(piece))
          this.consumeLine(Buffer.concat(this.fragments, totalBytes), totalBytes + 1)
        }
        this.resetLine()
      }
      start = newline + 1
    }
  }

  appendFragment(part) {
    if (part.length === 0 || this.overflow) return
    if (this.fragmentBytes + part.length <= this.maxLineBytes) {
      this.fragments.push(Buffer.from(part))
      this.fragmentBytes += part.length
      return
    }
    this.overflowPrefix = copyPrefix(this.fragments, this.fragmentBytes, part)
    this.overflow = true
    this.fragments = []
    this.fragmentBytes = 0
  }

  resetLine() {
    this.fragments = []
    this.fragmentBytes = 0
    this.overflow = false
    this.overflowPrefix = null
  }

  acceptSequence(seq) {
    if (this.expectedSeq !== null && seq !== this.expectedSeq) {
      throw new Error(`corrupt session log tail: expected seq ${this.expectedSeq}, got ${seq}`)
    }
    this.expectedSeq = seq + 1
    this.lastSeq = seq
  }

  consumeOversized(prefix) {
    const seq = extractSequence(prefix)
    if (seq === null) throw new Error('oversized session log event is missing a sequence number')
    this.acceptSequence(seq)
    this.scannedEvents++
    this.scannedBytes = Math.max(this.scannedBytes + 1, this.maxBytes)
    this.oversizedLines++
  }

  consumeLine(line, bytes) {
    if (line.length === 0) return
    let row
    try {
      row = JSON.parse(line.toString('utf8'))
    } catch (error) {
      throw new Error(`corrupt session log tail: invalid JSON (${error.message})`, { cause: error })
    }
    if (row?.type === 'session') {
      this.header = row
      return
    }
    if (typeof row?.type !== 'string' || !Number.isSafeInteger(row.seq) || row.seq < 0) {
      throw new Error('corrupt session log tail: event is missing type or seq')
    }
    this.acceptSequence(row.seq)
    this.scannedEvents++
    this.scannedBytes += bytes
    if (bytes > this.maxBytes) {
      this.oversizedLines++
      return
    }
    this.records.push({ event: row, bytes })
    this.retainedBytes += bytes
    while (this.records.length > this.maxEvents || this.retainedBytes > this.maxBytes) {
      const dropped = this.records.shift()
      this.retainedBytes -= dropped.bytes
    }
  }

  hasEnough() {
    return this.scannedEvents >= this.maxEvents || this.scannedBytes >= this.maxBytes
  }

  state({ path, sizeBytes, mtimeMs, appendable }) {
    return {
      path,
      sizeBytes,
      mtimeMs,
      appendable,
      header: this.header,
      records: this.records,
      bytes: this.retainedBytes,
      lastSeq: this.lastSeq,
      oversizedLines: this.oversizedLines,
    }
  }
}

async function readExactRange(path, start, end, signal) {
  const length = end - start
  if (length <= 0) return Buffer.alloc(0)
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return offset === length ? buffer : buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function decodeBuffer(buffer, accumulator, signal) {
  signal?.throwIfAborted()
  const decompressor = createZstdDecompress({ finishFlush: constants.ZSTD_e_flush })
  await pipeline(Readable.from([buffer]), decompressor, async function* (chunks) {
    for await (const chunk of chunks) {
      signal?.throwIfAborted()
      accumulator.write(chunk)
    }
  }, { signal })
}

function normalizeStat(info) {
  return {
    sizeBytes: Number.isFinite(info?.sizeBytes) ? info.sizeBytes : Number(info?.size),
    mtimeMs: Number.isFinite(info?.mtimeMs) ? info.mtimeMs : Number(info?.mtime) || undefined,
  }
}

function observation(state, { mode, bytesRead, header }) {
  const events = state.records.map(record => record.event)
  const lastSeq = Number.isSafeInteger(state.lastSeq) ? state.lastSeq : -1
  const persistedEventCount = lastSeq >= 0 ? lastSeq + 1 : 0
  const resolvedHeader = state.header ?? header ?? null
  return {
    header: resolvedHeader,
    inheritedEventCount: resolvedHeader?.isSeeded === false ? 0 : -1,
    events,
    persistedEventCount,
    tailStartSeq: events[0]?.seq ?? persistedEventCount,
    tail: {
      mode,
      bytesRead,
      retainedEvents: events.length,
      retainedBytes: state.bytes,
      totalEvents: persistedEventCount,
      torn: !state.appendable,
      oversizeSkipped: state.oversizedLines ?? 0,
    },
  }
}

async function freshTail(path, mtimeMs, sizeBytes, options, signal) {
  const zstd = path.endsWith('.zstd')
  const maxWindow = Math.min(sizeBytes, options.compressedMaxBytes)
  let windowBytes = Math.min(sizeBytes, options.compressedInitialBytes)
  for (;;) {
    const start = sizeBytes - windowBytes
    const buffer = await readExactRange(path, start, sizeBytes, signal)
    if (buffer.length !== windowBytes) throw new Error('session log changed while reading its tail')
    const accumulator = new TailLogAccumulator(options)
    let appendable = true
    if (zstd) {
      const chain = locateFrameChain(buffer)
      if (chain) {
        await decodeBuffer(buffer.subarray(chain.start), accumulator, signal)
        appendable = chain.tornStart === undefined
      }
      if (!chain && windowBytes < sizeBytes) {
        windowBytes = Math.min(sizeBytes, windowBytes * 2)
        continue
      }
      if (!chain && windowBytes >= sizeBytes) throw new Error('empty or corrupt zstandard session log')
    } else {
      const splitter = new TailLogAccumulator({ ...options, skipPartialLine: start > 0 })
      splitter.write(buffer)
      appendable = buffer.length === 0 || buffer.at(-1) === 0x0A
      if (splitter.hasEnough() || windowBytes >= sizeBytes || windowBytes >= maxWindow) {
        return splitter.state({ path, sizeBytes, mtimeMs, appendable })
      }
      windowBytes = Math.min(sizeBytes, windowBytes * 2)
      continue
    }
    if (accumulator.hasEnough() || windowBytes >= sizeBytes || windowBytes >= maxWindow) {
      return accumulator.state({ path, sizeBytes, mtimeMs, appendable })
    }
    windowBytes = Math.min(sizeBytes, windowBytes * 2)
  }
}

export class SessionTailStore {
  constructor({
    maxEvents = SESSION_TAIL_MAX_EVENTS,
    maxBytes = SESSION_TAIL_MAX_BYTES,
    maxLineBytes = SESSION_TAIL_MAX_LINE_BYTES,
    compressedInitialBytes = COMPRESSED_INITIAL_BYTES,
    compressedMaxBytes = COMPRESSED_MAX_BYTES,
    cacheMaxBytes = TAIL_CACHE_MAX_BYTES,
  } = {}) {
    if (![maxEvents, maxBytes, maxLineBytes, compressedInitialBytes, compressedMaxBytes, cacheMaxBytes].every(Number.isFinite)
      || maxEvents <= 0 || maxBytes <= 0 || maxLineBytes <= 0 || compressedInitialBytes <= 0 || compressedMaxBytes <= 0 || cacheMaxBytes <= 0) {
      throw new TypeError('invalid session tail limits')
    }
    this.options = { maxEvents, maxBytes, maxLineBytes, compressedInitialBytes, compressedMaxBytes }
    this.cache = new ByteBudgetLruCache({ maxBytes: cacheMaxBytes, maxEntries: 64 })
  }

  async read(id, snapshot, signal) {
    signal?.throwIfAborted()
    const path = snapshot?.location?.path
    if (typeof path !== 'string' || !path) return null
    let info = snapshot
    if (!Number.isFinite(snapshot?.sizeBytes) || !Number.isFinite(snapshot?.mtimeMs ?? snapshot?.mtime)) {
      info = { ...snapshot, ...normalizeStat(await fsStat(path)) }
    }
    const { sizeBytes, mtimeMs } = normalizeStat(info)
    if (!Number.isFinite(sizeBytes)) return null
    const cached = this.cache.get(id)
    let state
    let mode = 'tail'
    let bytesRead = 0
    if (cached?.path === path && cached.sizeBytes === sizeBytes
      && (mtimeMs === undefined || cached.mtimeMs === mtimeMs)) {
      state = cached
      mode = 'cached'
    } else if (cached?.path === path && cached.appendable && sizeBytes > cached.sizeBytes) {
      const appendedBytes = sizeBytes - cached.sizeBytes
      if (appendedBytes <= this.options.compressedMaxBytes) {
        const appended = await readExactRange(path, cached.sizeBytes, sizeBytes, signal)
        const zstd = path.endsWith('.zstd')
        const chain = zstd && appended.length === appendedBytes && appended.length >= 4 && appended.readUInt32LE(0) === ZSTD_MAGIC
          ? scanFrameChain(appended, 0)
          : null
        if (!zstd || chain?.frames > 0) {
          try {
            bytesRead = appended.length
            const accumulator = new TailLogAccumulator({ ...this.options, seed: cached })
            if (zstd) await decodeBuffer(appended, accumulator, signal)
            else accumulator.write(appended)
            state = accumulator.state({
              path,
              sizeBytes,
              mtimeMs,
              appendable: zstd ? chain.tornStart === undefined : appended.length === 0 || appended.at(-1) === 0x0A,
            })
            mode = 'incremental'
          } catch {
            signal?.throwIfAborted()
            // The artifact may have been compacted or rewritten between
            // snapshots. Fall back to a fresh bounded tail read.
          }
        }
      }
    }
    if (!state) {
      state = await freshTail(path, mtimeMs, sizeBytes, this.options, signal)
      mode = 'tail'
      bytesRead = Math.min(sizeBytes, this.options.compressedInitialBytes)
    }
    this.cache.set(id, state, state.bytes + 4096)
    return observation(state, { mode, bytesRead, header: snapshot?.header })
  }
}

export function createSessionTailStore(options) {
  return new SessionTailStore(options)
}
